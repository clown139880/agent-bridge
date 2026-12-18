import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { appendFileSync, mkdirSync, statSync, truncateSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { dirname, join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import {
  DesktopRouter, LineSplitter, desktopCodexHome, endpointFile, findNativeCodex, isDesktopInitialize,
  isStdioAppServer, nativeEnvironment, removeEndpoint, writeEndpoint, type RpcMessage,
} from "./codex-desktop-host.js";
import { stopManagedAppServer } from "./managed-app-server.js";

/**
 * Entry point the Codex Desktop runs through `CODEX_CLI_PATH` (via the native trampoline in
 * deploy/windows-native). Anything but the Desktop's own stdio App Server is handed to the bundled
 * CLI unchanged. Never write anything but App Server traffic to stdout.
 */

const args = process.argv.slice(2);
const codexHome = desktopCodexHome(process.env);
const endpoint = process.env.AGENT_BRIDGE_CODEX_ENDPOINT?.trim() || (codexHome ? endpointFile(codexHome) : undefined);
const logFile = endpoint ? join(dirname(endpoint), "launcher.log") : undefined;

function log(message: string): void {
  if (!logFile) return;
  try {
    mkdirSync(dirname(logFile), { recursive: true });
    try { if (statSync(logFile).size > 1_000_000) truncateSync(logFile, 0); } catch { /* first line */ }
    appendFileSync(logFile, `${new Date().toISOString()} [${process.pid}] ${message}\n`);
  } catch { /* logging must never break the Desktop */ }
}

const self = process.env.AGENT_BRIDGE_CODEX_LAUNCHER?.trim() || process.argv[1]!;
const native = findNativeCodex(process.env, self);
if (!native) {
  log(`no bundled Codex CLI found for: ${args.join(" ")}`);
  process.stderr.write("Agent Bridge Codex launcher: unable to locate the Codex Desktop CLI\n");
  process.exit(127);
}
const env = nativeEnvironment(process.env, native, args);

function exitWith(child: ChildProcess): void {
  child.on("error", error => { log(`native CLI failed: ${error.message}`); process.exit(127); });
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

/** Read stdin until the first complete line, without consuming anything after it. */
function firstLine(timeoutMs: number): Promise<{ line?: string; buffered: Buffer }> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    const finish = (line?: string) => {
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.pause();
      resolve({ line, buffered: Buffer.concat(chunks) });
    };
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      const text = Buffer.concat(chunks).toString();
      const index = text.indexOf("\n");
      if (index >= 0) finish(text.slice(0, index).replace(/\r$/, ""));
    };
    const onEnd = () => finish();
    const timer = setTimeout(() => finish(), timeoutMs);
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
  });
}

function passthrough(buffered?: Buffer): void {
  if (!buffered) {
    exitWith(spawn(native!, args, { env, stdio: "inherit", windowsHide: true }));
    return;
  }
  const child = spawn(native!, args, { env, stdio: ["pipe", "inherit", "inherit"], windowsHide: true });
  exitWith(child);
  child.stdin!.on("error", () => undefined);
  if (buffered.length) child.stdin!.write(buffered);
  process.stdin.pipe(child.stdin!);
  process.stdin.resume();
}

function authorized(request: IncomingMessage, token: string): boolean {
  const header = request.headers.authorization ?? "";
  const presented = Buffer.from(header.startsWith("Bearer ") ? header.slice(7) : "");
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

async function host(buffered: Buffer): Promise<void> {
  const child = spawn(native!, args, { env, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  const token = randomBytes(32).toString("hex");
  let published = false;
  let stopping = false;
  const router = new DesktopRouter(
    line => { if (child.stdin!.writable) child.stdin!.write(`${line}\n`); },
    line => { process.stdout.write(`${line}\n`); },
  );
  const http = createServer((request, response) => {
    response.writeHead(request.url === "/readyz" && router.initialized ? 200 : 404).end();
  });
  const server = new WebSocketServer({
    server: http,
    maxPayload: 64 * 1024 * 1024,
    verifyClient: ({ req }, done) => done(authorized(req, token), 401),
  });
  let clients = 0;
  server.on("connection", (socket: WebSocket) => {
    const client = String(++clients);
    router.connect(client, message => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message)); });
    log(`Bridge client ${client} connected`);
    socket.on("message", data => {
      try { router.fromClient(client, JSON.parse(data.toString()) as RpcMessage); }
      catch { log(`Bridge client ${client} sent invalid JSON`); }
    });
    socket.on("close", () => { router.disconnect(client); log(`Bridge client ${client} disconnected`); });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", resolve);
  });
  const address = http.address();
  const url = address && typeof address !== "string" ? `ws://127.0.0.1:${address.port}` : undefined;

  const publish = () => {
    if (published || !url || !endpoint || !router.initialized) return;
    published = true;
    try {
      writeEndpoint(endpoint, { version: 1, url, token, pid: process.pid, nativePid: child.pid, codexHome, startedAt: Date.now() });
      log(`hosting Desktop App Server ${native} (pid ${child.pid}) at ${url}`);
    } catch (error) {
      log(`unable to publish endpoint: ${(error as Error).message}`);
    }
  };
  const shutdown = async (code: number) => {
    if (stopping) return;
    stopping = true;
    router.close("Codex Desktop App Server exited");
    if (endpoint) removeEndpoint(endpoint, process.pid);
    for (const socket of server.clients) socket.terminate();
    http.close();
    if (child.exitCode === null && child.signalCode === null) await stopManagedAppServer(child).catch(() => undefined);
    process.exit(code);
  };

  const fromNative = new LineSplitter(line => {
    let message: RpcMessage;
    try { message = JSON.parse(line) as RpcMessage; } catch { process.stdout.write(`${line}\n`); return; }
    router.fromNative(message, line);
    publish();
  });
  const fromDesktop = new LineSplitter(line => {
    let message: RpcMessage;
    try { message = JSON.parse(line) as RpcMessage; } catch { child.stdin!.write(`${line}\n`); return; }
    router.fromDesktop(message, line);
  });
  child.stdout!.on("data", chunk => fromNative.push(chunk));
  child.stdin!.on("error", () => undefined);
  child.on("error", error => { log(`native App Server failed: ${error.message}`); void shutdown(127); });
  child.on("exit", (code, signal) => { log(`native App Server exited: ${code ?? signal}`); void shutdown(code ?? 1); });
  process.stdout.on("error", () => void shutdown(0));
  // The Desktop closes stdin to stop its App Server; let the native process finish the same way.
  process.stdin.on("data", chunk => fromDesktop.push(chunk));
  process.stdin.on("end", () => {
    child.stdin!.end();
    setTimeout(() => void shutdown(0), 5_000).unref();
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) process.on(signal, () => void shutdown(0));
  fromDesktop.push(buffered);
  process.stdin.resume();
}

if (!isStdioAppServer(args)) {
  passthrough();
} else {
  const { line, buffered } = await firstLine(30_000);
  if (line && isDesktopInitialize(line)) {
    log(`Desktop App Server requested: ${args.join(" ").slice(0, 300)}`);
    await host(buffered);
  } else {
    passthrough(buffered);
  }
}
