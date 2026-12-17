import assert from "node:assert/strict";
import test from "node:test";
import { mcpRoute, toolResult } from "../apps/control-plane/src/mcp/route.js";

const image = { type: "image", data: "YWJj", mimeType: "image/png" };

test("toolResult passes MCP content blocks through so image results stay images", () => {
  const upstream = { content: [{ type: "text", text: "Saved" }, image] };
  assert.deepEqual(toolResult(upstream), { content: upstream.content });
  assert.deepEqual(toolResult({ ...upstream, isError: true, structuredContent: { ok: 1 } }),
    { content: upstream.content, structuredContent: { ok: 1 }, isError: true });
});

test("toolResult serializes plain values and payloads that only look like content", () => {
  const plain = toolResult({ hits: [{ scope: "x" }] }) as { content: Array<{ text: string }>; structuredContent: unknown };
  assert.equal(plain.content[0]!.text, '{"hits":[{"scope":"x"}]}');
  assert.deepEqual(plain.structuredContent, { hits: [{ scope: "x" }] });
  const accidental = { content: [{ note: "hello" }] };
  assert.equal((toolResult(accidental) as { content: Array<{ text: string }> }).content[0]!.text, JSON.stringify(accidental));
  const empty = { content: [], structuredContent: { done: true } };
  assert.equal((toolResult(empty) as { content: Array<{ text: string }> }).content[0]!.text, JSON.stringify(empty));
});

test("an MCP endpoint returns an upstream image block to the client as an image block", async () => {
  const route = mcpRoute({
    name: "test", version: "1", instructions: "", authenticate: () => ({}),
    tools: [{
      name: "get_image", description: "Return an image", inputSchema: { type: "object", properties: {} }, allowed: () => true,
      run: async () => ({ content: [{ type: "text", text: "Saved to /tmp/a.png" }, image] }),
    }],
  });
  const request = new Request("http://control.test/mcp/tools", {
    method: "POST", headers: { authorization: "Bearer test", "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_image", arguments: {} } }),
  });
  const context = {
    req: { header: (name: string) => request.headers.get(name) ?? undefined, raw: request },
    json: (body: unknown, status = 200) => Response.json(body, { status }),
  };
  const response = await route(context as never);
  const text = await response.text();
  const payload = JSON.parse(response.headers.get("content-type")?.includes("text/event-stream")
    ? text.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("") || text
    : text) as { result?: { content?: Array<Record<string, unknown>> } };
  assert.deepEqual(payload.result?.content, [{ type: "text", text: "Saved to /tmp/a.png" }, image]);
});
