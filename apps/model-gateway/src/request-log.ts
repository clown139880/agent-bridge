/**
 * Optional JSONL metadata log for the Control Plane to tail (docs/model-gateway-design.zh.md §5.7).
 * Enabled by MODEL_GATEWAY_REQUEST_LOG; unset = no file. One line per completed model request,
 * appended without ever blocking or failing the client response. No request/response bodies,
 * prompts, Authorization headers or upstream keys are ever part of a record.
 */
import { createWriteStream, type WriteStream } from "node:fs";

export interface ModelAttemptRecord {
  provider: string;
  model: string;
  status?: number;
  ms?: number;
  error?: string;
  skipped?: "protocol" | "cooldown";
  cooldownMs?: number;
  cooldownTriggerRequestId?: string;
  tokensApiRequestId?: string;
}

export interface ModelRequestLogRecord {
  requestId: string;
  /** Epoch milliseconds. */
  startedAt: number;
  finishedAt: number;
  endpoint: string;
  protocol: string;
  requestedModel: string;
  sessionId: string | null;
  nativeSessionId: string | null;
  attributionSource: string | null;
  servedProvider: string | null;
  servedModel: string | null;
  finalStatus: number | null;
  stream: boolean;
  clientAborted: boolean;
  totalMs: number;
  tries: ModelAttemptRecord[];
}

export interface RequestLogSink {
  write(record: ModelRequestLogRecord): void;
}

export interface RequestLogDeps {
  warn(obj: object, msg?: string): void;
}

export class RequestLog implements RequestLogSink {
  private readonly stream?: WriteStream;
  private failed = false;
  private closed = false;
  private closing?: Promise<void>;

  constructor(path: string | undefined, private readonly deps?: RequestLogDeps) {
    if (!path) return;
    try {
      this.stream = createWriteStream(path, { flags: "a", mode: 0o600 });
      this.stream.on("error", (error) => {
        // One warning is enough: a broken disk should not spam a line per request.
        if (this.failed) return;
        this.failed = true;
        this.deps?.warn({ error: error.message, path }, "model gateway request log write failed");
      });
    } catch (error) {
      this.failed = true;
      this.deps?.warn({ error: error instanceof Error ? error.message : String(error), path }, "unable to open model gateway request log");
    }
  }

  /** Fire-and-forget append: a dead or slow disk never affects the response path. */
  write(record: ModelRequestLogRecord): void {
    if (!this.stream || this.failed || this.closed) return;
    try {
      this.stream.write(`${JSON.stringify(record)}\n`);
    } catch (error) {
      this.failed = true;
      this.deps?.warn({ error: error instanceof Error ? error.message : String(error) }, "model gateway request log write failed");
    }
  }

  /** Flush pending lines and close the file (graceful shutdown / tests). */
  close(): Promise<void> {
    if (!this.stream || this.failed || this.closed) return this.closing ?? Promise.resolve();
    this.closed = true;
    this.closing = new Promise<void>((resolve) => {
      this.stream!.once("finish", () => resolve());
      this.stream!.once("error", () => resolve());
      this.stream!.end();
    });
    return this.closing;
  }
}
