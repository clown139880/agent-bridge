# Model Gateway

Central model gateway: every agent (Codex CLI / Claude Code / Pi) talks one local endpoint;
the gateway routes by the shared model registry and falls back provider-by-provider before the
first response byte reaches the client. Design: `docs/model-gateway-design.zh.md`.

## Run

```
MODEL_REGISTRY=/etc/agent-bridge/model-registry.yaml \
MODEL_GATEWAY_KEY_FILE=/etc/agent-bridge/model-gateway.key \
node apps/model-gateway/dist/index.js
```

- `MODEL_GATEWAY_HOST` (default `0.0.0.0`), `MODEL_GATEWAY_PORT` (default `8788`).
- The key file must be mode `0600`; it is re-read per request, so rotation needs no restart.
- Tests only: `MODEL_GATEWAY_ALLOW_ANON=true` binds loopback without a key.
- Upstream credentials come from `key_ref` (`env:NAME` in the process env, or
  `openbao:path#field` via `OPENBAO_ADDR` + `OPENBAO_TOKEN_FILE`). The registry never holds keys.
- `MODEL_GATEWAY_REQUEST_LOG` (optional) appends one metadata-only JSONL line per completed model
  request (models, timings, attribution, attempts, TokensAPI request ids); request/response bodies,
  prompts and credentials are never written. The Control Plane tails it into SQLite.
- Attribution (session level only): `x-agent-bridge-session` (Pi extension) > Codex
  `x-codex-turn-metadata` / `thread-id` / `session-id` > Claude `x-claude-code-session-id`
  (mapped by the Control Plane). Internal `x-agent-bridge-*` headers are never forwarded upstream.

Endpoints: `GET /health` (open), `GET /v1/models`, `POST /v1/responses`, `POST /v1/messages`,
`POST /v1/messages/count_tokens`, `POST /v1/chat/completions` (all bearer / `x-api-key`).
Bodies and responses are piped untouched; responses are only ever rewritten before the first byte.

Fallback and cooldown happen only for TokensAPI HTTP error responses with a retryable status
(`408, 429, 500, 502, 503, 504, 520-524, 529`) received before the first response byte. Response
bodies are never inspected for keywords. Network/DNS/TLS/timeouts answer a synthesized 502/504
without trying another model or cooling one down; a client disconnect never penalises an upstream.
Each upstream response's `X-Oneapi-Request-Id` (case-insensitive) is captured into the attempt
record and used later by the Control Plane for TokensAPI usage lookup.

## Deploy (HAL)

Install `/etc/agent-bridge/model-gateway.env` (see `deploy/hal/model-gateway.env.example`,
0600) and point it at a registry file (`deploy/model-registry.example.yaml`).
`deploy/hal/deploy.sh` installs, enables and health-checks `agent-model-gateway.service`
only when that env file exists and sets `MODEL_REGISTRY=`.

## Load test

`apps/model-gateway/scripts/load-test.ts` runs the gateway, the fake upstream and the load client
as three separate Node processes, so nothing shares the gateway's event loop. Scenarios: SSE and
non-streaming at each concurrency level given (default 100 and 500). It reports TTFB/total
percentiles plus the gateway's RSS and event-loop p99 sampled from `/health` during the traffic
(the p99 histogram resets per read, so each number is the window since the last sample), and
exits non-zero when any request failed. On HAL (shared machine) 500-concurrency SSE held the
gateway's loop p99 at 24-86 ms, well under the <100 ms design target:

```
node --conditions=source --import tsx apps/model-gateway/scripts/load-test.ts          # 100 + 500, sse + json
node --conditions=source --import tsx apps/model-gateway/scripts/load-test.ts 20 100   # custom levels
GAP_MS=50 EVENTS=8 node --conditions=source --import tsx apps/model-gateway/scripts/load-test.ts 500
```
