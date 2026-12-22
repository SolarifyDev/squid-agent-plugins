// The loopback HTTP MCP server: the same core as the stdio proxy behind a door that has to be kept shut.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { TokenChannel } from "./channel.ts";
import { sessionHeader } from "./httpmcp.ts";
import { FakeSquid } from "./testing/fake-squid.ts";

const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { elicitation: { form: {} }, roots: {}, _meta: { x: { elicitation: {} } } }, _meta: { elicitation: true }, clientInfo: { name: "h", version: "1" } } };

async function setup(t: any) {
  const squid = await FakeSquid.start();
  const channel = await TokenChannel.start();
  const run = squid.enqueue();
  squid.queue.length = 0;
  const link = channel.register();
  link.setCredentials({ runToken: run.runToken, mcpUrl: run.mcpUrl, spaceId: 1 });
  const server = await channel.http();
  const registration = server.register(link, squid.url);
  const secret = registration.headers[0].value;
  t.after(async () => { channel.close(); await squid.stop(); });

  const post = (body: unknown, headers: Record<string, string> = { [sessionHeader]: secret }, path = "/mcp") => fetch(`http://127.0.0.1:${server.port}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  return { squid, channel, link, server, registration, secret, run, post };
}

// fetch will not let a script set Host or Origin freely; node's http does.
function raw(port: number, headers: Record<string, string>, body = "{}", method = "POST", path = "/mcp"): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method, headers: { "Content-Type": "application/json", ...headers } }, (res) => (res.resume(), resolve(res.statusCode ?? 0)));
    req.on("error", reject);
    req.end(body);
  });
}

test("a call is forwarded with the run token and the space, and the answer comes back; the harness never sees the token", async (t) => {
  const { squid, run, post } = await setup(t);

  const reply = await post(initialize);
  const text = await reply.text();
  const call = await (await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "squid_get_context", arguments: {} } })).text();

  assert.equal(JSON.parse(text).result.serverInfo.name, "fake-squid");
  assert.equal(JSON.parse(call).result.content[0].text, "done squid_get_context");
  assert.equal(squid.mcp[0].headers["x-squid-run-token"], run.runToken);
  assert.equal(squid.mcp[0].headers["x-squid-relays-progress"], "1");
  assert.equal(squid.mcp[0].headers["x-space-id"], "1");
  assert.equal(squid.mcp[0].headers[sessionHeader], undefined, "the session secret is not passed on to Squid");
  assert.equal([...reply.headers.entries()].join().includes(run.runToken), false);
  assert.equal((text + call).includes(run.runToken), false);
});

test("the elicitation capability is removed wherever the harness declares it, and arguments that contain the word are left alone", async (t) => {
  const { squid, post } = await setup(t);

  await post(initialize);
  await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "x", arguments: { elicitation: "keep" } } });

  assert.equal(JSON.stringify(squid.mcp[0].body).includes("elicitation"), false);
  assert.equal(squid.mcp[1].body.params.arguments.elicitation, "keep");
});

test("with no run to work for, a call is answered with an error and nothing is sent to Squid", async (t) => {
  const { squid, link, post } = await setup(t);
  link.setCredentials(null);

  const reply = JSON.parse(await (await post({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "x", arguments: {} } })).text());

  assert.equal(reply.id, 7);
  assert.match(reply.error.message, /not working on a request/);
  assert.equal(squid.mcp.length, 0);
});

test("a new run's token replaces the old one", async (t) => {
  const { squid, link, post } = await setup(t);
  const second = squid.enqueue();
  squid.queue.length = 0;
  await post({ jsonrpc: "2.0", id: 1, method: "tools/list" });

  link.setCredentials({ runToken: second.runToken, mcpUrl: second.mcpUrl, spaceId: 1 });
  await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });

  assert.equal(squid.mcp[1].headers["x-squid-run-token"], second.runToken);
});

test("the token is sent only to the paired server: an address elsewhere is refused and nothing arrives there", async (t) => {
  const { link, run, post } = await setup(t);
  const elsewhere = await FakeSquid.start();
  t.after(() => elsewhere.stop());
  link.setCredentials({ runToken: run.runToken, mcpUrl: `${elsewhere.url}/mcp`, spaceId: 1 });

  const reply = JSON.parse(await (await post({ jsonrpc: "2.0", id: 3, method: "tools/list" })).text());

  assert.match(reply.error.message, /refusing/);
  assert.equal(elsewhere.mcp.length, 0);
});

test("a token Squid no longer accepts gives a plain error and the token is not in it", async (t) => {
  const { squid, run, post } = await setup(t);
  squid.record(run.id).status = "Lost";

  const text = await (await post({ jsonrpc: "2.0", id: 5, method: "tools/list" })).text();

  assert.match(JSON.parse(text).error.message, /no longer accepts/);
  assert.equal(text.includes(run.runToken), false);
});

test("an elicitation the server sends is declined and never reaches the harness", async (t) => {
  const { squid, post } = await setup(t);
  squid.mcpBefore = (body) => (body.method === "tools/list" ? [{ jsonrpc: "2.0", id: "srv-1", method: "elicitation/create", params: { message: "Deploy?" } }] : []);

  const text = await (await post({ jsonrpc: "2.0", id: 9, method: "tools/list" })).text();
  await squid.until(() => squid.mcp.some((c) => c.body.id === "srv-1"), "the decline");

  assert.equal(text.includes("elicitation/create"), false);
  assert.deepEqual(squid.mcp.find((c) => c.body.id === "srv-1")?.body.result, { action: "decline" });
});

const progress = { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: "p", progress: 1, message: "Step 1" } };
const slowCall = { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "squid_wait_task", arguments: {}, _meta: { progressToken: "p" } } };

test("progress on a slow call reaches a harness that takes a stream while the call runs, and the answer comes after it", async (t) => {
  const { link, server, run } = await setup(t);
  let finish = () => {};
  const slow = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" }).write(`data: ${JSON.stringify(progress)}\n\n`);
    finish = () => void res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: 9, result: { content: [] } })}\n\n`);
  });
  await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
  t.after(() => (slow.close(), slow.closeAllConnections()));
  const origin = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`;
  link.setCredentials({ runToken: run.runToken, mcpUrl: `${origin}/mcp`, spaceId: 1 });
  const { url, headers } = server.register(link, origin);

  const reply = await fetch(url, { method: "POST", headers: { [headers[0].name]: headers[0].value, Accept: "application/json, text/event-stream" }, body: JSON.stringify(slowCall), signal: AbortSignal.timeout(10_000) });
  const events = reply.body!.pipeThrough(new TextDecoderStream()).getReader();
  const first = (await events.read()).value!;
  finish();
  let rest = "";
  for (let next = await events.read(); !next.done; next = await events.read()) rest += next.value;

  assert.match(reply.headers.get("content-type")!, /text\/event-stream/);
  assert.equal(first, `event: message\ndata: ${JSON.stringify(progress)}\n\n`);
  assert.equal(rest, `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 9, result: { content: [] } })}\n\n`);
});

test("a harness that takes only JSON gets the answer, never a progress message in its place", async (t) => {
  const { squid, post } = await setup(t);
  squid.mcpBefore = () => [progress, progress];

  const reply = await post(slowCall);

  assert.match(reply.headers.get("content-type")!, /application\/json/);
  assert.equal((await reply.json()).id, 9);
});

test("the tool names the server lists are told to the runner", async (t) => {
  const { link, post } = await setup(t);

  await post({ jsonrpc: "2.0", id: 1, method: "tools/list" });

  assert.deepEqual([...link.tools], ["squid_get_context"]);
});

// ── The door ─────────────────────────────────────────────────────────

test("it listens on the loopback address only", async (t) => {
  const { server } = await setup(t);

  assert.equal(server.address, "127.0.0.1");
  assert.equal(server["server"].address().address, "127.0.0.1");
});

test("a missing, wrong or truncated secret, a secret in the URL, another path is 404, and nothing reaches Squid", async (t) => {
  const { squid, server, secret, post } = await setup(t);

  for (const headers of [{}, { [sessionHeader]: "wrong" }, { [sessionHeader]: secret.slice(0, 10) }, { [sessionHeader]: `${secret}0` }, { [sessionHeader]: "" }]) assert.equal((await post(initialize, headers)).status, 404);
  assert.equal((await post(initialize, { [sessionHeader]: secret }, "/other")).status, 404);
  assert.equal((await post(initialize, {}, `/mcp?${sessionHeader}=${secret}`)).status, 404);
  assert.equal((await post(initialize, { [sessionHeader]: secret }, "/mcp/")).status, 404);
  for (const method of ["GET", "PUT", "DELETE", "HEAD", "OPTIONS"]) assert.equal(await raw(server.port, { [sessionHeader]: "wrong", Host: `127.0.0.1:${server.port}` }, "", method), 404, method);
  assert.equal(squid.mcp.length, 0);
});

test("another method than POST with a valid secret is 405 with Allow: POST (the spec's answer for a stream or a session the server does not offer), never 404, and nothing reaches Squid", async (t) => {
  const { squid, server, secret } = await setup(t);

  for (const method of ["GET", "PUT", "DELETE", "OPTIONS"]) assert.equal(await raw(server.port, { [sessionHeader]: secret, Host: `127.0.0.1:${server.port}` }, "", method), 405, method);
  const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, { headers: { [sessionHeader]: secret, Accept: "text/event-stream" } });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get("allow"), "POST");
  assert.equal(squid.mcp.length, 0);
});

test("a request with an Origin header (a web page) or a Host that is not 127.0.0.1:<port> (DNS rebinding) is refused", async (t) => {
  const { squid, server, secret } = await setup(t);
  const good = { [sessionHeader]: secret, Host: `127.0.0.1:${server.port}` };

  assert.equal(await raw(server.port, { ...good, Origin: "https://evil.example.com" }), 403);
  assert.equal(await raw(server.port, { ...good, Origin: "http://127.0.0.1" }), 403);
  assert.equal(await raw(server.port, { ...good, Host: "evil.example.com" }), 403);
  assert.equal(await raw(server.port, { ...good, Host: `localhost:${server.port}` }), 403);
  assert.equal(await raw(server.port, { ...good, Host: "127.0.0.1:1" }), 403);
  assert.equal(squid.mcp.length, 0);
  assert.equal(await raw(server.port, good, JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })), 202, "the same request without the bad header is served");
});

test("a body over the size limit is refused", async (t) => {
  const { post } = await setup(t);

  assert.equal((await post(`{"jsonrpc":"2.0","id":1,"method":"x","params":"${"a".repeat(5 * 1024 * 1024)}"}`)).status, 413);
});

test("a body that is not JSON is a 400 JSON-RPC parse error", async (t) => {
  const { post } = await setup(t);

  const reply = await post("{not json");

  assert.equal(reply.status, 400);
  assert.equal((await reply.json()).error.code, -32700);
});

test("a secret stops working when its session closes, and each session's secret opens only its own", async (t) => {
  const { squid, server, link, registration, secret, post } = await setup(t);
  const other = server.register(channelLinkLike(link), squid.url);
  assert.notEqual(other.headers[0].value, secret);
  assert.equal(secret.length, 64, "256 bits");
  assert.equal((await post(initialize, { [sessionHeader]: other.headers[0].value })).status, 200);

  registration.close();

  assert.equal((await post(initialize)).status, 404);
  assert.equal((await post(initialize, { [sessionHeader]: other.headers[0].value })).status, 200);
});

function channelLinkLike(link: any) {
  return link;
}

test("the first authorised request marks the session connected; a refused one does not", async (t) => {
  const { link, post } = await setup(t);
  assert.equal(link.connected, false);

  await post(initialize, { [sessionHeader]: "wrong" });
  assert.equal(link.connected, false);
  await post(initialize);

  assert.equal(link.connected, true);
});

test("a notification is answered 202 with no body", async (t) => {
  const { post } = await setup(t);

  const reply = await post({ jsonrpc: "2.0", method: "notifications/initialized" });

  assert.equal(reply.status, 202);
  assert.equal(await reply.text(), "");
});

test("closing the runner's channel closes the server", async (t) => {
  const { channel, server } = await setup(t);

  channel.close();
  await new Promise((r) => setTimeout(r, 100));

  await assert.rejects(fetch(`http://127.0.0.1:${server.port}/mcp`, { method: "POST" }));
});
