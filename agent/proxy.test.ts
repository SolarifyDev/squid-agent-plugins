// The stdio MCP proxy, run as the harness runs it: a child process that talks MCP on stdin/stdout and gets its token over the channel.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TokenChannel, type Link } from "./channel.ts";
import { FakeSquid } from "./testing/fake-squid.ts";

const main = join(dirname(fileURLToPath(import.meta.url)), "main.ts");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Proxy = { child: ChildProcess; send: (m: unknown) => void; next: () => Promise<any>; stderr: () => string; stdout: string[]; exit: Promise<number | null> };

function startProxy(channel: TokenChannel, link: Link, origin: string, over: { nonce?: string } = {}): Proxy {
  const child = spawn(process.execPath, [main, "mcp-proxy", "--socket", channel.address, "--origin", origin, "--nonce", over.nonce ?? link.nonce], { stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let err = "";
  const stdout: string[] = [];
  child.stderr.on("data", (c) => (err += c));
  child.stdin.on("error", () => {});
  const exit = new Promise<number | null>((r) => child.on("close", (code) => r(code)));

  return { child, exit, stdout, stderr: () => err, send: (m) => child.stdin.write(`${JSON.stringify(m)}\n`), next: async () => { const l = await lines.next(); stdout.push(String(l.value)); return l.done ? undefined : JSON.parse(l.value); } };
}

async function setup(t: any) {
  const squid = await FakeSquid.start();
  const channel = await TokenChannel.start();
  const run = squid.enqueue();
  squid.queue.length = 0;
  const link = channel.register();
  link.setCredentials({ runToken: run.runToken, mcpUrl: run.mcpUrl, spaceId: 1 });
  t.after(async () => { channel.close(); await squid.stop(); });
  return { squid, channel, link, run };
}

const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { elicitation: { form: {} }, roots: {}, _meta: { x: { elicitation: {} } } }, _meta: { elicitation: true }, clientInfo: { name: "h", version: "1" } } };

function hasKey(value: unknown, key: string): boolean {
  if (Array.isArray(value)) return value.some((v) => hasKey(v, key));
  if (value && typeof value === "object") return Object.entries(value).some(([k, v]) => k === key || hasKey(v, key));
  return false;
}

test("a call is forwarded with the run token and the space, and the answer comes back", async (t) => {
  const { squid, channel, link, run } = await setup(t);
  const proxy = startProxy(channel, link, squid.url);

  proxy.send(initialize);
  const reply = await proxy.next();
  proxy.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "squid_get_context", arguments: {} } });
  const call = await proxy.next();

  assert.equal(reply.result.serverInfo.name, "fake-squid");
  assert.equal(call.result.content[0].text, "done squid_get_context");
  assert.equal(squid.mcp[0].headers["x-squid-run-token"], run.runToken);
  assert.equal(squid.mcp[0].headers["x-squid-relays-progress"], "1");
  assert.equal(squid.mcp[0].headers["x-space-id"], "1");
  assert.equal(squid.mcp[0].headers["x-api-key"], undefined);
  proxy.child.kill();
});

test("the elicitation capability is removed wherever the harness declares it", async (t) => {
  const { squid, channel, link } = await setup(t);
  const proxy = startProxy(channel, link, squid.url);

  proxy.send(initialize);
  await proxy.next();

  assert.equal(hasKey(squid.mcp[0].body, "elicitation"), false);
  assert.deepEqual(squid.mcp[0].body.params.capabilities.roots, {});
  proxy.child.kill();
});

test("tool arguments that happen to contain the word are not touched", async (t) => {
  const { squid, channel, link } = await setup(t);
  const proxy = startProxy(channel, link, squid.url);

  proxy.send(initialize);
  await proxy.next();
  proxy.send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "squid_x", arguments: { elicitation: "keep me" } } });
  await proxy.next();

  assert.equal(squid.mcp[1].body.params.arguments.elicitation, "keep me");
  proxy.child.kill();
});

test("the proxy's own command line and environment carry no token", async (t) => {
  const { squid, channel, link, run } = await setup(t);
  const proxy = startProxy(channel, link, squid.url);

  assert.equal(JSON.stringify(proxy.child.spawnargs).includes(run.runToken), false);
  assert.equal(JSON.stringify(proxy.child.spawnargs).includes("sqt_"), false);
  proxy.child.kill();
});

test("with no run to work for, every call is answered with an error and nothing is sent to Squid", async (t) => {
  const { squid, channel, link } = await setup(t);
  const proxy = startProxy(channel, link, squid.url);
  link.setCredentials(null);
  await wait(50);

  proxy.send({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "squid_get_context", arguments: {} } });
  const reply = await proxy.next();

  assert.equal(reply.id, 7);
  assert.match(reply.error.message, /not working on a request/);
  assert.equal(squid.mcp.length, 0);
  proxy.child.kill();
});

test("a new run's token replaces the old one", async (t) => {
  const { squid, channel, link } = await setup(t);
  const second = squid.enqueue();
  squid.queue.length = 0;
  const proxy = startProxy(channel, link, squid.url);

  proxy.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  await proxy.next();
  link.setCredentials({ runToken: second.runToken, mcpUrl: second.mcpUrl, spaceId: 1 });
  await wait(50);
  proxy.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  await proxy.next();

  assert.equal(squid.mcp[1].headers["x-squid-run-token"], second.runToken);
  proxy.child.kill();
});

test("the proxy refuses to send the token to an address that is not the server it was started for", async (t) => {
  const { squid, channel, link, run } = await setup(t);
  const elsewhere = await FakeSquid.start();
  t.after(() => elsewhere.stop());
  const proxy = startProxy(channel, link, squid.url);
  link.setCredentials({ runToken: run.runToken, mcpUrl: `${elsewhere.url}/mcp`, spaceId: 1 });
  await wait(50);

  proxy.send({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  const reply = await proxy.next();

  assert.match(reply.error.message, /refusing/);
  assert.equal(elsewhere.mcp.length, 0);
  assert.equal(squid.mcp.length, 0);
  proxy.child.kill();
});

test("a redirect is not followed, so the token cannot be sent elsewhere", async (t) => {
  const { squid, channel, link } = await setup(t);
  const elsewhere = await FakeSquid.start();
  t.after(() => elsewhere.stop());
  squid.fail(/\/mcp$/, 307, 1, { headers: { Location: `${elsewhere.url}/mcp` } });
  const proxy = startProxy(channel, link, squid.url);

  proxy.send({ jsonrpc: "2.0", id: 4, method: "tools/list" });
  const reply = await proxy.next();

  assert.ok(reply.error);
  assert.equal(elsewhere.requests.length, 0, "the redirect target was contacted");
  proxy.child.kill();
});

test("a token Squid no longer accepts gives a plain error, and the token is never printed", async (t) => {
  const { squid, channel, link, run } = await setup(t);
  squid.record(run.id).status = "Lost";
  const proxy = startProxy(channel, link, squid.url);

  proxy.send({ jsonrpc: "2.0", id: 5, method: "tools/list" });
  const reply = await proxy.next();
  proxy.child.kill();
  await proxy.exit;

  assert.match(reply.error.message, /no longer accepts/);
  assert.equal(proxy.stdout.join("").includes(run.runToken), false);
  assert.equal(proxy.stderr().includes(run.runToken), false);
});

test("an elicitation the server sends is declined and never reaches the harness", async (t) => {
  const { squid, channel, link } = await setup(t);
  squid.mcpBefore = (body) => (body.method === "tools/list" ? [{ jsonrpc: "2.0", id: "srv-1", method: "elicitation/create", params: { message: "Deploy to production?" } }] : []);
  const proxy = startProxy(channel, link, squid.url);

  proxy.send({ jsonrpc: "2.0", id: 9, method: "tools/list" });
  const reply = await proxy.next();
  await squid.until(() => squid.mcp.some((c) => c.body.id === "srv-1"), "the decline");

  assert.equal(reply.id, 9);
  assert.deepEqual(squid.mcp.find((c) => c.body.id === "srv-1")?.body.result, { action: "decline" });
  assert.equal(proxy.stdout.some((l) => l.includes("elicitation/create")), false);
  proxy.child.kill();
});

test("a wrong nonce makes the proxy exit with an error and no output", async (t) => {
  const { squid, channel, link } = await setup(t);
  const proxy = startProxy(channel, link, squid.url, { nonce: "wrong" });

  assert.notEqual(await proxy.exit, 0);
  assert.deepEqual(proxy.stdout, []);
  assert.match(proxy.stderr(), /runner did not accept/);
});

test("when the runner goes away the proxy exits", async (t) => {
  const { squid, channel, link } = await setup(t);
  const proxy = startProxy(channel, link, squid.url);
  proxy.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  await proxy.next();

  link.close();

  assert.equal(await proxy.exit, 1);
});

test("started by hand without its arguments it says what it is for", async () => {
  const child = spawn(process.execPath, [main, "mcp-proxy"], { stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  child.stderr.on("data", (c) => (err += c));

  assert.notEqual(await new Promise((r) => child.on("close", r)), 0);
  assert.match(err, /started by squid-agent/);
});
