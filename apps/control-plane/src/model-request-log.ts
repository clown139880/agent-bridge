/**
 * Incremental tail of the model gateway's JSONL request log
 * (docs/model-gateway-design.zh.md §5.7). The file is optional; the cursor lives in the
 * existing control-plane SQLite database so a restart resumes where it stopped. Rotation
 * (new inode) and truncation (size < offset) restart from byte 0. Parsing is bounded per
 * tick and never blocks the event loop for long.
 */
import { open, stat } from "node:fs/promises";
import type { ModelRequestLogInput, ModelRequestStore } from "@agent-bridge/database";

export interface ModelRequestLogTailerOptions {
  path: string;
  store: ModelRequestStore;
  log: { warn(obj: object, msg?: string): void };
  pollMs?: number;
  /** Bytes read per chunk; a poll reads at most `maxChunksPerPoll` chunks. */
  maxChunkBytes?: number;
  maxChunksPerPoll?: number;
  /** A single JSONL line larger than this is skipped with a warning instead of retried forever. */
  maxLineBytes?: number;
}

const DEFAULT_POLL_MS = 2_000;
const DEFAULT_MAX_CHUNK_BYTES = 256 * 1024;
const DEFAULT_MAX_CHUNKS_PER_POLL = 16;
const DEFAULT_MAX_LINE_BYTES = 1024 * 1024;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export class ModelRequestLogTailer {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private stopped = true;
  private lastError: string | undefined;
  private readonly pollMs: number;
  private readonly maxChunkBytes: number;
  private readonly maxChunksPerPoll: number;
  private readonly maxLineBytes: number;

  constructor(private readonly options: ModelRequestLogTailerOptions) {
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.maxChunkBytes = options.maxChunkBytes ?? DEFAULT_MAX_CHUNK_BYTES;
    this.maxChunksPerPoll = options.maxChunksPerPoll ?? DEFAULT_MAX_CHUNKS_PER_POLL;
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.timer = setInterval(() => void this.poll(), this.pollMs);
    this.timer.unref();
    void this.poll();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Read whatever complete lines are available now (bounded per call). Also retries mapping
   * previously unattributed native session ids, which become resolvable once a Bridge creates
   * the session. Resolves to the number of lines ingested.
   */
  async poll(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let ingested = 0;
    try {
      ingested = await this.readNewLines();
      this.lastError = undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== this.lastError) {
        this.lastError = message;
        this.options.log.warn({ path: this.options.path, error: message }, "model request log tail failed");
      }
    } finally {
      this.running = false;
    }
    try { this.options.store.resolveNativeSessions(); }
    catch (error) { this.options.log.warn({ error: error instanceof Error ? error.message : String(error) }, "native session id mapping failed"); }
    return ingested;
  }

  private async readNewLines(): Promise<number> {
    const path = this.options.path;
    let stats;
    try {
      stats = await stat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
    const inode = String(stats.ino ?? "");
    const size = stats.size;
    const cursor = this.options.store.getLogCursor(path);
    // Same file and still within its size: resume. A new inode (rotation) or a shrunken file
    // (truncation) starts over at byte 0.
    let offset = cursor && cursor.inode === inode && cursor.offset <= size ? cursor.offset : 0;
    let ingested = 0;
    let carry = Buffer.alloc(0);
    let processedOffset = offset;
    for (let chunk = 0; chunk < this.maxChunksPerPoll && offset < size; chunk++) {
      const length = Math.min(this.maxChunkBytes, size - offset);
      if (length <= 0) break;
      const buffer = Buffer.allocUnsafe(length);
      let bytesRead = 0;
      const handle = await open(path, "r");
      try {
        bytesRead = (await handle.read(buffer, 0, length, offset)).bytesRead;
      } finally {
        await handle.close();
      }
      if (bytesRead <= 0) break;
      offset += bytesRead;
      const data = carry.length ? Buffer.concat([carry, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead);
      let start = 0;
      for (;;) {
        const newline = data.indexOf(0x0a, start);
        if (newline < 0) break;
        const line = data.subarray(start, newline).toString("utf8").replace(/\r$/, "");
        start = newline + 1;
        if (!line.trim()) continue;
        if (this.ingestLine(line, ingested)) ingested++;
      }
      const remaining = data.subarray(start);
      if (remaining.length > this.maxLineBytes) {
        this.options.log.warn({ path, bytes: remaining.length }, "model request log line too long; skipping");
        carry = Buffer.alloc(0);
        processedOffset = offset;
      } else {
        carry = remaining.length ? Buffer.from(remaining) : Buffer.alloc(0);
        processedOffset = offset - carry.length;
      }
      this.options.store.setLogCursor(path, inode, processedOffset);
    }
    return ingested;
  }

  private ingestLine(line: string, lineIndex: number): boolean {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.options.log.warn({ path: this.options.path, line: lineIndex + 1 }, "model request log: skipping malformed JSON line");
      return false;
    }
    if (!isPlainObject(parsed) || typeof parsed.requestId !== "string" || !parsed.requestId.trim()) {
      this.options.log.warn({ path: this.options.path, line: lineIndex + 1 }, "model request log: skipping line without requestId");
      return false;
    }
    try {
      this.options.store.upsertRequest(parsed as unknown as ModelRequestLogInput);
    } catch (error) {
      this.options.log.warn({ error: error instanceof Error ? error.message : String(error), requestId: parsed.requestId }, "model request log: unable to store row");
      return false;
    }
    return true;
  }
}
