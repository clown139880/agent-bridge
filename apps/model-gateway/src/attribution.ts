/**
 * Session attribution for gateway requests (docs/model-gateway-design.zh.md §5.6, v1 = session level only).
 *
 * Priority: explicit X-Agent-Bridge-Session (public session id) > Codex's native
 * x-codex-turn-metadata JSON (`thread_id`, then `session_id`) > generic thread-id / session-id >
 * Claude's native x-claude-code-session-id (a native id the Control Plane maps through
 * sessions.native_session_id). When none is present the request stays unattributed; we never guess.
 */
import type { IncomingHttpHeaders } from "node:http";

export type AttributionSource =
  | "x-agent-bridge-session"
  | "codex-turn-metadata"
  | "thread-id"
  | "session-id"
  | "claude-session-id";

export interface GatewayAttribution {
  /** Public Agent Bridge session id (drives /api/v1/sessions/:id/model-usage directly). */
  sessionId?: string;
  /** Agent-native session id (Claude Code uuid); mapped by the Control Plane. */
  nativeSessionId?: string;
  attributionSource?: AttributionSource;
}

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  if (Array.isArray(value)) {
    for (const item of value) { const trimmed = item.trim(); if (trimmed) return trimmed; }
    return undefined;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

/** The public session id carried in Codex's native x-codex-turn-metadata JSON header, if any. */
function codexMetadataSessionId(raw: string): string | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return undefined; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  for (const key of ["thread_id", "session_id"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

export function parseAttribution(headers: IncomingHttpHeaders): GatewayAttribution {
  const explicit = headerValue(headers, "x-agent-bridge-session");
  if (explicit) return { sessionId: explicit, attributionSource: "x-agent-bridge-session" };

  const metadata = headerValue(headers, "x-codex-turn-metadata");
  if (metadata) {
    const sessionId = codexMetadataSessionId(metadata);
    if (sessionId) return { sessionId, attributionSource: "codex-turn-metadata" };
  }

  const threadId = headerValue(headers, "thread-id");
  if (threadId) return { sessionId: threadId, attributionSource: "thread-id" };

  const sessionHeader = headerValue(headers, "session-id");
  if (sessionHeader) return { sessionId: sessionHeader, attributionSource: "session-id" };

  const claude = headerValue(headers, "x-claude-code-session-id");
  if (claude) return { nativeSessionId: claude, attributionSource: "claude-session-id" };

  return {};
}
