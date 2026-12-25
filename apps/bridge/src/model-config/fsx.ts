/** Atomic write, baseline backups, and JSON/TOML read helpers for model-config (§7.1). */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { backupPath } from "./paths.js";

export function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

async function chmodSafe(target: string, mode: number): Promise<void> {
  try { await fsp.chmod(target, mode); } catch { /* best effort; Windows may not support it */ }
}

/**
 * Write `data` atomically: same-directory temp file, preserve the original mode (0600 for new
 * files), fsync, then rename over the target, retrying the rename a few times for Windows
 * EPERM/EBUSY (AV/indexer holds). Throws if the rename never succeeds.
 */
export async function atomicWrite(target: string, data: Buffer | string, options: { mode?: number } = {}): Promise<void> {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  let mode = options.mode;
  if (mode === undefined) {
    try { mode = (await fsp.stat(target)).mode & 0o777; } catch { mode = 0o600; }
  }
  const temp = path.join(path.dirname(target), `.tmp-${path.basename(target)}-${randomUUID()}`);
  const handle = await fsp.open(temp, "wx", mode);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await chmodSafe(temp, mode);
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await fsp.rename(temp, target);
      lastError = undefined;
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EBUSY") { lastError = error; break; }
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 50 + attempt * 40));
    }
  }
  if (lastError) {
    await fsp.rm(temp, { force: true }).catch(() => undefined);
    throw lastError;
  }
  await chmodSafe(target, mode);
}

/** Current bytes, or null when the file does not exist. */
export async function readFileOrNull(target: string): Promise<Buffer | null> {
  try { return await fsp.readFile(target); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Create `<file>.agent-bridge.bak` once before the first managed change. Returns the backup path,
 * or null when the target did not exist (no backup for a file we created).
 */
export async function ensureBackup(target: string): Promise<string | null> {
  const original = await readFileOrNull(target);
  if (original === null) return null;
  const backup = backupPath(target);
  try {
    // O_EXCL: the first baseline wins; never overwrite an existing backup (§7.1 “只保留基线一份”).
    const handle = await fsp.open(backup, "wx", 0o600);
    try { await handle.writeFile(original); await handle.sync(); } finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return backup;
}

export async function readBackup(target: string): Promise<Buffer | null> {
  return readFileOrNull(backupPath(target));
}

/** Parse-then-report JSON reader; malformed content is an error, never silently replaced. */
export function parseJson(text: string): unknown | undefined {
  try { return JSON.parse(text); } catch { return undefined; }
}

export function serializeJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
