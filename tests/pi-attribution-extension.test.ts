import assert from "node:assert/strict";
import test from "node:test";
import agentBridgeAttribution from "../apps/bridge/pi-extension/agent-bridge-attribution.js";

type HeadersHandler = (event: { headers?: Record<string, string> }) => void;

test("the pi attribution extension is a no-op without AGENT_BRIDGE_SESSION_ID", () => {
  const saved = process.env.AGENT_BRIDGE_SESSION_ID;
  delete process.env.AGENT_BRIDGE_SESSION_ID;
  try {
    const handlers: HeadersHandler[] = [];
    const pi = { on: (_name: string, handler: HeadersHandler) => { handlers.push(handler); } };
    agentBridgeAttribution(pi);
    assert.equal(handlers.length, 0, "no provider hook is registered when the env var is absent");
  } finally {
    if (saved === undefined) delete process.env.AGENT_BRIDGE_SESSION_ID;
    else process.env.AGENT_BRIDGE_SESSION_ID = saved;
  }
});

test("the pi attribution extension injects X-Agent-Bridge-Session on before_provider_headers", () => {
  const saved = process.env.AGENT_BRIDGE_SESSION_ID;
  process.env.AGENT_BRIDGE_SESSION_ID = "pi-public-session-1";
  try {
    const handlers: HeadersHandler[] = [];
    let eventName = "";
    const pi = { on: (name: string, handler: HeadersHandler) => { eventName = name; handlers.push(handler); } };
    agentBridgeAttribution(pi);
    assert.equal(eventName, "before_provider_headers");
    assert.equal(handlers.length, 1);
    const headers: Record<string, string> = { Authorization: "Bearer unchanged" };
    handlers[0]!({ headers });
    assert.equal(headers["X-Agent-Bridge-Session"], "pi-public-session-1");
    assert.equal(headers["Authorization"], "Bearer unchanged");
    assert.doesNotThrow(() => handlers[0]!({}), "an event without headers is ignored");
  } finally {
    if (saved === undefined) delete process.env.AGENT_BRIDGE_SESSION_ID;
    else process.env.AGENT_BRIDGE_SESSION_ID = saved;
  }
});

test("a blank AGENT_BRIDGE_SESSION_ID is treated as absent", () => {
  const saved = process.env.AGENT_BRIDGE_SESSION_ID;
  process.env.AGENT_BRIDGE_SESSION_ID = "   ";
  try {
    const handlers: HeadersHandler[] = [];
    agentBridgeAttribution({ on: (_name: string, handler: HeadersHandler) => { handlers.push(handler); } });
    assert.equal(handlers.length, 0);
  } finally {
    if (saved === undefined) delete process.env.AGENT_BRIDGE_SESSION_ID;
    else process.env.AGENT_BRIDGE_SESSION_ID = saved;
  }
});
