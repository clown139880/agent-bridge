import assert from "node:assert/strict";
import test from "node:test";
import agentBridgeMcp from "../apps/bridge/pi-extension/agent-bridge-mcp.js";

test("the pi MCP extension forwards MCP image blocks as pi image blocks", async () => {
  const saved = { url: process.env.AGENT_BRIDGE_CONTROL_URL, token: process.env.AGENT_TOKEN, fetch: globalThis.fetch };
  process.env.AGENT_BRIDGE_CONTROL_URL = "http://control.test";
  process.env.AGENT_TOKEN = "test-token";
  const calls: Array<{ url: string; method: string }> = [];
  globalThis.fetch = (async (input: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { method: string };
    calls.push({ url: String(input), method: body.method });
    const result = body.method === "initialize" ? { instructions: "library" }
      : body.method === "tools/list" ? { tools: [{ name: "tool_call", description: "Call a library tool", inputSchema: { type: "object" } }] }
      : { content: [{ type: "text", text: "Saved to /tmp/a.png" }, { type: "image", data: "YWJj", mimeType: "image/png" }] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const tools: Array<{ name: string; execute(id: string, args: Record<string, unknown>): Promise<{ content: unknown[] }> }> = [];
    await agentBridgeMcp({ registerTool: (tool: { name: string }) => tools.push(tool as never) });
    const call = tools.find((tool) => tool.name === "tools_tool_call");
    assert.ok(call);
    const result = await call.execute("id", { name: "comfyui.get_image", arguments: {} });
    assert.deepEqual(result.content, [{ type: "text", text: "Saved to /tmp/a.png" }, { type: "image", data: "YWJj", mimeType: "image/png" }]);
    assert.ok(calls.some((item) => item.url === "http://control.test/mcp/tools" && item.method === "tools/call"));
  } finally {
    if (saved.fetch) globalThis.fetch = saved.fetch;
    if (saved.url === undefined) delete process.env.AGENT_BRIDGE_CONTROL_URL; else process.env.AGENT_BRIDGE_CONTROL_URL = saved.url;
    if (saved.token === undefined) delete process.env.AGENT_TOKEN; else process.env.AGENT_TOKEN = saved.token;
  }
});
