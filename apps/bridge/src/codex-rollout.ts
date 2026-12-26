import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";

/** Locate a persisted Codex rollout by its thread id under the sessions tree. */
export function findCodexRollout(threadId: string, sessionsDir = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions")): string | undefined {
  const suffix = `-${threadId}.jsonl`;
  let found: string | undefined;
  const visit = (dir: string): void => {
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(path);
      } else if (entry.isFile() && entry.name.endsWith(suffix)) {
        found = path;
      }
    }
  };
  visit(sessionsDir);
  return found;
}

/**
 * Codex refuses `thread/resume` when the requested model provider differs from
 * the provider saved in the rollout's session_meta. Until the old thread is
 * loaded by another client, rewrite that metadata so it can resume through the
 * model gateway instead of silently using its old upstream provider.
 */
export function migrateCodexRolloutProvider(threadId: string, provider: string, options: { sessionsDir?: string } = {}): {
  changed: boolean;
  file?: string;
  previous?: string;
} {
  const file = findCodexRollout(threadId, options.sessionsDir);
  if (!file) return { changed: false };
  const fd = openSync(file, "r");
  let firstLine = "";
  let offset = 0;
  let buffer = Buffer.alloc(64 * 1024);
  let newline = -1;
  try {
    while (newline < 0) {
      const read = readSync(fd, buffer, 0, buffer.length, offset);
      if (read <= 0) break;
      const chunk = buffer.subarray(0, read);
      const index = chunk.indexOf(0x0a);
      if (index >= 0) {
        firstLine += chunk.subarray(0, index).toString("utf8");
        offset += index + 1;
        newline = index;
        break;
      }
      firstLine += chunk.toString("utf8");
      offset += read;
      if (buffer.length < 4 * 1024 * 1024) buffer = Buffer.alloc(buffer.length * 2);
    }
  } finally {
    closeSync(fd);
  }
  if (newline < 0 && !firstLine) return { changed: false };
  let meta: { type?: string; payload?: Record<string, unknown> };
  try {
    meta = JSON.parse(firstLine);
  } catch {
    return { changed: false };
  }
  if (meta.type !== "session_meta" || !meta.payload) return { changed: false };
  const previous = typeof meta.payload.model_provider === "string" ? meta.payload.model_provider : undefined;
  if (previous === provider) return { changed: false, file, previous };
  meta.payload.model_provider = provider;
  const line = `${JSON.stringify(meta)}\n`;
  const temp = `${file}.agent-bridge-${process.pid}.tmp`;
  const source = openSync(file, "r");
  let target: number | undefined;
  try {
    target = openSync(temp, "w", statSync(file).mode & 0o777);
    writeSync(target, line);
    const chunk = Buffer.alloc(1024 * 1024);
    let position = offset;
    let remaining = fstatSync(source).size - offset;
    while (remaining > 0) {
      const read = readSync(source, chunk, 0, Math.min(chunk.length, remaining), position);
      if (read <= 0) break;
      let sent = 0;
      while (sent < read) sent += writeSync(target, chunk, sent, read - sent);
      position += read;
      remaining -= read;
    }
  } catch (error) {
    try { unlinkSync(temp); } catch { /* ignore */ }
    throw error;
  } finally {
    closeSync(source);
    if (target !== undefined) closeSync(target);
  }
  renameSync(temp, file);
  return { changed: true, file, previous };
}

/** Codex also records the provider in its state SQLite `threads` table and uses that on resume. */
export function migrateCodexThreadProvider(threadId: string, provider: string, options: { codexHome?: string } = {}): boolean {
  const home = options.codexHome || process.env.CODEX_HOME || join(homedir(), ".codex");
  let versions: string[];
  try {
    versions = readdirSync(home).filter((name) => /^state_\d+\.sqlite$/.test(name));
  } catch {
    return false;
  }
  const latest = versions.sort((a, b) => Number(b.match(/\d+/)?.[0]) - Number(a.match(/\d+/)?.[0]))[0];
  if (!latest) return false;
  const file = join(home, latest);
  if (!existsSync(file)) return false;
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const hasTable = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'threads'").get();
    if (!hasTable) return false;
    const row = db.prepare("SELECT model_provider FROM threads WHERE id = ?").get(threadId) as { model_provider?: string } | undefined;
    if (!row || row.model_provider === provider) return false;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("UPDATE threads SET model_provider = ? WHERE id = ?").run(provider, threadId);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return true;
  } finally {
    db.close();
  }
}
