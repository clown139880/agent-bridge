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

Endpoints: `GET /health` (open), `GET /v1/models`, `POST /v1/responses`, `POST /v1/messages`,
`POST /v1/messages/count_tokens`, `POST /v1/chat/completions` (all bearer / `x-api-key`).
Bodies and responses are piped untouched; responses are only ever rewritten before the first byte.

## Deploy (HAL)

Install `/etc/agent-bridge/model-gateway.env` (see `deploy/hal/model-gateway.env.example`,
0600) and point it at a registry file (`deploy/model-registry.example.yaml`).
`deploy/hal/deploy.sh` installs, enables and health-checks `agent-model-gateway.service`
only when that env file exists and sets `MODEL_REGISTRY=`.

## Load test

`apps/model-gateway/scripts/load-test.ts` starts a fake upstream plus the gateway as its own
process, then runs SSE and non-streaming scenarios at each concurrency level given (default 100
and 500). It reports TTFB/total percentiles plus the gateway's real RSS and event-loop p99 from
`/health`, and exits non-zero when any request failed:

```
node --conditions=source --import tsx apps/model-gateway/scripts/load-test.ts          # 100 + 500, sse + json
node --conditions=source --import tsx apps/model-gateway/scripts/load-test.ts 20 100   # custom levels
GAP_MS=50 EVENTS=8 node --conditions=source --import tsx apps/model-gateway/scripts/load-test.ts 500
```
