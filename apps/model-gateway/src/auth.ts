/**
 * Client authentication for the gateway (design §5.2): a single local key supplied either
 * directly or through a 0600 file re-read per request (cheap, rotation-friendly), compared
 * in constant time. Accepts `Authorization: Bearer <key>` or `x-api-key: <key>`.
 */
import { timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import type { IncomingMessage } from "node:http";

export function compareSecrets(given: string, expected: string): boolean {
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Present a client key from the request headers, or undefined when absent. */
export function requestKey(request: IncomingMessage): string | undefined {
  const authorization = request.headers.authorization;
  if (typeof authorization === "string" && /^Bearer\s+/i.test(authorization)) return authorization.replace(/^Bearer\s+/i, "");
  const apiKey = request.headers["x-api-key"];
  if (typeof apiKey === "string" && apiKey) return apiKey;
  return undefined;
}

export interface ClientKeySource {
  /** Current expected key; throws when the key file is missing or unreadable. */
  current(): string;
}

export function literalKey(value: string): ClientKeySource {
  return { current: () => value };
}

/** File-backed key: mode must be 0600 (owner-only); re-read on every call so rotation needs no restart. */
export function fileKey(path: string): ClientKeySource {
  return {
    current() {
      const mode = statSync(path).mode & 0o777;
      if (mode & 0o077) throw new Error(`gateway key file ${path} must not be accessible by group or others (mode ${mode.toString(8)}, want 600)`);
      const key = readFileSync(path, "utf8").trim();
      if (!key) throw new Error(`gateway key file ${path} is empty`);
      return key;
    },
  };
}

/** True when the request carries the current key; key-source errors deny (fail closed). */
export function authorize(request: IncomingMessage, key: ClientKeySource): boolean {
  let expected: string;
  try {
    expected = key.current();
  } catch {
    return false;
  }
  const given = requestKey(request);
  return given !== undefined && compareSecrets(given, expected);
}
