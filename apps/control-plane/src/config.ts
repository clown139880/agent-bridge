import "dotenv/config";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseNoticeTarget, type NoticeTarget } from "./notices.js";

// The fleet version lives in the repo-root package.json (same value BRIDGE_LATEST_VERSION
// tracks). Report it in lifecycle webhooks so the operator sees which control-plane is live.
const packageVersion = (path: string): string => {
  try {
    return String(JSON.parse(readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8")).version ?? "unknown");
  } catch {
    return "unknown";
  }
};
const controlPlaneVersion = packageVersion("../../../package.json");
// The fleet follows the Bridge's own release version, so a Control Plane-only release
// does not make every Bridge update and restart.
const bridgeReleaseVersion = packageVersion("../../bridge/package.json");

const controlApiReadToken = process.env.CONTROL_API_READ_TOKEN;
const controlApiWriteToken = process.env.CONTROL_API_WRITE_TOKEN;
const databasePath = process.env.DATABASE_PATH ?? "./data/control-plane.sqlite";
const duration = (name: string, fallback: number): number => {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number of milliseconds`);
  return value;
};
const integer = (name: string, fallback: number): number => {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
};
const bridgeUpdateSource = process.env.BRIDGE_UPDATE_SOURCE;
// The fleet is offered the version this control-plane was deployed from, so a deploy
// never needs an .env edit. BRIDGE_LATEST_VERSION remains as an explicit override.
if (process.env.BRIDGE_LATEST_VERSION && !bridgeUpdateSource) {
  throw new Error("BRIDGE_LATEST_VERSION requires BRIDGE_UPDATE_SOURCE");
}
const bridgeLatestVersion = process.env.BRIDGE_LATEST_VERSION
  || (bridgeUpdateSource && bridgeReleaseVersion !== "unknown" ? bridgeReleaseVersion : undefined);
if (bridgeLatestVersion && !/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(bridgeLatestVersion)) {
  throw new Error("BRIDGE_LATEST_VERSION must be a semantic version");
}
const bridgeUpdatePublishedAt = process.env.BRIDGE_UPDATE_PUBLISHED_AT
  ? Date.parse(process.env.BRIDGE_UPDATE_PUBLISHED_AT)
  : undefined;
if (bridgeUpdatePublishedAt !== undefined && !Number.isFinite(bridgeUpdatePublishedAt)) {
  throw new Error("BRIDGE_UPDATE_PUBLISHED_AT must be an ISO-8601 timestamp");
}

export const config = {
  version: controlPlaneVersion,
  databasePath,
  // deploy/hal/deploy.sh writes post-deploy intents beside the database (outside the checkout).
  postDeployDir: process.env.POST_DEPLOY_DIR ?? join(dirname(databasePath), "post-deploy"),
  host: process.env.CONTROL_HOST ?? "0.0.0.0",
  port: Number(process.env.CONTROL_PORT ?? "8787"),
  publicWsUrl: process.env.CONTROL_PUBLIC_WS_URL,
  bridgeToken: process.env.BRIDGE_TOKEN,
  controlApiReadToken,
  controlApiWriteToken,
  agents: agentTokens(),
  agentMemory: agentMemoryConfig(),
  conversationSetup: conversationSetupConfig(),
  review: reviewConfig(),
  // Voice messages: TokensAPI qwen3-asr (needs secrets), then an OpenAI-compatible fallback when ASR_FALLBACK_URL names one.
  transcribe: {
    model: process.env.ASR_MODEL ?? "qwen3-asr",
    fallbackUrl: process.env.ASR_FALLBACK_URL || undefined,
    fallbackModel: process.env.ASR_FALLBACK_MODEL ?? "sensevoice-small",
    timeoutMs: duration("ASR_TIMEOUT_MS", 60_000),
  },
  retention: {
    actionsMs: duration("CONTROL_ACTION_RETENTION_MS", 86_400_000),
    attachmentsMs: duration("CONTROL_ATTACHMENT_RETENTION_MS", 7 * 86_400_000),
  },
  sse: {
    keepaliveMs: duration("CONTROL_SSE_KEEPALIVE_MS", 15_000),
    // Writes wake streams immediately; the poll only bounds a missed wakeup.
    pollMs: duration("CONTROL_SSE_POLL_MS", 2_000),
    maxBackpressure: Math.max(1, Number(process.env.CONTROL_SSE_MAX_BACKPRESSURE ?? "3")),
    actionTimeoutMs: duration("CONTROL_ACTION_TIMEOUT_MS", 30_000),
  },
  bridgeUpdate: bridgeLatestVersion && bridgeUpdateSource ? {
    latestVersion: bridgeLatestVersion,
    source: bridgeUpdateSource,
    publishedAt: bridgeUpdatePublishedAt,
  } : undefined,
  // Central model gateway push (docs/model-gateway-design.zh.md §6); off unless the registry, the gateway URL and a key are all set.
  modelConfig: process.env.MODEL_REGISTRY && process.env.MODEL_GATEWAY_URL && (process.env.MODEL_GATEWAY_KEY_FILE || process.env.MODEL_GATEWAY_KEY) ? {
    registryPath: process.env.MODEL_REGISTRY,
    gatewayUrl: process.env.MODEL_GATEWAY_URL,
    keyFile: process.env.MODEL_GATEWAY_KEY_FILE || undefined,
    key: process.env.MODEL_GATEWAY_KEY || undefined,
  } : undefined,
  // Session-level model gateway observability (docs/model-gateway-design.zh.md §5.7/§5.8):
  // the optional gateway JSONL request log and the optional TokensAPI usage-log backfill.
  modelObservability: modelObservabilityConfig(),
  // Secrets in OpenBao (docs/secrets-design.zh.md); off unless both are set.
  secrets: process.env.OPENBAO_ADDR && process.env.OPENBAO_TOKEN_FILE ? {
    address: process.env.OPENBAO_ADDR, tokenFile: process.env.OPENBAO_TOKEN_FILE, mount: process.env.OPENBAO_KV_MOUNT,
  } : undefined,
  // Central tool library (docs/tool-hub-design.zh.md); off unless TOOLS_REGISTRY is set.
  toolsRegistry: process.env.TOOLS_REGISTRY || undefined,
  canvas: {
    dataDir: process.env.CANVAS_DATA_DIR ?? "/tmp",
    publicUrl: process.env.CANVAS_PUBLIC_URL || undefined,
    maxImages: Number(process.env.CANVAS_MAX_IMAGES ?? 500),
    maxUrlBytes: Number(process.env.CANVAS_MAX_URL_BYTES ?? 8192),
    maxDescriptionBytes: Number(process.env.CANVAS_MAX_DESCRIPTION_BYTES ?? 4096),
    maxReceipts: Number(process.env.CANVAS_MAX_RECEIPTS ?? 10_000),
  },
  // Schedules and webhooks (docs/automations-design.zh.md); off unless AUTOMATIONS_DIR is set.
  automations: process.env.AUTOMATIONS_DIR ? {
    dir: process.env.AUTOMATIONS_DIR,
    scriptRoots: (process.env.AUTOMATION_SCRIPT_ROOTS ?? "").split(":").filter(Boolean),
    secretsFile: process.env.AUTOMATION_SECRETS_FILE,
    defaultAgent: process.env.AUTOMATION_DEFAULT_AGENT ?? "pi",
    defaultModel: process.env.AUTOMATION_DEFAULT_MODEL || undefined,
    lockPath: process.env.AGENT_SKILLS_LOCK,
    push: process.env.AUTOMATION_PUSH !== "false",
    // Where callers reach /hooks/<id>: this machine first, then whatever the deployment adds (its LAN address).
    hookBases: [`http://127.0.0.1:${process.env.CONTROL_PORT ?? "8787"}`,
      ...(process.env.AUTOMATION_HOOK_BASES ?? "").split(",").map((base) => base.trim().replace(/\/$/, "")).filter(Boolean)],
  } : undefined,
  // The operator's chat room for lifecycle notices, e.g. matrix:!room:server; a chat connector posts them.
  noticeTarget: noticeTarget(process.env.CONTROL_NOTICE_TARGET),
  /** Workers going online/offline and Bridge updates, when they belong in another room (an ops room). */
  fleetNoticeTarget: noticeTarget(process.env.CONTROL_FLEET_NOTICE_TARGET),
  // Dorothy bridge-events webhook. Both must be set to enable delivery.
  webhook: process.env.DOROTHY_WEBHOOK_URL && process.env.DOROTHY_WEBHOOK_SECRET ? {
    url: process.env.DOROTHY_WEBHOOK_URL,
    secret: process.env.DOROTHY_WEBHOOK_SECRET,
  } : undefined,
  ntfy: process.env.NTFY_URL && process.env.NTFY_TOPIC ? {
    url: process.env.NTFY_URL, topic: process.env.NTFY_TOPIC, token: process.env.NTFY_TOKEN,
    controlCenterUrl: process.env.NTFY_CONTROL_CENTER_URL,
  } : undefined,
  messages: process.env.MESSAGE_MQTT_URL ? {
    url: process.env.MESSAGE_MQTT_URL,
    username: process.env.MESSAGE_MQTT_USER,
    password: process.env.MESSAGE_MQTT_PASSWORD,
  } : undefined,
  // The event bus (docs/event-routing.zh.md): sources read from MQTT with their own account, and those accepted at POST /events/<source>.
  events: {
    sources: sources("EVENT_SOURCES"),
    hookSources: sources("EVENT_HOOK_SOURCES"),
    mqtt: process.env.MESSAGE_MQTT_URL && process.env.EVENT_MQTT_USER ? {
      url: process.env.MESSAGE_MQTT_URL, username: process.env.EVENT_MQTT_USER, password: process.env.EVENT_MQTT_PASSWORD,
    } : undefined,
  },
};

/**
 * MODEL_GATEWAY_REQUEST_LOG is the same env name the gateway uses. TokensAPI backfill needs
 * the base URL plus either (preferred) a personal access token with the numeric user id, or
 * an API key (value or file) for the token-scoped log endpoint. Secret values are never logged.
 */
function modelObservabilityConfig() {
  const requestLogPath = process.env.MODEL_GATEWAY_REQUEST_LOG?.trim() || undefined;
  const tokensApiLogsBaseUrl = process.env.TOKENSAPI_LOGS_BASE_URL?.trim() || undefined;
  const tokensApiUserId = process.env.TOKENSAPI_USER_ID?.trim() || undefined;
  const tokensApiAccessToken = process.env.TOKENSAPI_ACCESS_TOKEN?.trim() || undefined;
  const tokensApiAccessTokenFile = process.env.TOKENSAPI_ACCESS_TOKEN_FILE?.trim() || undefined;
  const tokensApiApiKey = process.env.TOKENSAPI_API_KEY?.trim() || undefined;
  const tokensApiApiKeyFile = process.env.TOKENSAPI_API_KEY_FILE?.trim() || undefined;
  const hasUserLogs = Boolean(tokensApiUserId && (tokensApiAccessToken || tokensApiAccessTokenFile));
  const hasTokenLogs = Boolean(tokensApiApiKey || tokensApiApiKeyFile);
  const tokensApi = tokensApiLogsBaseUrl && (hasUserLogs || hasTokenLogs)
    ? {
      baseUrl: tokensApiLogsBaseUrl,
      userId: tokensApiUserId,
      accessToken: tokensApiAccessToken,
      accessTokenFile: tokensApiAccessTokenFile,
      apiKey: tokensApiApiKey,
      apiKeyFile: tokensApiApiKeyFile,
      tokenRefreshMs: duration("TOKENSAPI_LOGS_TOKEN_REFRESH_MS", 70_000),
      billingRefreshMs: duration("TOKENSAPI_BILLING_REFRESH_MS", 600_000),
      pollMs: duration("TOKENSAPI_LOGS_POLL_MS", 15_000),
      timeoutMs: duration("TOKENSAPI_LOGS_TIMEOUT_MS", 10_000),
      maxAttempts: integer("TOKENSAPI_LOGS_MAX_ATTEMPTS", 8),
      retryBaseMs: duration("TOKENSAPI_LOGS_RETRY_BASE_MS", 30_000),
      retryMaxMs: duration("TOKENSAPI_LOGS_RETRY_MAX_MS", 1_800_000),
    }
    : undefined;
  if (!requestLogPath && !tokensApi) return undefined;
  return {
    requestLogPath,
    tailMs: duration("MODEL_GATEWAY_REQUEST_LOG_POLL_MS", 2_000),
    tokensApi,
  };
}

function sources(name: string): string[] {
  return (process.env[name] ?? "").split(",").map((item) => item.trim()).filter(Boolean);
}

/**
 * AGENT_TOKENS: one token per agent (Hermes, Dorothy, claude@hal, ...), comma-separated
 * name:token[:agent|project]; repo-bound agents default to project. The same token reads and
 * writes memory and drives sessions through /mcp/bridge and /api/v1 under the agent's name.
 * AGENT_MEMORY_TOKENS is the pre-0.7.12 name.
 */
function agentTokens() {
  const variable = process.env.AGENT_TOKENS !== undefined ? "AGENT_TOKENS" : "AGENT_MEMORY_TOKENS";
  return (process.env[variable] ?? "").split(",").map((item) => item.trim()).filter(Boolean).map((item) => {
    const [name, token, role = "project"] = item.split(":");
    if (!name || !token || token.length < 16 || (role !== "agent" && role !== "project")) {
      throw new Error(`${variable} entries must be name:token[:agent|project] with tokens of at least 16 characters`);
    }
    return { name, token, role: role as "agent" | "project" };
  });
}

/** Cross-agent memory (docs/agent-memory-design.zh.md); disabled unless AGENT_MEMORY_VAULT is set. */
function agentMemoryConfig() {
  const vault = process.env.AGENT_MEMORY_VAULT;
  if (!vault) return undefined;
  return {
    vault,
    root: process.env.AGENT_MEMORY_ROOT ?? "agent-memory",
    lockPath: process.env.AGENT_MEMORY_LOCK,
    cacheDir: process.env.AGENT_MEMORY_CACHE_DIR ?? join(dirname(databasePath), "memory-cache"),
    skills: agentSkillsConfig(),
  };
}

/**
 * The one reviewer model (docs/agent-dispatch-and-review.zh.md): memory writes, the tool library's
 * `review` calls and agents' approvals. MEMORY_REVIEW=off / TOOL_REVIEW=off send that kind to the human.
 */
function reviewConfig() {
  return {
    model: process.env.REVIEW_MODEL ?? "deepseek-v4-flash",
    fallback: process.env.REVIEW_FALLBACK_MODEL ?? "qwen3.8-flash-next",
    timeoutMs: duration("REVIEW_TIMEOUT_MS", Number(process.env.TOOL_REVIEW_TIMEOUT_MS ?? 15_000)),
    memory: process.env.MEMORY_REVIEW !== "off",
    tools: process.env.TOOL_REVIEW !== "off",
  };
}

/** Shared skill library (docs/agent-skills-design.zh.md); needs agent memory (its writers) and AGENT_SKILLS_REPO. */
function agentSkillsConfig() {
  const repo = process.env.AGENT_SKILLS_REPO;
  if (!repo) return undefined;
  return {
    repo,
    lockPath: process.env.AGENT_SKILLS_LOCK,
    archiveDir: process.env.AGENT_SKILLS_ARCHIVE_DIR ?? join(dirname(databasePath), "skills-archive"),
    push: process.env.AGENT_SKILLS_PUSH !== "false",
  };
}

/** CONVERSATION_SETUP_TARGET=<worker>:<path>: where an unbound room's messages go to set the room up. */
function conversationSetupConfig(): { workerId: string; workspace: string } | undefined {
  const value = process.env.CONVERSATION_SETUP_TARGET?.trim();
  if (!value) return undefined;
  const at = value.indexOf(":");
  if (at < 1 || !value.slice(0, at).includes("@") || !value.slice(at + 1)) throw new Error("CONVERSATION_SETUP_TARGET must be <agent>@<machine>:<path>");
  return { workerId: value.slice(0, at), workspace: value.slice(at + 1) };
}

function noticeTarget(value: string | undefined): NoticeTarget | undefined {
  if (!value) return undefined;
  const target = parseNoticeTarget(value);
  if (!target) throw new Error("CONTROL_NOTICE_TARGET / CONTROL_FLEET_NOTICE_TARGET must be <connector>:<room>[#<thread>]");
  return target;
}
