// The runner's client for Squid's runner endpoints: envelope, credentials, errors, retries.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:https";
import { SquidApi, ApiError, RunnerRevokedError, CertificateError, retrying, backoffDelay, parseServer, mcpUrlFor, isLocalHost, assertSafeTls } from "./api.ts";
import { FakeSquid, pairingCode } from "./testing/fake-squid.ts";
import { selfSigned } from "./testing/self-signed.ts";

async function setup(t: any) {
  const squid = await FakeSquid.start();
  t.after(() => squid.stop());
  return { squid, api: new SquidApi({ server: squid.url, token: squid.runnerToken, version: "0.1.0" }) };
}

const noSleep = async () => {};

test("pairing exchanges the code for a runner id and token without sending a token", async (t) => {
  const { squid } = await setup(t);
  const api = new SquidApi({ server: squid.url, version: "0.1.0" });

  const paired = await api.pair({ code: pairingCode, name: "Mars's MacBook", platform: "darwin-arm64", version: "0.1.0" });

  assert.deepEqual(paired, { id: squid.runnerId, token: squid.runnerToken });
  assert.equal(squid.requests[0].headers["x-squid-runner-token"], undefined);
  assert.deepEqual(squid.pairings[0], { code: pairingCode, name: "Mars's MacBook", platform: "darwin-arm64", version: "0.1.0" });
});

test("a wrong or used pairing code is a RunnerPairingInvalid error that is not retried", async (t) => {
  const { squid } = await setup(t);
  const api = new SquidApi({ server: squid.url, version: "0.1.0" });

  await assert.rejects(api.pair({ code: "WRONG-CODE", name: "n", platform: "p", version: "v" }), (error: ApiError) => error.errorKind === "RunnerPairingInvalid" && error.status === 401 && !error.retryable);
});

test("announce sends the runner token and returns who the runner works for", async (t) => {
  const { squid, api } = await setup(t);

  const me = await api.announce({ name: "n", platform: "p", version: "0.1.0", harnesses: [] });

  assert.deepEqual(me, { id: squid.runnerId, owner: "Mars", protocol: 1, minProtocol: 1 });
  assert.equal(squid.requests[0].headers["x-squid-runner-token"], squid.runnerToken);
  assert.equal(squid.requests[0].method, "PUT");
});

test("work returns the run, or null when there is none", async (t) => {
  const { squid, api } = await setup(t);

  assert.equal(await api.work(25), null);
  const queued = squid.enqueue();
  assert.equal((await api.work(25))?.id, queued.id);
  assert.equal(squid.requests.at(-1)?.path.endsWith("/me/work"), true);
});

test("work asks for the long-poll wait in the query string", async (t) => {
  const { squid, api } = await setup(t);

  await api.work(25);

  assert.match(squid.requests[0].url, /\/me\/work\?wait=25$/);
});

test("a revoked runner is a RunnerRevokedError", async (t) => {
  const { squid, api } = await setup(t);
  squid.revoked = true;

  await assert.rejects(api.announce({ name: "n", platform: "p", version: "v", harnesses: [] }), RunnerRevokedError);
});

test("server errors, 429 and a dropped connection are retryable; other 4xx are not", async (t) => {
  const { squid, api } = await setup(t);

  squid.fail(/me$/, 503);
  await assert.rejects(api.announce({ name: "n", platform: "p", version: "v", harnesses: [] }), (e: ApiError) => e.retryable && e.status === 503);
  squid.fail(/me$/, 429, 1, { headers: { "Retry-After": "2" } });
  await assert.rejects(api.announce({ name: "n", platform: "p", version: "v", harnesses: [] }), (e: ApiError) => e.retryable && e.retryAfterMs === 2000);
  squid.fail(/me$/, 400);
  await assert.rejects(api.announce({ name: "n", platform: "p", version: "v", harnesses: [] }), (e: ApiError) => !e.retryable);

  const port = await squid.cutOff();
  await assert.rejects(api.announce({ name: "n", platform: "p", version: "v", harnesses: [] }), (e: ApiError) => e.retryable && e.status === 0);
  await squid.restart(port);
});

test("a redirect is an error and the token is not sent on", async (t) => {
  const redirector = createRedirect();
  const server = await redirector.listen();
  t.after(() => redirector.close());
  const api = new SquidApi({ server, token: "sqr_secret", version: "0.1.0" });

  await assert.rejects(api.announce({ name: "n", platform: "p", version: "v", harnesses: [] }), (e: ApiError) => /redirect/i.test(e.message) && !e.retryable);
  assert.equal(redirector.followed(), false);
});

import { createServer as createHttp } from "node:http";
function createRedirect() {
  let followed = false;
  const target = createHttp((req, res) => ((followed = true), res.end("{}")));
  const server = createHttp((req, res) => res.writeHead(307, { Location: `http://127.0.0.1:${(target.address() as any).port}/stolen` }).end());

  return {
    listen: async () => {
      await new Promise<void>((r) => target.listen(0, "127.0.0.1", r));
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      return `http://127.0.0.1:${(server.address() as any).port}`;
    },
    close: () => (server.close(), target.close()),
    followed: () => followed
  };
}

// ── Retrying ─────────────────────────────────────────────────────────

test("backoff doubles from one second up to thirty, with jitter that stays within a fifth", () => {
  for (const [attempt, base] of [[0, 1000], [1, 2000], [2, 4000], [3, 8000], [4, 16000], [5, 30000], [9, 30000]]) {
    for (const random of [0, 0.5, 1]) {
      const delay = backoffDelay(attempt, random);
      assert.ok(delay >= base * 0.8 - 1 && delay <= base * 1.2 + 1, `${attempt}:${delay}`);
    }
  }
});

test("retrying repeats a retryable failure, waiting as long as the server asked, and then returns the result", async () => {
  let calls = 0;
  const waits: number[] = [];

  const result = await retrying(async () => {
    if (++calls < 3) throw new ApiError(429, "TooMany", "slow down", 5000);
    return "ok";
  }, { sleep: async (ms) => void waits.push(ms), random: () => 0.5 });

  assert.equal(result, "ok");
  assert.equal(calls, 3);
  assert.deepEqual(waits, [5000, 5000]);
});

test("retrying stops at once on an error that is not retryable", async () => {
  let calls = 0;

  await assert.rejects(retrying(async () => { calls++; throw new ApiError(400, "Bad", "no"); }, { sleep: noSleep }), ApiError);
  assert.equal(calls, 1);
});

test("retrying reports each wait and stops when aborted", async () => {
  const controller = new AbortController();
  const notes: string[] = [];
  let calls = 0;

  await assert.rejects(retrying(async () => { calls++; if (calls === 2) controller.abort(); throw new ApiError(503, "x", "down"); }, { signal: controller.signal, sleep: noSleep, onRetry: (error) => notes.push(error.message) }), /abort/i);
  assert.equal(calls, 2);
  assert.equal(notes.length, 1);
});

test("retrying gives up after the attempt limit when one is set", async () => {
  let calls = 0;

  await assert.rejects(retrying(async () => { calls++; throw new ApiError(503, "x", "down"); }, { sleep: noSleep, attempts: 3 }), ApiError);
  assert.equal(calls, 3);
});

// ── Addresses and certificates ───────────────────────────────────────

test("the server address is reduced to its origin plus an optional path prefix", () => {
  assert.equal(parseServer("https://squid.example.com/").base, "https://squid.example.com");
  assert.equal(parseServer("https://squid.example.com").origin, "https://squid.example.com");
  assert.equal(parseServer("https://squid.example.com/squid/").base, "https://squid.example.com/squid");
  assert.equal(parseServer("http://localhost:5098").origin, "http://localhost:5098");
});

test("an address that is not http(s), or carries credentials or a query, is refused", () => {
  for (const bad of ["ftp://x", "squid.example.com", "https://user:pw@x.com", "https://x.com/?a=1", "file:///etc/passwd", "", "javascript:alert(1)"]) assert.throws(() => parseServer(bad), /address|http/i, bad);
});

test("only loopback names count as local for the http warning", () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]", "squid.localhost", "127.1.2.3"]) assert.equal(isLocalHost(host), true, host);
  for (const host of ["squid.example.com", "192.168.1.5", "10.0.0.1", "localhost.example.com", "evil-localhost", "example.localhost.com"]) assert.equal(isLocalHost(host), false, host);
});

test("certificate checking cannot be switched off through the environment", () => {
  assert.throws(() => assertSafeTls({ NODE_TLS_REJECT_UNAUTHORIZED: "0" }), /certificate/i);
  assert.doesNotThrow(() => assertSafeTls({ NODE_TLS_REJECT_UNAUTHORIZED: "1" }));
  assert.doesNotThrow(() => assertSafeTls({}));
});

test("a certificate that cannot be verified is a CertificateError, never retried and never ignored", async (t) => {
  const server = createServer({ key: selfSigned.key, cert: selfSigned.cert }, (req, res) => res.end("{}"));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const api = new SquidApi({ server: `https://127.0.0.1:${(server.address() as any).port}`, token: "sqr_x", version: "0.1.0" });

  await assert.rejects(api.announce({ name: "n", platform: "p", version: "v", harnesses: [] }), (error: CertificateError) => error instanceof CertificateError && !error.retryable && /certificate/i.test(error.message));
});

test("the MCP address is always the paired server's own, base path included", () => {
  assert.equal(mcpUrlFor(parseServer("https://squid.example.com")), "https://squid.example.com/mcp");
  assert.equal(mcpUrlFor(parseServer("https://squid.example.com/squid/")), "https://squid.example.com/squid/mcp");
  assert.equal(mcpUrlFor(parseServer("http://127.0.0.1:5098")), "http://127.0.0.1:5098/mcp");
});
