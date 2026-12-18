import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, win32 } from "node:path";

/**
 * Codex Desktop (26.1117+) runs its App Server over a private stdio pipe and no longer exposes
 * the `codex-ipc` follower pipe. When `CODEX_CLI_PATH` points at the Agent Bridge launcher, the
 * Desktop spawns the launcher instead of its bundled `codex.exe`. The launcher starts the bundled
 * App Server on the same stdio transport and lets a Bridge send requests into that one connection,
 * so the Desktop stays the only writer of its threads while both sides can drive them.
 */

export type RpcId = number | string;
export interface RpcMessage {
  id?: RpcId;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
  [key: string]: unknown;
}

export interface DesktopEndpoint {
  version: 1;
  url: string;
  token: string;
  /** The launcher process that owns the Desktop's App Server connection. */
  pid: number;
  nativePid?: number;
  codexHome?: string;
  startedAt: number;
}

const BRIDGE_ID_PREFIX = "agent-bridge:";
const SUBCOMMANDS = new Set(["daemon", "proxy", "generate-ts", "generate-json-schema", "help"]);
const PASSTHROUGH_FLAGS = new Set(["--help", "-h", "--print-startup-config", "--startup-oauth", "--startup-sign-out"]);
const VALUE_FLAGS = new Set(["-c", "--config", "--enable", "--disable", "--listen", "--startup-client-info",
  "--cloud-skills-snapshot", "--code-mode-host", "--ws-auth", "--ws-token-file", "--ws-token-sha256",
  "--ws-shared-secret-file", "--ws-issuer", "--ws-audience", "--ws-max-clock-skew-seconds"]);
/** The Desktop's MCP launch options carry three values each. */
const TRIPLE_VALUE_FLAGS = new Set(["--mcp-launch-cwd", "--plugin-mcp-launch-cwd"]);

/** Only a long-lived stdio App Server is hosted; every other invocation goes straight to the native CLI. */
export function isStdioAppServer(args: readonly string[]): boolean {
  let appServer = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (PASSTHROUGH_FLAGS.has(arg) || arg === "--version" || arg === "-V") return false;
    if (VALUE_FLAGS.has(arg)) {
      if (arg === "--listen" && args[index + 1] !== "stdio://") return false;
      index += 1;
      continue;
    }
    if (arg.startsWith("--listen=") && arg !== "--listen=stdio://") return false;
    if (TRIPLE_VALUE_FLAGS.has(arg)) { index += 3; continue; }
    if (arg.startsWith("-")) continue;
    if (!appServer) {
      if (arg !== "app-server") return false;
      appServer = true;
      continue;
    }
    if (SUBCOMMANDS.has(arg)) return false;
  }
  return appServer;
}

/** The Desktop identifies itself in the first request; other callers that inherit `CODEX_CLI_PATH` do not. */
export function isDesktopInitialize(line: string): boolean {
  try {
    const message = JSON.parse(line) as RpcMessage;
    if (message.method !== "initialize") return false;
    const info = (message.params?.clientInfo ?? {}) as { name?: unknown; title?: unknown };
    return [info.name, info.title].some(value => typeof value === "string" && /^codex[ _]desktop$/i.test(value));
  } catch {
    return false;
  }
}

const NATIVE_FILES = ["codex.exe", "codex-command-runner.exe"];

/**
 * Find the Desktop's bundled CLI. The caller hint is the Desktop executable that spawned the
 * launcher (`<package>\app\Codex.exe` → `<package>\app\resources\codex.exe`); the Desktop also
 * prepends its resource directories to PATH and names its bundled Node in CODEX_MCP_NODE_PATH.
 */
export function findNativeCodex(env: NodeJS.ProcessEnv, self: string, exists: (path: string) => boolean = existsSync): string | undefined {
  const { dirname, join, resolve } = win32;
  const candidates: string[] = [];
  const explicit = env.AGENT_BRIDGE_CODEX_NATIVE?.trim();
  if (explicit) return exists(explicit) ? explicit : undefined;
  const caller = env.AGENT_BRIDGE_CODEX_CALLER?.trim();
  if (caller) {
    const directory = dirname(caller);
    candidates.push(join(directory, "resources"), join(directory, "resources", "codex-cli", "bin"));
  }
  const ancestors = (path: string | undefined, depth: number) => {
    let current = path ? dirname(path) : undefined;
    for (let level = 0; current && level < depth; level += 1) {
      candidates.push(current);
      const parent = dirname(current);
      current = parent === current ? undefined : parent;
    }
  };
  ancestors(env.CODEX_MCP_NODE_PATH?.trim(), 5);
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const entry of pathValue.split(";")) if (/[\\/]resources([\\/]|$)/i.test(entry)) ancestors(join(entry, "x"), 4);
  const own = resolve(dirname(self)).toLowerCase();
  for (const directory of candidates) {
    if (resolve(directory).toLowerCase() === own) continue;
    if (NATIVE_FILES.every(name => exists(join(directory, name)))) return join(directory, "codex.exe");
  }
  return undefined;
}

/** `<root>\WindowsApps\OpenAI.Codex_26.1212.5555.0_x64__2p2nqsd0c76g0\app\resources\codex.exe` → `OpenAI.Codex_2p2nqsd0c76g0`. */
export function packageFamily(native: string): string | undefined {
  for (const part of native.split(/[\\/]/)) {
    const match = part.match(/^([^_]+)_[^_]+_[^_]*_[^_]*_([a-z0-9]{13})$/i);
    if (match) return `${match[1]}_${match[2]}`;
  }
  return undefined;
}

/**
 * Environment for the native App Server. The Desktop strips its sandbox package hints when the
 * CLI path is overridden; restore what it sets for its own bundled CLI, and point anything the
 * App Server spawns (Computer Use, node_repl) at the native CLI so it never re-enters the launcher.
 */
export function nativeEnvironment(env: NodeJS.ProcessEnv, native: string, args: readonly string[]): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env, CODEX_CLI_PATH: native, CODEX_APP_RUNTIME_CLI_PATH: native };
  delete next.AGENT_BRIDGE_CODEX_CALLER;
  const family = packageFamily(native);
  if (family && !next.CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY) next.CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY = family;
  if (family && args.includes("features.windows_sandbox_service=true") && !next.CODEX_WINDOWS_REGISTERED_CORE) {
    next.CODEX_WINDOWS_REGISTERED_CORE = "1";
  }
  return next;
}

/**
 * The endpoint lives beside the Desktop's CODEX_HOME rather than in AppData: the launcher runs
 * inside the Desktop's MSIX package context, where new AppData files are virtualized per package
 * and a Bridge outside the package would never see them.
 */
export function endpointFile(codexHome: string): string {
  return join(codexHome, "agent-bridge", "desktop-endpoint.json");
}

export function desktopCodexHome(env: NodeJS.ProcessEnv): string | undefined {
  const home = env.CODEX_HOME?.trim();
  if (home) return home;
  const profile = env.USERPROFILE ?? env.HOME;
  return profile ? join(profile, ".codex") : undefined;
}

export function writeEndpoint(file: string, endpoint: DesktopEndpoint): void {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(endpoint), { mode: 0o600 });
  renameSync(temporary, file);
}

export function readEndpoint(file: string): DesktopEndpoint | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<DesktopEndpoint>;
    if (value.version !== 1 || typeof value.url !== "string" || typeof value.token !== "string" || typeof value.pid !== "number") return undefined;
    return value as DesktopEndpoint;
  } catch {
    return undefined;
  }
}

/** Remove the endpoint only while it still names this launcher; a newer Desktop host may own it. */
export function removeEndpoint(file: string, pid: number): void {
  if (readEndpoint(file)?.pid === pid) rmSync(file, { force: true });
}

export function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

interface ClientRequest { client: string; id: RpcId }

/**
 * Multiplexes Bridge clients into the Desktop's single App Server connection. The Desktop's
 * traffic passes through untouched; Bridge request ids are rewritten so their responses come back
 * to the Bridge. Notifications and server requests (approvals, questions) reach both sides, and
 * the first answer to a server request wins; the App Server then announces serverRequest/resolved.
 */
export class DesktopRouter {
  private readonly clients = new Map<string, (message: RpcMessage) => void>();
  private readonly bridgeRequests = new Map<string, ClientRequest>();
  private readonly serverRequests = new Set<string>();
  private readonly desktopInitializeIds = new Set<string>();
  private initializeResult?: unknown;
  private sequence = 0;

  constructor(
    private readonly toNative: (line: string) => void,
    private readonly toDesktop: (line: string) => void,
  ) {}

  get initialized(): boolean { return this.initializeResult !== undefined; }

  /** `line` is the message's original text, forwarded unchanged. */
  fromDesktop(message: RpcMessage, line = JSON.stringify(message)): void {
    if (isResponse(message)) {
      // A Bridge may already have answered; the App Server must see one answer per request.
      if (!this.serverRequests.delete(key(message.id!))) return;
    } else if (message.method === "initialize" && message.id !== undefined) {
      this.desktopInitializeIds.add(key(message.id));
    }
    this.toNative(line);
  }

  fromNative(message: RpcMessage, line = JSON.stringify(message)): void {
    if (isResponse(message)) {
      const routed = typeof message.id === "string" ? this.bridgeRequests.get(message.id) : undefined;
      if (routed) {
        this.bridgeRequests.delete(message.id as string);
        this.clients.get(routed.client)?.({ ...message, id: routed.id });
        return;
      }
      if (this.desktopInitializeIds.delete(key(message.id!)) && message.result !== undefined) this.initializeResult = message.result;
      this.toDesktop(line);
      return;
    }
    if (message.method && message.id !== undefined) this.serverRequests.add(key(message.id));
    else if (message.method === "serverRequest/resolved") this.serverRequests.delete(key(message.params?.requestId as RpcId));
    this.toDesktop(line);
    for (const send of this.clients.values()) send(message);
  }

  connect(client: string, send: (message: RpcMessage) => void): void { this.clients.set(client, send); }

  disconnect(client: string): void {
    this.clients.delete(client);
    for (const [id, request] of this.bridgeRequests) if (request.client === client) this.bridgeRequests.delete(id);
  }

  fromClient(client: string, message: RpcMessage): void {
    const send = this.clients.get(client);
    if (!send) return;
    if (isResponse(message)) {
      if (this.serverRequests.delete(key(message.id!))) this.toNative(JSON.stringify(message));
      return;
    }
    if (!message.method) return;
    if (message.id === undefined) return; // The Desktop already completed the connection handshake.
    if (message.method === "initialize") {
      if (this.initializeResult === undefined) send({ id: message.id, error: { code: -32002, message: "Codex Desktop has not initialized its App Server yet" } });
      else send({ id: message.id, result: this.initializeResult });
      return;
    }
    const id = `${BRIDGE_ID_PREFIX}${client}:${++this.sequence}`;
    this.bridgeRequests.set(id, { client, id: message.id });
    this.toNative(JSON.stringify({ ...message, id }));
  }

  /** The native connection ended: fail every Bridge request still waiting on it. */
  close(reason: string): void {
    for (const [id, request] of this.bridgeRequests) {
      this.bridgeRequests.delete(id);
      this.clients.get(request.client)?.({ id: request.id, error: { code: -32000, message: reason } });
    }
    this.serverRequests.clear();
  }
}

function isResponse(message: RpcMessage): boolean {
  return message.id !== undefined && !message.method;
}

function key(id: RpcId): string {
  return `${typeof id}:${String(id)}`;
}

/** Split a byte stream into JSON lines; the App Server's stdio transport is newline-delimited. */
export class LineSplitter {
  private buffer = "";
  constructor(private readonly onLine: (line: string) => void) {}
  push(chunk: Buffer | string): void {
    this.buffer += chunk.toString();
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      if (line.trim()) this.onLine(line);
    }
  }
  /** Bytes received after the last newline. */
  rest(): string { return this.buffer; }
}
