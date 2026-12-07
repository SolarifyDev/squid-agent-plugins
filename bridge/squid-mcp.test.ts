// Drives bridge/squid-mcp.ts as a real child process (the way a harness runs it) against a fake Squid MCP endpoint on a free loopback port.
// Usage: node --test bridge/

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";

type Json = Record<string, any>;
type Received = { headers: IncomingMessage["headers"]; body: Json };
type Handler = (body: Json, res: ServerResponse) => void | Promise<void>;
type FakeSquid = { url: string; received: Received[] };
type Bridge = { send: (message: unknown) => void; next: () => Promise<Json>; exit: () => Promise<number>; stderr: () => string; stdout: () => string };

const script = join(dirname(fileURLToPath(import.meta.url)), "squid-mcp.ts");
const apiKey = "test-key-0123456789abcdef";
const posix = process.platform !== "win32";

// ── Fake Squid ───────────────────────────────────────────────────────

function readBody(req: IncomingMessage): Promise<Json> {
  return new Promise((resolve) => {
    let text = "";
    req.on("data", (chunk) => (text += chunk));
    req.on("end", () => resolve(JSON.parse(text)));
  });
}

function sendJson(res: ServerResponse, value: unknown, status = 200): void {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
}

function result(id: unknown, value: unknown): Json {
  return { jsonrpc: "2.0", id, result: value };
}

// Echoes every request's method back as its result; notifications get 202 like Squid's stateless transport.
const echo: Handler = (body, res) => (body.id === undefined ? res.writeHead(202).end() : sendJson(res, result(body.id, { method: body.method })));

async function fakeSquid(t: TestContext, handler: Handler = echo): Promise<FakeSquid> {
  const received: Received[] = [];
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    received.push({ headers: req.headers, body });
    await handler(body, res);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());

  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, received };
}

// ── Bridge process ───────────────────────────────────────────────────

// A private config home per test, so the developer's own credentials and SQUID_* variables never leak in.
function configHome(t: TestContext): string {
  const home = mkdtempSync(join(tmpdir(), "squid-mcp-test-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function credentialsFile(home: string): string {
  return join(home, "squid", "credentials.json");
}

function writeProfiles(home: string, profiles: Json, mode = 0o600): void {
  mkdirSync(join(home, "squid"), { recursive: true });
  writeFileSync(credentialsFile(home), JSON.stringify(profiles), { mode });
}

function bridgeEnv(home: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, APPDATA: home, ...extra };
}

function startBridge(t: TestContext, args: string[], home: string, env: Record<string, string> = {}): Bridge {
  const child: ChildProcess = spawn(process.execPath, [script, ...args], { env: bridgeEnv(home, env), stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill());

  let stderr = "";
  let stdout = "";
  child.stderr!.on("data", (chunk) => (stderr += chunk));

  const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
  const exited = new Promise<number>((resolve) => child.on("exit", (code) => resolve(code ?? -1)));

  return {
    send: (message) => child.stdin!.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`),
    next: async () => {
      const line = (await lines.next()).value as string;
      stdout += `${line}\n`;
      return JSON.parse(line);
    },
    exit: () => (child.stdin!.end(), exited),
    stderr: () => stderr,
    stdout: () => stdout
  };
}

function envBridge(t: TestContext, squid: FakeSquid, args: string[] = []): Bridge {
  return startBridge(t, args, configHome(t), { SQUID_URL: squid.url, SQUID_API_KEY: apiKey });
}

function request(id: number, method: string, params: Json = {}): Json {
  return { jsonrpc: "2.0", id, method, params };
}

function runCli(args: string[], home: string, input: string, env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { env: bridgeEnv(home, env) });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("exit", (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.end(input);
  });
}

// ── Forwarding ───────────────────────────────────────────────────────

test("forwards a request and writes Squid's JSON answer with the same id", async (t) => {
  const squid = await fakeSquid(t);
  const bridge = envBridge(t, squid);

  bridge.send(request(7, "tools/list"));

  assert.deepEqual(await bridge.next(), result(7, { method: "tools/list" }));
  const headers = squid.received[0].headers;
  assert.equal(headers["x-api-key"], apiKey);
  assert.equal(headers["content-type"], "application/json");
  assert.equal(headers.accept, "application/json, text/event-stream");
  assert.equal(headers["x-space-id"], undefined);
  assert.equal(headers.origin, undefined, "Squid refuses requests whose Origin its CORS policy does not allow");
  assert.equal(await bridge.exit(), 0);
});

test("writes every event of an SSE answer, in order", async (t) => {
  const squid = await fakeSquid(t, (body, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}\n\n`);
    res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 2 } })}\r\n\r\n`);
    res.end(`id: 3\ndata: ${JSON.stringify(result(body.id, { done: true }))}\n\n`);
  });
  const bridge = envBridge(t, squid);

  bridge.send(request(1, "tools/call"));

  assert.equal((await bridge.next()).params.progress, 1);
  assert.equal((await bridge.next()).params.progress, 2);
  assert.deepEqual(await bridge.next(), result(1, { done: true }));
});

test("forwards a notification and writes nothing for the 202", async (t) => {
  const squid = await fakeSquid(t);
  const bridge = envBridge(t, squid);

  bridge.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  bridge.send(request(2, "ping"));

  assert.deepEqual(await bridge.next(), result(2, { method: "ping" }));
  assert.equal(await bridge.exit(), 0);
  assert.equal(squid.received[0].body.method, "notifications/initialized");
  assert.equal(bridge.stdout().trim().split("\n").length, 1);
});

test("answers a fast request while a slow one is still waiting", async (t) => {
  const squid = await fakeSquid(t, async (body, res) => {
    if (body.method === "slow") await new Promise((resolve) => setTimeout(resolve, 500));
    echo(body, res);
  });
  const bridge = envBridge(t, squid);

  bridge.send(request(1, "slow"));
  bridge.send(request(2, "fast"));

  assert.equal((await bridge.next()).id, 2);
  assert.equal((await bridge.next()).id, 1);
});

test("waits for answers in flight before exiting when stdin closes", async (t) => {
  const squid = await fakeSquid(t, async (body, res) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    echo(body, res);
  });
  const bridge = envBridge(t, squid);

  bridge.send(request(1, "slow"));
  const exited = bridge.exit();

  assert.equal((await bridge.next()).id, 1);
  assert.equal(await exited, 0);
});

test("sends the negotiated MCP-Protocol-Version on every request after initialize", async (t) => {
  const squid = await fakeSquid(t, (body, res) => (body.method === "initialize" ? sendJson(res, result(body.id, { protocolVersion: "2026-07-28" })) : echo(body, res)));
  const bridge = envBridge(t, squid);

  bridge.send(request(1, "initialize", { protocolVersion: "2026-07-28" }));
  await bridge.next();
  bridge.send(request(2, "tools/list"));
  await bridge.next();

  assert.equal(squid.received[0].headers["mcp-protocol-version"], undefined);
  assert.equal(squid.received[1].headers["mcp-protocol-version"], "2026-07-28");
});

test("holds messages sent right behind initialize until its answer names the protocol version", async (t) => {
  const squid = await fakeSquid(t, async (body, res) => {
    if (body.method !== "initialize") return echo(body, res);
    await new Promise((resolve) => setTimeout(resolve, 300));
    sendJson(res, result(body.id, { protocolVersion: "2025-11-25" }));
  });
  const bridge = envBridge(t, squid);

  bridge.send(request(1, "initialize"));
  bridge.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  bridge.send(request(2, "tools/list"));
  await bridge.next();
  await bridge.next();

  assert.deepEqual(squid.received.map((r) => r.headers["mcp-protocol-version"]), [undefined, "2025-11-25", "2025-11-25"]);
});

test("answers a batch's requests", async (t) => {
  const squid = await fakeSquid(t, (body, res) => sendJson(res, (body as unknown as Json[]).map((m) => result(m.id, {}))));
  const bridge = envBridge(t, squid);

  bridge.send([request(1, "a"), request(2, "b")]);

  assert.deepEqual(await bridge.next(), [result(1, {}), result(2, {})]);
});

test("answers a line that is not JSON with a parse error", async (t) => {
  const squid = await fakeSquid(t);
  const bridge = envBridge(t, squid);

  bridge.send("not json");

  const reply = await bridge.next();
  assert.equal(reply.id, null);
  assert.equal(reply.error.code, -32700);
});

// ── Failures ─────────────────────────────────────────────────────────

test("turns a 401 into a JSON-RPC error with the same id that never shows the key", async (t) => {
  const squid = await fakeSquid(t, (_, res) => res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end());
  const bridge = envBridge(t, squid);

  bridge.send(request(5, "tools/list"));

  const reply = await bridge.next();
  assert.equal(reply.id, 5);
  assert.match(reply.error.message, /rejected the API key.*squid-mcp login/);
  assert.equal(await bridge.exit(), 0);
  assert.ok(!bridge.stdout().includes(apiKey) && !bridge.stderr().includes(apiKey));
});

test("turns a 403 into a JSON-RPC error naming permission or origin", async (t) => {
  const squid = await fakeSquid(t, (_, res) => res.writeHead(403).end());
  const bridge = envBridge(t, squid);

  bridge.send(request(6, "tools/call"));

  assert.match((await bridge.next()).error.message, /403.*permission.*origin/);
});

test("redacts the key from a server error that echoes it", async (t) => {
  const squid = await fakeSquid(t, (_, res) => res.writeHead(500, { "Content-Type": "text/plain" }).end(`boom: bad key ${apiKey}`));
  const bridge = envBridge(t, squid);

  bridge.send(request(3, "tools/list"));

  const reply = await bridge.next();
  assert.equal(reply.id, 3);
  assert.match(reply.error.message, /HTTP 500/);
  assert.equal(await bridge.exit(), 0);
  assert.ok(!bridge.stdout().includes(apiKey) && !bridge.stderr().includes(apiKey));
  assert.match(bridge.stderr(), /boom: bad key \[redacted\]/);
});

test("answers with an error when Squid cannot be reached", async (t) => {
  const bridge = startBridge(t, ["--url", "http://127.0.0.1:1"], configHome(t), { SQUID_API_KEY: apiKey });

  bridge.send(request(4, "tools/list"));

  const reply = await bridge.next();
  assert.equal(reply.id, 4);
  assert.match(reply.error.message, /Could not talk to Squid at http:\/\/127\.0\.0\.1:1\/mcp/);
});

test("answers with an error when an SSE stream ends without the response", async (t) => {
  const squid = await fakeSquid(t, (_, res) => res.writeHead(200, { "Content-Type": "text/event-stream" }).end());
  const bridge = envBridge(t, squid);

  bridge.send(request(8, "tools/call"));

  assert.match((await bridge.next()).error.message, /without answering/);
});

// ── Credentials ──────────────────────────────────────────────────────

test("reads the profile named by --profile, with its URL, key and space", async (t) => {
  const prod = await fakeSquid(t);
  const staging = await fakeSquid(t);
  const home = configHome(t);
  writeProfiles(home, { default: { url: prod.url, apiKey: "prod-key" }, staging: { url: `${staging.url}/mcp/`, apiKey: "staging-key", spaceId: 3 } });

  // An explicit --profile wins over a shell's SQUID_API_KEY, so that key never reaches another profile's server.
  const bridge = startBridge(t, ["--profile", "staging"], home, { SQUID_API_KEY: apiKey });
  bridge.send(request(1, "tools/list"));
  await bridge.next();

  assert.equal(prod.received.length, 0);
  assert.equal(staging.received[0].headers["x-api-key"], "staging-key");
  assert.equal(staging.received[0].headers["x-space-id"], "3");
});

test("reads the default profile when no key is in the environment", async (t) => {
  const squid = await fakeSquid(t);
  const home = configHome(t);
  writeProfiles(home, { default: { url: squid.url, apiKey: "default-key" } });

  const bridge = startBridge(t, [], home);
  bridge.send(request(1, "tools/list"));
  await bridge.next();

  assert.equal(squid.received[0].headers["x-api-key"], "default-key");
});

test("refuses a credentials file other users can read", { skip: !posix }, async (t) => {
  const home = configHome(t);
  writeProfiles(home, { default: { url: "http://127.0.0.1:1", apiKey: "default-key" } }, 0o644);

  const { code, stderr } = await runCli([], home, "");

  assert.equal(code, 1);
  assert.match(stderr, /readable by other users; run `chmod 600/);
  assert.ok(!stderr.includes("default-key"));
});

test("names the missing profile and how to create it", async (t) => {
  const { code, stderr } = await runCli(["--profile", "prod"], configHome(t), "");

  assert.equal(code, 1);
  assert.match(stderr, /no profile "prod".*login --profile prod/);
});

test("login checks the key against Squid, then saves the profile readable only by its owner", async (t) => {
  const squid = await fakeSquid(t);
  const home = configHome(t);

  const { code, stdout, stderr } = await runCli(["login", "--profile", "staging", "--url", `${squid.url}/`, "--space", "2"], home, `${apiKey}\n`);

  assert.equal(code, 0, stderr);
  assert.equal(squid.received[0].body.method, "initialize");
  assert.equal(squid.received[0].headers["x-api-key"], apiKey);
  assert.deepEqual(JSON.parse(readFileSync(credentialsFile(home), "utf8")), { staging: { url: squid.url, apiKey, spaceId: 2 } });
  if (posix) assert.equal(statSync(credentialsFile(home)).mode & 0o777, 0o600);
  assert.ok(!stdout.includes(apiKey) && !stderr.includes(apiKey));
});

test("login keeps the other profiles and logout removes only the named one", async (t) => {
  const squid = await fakeSquid(t);
  const home = configHome(t);
  writeProfiles(home, { default: { url: "http://other", apiKey: "default-key" } });

  await runCli(["login", "--profile", "staging", "--url", squid.url], home, `${apiKey}\n`);
  await runCli(["logout"], home, "");

  assert.deepEqual(Object.keys(JSON.parse(readFileSync(credentialsFile(home), "utf8"))), ["staging"]);
});

test("login saves nothing when Squid rejects the key", async (t) => {
  const squid = await fakeSquid(t, (_, res) => res.writeHead(401).end());
  const home = configHome(t);

  const { code, stderr } = await runCli(["login", "--url", squid.url], home, `${apiKey}\n`);

  assert.equal(code, 1);
  assert.match(stderr, /rejected the API key/);
  assert.ok(!stderr.includes(apiKey));
  assert.ok(!existsSync(credentialsFile(home)));
});
