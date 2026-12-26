import { waitForTurnSettlement } from "../turn-settlement.js";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";
import type {
  ApprovalChoice,
  AttachmentRef,
  ProgressPhase,
  SessionState,
  StructuredSessionEventType,
} from "@agent-bridge/protocol";
import type { AgentAdapter, AdapterEmit, ResumeTarget } from "../agent-adapter.js";
import { attachedImages, fetchAttachments, withAttachedFiles, type AttachmentFetcher, type FetchedAttachment } from "../attachments.js";
import { withSessionId, type MemoryBootstrapFetcher } from "../memory-bootstrap.js";
import { resolveProjectPath, summarizePrompt } from "../app-server.js";
import { deriveProjectIdentity } from "../path-utils.js";

const log = pino({ name: "pi-adapter" });
/** pi has no MCP client; this extension gives it the Control Plane's memory and bridge tools. */
const MCP_EXTENSION = fileURLToPath(new URL("../../pi-extension/agent-bridge-mcp.ts", import.meta.url));
/** Always loaded: adds X-Agent-Bridge-Session (from AGENT_BRIDGE_SESSION_ID) so the gateway attributes usage. */
const ATTRIBUTION_EXTENSION = fileURLToPath(new URL("../../pi-extension/agent-bridge-attribution.ts", import.meta.url));
const LOG_LIMIT = 2_000;
const INIT_TIMEOUT_MS = 60_000;
const PI_SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The first candidate that is a pi session uuid; the public `pi-<uuid>` id names no pi session. */
function piResumeId(...candidates: Array<string | undefined>): string | undefined {
  return candidates.find((id) => id !== undefined && PI_SESSION_UUID.test(id));
}

interface PiModelInfo {
  provider: string;
  id: string;
  name?: string;
  reasoning?: boolean;
}

interface PiSession {
  interrupting?: boolean;
  sessionId: string;        // stable bridge-assigned public id
  nativeSessionId?: string; // pi uuid (from get_state), used for resume
  sessionFile?: string;     // pi session .jsonl path, used for resume
  memoryScope?: string;     // memory scope named at creation; relaunches bootstrap from it again
  requestId?: string;
  model?: string;           // current model id (bare, without provider prefix)
  provider?: string;        // provider of the current model
  /** The model in use before an optimistic switch; restored when pi rejects set_model. */
  modelBeforeSwitch?: { model?: string; provider?: string };
  cwd: string;
  projectPath: string;
  projectIdentity?: string;
  title?: string;
  promptSummary?: string;
  createdAt: number;
  updatedAt: number;
  /** Set to `Date.now()` whenever the session has no active turn; cleared while a turn runs. Drives idle reaping. */
  settledAt?: number;
  discovered: boolean;
  proc: ChildProcessWithoutNullStreams;
  activeTurnId?: string;
  turnSeq: number;
  pendingTurnStart: boolean;
  lastTurnStatus?: "completed" | "failed" | "interrupted";
  logs: string[];
  /** Assistant messages finished in the active turn; names each one in its event id. */
  turnMessageSeq: number;
  /** Text of the active turn's latest assistant message: the turn's answer. */
  lastAssistantText?: string;
  /** What the model was last reported producing in the active turn. */
  phase?: ProgressPhase;
  /** Tool calls running in the active turn, by pi toolCallId; `key` names the call in event ids. */
  toolCalls: Map<string, { name: string; args: Record<string, unknown>; key: string }>;
  /** Calls started in the active turn, to tell apart a toolCallId a provider reuses ("call_0"). */
  toolCallCount: number;
  /** stopReason of the most recent assistant message, used to detect settled-failure. */
  lastAssistantStopReason?: string;
  /** errorMessage of the most recent assistant message (set when stopReason is "error"). */
  lastAssistantError?: string;
  resolveInit?: () => void;
  rejectInit?: (error: Error) => void;
  ended: boolean;
}

/**
 * Drives the Pi coding agent via `pi --mode rpc` (JSON-line RPC over stdio),
 * one subprocess per bridge session. Translates Pi's JSONL events into the
 * bridge's normalized `BridgeToControlMessage` stream so downstream consumers
 * (control-plane, DB, DSH, Matrix) are agent-agnostic. Pi always auto-approves
 * tool calls (no permission prompt), so this adapter never emits approval
 * requests and expose `approve`/`respondUserInput` as no-ops.
 */
export class PiAdapter implements AgentAdapter {
  private readonly sessions = new Map<string, PiSession>();
  /** How long an interrupted turn may take to settle before its process is killed. */
  private settleTimeoutMs = 10_000;
  private ready = false;
  /** Cached pi catalog (shared across sessions; one provider config per adapter). */
  private availableModels: PiModelInfo[] = [];
  /** When the catalogue was last read; pi's models.json can change while the bridge keeps running. */
  private modelsFetchedAt: number | undefined;
  /** How long a fetched catalogue is trusted before the next request re-reads it. */
  private static readonly MODEL_CATALOG_TTL_MS = 5 * 60_000;

  /** Force the next models() call to refetch: a model-config push just rewrote models.json (§7.4). */
  invalidateModelCatalog(): void {
    this.modelsFetchedAt = undefined;
  }

  constructor(
    private readonly options: {
      command: string;
      provider?: string;
      model?: string;
      /** Gateway-pushed runtime default (docs/model-gateway-design.zh.md §8.5): wins over `provider`/`model` for fresh sessions. */
      modelConfigDefault?: () => { provider: string; model: string } | undefined;
      sessionDir?: string;
      allowedRoots: string[];
      fetchAttachment?: AttachmentFetcher;
      memoryBootstrap?: MemoryBootstrapFetcher;
      /** Control Plane HTTP base for the MCP extension; with AGENT_TOKEN in the environment pi gets memory/bridge tools. */
      controlUrl?: string;
    },
    private readonly emit: AdapterEmit,
  ) {}

  async start(): Promise<void> {
    // Validate the pi binary is reachable so a misconfigured bridge fails fast
    // instead of registering and erroring on every session.
    this.ready = true;
  }

  stop(): void {
    this.ready = false;
    for (const session of this.sessions.values()) {
      session.ended = true;
      this.kill(session);
    }
    this.sessions.clear();
  }

  isReady(): boolean {
    return this.ready;
  }

  // ---- session lifecycle -------------------------------------------------

  async startSession(requestId: string, projectPath: string, prompt?: string, resume?: ResumeTarget, model?: string, attachments?: AttachmentRef[], _reasoningEffort?: string, memoryScope?: string): Promise<string> {
    const images = await this.materialize(attachments);
    if (!resume) {
      const publicSessionId = `pi-${randomUUID()}`;
      await this.launch({ publicSessionId, requestId, projectPath, prompt, model, images, memoryScope });
      return publicSessionId;
    }
    // Continue under the public id, resuming pi's own session uuid.
    const held = this.sessions.get(resume.sessionId);
    if (held?.activeTurnId) throw new Error(`pi session ${resume.sessionId} is busy`);
    const resumeNativeId = piResumeId(resume.nativeSessionId, held?.nativeSessionId);
    if (!resumeNativeId) {
      log.warn({ sessionId: resume.sessionId, nativeSessionId: resume.nativeSessionId },
        "No pi session uuid to resume; starting the session fresh");
    }
    // A held, idle process still owns the conversation; replace it rather than
    // leaving two processes writing one session file.
    if (held) {
      this.kill(held);
      this.sessions.delete(held.sessionId);
    }
    await this.launch({ publicSessionId: resume.sessionId, requestId, projectPath, prompt, resumeNativeId, model, images, memoryScope: memoryScope ?? held?.memoryScope });
    return resume.sessionId;
  }

  async resumeSession(sessionId: string, projectPath: string, nativeSessionId?: string, model?: string, _syncedAt?: number, memoryScope?: string): Promise<void> {
    if (this.sessions.has(sessionId)) return;
    await this.launch({ publicSessionId: sessionId, requestId: sessionId, projectPath, resumeNativeId: piResumeId(nativeSessionId), model, memoryScope });
  }

  private async launch(params: { publicSessionId: string; requestId: string; projectPath: string; prompt?: string; resumeNativeId?: string; model?: string; images?: FetchedAttachment[]; memoryScope?: string }): Promise<string> {
    const { publicSessionId: sessionId, requestId, projectPath, prompt, resumeNativeId, model, images, memoryScope } = params;
    const cwd = await resolveProjectPath(projectPath, this.options.allowedRoots);

    const args = ["--mode", "rpc"];
    // A caller-supplied `provider/id` model selects the provider from its prefix;
    // a bare model id (or no model) falls back to the adapter-configured provider.
    // This mirrors the applyModel() convention so the launch path honours the
    // same provider-qualified model ids as runtime model switching.
    // While the model gateway manages Pi, every launch (including a resume after a
    // Bridge restart) must use the managed provider; otherwise old sessions restore
    // a direct upstream provider from their session file and bypass the gateway.
    // Without a managed default, a resumed session without a requested model passes
    // neither flag: pi restores the model its session file last recorded.
    const gatewayDefault = this.options.modelConfigDefault?.();
    const effectiveModel = model ?? gatewayDefault?.model ?? (resumeNativeId ? undefined : this.options.model);
    const launchProvider = effectiveModel?.includes("/")
      ? effectiveModel.slice(0, effectiveModel.indexOf("/"))
      : effectiveModel ? (gatewayDefault?.provider ?? this.options.provider) : undefined;
    if (launchProvider) { args.push("--provider", launchProvider); }
    if (effectiveModel) {
      const launchModel = bareModelId(effectiveModel);
      if (launchModel) args.push("--model", launchModel);
    }
    if (this.options.sessionDir) { args.push("--session-dir", this.options.sessionDir); }
    // Without --session pi starts a new session: the resume id must reach pi itself.
    if (resumeNativeId) { args.push("--session", resumeNativeId); }
    // pi keeps no system prompt in its session file, so every launch appends core memory again.
    const memory = await this.options.memoryBootstrap?.(cwd, memoryScope);
    args.push("--append-system-prompt", withSessionId(memory, sessionId));
    // Session attribution is independent of MCP/tools: load it for every pi session.
    if (existsSync(ATTRIBUTION_EXTENSION)) args.push("--extension", ATTRIBUTION_EXTENSION);
    const mcp = Boolean(this.options.controlUrl && process.env.AGENT_TOKEN && existsSync(MCP_EXTENSION));
    if (mcp) args.push("--extension", MCP_EXTENSION);
    if (prompt) {
      const title = summarizePrompt(prompt, 60);
      if (title) args.push("--name", title);
    }

    // AGENT_BRIDGE_SESSION_ID lets a tool pi runs name its own Bridge session (deploy/hal/deploy.sh).
    const proc = spawn(this.options.command, args, { cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, AGENT_BRIDGE_SESSION_ID: sessionId,
      ...(mcp ? { AGENT_BRIDGE_CONTROL_URL: this.options.controlUrl } : {}) } });
    const session: PiSession = {
      sessionId,
      memoryScope,
      nativeSessionId: resumeNativeId,
      requestId,
      model: bareModelId(effectiveModel),
      provider: launchProvider,
      cwd,
      projectPath: cwd,
      projectIdentity: await deriveProjectIdentity(cwd),
      promptSummary: summarizePrompt(prompt),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      settledAt: Date.now(),
      discovered: false,
      proc,
      turnSeq: 0,
      pendingTurnStart: false,
      logs: [],
      turnMessageSeq: 0,
      toolCalls: new Map(),
      toolCallCount: 0,
      ended: false,
    };
    this.sessions.set(sessionId, session);

    let resolveInit!: () => void;
    let rejectInit!: (error: Error) => void;
    const initPromise = new Promise<void>((resolve, reject) => { resolveInit = resolve; rejectInit = reject; });
    session.resolveInit = resolveInit;
    session.rejectInit = rejectInit;
    const initTimer = setTimeout(() => {
      session.resolveInit = undefined;
      rejectInit(new Error(`Timed out waiting for pi session init: ${sessionId}`));
    }, INIT_TIMEOUT_MS);
    this.attachStreams(session);

    // Ask pi for its state so we capture the pi-controlled session id/file, which
    // lets us resume across a bridge restart. Do this immediately; it also proves
    // the RPC channel is live before the first turn.
    this.sendCommand(session, { type: "get_state" });
    try {
      await initPromise;
    } catch (error) {
      log.error({ sessionId, resumeNativeId, error: error instanceof Error ? error.message : String(error) },
        "pi session failed to initialize");
      this.kill(session);
      if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId);
      throw error;
    } finally {
      clearTimeout(initTimer);
      session.resolveInit = undefined;
      session.rejectInit = undefined;
    }

    if (prompt) {
      this.beginTurn(session, prompt, undefined, images);
      this.emitSessionEvent(session, "message.completed", `pi:${sessionId}:first:user`, { role: "user", text: summarizePrompt(prompt, 4000) ?? "" });
    }
    return sessionId;
  }

  private attachStreams(session: PiSession): void {
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    session.proc.stdout.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      // JSONL framing: split on \n only. Pi explicitly warns not to use Node
      // readline here because it also splits on U+2028/U+2029 inside JSON strings.
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line) this.handleLine(session, line);
        newline = buffer.indexOf("\n");
      }
    });
    session.proc.stdout.on("end", () => {
      buffer += decoder.end();
      if (buffer) this.handleLine(session, buffer);
      this.onProcEnd(session);
    });
    session.proc.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      if (text.trim()) this.appendLog(session, text.trim());
    });
    session.proc.on("error", (error) => {
      if (!session.ended) log.error({ error, sessionId: session.sessionId }, "pi process error");
      this.onProcEnd(session);
    });
    session.proc.on("close", () => this.onProcEnd(session));
  }

  private handleLine(session: PiSession, line: string): void {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch (error) {
      log.warn({ error, line: line.slice(0, 120), sessionId: session.sessionId }, "pi emitted a non-JSON line");
      return;
    }
    const type = event.type as string;
    session.updatedAt = Date.now();
    switch (type) {
      case "response":
        this.handleResponse(session, event);
        break;
      case "turn_start":
        this.ensureTurnStarted(session);
        break;
      case "message_update":
        this.handleMessageUpdate(session, event);
        break;
      case "message_end":
        this.handleMessageEnd(session, event);
        break;
      case "turn_end":
        // A pi "turn" is one model response and its tool calls; the Bridge turn
        // ends only when the agent settles.
        break;
      case "tool_execution_start":
        this.handleToolStart(session, event);
        break;
      case "agent_settled":
        this.handleSettled(session);
        break;
      case "agent_end":
        // A low-level run completed; may be followed by retry/compaction. Activity
        // is only truly settled on agent_settled, so do nothing here.
        break;
      case "tool_execution_end":
        this.handleToolEnd(session, event);
        break;
      case "extension_ui_request":
        // Pi extensions may dialogs; we have no operator surface, so surface via log.
        this.appendLog(session, `[pi-ui] ${String(event.method ?? "")} ${String(event.title ?? "")}`);
        break;
      default:
        break;
    }
  }

  private handleResponse(session: PiSession, event: Record<string, unknown>): void {
    const command = event.command as string | undefined;
    const success = event.success as boolean | undefined;
    if (command === "get_state" && success) {
      const data = (event.data as Record<string, unknown>) ?? {};
      const sessionId = data.sessionId as string | undefined;
      const sessionFile = data.sessionFile as string | undefined;
      const modelData = data.model as { id?: string; provider?: string } | undefined;
      if (sessionId) session.nativeSessionId = sessionId;
      if (sessionFile) session.sessionFile = sessionFile;
      if (modelData?.id) { session.model = modelData.id; session.provider = modelData.provider ?? session.provider; }
      this.emitDiscovered(session);
      if (session.pendingTurnStart && !session.activeTurnId) {
        session.pendingTurnStart = false;
        this.startTurnEvents(session);
      }
      session.resolveInit?.();
      session.resolveInit = undefined;
      return;
    }
    if (command === "set_model") {
      if (success) {
        const modelData = (event.data as { id?: string; provider?: string } | undefined);
        if (modelData?.id) { session.model = modelData.id; session.provider = modelData.provider ?? session.provider; }
        this.appendLog(session, `Model switched to ${session.provider ?? "?"}/${session.model ?? "?"}`);
      } else {
        if (session.modelBeforeSwitch) ({ model: session.model, provider: session.provider } = session.modelBeforeSwitch);
        this.appendLog(session, `pi set_model failed: ${event.error ?? ""}`);
      }
      session.modelBeforeSwitch = undefined;
      return;
    }
    if (command === "prompt" || command === "steer" || command === "follow_up") {
      if (!success) {
        this.appendLog(session, `pi ${command} failed: ${event.error ?? ""}`);
        if (session.activeTurnId) this.finishTurn(session, "failed", String(event.error ?? "pi command failed"));
      }
      if (session.pendingTurnStart && !session.activeTurnId) {
        session.pendingTurnStart = false;
        this.startTurnEvents(session);
      }
      return;
    }
  }

  private handleMessageEnd(session: PiSession, event: Record<string, unknown>): void {
    const message = (event.message as Record<string, unknown>) ?? {};
    const role = message.role as string | undefined;
    if (role !== "assistant") return;
    // Record the terminal assistant-message outcome so handleSettled can report
    // a genuinely failed turn (e.g. stopReason "error" with an errorMessage)
    // instead of always marking it completed. Must run before the empty-content
    // early return: an errored message often has no text output at all.
    session.lastAssistantStopReason = message.stopReason as string | undefined;
    session.lastAssistantError = message.errorMessage as string | undefined;
    const content = message.content;
    const text = extractText(content);
    if (!text) return;
    this.appendLog(session, text);
    session.lastAssistantText = text;
    this.emit({ type: "agent.output", sessionId: session.sessionId, timestamp: Date.now(), text });
    // One turn holds many assistant messages (one per model response); each is
    // its own row, named by the turn's unique id and its place in the turn.
    this.emitSessionEvent(session, "message.completed",
      `pi:${session.sessionId}:${session.activeTurnId ?? randomUUID()}:m${++session.turnMessageSeq}:assistant`, {
        role: "assistant",
        text: truncate(text),
      });
  }

  /** Report each switch between thinking and writing, like the Claude adapter's `progress`. */
  private handleMessageUpdate(session: PiSession, event: Record<string, unknown>): void {
    const kind = (event.assistantMessageEvent as { type?: string } | undefined)?.type;
    const phase: ProgressPhase | undefined = kind === "thinking_start" ? "thinking" : kind === "text_start" ? "writing" : undefined;
    if (!phase || phase === session.phase || !session.activeTurnId) return;
    session.phase = phase;
    this.emitSessionEvent(session, "progress", `pi:${session.sessionId}:${session.activeTurnId}:progress:${randomUUID()}`,
      { phase, summary: phase === "thinking" ? "Thinking" : "Writing a reply" });
  }

  private handleSettled(session: PiSession): void {
    if (session.activeTurnId) {
      const text = session.lastAssistantText ?? "";
      const error = session.lastAssistantError;
      const failed = session.lastAssistantStopReason === "error" || Boolean(error);
      if (failed) {
        // A settled turn whose final assistant message errored must be reported
        // as failed so the card turns red and carries the actual error text.
        this.finishTurn(session, "failed", truncate(error ?? text) || "pi reported an error");
      } else {
        this.finishTurn(session, "completed", text ? truncate(text) : undefined);
      }
    }
    session.lastAssistantStopReason = undefined;
    session.lastAssistantError = undefined;
  }

  private handleToolStart(session: PiSession, event: Record<string, unknown>): void {
    const callId = String(event.toolCallId ?? randomUUID());
    const name = (event.toolName as string | undefined) ?? "tool";
    const args = (event.args && typeof event.args === "object" ? event.args : {}) as Record<string, unknown>;
    const key = `${callId}:${++session.toolCallCount}`;
    session.toolCalls.set(callId, { name, args, key });
    session.phase = undefined;
    this.emitSessionEvent(session, "tool.started", `${this.toolEventPrefix(session, key)}:tool-started`,
      { name, summary: piToolSummary(name, args) }, session.activeTurnId, key);
  }

  /** The tool's result in the same shape the Claude adapter reports: a command, a file change, or a tool. */
  private handleToolEnd(session: PiSession, event: Record<string, unknown>): void {
    const callId = String(event.toolCallId ?? randomUUID());
    const started = session.toolCalls.get(callId);
    session.toolCalls.delete(callId);
    const name = started?.name ?? (event.toolName as string | undefined) ?? "tool";
    const args = started?.args ?? {};
    const result = (event.result as Record<string, unknown>) ?? {};
    const output = Array.isArray(result.content) ? extractContentText(result.content) : "";
    const status = event.isError ? "failed" : "completed";
    const key = started?.key ?? `${callId}:${++session.toolCallCount}`;
    const prefix = this.toolEventPrefix(session, key);
    const summary = piToolSummary(name, args);
    this.appendLog(session, `${summary}${output ? `\n${truncate(output, 160)}` : ""}`);
    if (name === "bash") {
      this.emitSessionEvent(session, "command.completed", `${prefix}:command`, {
        command: String(args.command ?? "command"), cwd: session.cwd, status, exitCode: null, output: truncate(output),
      }, session.activeTurnId, key);
    } else if (FILE_CHANGE_TOOLS.has(name)) {
      const path = String(args.path ?? args.file_path ?? "");
      this.emitSessionEvent(session, "file_change.completed", `${prefix}:file-change`, {
        changes: path ? [{ path }] : [], summary: path ? `Edited ${basename(path)}` : "File change applied", status,
      }, session.activeTurnId, key);
    } else {
      this.emitSessionEvent(session, "tool.completed", `${prefix}:tool`, {
        name, summary, status, ...(output ? { output: truncate(output, 2_000) } : {}),
      }, session.activeTurnId, key);
    }
  }

  /** Some providers number tool calls per response ("call_0"); the turn id and call count make the key unique. */
  private toolEventPrefix(session: PiSession, key: string): string {
    return `pi:${session.sessionId}:${session.activeTurnId ?? randomUUID()}:${key}`;
  }

  private ensureTurnStarted(session: PiSession): void {
    if (!session.activeTurnId) this.startTurnEvents(session);
  }

  private emitDiscovered(session: PiSession): void {
    if (session.discovered) return;
    session.discovered = true;
    this.emit({
      type: "session.discovered",
      requestId: session.requestId,
      sessionId: session.sessionId,
      nativeSessionId: session.nativeSessionId,
      agentType: "pi" as const,
      projectPath: session.projectPath,
      projectName: basename(session.projectPath),
      title: session.title ?? session.promptSummary,
      promptSummary: session.promptSummary,
      status: session.activeTurnId ? ("working" as const) : ("waiting" as const),
      createdAt: session.createdAt,
      projectIdentity: session.projectIdentity,
    });
  }

  private sendCommand(session: PiSession, command: Record<string, unknown>): void {
    if (session.ended || !session.proc.stdin.writable) return;
    session.proc.stdin.write(JSON.stringify(command) + "\n");
  }

  // ---- turn management ---------------------------------------------------

  private beginTurn(session: PiSession, text: string, model?: string, images?: FetchedAttachment[]): void {
    if (session.activeTurnId) {
      // Active turn: steer instead of starting a parallel prompt. Model cannot
      // change mid-turn, matching the control-plane model_not_applicable guard.
      this.sendCommand(session, { type: "steer", ...piPrompt(text, images) });
      return;
    }
    this.applyModel(session, model);
    if (!session.discovered) {
      // Session not yet announced (init may still be in flight). Queue so the
      // prompt still gets a turn id once get_state resolves.
      session.pendingTurnStart = true;
    }
    this.sendCommand(session, { type: "prompt", ...piPrompt(text, images) });
  }

  /**
   * Switch the pi subprocess to a different model before a new turn when the
   * caller supplies one. pi exposes set_model over RPC; the bridge only sends a
   * model on a fresh (idle) turn, so this is safe. Returns early when the model
   * is unchanged, unknown, or a turn is active. A bare id equal to the current
   * one is unchanged; a `provider/id` is unchanged only when both parts match.
   */
  private applyModel(session: PiSession, model?: string): void {
    if (!model) return;
    const wantId = bareModelId(model);
    if (!wantId) return;
    const named = model.includes("/") ? model.slice(0, model.indexOf("/")) : undefined;
    if (wantId === session.model && (!named || named === session.provider)) return;
    if (session.activeTurnId) return; // cannot switch mid-turn
    const provider = named ?? this.options.provider ?? this.availableModels.find((m) => m.id === wantId)?.provider;
    if (!provider) {
      this.appendLog(session, `Cannot switch model to ${wantId}: provider unknown`);
      return;
    }
    this.sendCommand(session, { type: "set_model", provider, modelId: wantId });
    // Optimistic; confirmed by the set_model response, or put back when pi rejects it.
    session.modelBeforeSwitch = { model: session.model, provider: session.provider };
    session.model = wantId;
    session.provider = provider;
    this.appendLog(session, `Switching model to ${provider}/${wantId}`);
  }

  private startTurnEvents(session: PiSession): string {
    const turnId = `${session.sessionId}:t${++session.turnSeq}:${randomUUID()}`;
    session.activeTurnId = turnId;
    session.settledAt = undefined;
    session.pendingTurnStart = false;
    session.turnMessageSeq = 0;
    session.lastAssistantText = undefined;
    session.phase = undefined;
    session.toolCalls.clear();
    session.toolCallCount = 0;
    this.appendLog(session, "Turn started");
    this.emit({ type: "agent.started", sessionId: session.sessionId, timestamp: Date.now(), summary: "New turn started" });
    this.emitSessionEvent(session, "turn.started", `pi:${session.sessionId}:${turnId}:started`, { status: "in_progress" }, turnId);
    return turnId;
  }

  private finishTurn(session: PiSession, status: "completed" | "failed" | "interrupted", summary?: string): void {
    const turnId = session.activeTurnId;
    if (session.interrupting) status = "interrupted";
    session.interrupting = false;
    session.activeTurnId = undefined;
    session.settledAt = Date.now();
    session.lastTurnStatus = status;
    if (!turnId) return;
    const eventId = `pi:${session.sessionId}:${turnId}:terminal`;
    if (status === "failed") {
      this.emit({ type: "agent.failed", sessionId: session.sessionId, timestamp: Date.now(), summary });
      this.emitSessionEvent(session, "turn.failed", `${eventId}:structured`, { status, summary }, turnId);
    } else if (status === "interrupted") {
      this.emit({ type: "agent.stopped", sessionId: session.sessionId, timestamp: Date.now() });
      this.emitSessionEvent(session, "turn.interrupted", `${eventId}:structured`, { status }, turnId);
    } else {
      this.emit({ type: "agent.completed", sessionId: session.sessionId, timestamp: Date.now(), summary });
      this.emitSessionEvent(session, "turn.completed", `${eventId}:structured`, { status, summary }, turnId);
    }
  }

  private onProcEnd(session: PiSession): void {
    // pi exited before answering get_state (e.g. "No session found"): fail the launch
    // now with what it printed instead of waiting out the init timeout.
    if (session.resolveInit) {
      session.resolveInit = undefined;
      const output = session.logs.slice(-5).join("\n").trim();
      session.rejectInit?.(new Error(`pi exited before the session initialized${output ? `: ${output}` : ""}`));
    }
    if (session.ended) return;
    session.ended = true;
    if (session.activeTurnId) {
      const text = session.lastAssistantText;
      this.finishTurn(session, "failed", text ? truncate(text) : "pi process exited before the turn settled");
    }
    // The process is gone, even when idle (killed outside the Bridge). Forget the
    // session so the next turn revives it instead of writing into a dead stdin.
    if (this.sessions.get(session.sessionId) === session) this.sessions.delete(session.sessionId);
  }

  private kill(session: PiSession): void {
    session.ended = true;
    try {
      session.proc.stdin.end();
    } catch {
      /* already closed */
    }
    try {
      session.proc.kill("SIGTERM");
    } catch {
      /* already dead */
    }
  }

  // ---- AgentAdapter surface ----------------------------------------------

  async input(sessionId: string, text: string, model?: string, attachments?: AttachmentRef[]): Promise<void> {
    const session = this.require(sessionId);
    await this.refreshFor(model);
    this.beginTurn(session, text, model, await this.materialize(attachments));
  }

  async createSessionAction(actionId: string, projectPath: string, input?: string, model?: string, reasoningEffort?: string, attachments?: AttachmentRef[], memoryScope?: string): Promise<{ sessionId: string; turnId?: string }> {
    const sessionId = await this.startSession(actionId, projectPath, input, undefined, model, attachments, reasoningEffort, memoryScope);
    return { sessionId, turnId: this.sessions.get(sessionId)?.activeTurnId };
  }

  async submitTurnAction(
    actionId: string,
    sessionId: string,
    text: string,
    delivery: "auto" | "steer" | "start_turn",
    expectedTurnId?: string,
    model?: string,
    _reasoningEffort?: string,
    attachments?: AttachmentRef[],
  ): Promise<{ sessionId: string; turnId?: string; resolvedAction: "steer" | "start_turn" }> {
    const images = await this.materialize(attachments);
    const session = this.require(sessionId);
    const activeTurnId = session.activeTurnId;
    if (expectedTurnId && expectedTurnId !== activeTurnId) throw domainError("turn_changed", "active turn changed");
    if (delivery === "steer" && !activeTurnId) throw domainError("no_active_turn", "session has no active turn");
    if (delivery === "start_turn" && activeTurnId) throw domainError("turn_already_active", "session already has an active turn");
    // Switch the model before marking the turn active (start_turn); applyModel
    // refuses to change the model once a turn is active.
    if (model) {
      await this.refreshFor(model);
      this.applyModel(session, model);
    }
    if (!activeTurnId) this.startTurnEvents(session);
    const resolvedAction = activeTurnId ? "steer" : "start_turn";
    this.sendCommand(session, { type: activeTurnId ? "steer" : "prompt", ...piPrompt(text, images) });
    this.emitSessionEvent(session, "message.completed", `pi:${sessionId}:action:${actionId}:user`, { role: "user", text: truncate(text) });
    return { sessionId, turnId: session.activeTurnId, resolvedAction };
  }

  async interruptAction(sessionId: string, expectedTurnId?: string): Promise<{ sessionId: string; turnId: string }> {
    const session = this.require(sessionId);
    const activeTurnId = session.activeTurnId;
    if (!activeTurnId) throw domainError("no_active_turn", "session has no active turn");
    if (expectedTurnId && expectedTurnId !== activeTurnId) throw domainError("turn_changed", "active turn changed");
    session.interrupting = true;
    this.sendCommand(session, { type: "abort" });
    try { await waitForTurnSettlement(() => session.activeTurnId, activeTurnId, this.settleTimeoutMs); }
    catch {
      // pi ignored the abort: end the process; the next turn resumes from its session file.
      log.warn({ sessionId, turnId: activeTurnId }, "pi did not settle an aborted turn; killing its process");
      this.kill(session);
      this.finishTurn(session, "interrupted");
      if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId);
    }
    return { sessionId, turnId: activeTurnId };
  }

  async stopSession(sessionId: string): Promise<void> {
    const session = this.require(sessionId);
    if (!session.activeTurnId) throw new Error(`Session ${sessionId} has no active turn`);
    await this.interruptAction(sessionId, session.activeTurnId);
  }

  async deleteSessionAction(sessionId: string): Promise<{ sessionId: string }> {
    const session = this.sessions.get(sessionId);
    if (session) {
      this.kill(session);
      this.sessions.delete(sessionId);
    }
    return { sessionId };
  }

  /** Images go inline, other files by path for pi's read tool; a partial batch must never run. */
  private materialize(attachments?: AttachmentRef[]): Promise<FetchedAttachment[]> {
    return fetchAttachments(attachments, this.options.fetchAttachment);
  }

  async approve(_sessionId: string, _approvalId: string, _choice: ApprovalChoice): Promise<void> {
    // Pi auto-approves tool calls; approvals are never emitted.
  }

  async respondUserInput(_sessionId: string, _publicId: string, _answers: Record<string, { answers: string[] }>): Promise<void> {
    // Pi's base RPC protocol has no pending user-input surface.
  }

  async models(): Promise<import('@agent-bridge/protocol').CodexModelInfo[]> {
    await this.refreshModels();
    return this.availableModels.map((m) => ({
      id: `${m.provider}/${m.id}`,
      model: m.id,
      displayName: m.name ?? m.id,
      isDefault: m.id === bareModelId(this.options.model),
      defaultReasoningEffort: m.reasoning ? "medium" : undefined,
      supportedReasoningEfforts: m.reasoning
        ? [{ reasoningEffort: "off", description: "No extended thinking" }, { reasoningEffort: "low" }, { reasoningEffort: "medium" }, { reasoningEffort: "high" }]
        : undefined,
    }));
  }

  /**
   * Re-read pi's catalogue when it is older than the TTL (models.json is edited by hand between runs).
   * An empty answer keeps the previous catalogue so a broken pi cannot blank the model list.
   */
  private async refreshModels(force = false): Promise<void> {
    const age = this.modelsFetchedAt === undefined ? Infinity : Date.now() - this.modelsFetchedAt;
    if (!force && age < PiAdapter.MODEL_CATALOG_TTL_MS) return;
    const next = await this.queryAvailableModels();
    if (next.length) this.availableModels = next;
    this.modelsFetchedAt = Date.now();
  }

  /** A model the agent has not been asked for before may have just been added to models.json: re-read before refusing it. */
  private async refreshFor(model?: string): Promise<void> {
    const wantId = bareModelId(model);
    if (!wantId || this.availableModels.some((m) => m.id === wantId)) return;
    await this.refreshModels(true);
  }

  /**
   * Query pi's available model catalog via a short-lived RPC subprocess. The
   * catalog is provider-config-scoped, so it is cached per adapter and shared
   * across sessions (a throwaway process avoids needing a live session).
   */
  private queryAvailableModels(): Promise<PiModelInfo[]> {
    return new Promise((resolve) => {
      const args = ["--mode", "rpc"];
      if (this.options.provider) { args.push("--provider", this.options.provider); }
      if (this.options.model) { args.push("--model", this.options.model); }
      if (this.options.sessionDir) { args.push("--session-dir", this.options.sessionDir); }
      const decoder = new StringDecoder("utf8");
      let buffer = "";
      let settled = false;
      let proc: ChildProcessWithoutNullStreams;
      const finish = (models: PiModelInfo[]) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { proc.stdin.end(); } catch { /* already closed */ }
        try { proc.kill("SIGTERM"); } catch { /* already dead */ }
        resolve(models);
      };
      const timer = setTimeout(() => finish([]), 15_000);
      try {
        proc = spawn(this.options.command, args, { cwd: process.cwd(), stdio: ["pipe", "pipe", "pipe"], env: process.env });
      } catch {
        clearTimeout(timer);
        resolve([]);
        return;
      }
      proc.stdout.on("data", (chunk: Buffer) => {
        buffer += decoder.write(chunk);
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          let line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.endsWith("\r")) line = line.slice(0, -1);
          if (line) {
            try {
              const event = JSON.parse(line) as { type?: string; command?: string; success?: boolean; data?: { models?: Array<{ provider?: string; id?: string; name?: string; reasoning?: boolean }> } };
              if (event.type === "response" && event.command === "get_available_models" && event.success) {
                finish((event.data?.models ?? []).map((m) => ({
                  provider: m.provider ?? "",
                  id: m.id ?? "",
                  name: m.name,
                  reasoning: m.reasoning,
                })).filter((m) => m.id));
              }
            } catch { /* ignore malformed lines */ }
          }
          newline = buffer.indexOf("\n");
        }
      });
      proc.stderr.on("data", () => { /* ignored */ });
      proc.on("error", () => finish([]));
      proc.on("close", () => finish([]));
      proc.stdin.write(JSON.stringify({ type: "get_available_models" }) + "\n");
    });
  }

  async reconcileActivity(): Promise<void> {
    /* no long-lived server to reconcile; activity is tracked live from the stream. */
  }

  /**
   * Kill the subprocess of any session that has been idle (no active turn) for
   * at least `idleMs`, and drop it from the live map so it stops consuming RSS.
   * The pi session file survives, so a later turn revives it via resumeSession.
   * A non-positive `idleMs` disables reaping (keeps every process resident).
   */
  holdsSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  reapIdleSessions(idleMs: number): string[] {
    if (idleMs <= 0) return [];
    const now = Date.now();
    const reaped: string[] = [];
    for (const [id, session] of this.sessions) {
      if (session.ended || session.activeTurnId) continue;
      if (session.settledAt === undefined || now - session.settledAt < idleMs) continue;
      const idleFor = now - session.settledAt;
      this.kill(session);
      this.sessions.delete(id);
      reaped.push(id);
      log.info({ sessionId: id, idleMs: idleFor }, "reaped idle pi session; subprocess closed");
    }
    return reaped;
  }

  stateSnapshot(): { sessions: SessionState[]; approvals: Array<Record<string, unknown>>; userInputs: Array<Record<string, unknown>> } {
    const sessions: SessionState[] = [...this.sessions.values()]
      .filter((s) => s.discovered)
      .map((s) => ({
        sessionId: s.sessionId,
        nativeSessionId: s.nativeSessionId,
        agentType: "pi" as const,
        projectPath: s.projectPath,
        projectName: basename(s.projectPath),
        title: s.title ?? s.promptSummary,
        promptSummary: s.promptSummary,
        activityStatus: s.activeTurnId ? ("active" as const) : ("idle" as const),
        activeTurnId: s.activeTurnId,
        lastTurnStatus: s.lastTurnStatus,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        source: "pi-rpc" as const,
        historyCompleteness: "terminal-only" as const,
        projectIdentity: s.projectIdentity,
      }));
    return { sessions, approvals: [], userInputs: [] };
  }

  logs(sessionId: string, count: number): string {
    return this.sessions.get(sessionId)?.logs.slice(-count).join("\n") || "No structured events captured yet.";
  }

  hasActiveSessions(): boolean {
    for (const s of this.sessions.values()) {
      if (s.activeTurnId) return true;
    }
    return false;
  }

  sessionActivity(): { activeSessionIds: string[]; waitingSessionIds: string[]; blockedSessionIds: string[] } {
    const activeSessionIds: string[] = [];
    for (const s of this.sessions.values()) {
      if (s.activeTurnId) activeSessionIds.push(s.sessionId);
    }
    return { activeSessionIds, waitingSessionIds: [], blockedSessionIds: [] };
  }

  // ---- helpers -----------------------------------------------------------

  private require(sessionId: string): PiSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Unknown pi session: ${sessionId}`);
    return session;
  }

  private appendLog(session: PiSession, text: string): void {
    session.logs.push(...text.split("\n"));
    if (session.logs.length > LOG_LIMIT) session.logs.splice(0, session.logs.length - LOG_LIMIT);
  }

  private emitSessionEvent(session: PiSession, eventType: StructuredSessionEventType, eventId: string, payload: Record<string, unknown>, turnId = session.activeTurnId, itemId?: string): void {
    this.emit({ type: "session.event", eventType, sessionId: session.sessionId, eventId, timestamp: Date.now(), turnId, ...(itemId ? { itemId } : {}), payload });
  }
}

// ---- module helpers ------------------------------------------------------

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block): string => {
        if (block && typeof block === "object") {
          const b = block as { type?: string; text?: string };
          if (b.type === "text" && b.text) return b.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("");
  }
  return "";
}

function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((block): block is { type: string; text?: string } => Boolean(block) && typeof block === "object" && (block as { type?: string }).type === "text")
      .map((block) => (block as { text?: string }).text ?? "")
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/** pi's built-in tools that write files. */
const FILE_CHANGE_TOOLS = new Set(["edit", "write"]);

/** One line naming what a pi tool call touches. */
function piToolSummary(name: string, args: Record<string, unknown>): string {
  if (name === "bash") return `$ ${String(args.command ?? "")}`;
  const target = args.path ?? args.file_path ?? args.pattern ?? args.query;
  return typeof target === "string" && target ? `${name} ${target}` : name;
}

/** pi's RPC prompt: the text with the paths of attached files, and ImageContent blocks in `images`. */
function piPrompt(text: string, attachments?: FetchedAttachment[]): { message: string; images?: Array<{ type: "image"; data: string; mimeType: string }> } {
  const images = attachedImages(attachments);
  return { message: withAttachedFiles(text, attachments),
    ...(images.length ? { images: images.map((image) => ({ type: "image" as const, data: image.base64, mimeType: image.mediaType })) } : {}) };
}

function truncate(text: string, limit = 4_000): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

function domainError(code: string, message: string): Error & { code: string; retryable: boolean } {
  return Object.assign(new Error(message), { code, retryable: false });
}

/** Strip a `provider/id` prefix, leaving the bare pi model id used by set_model. */
function bareModelId(model?: string): string | undefined {
  if (!model) return undefined;
  const slash = model.indexOf("/");
  return slash === -1 ? model : model.slice(slash + 1);
}
