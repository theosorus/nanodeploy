import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import { connector, result } from "../server/mcp.ts";

const app = new Hono();
app.all("/api/mcp", connector("Audit", (server, user) => {
  server.registerTool("whoami", { description: "Who calls", annotations: { readOnlyHint: true } },
    async () => result({ id: user.id, name: user.name }));
  server.registerTool("fails", { description: "Always fails" }, async () => { throw new Error("no such note"); });
}));

const call = async (method: string, params: object = {}, headers: Record<string, string> = { "Remote-Sub": "u1", "Remote-Name": Buffer.from("Zoé").toString("latin1") }) => {
  const res = await app.request("/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  // a 2025 client is answered with an event stream, a newer one with plain JSON
  return { status: res.status, body: JSON.parse(text.match(/^data: (.*)$/m)?.[1] ?? text) };
};

test("a connector answers the handshake, lists its tools and runs them", async () => {
  const hello = await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "audit", version: "1" } });
  assert.equal(hello.body.result.serverInfo.name, "Audit");
  const { body } = await call("tools/list");
  assert.deepEqual(body.result.tools.map((t: any) => [t.name, t.annotations?.readOnlyHint]), [["whoami", true], ["fails", undefined]]);
  const who = (await call("tools/call", { name: "whoami", arguments: {} })).body.result;
  assert.deepEqual(who.structuredContent, { id: "u1", name: "Zoé" });
  assert.deepEqual(JSON.parse(who.content[0].text), who.structuredContent);
});

test("two callers never share an identity", async () => {
  const names = await Promise.all(["a", "b", "c"].map(async (id) =>
    (await call("tools/call", { name: "whoami", arguments: {} }, { "Remote-Sub": id })).body.result.structuredContent.id));
  assert.deepEqual(names, ["a", "b", "c"]);
});

test("a caller without an identity gets nothing, not even the list of tools", async () => {
  const { status, body } = await call("tools/list", {}, {});
  assert.equal(status, 401);
  assert.deepEqual(body, { error: "this needs an access key" });
});

test("a tool that fails says so without breaking the connection", async () => {
  const { status, body } = await call("tools/call", { name: "fails", arguments: {} });
  assert.equal(status, 200);
  assert.equal(body.result.isError, true);
});
