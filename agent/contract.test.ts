// Contract tests: the runner's client and the fake Squid server are checked against bodies recorded from the real Squid server
// (agent/testing/examples/*.json, copied from the server side's examples of PROTOCOL.md).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { SquidApi, ApiError, RunnerRevokedError } from "./api.ts";
import { FakeSquid, pairingCode } from "./testing/fake-squid.ts";

type Example = { request: { method: string; path: string; headers: Record<string, string>; body: any }; response: { status: number; body: any } };

const dir = join(dirname(fileURLToPath(import.meta.url)), "testing", "examples");
const examples = new Map<string, Example>(readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => [f.replace(/\.json$/, ""), JSON.parse(readFileSync(join(dir, f), "utf8"))]));
const example = (name: string): Example => examples.get(name) as Example;

// The kinds and nesting of a JSON value, without its values; `code` is skipped because the examples carry a placeholder there.
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.length === 0 ? [] : [shape(value[0])];
  if (value === null) return "null";
  if (typeof value !== "object") return typeof value;

  return Object.fromEntries(Object.keys(value as object).filter((k) => k !== "code").sort().map((k) => [k, shape((value as Record<string, unknown>)[k])]));
}

// A server that answers every request with what the example recorded, and remembers what it was asked.
async function replay(t: any, recorded: Example) {
  const seen: { method?: string; url?: string; headers: any; body: any }[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: text ? JSON.parse(text) : undefined });
    res.writeHead(recorded.response.status, { "Content-Type": "application/json" }).end(JSON.stringify(recorded.response.body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  return { seen, api: new SquidApi({ server: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: "sqr_test", version: "0.1.0" }) };
}

test("the examples are all there", () => {
  for (const name of ["pair", "pair-code-wrong", "pair-code-used", "presence", "work", "work-unauthorized", "text", "heartbeat", "finish"]) assert.ok(examples.has(name), name);
});

// ── The client reads what the real server sends ──────────────────────

test("pair: the client sends the recorded request shape and reads id and token", async (t) => {
  const { api, seen } = await replay(t, example("pair"));
  const body = example("pair").request.body;

  const paired = await api.pair({ code: body.code, name: body.name, platform: body.platform, version: body.version });

  assert.deepEqual(shape(seen[0].body), shape(body));
  assert.equal(seen[0].method, "POST");
  assert.deepEqual(Object.keys(paired).sort(), ["id", "token"]);
});

for (const name of ["pair-code-wrong", "pair-code-used"]) {
  test(`${name}: the client raises RunnerPairingInvalid and does not retry`, async (t) => {
    const { api } = await replay(t, example(name));

    await assert.rejects(api.pair({ code: "X", name: "n", platform: "p", version: "v" }), (e: ApiError) => e.errorKind === "RunnerPairingInvalid" && e.status === 401 && !e.retryable && /pairing code/.test(e.message));
  });
}

test("presence: the client sends the recorded shape and reads owner and protocol", async (t) => {
  const { api, seen } = await replay(t, example("presence"));

  const me = await api.announce(example("presence").request.body);

  assert.deepEqual(shape(seen[0].body), shape(example("presence").request.body));
  assert.equal(seen[0].method, "PUT");
  assert.equal(seen[0].headers["x-squid-runner-token"], "sqr_test");
  assert.deepEqual(Object.keys(me).sort(), ["id", "minProtocol", "owner", "protocol"]);
});

test("work: an empty answer is no run", async (t) => {
  const { api, seen } = await replay(t, example("work"));

  assert.equal(await api.work(0), null);
  assert.equal(seen[0].url, example("work").request.path);
});

test("work: RunnerTokenInvalid stops the runner like a revocation", async (t) => {
  const { api } = await replay(t, example("work-unauthorized"));

  await assert.rejects(api.work(0), (e: RunnerRevokedError) => e instanceof RunnerRevokedError && e.errorKind === "RunnerTokenInvalid");
});

for (const [name, call] of [
  ["text", (api: SquidApi, ex: Example) => api.text(ex.request.path.split("/")[6], ex.request.body)],
  ["heartbeat", (api: SquidApi, ex: Example) => api.heartbeat(ex.request.path.split("/")[6], ex.request.body.attempt)],
  ["finish", (api: SquidApi, ex: Example) => api.finish(ex.request.path.split("/")[6], ex.request.body)]
] as const) {
  test(`${name}: the client sends the recorded request shape and path, and RunnerRevoked is a revocation`, async (t) => {
    const ex = example(name);
    const { api, seen } = await replay(t, ex);

    await assert.rejects(call(api, ex), RunnerRevokedError);

    assert.deepEqual(shape(seen[0].body), shape(ex.request.body));
    assert.equal(seen[0].url, ex.request.path);
    assert.equal(seen[0].method, "POST");
  });
}

// ── The fake server answers the way the real one does ────────────────

async function fake(t: any) {
  const squid = await FakeSquid.start();
  t.after(() => squid.stop());
  const call = async (ex: Example, over: { token?: string; body?: unknown } = {}) => {
    const response = await fetch(`${squid.url}${ex.request.path}`, { method: ex.request.method, headers: { "Content-Type": "application/json", ...(ex.request.headers["X-Squid-Runner-Token"] ? { "X-Squid-Runner-Token": over.token ?? squid.runnerToken } : {}) }, body: ex.request.body === null ? undefined : JSON.stringify(over.body ?? ex.request.body) });
    return { status: response.status, body: await response.json() };
  };
  return { squid, call };
}

test("the fake answers pair with the recorded shape", async (t) => {
  const { call } = await fake(t);

  const answer = await call(example("pair"), { body: { ...example("pair").request.body, code: pairingCode } });

  assert.equal(answer.status, example("pair").response.status);
  assert.deepEqual(shape(answer.body), shape(example("pair").response.body));
});

for (const name of ["pair-code-wrong", "pair-code-used"]) {
  test(`the fake answers ${name} with the recorded shape and errorKind`, async (t) => {
    const { call } = await fake(t);

    const answer = await call(example(name));

    assert.equal(answer.status, example(name).response.status);
    assert.deepEqual(shape(answer.body), shape(example(name).response.body));
    assert.equal(answer.body.errorKind, example(name).response.body.errorKind);
  });
}

test("the fake answers presence with the recorded shape", async (t) => {
  const { call } = await fake(t);

  const answer = await call(example("presence"));

  assert.deepEqual(shape(answer.body), shape(example("presence").response.body));
});

test("the fake answers an empty work poll with the recorded shape", async (t) => {
  const { call } = await fake(t);

  const answer = await call(example("work"));

  assert.deepEqual(shape(answer.body), shape(example("work").response.body));
});

test("the fake answers a wrong runner token with RunnerTokenInvalid as recorded", async (t) => {
  const { call } = await fake(t);

  const answer = await call(example("work-unauthorized"), { token: "sqr_wrong" });

  assert.equal(answer.status, 401);
  assert.deepEqual(shape(answer.body), shape(example("work-unauthorized").response.body));
  assert.equal(answer.body.errorKind, "RunnerTokenInvalid");
});

for (const name of ["text", "heartbeat", "finish"]) {
  test(`the fake answers ${name} after revocation with the recorded shape and RunnerRevoked`, async (t) => {
    const { squid, call } = await fake(t);
    squid.revoked = true;

    const answer = await call(example(name));

    assert.equal(answer.status, 401);
    assert.deepEqual(shape(answer.body), shape(example(name).response.body));
    assert.equal(answer.body.errorKind, "RunnerRevoked");
  });
}

test("a successful run call in the fake has the same envelope fields as the real server's successes", async (t) => {
  const { squid, call } = await fake(t);
  const run = squid.enqueue();

  const answer = await call({ ...example("heartbeat"), request: { ...example("heartbeat").request, path: `/api/v2/assistant-runners/me/runs/${run.id}/heartbeat` } });

  assert.deepEqual(Object.keys(answer.body).sort(), Object.keys(example("work").response.body).sort());
  assert.deepEqual(answer.body.data, { status: "Running" });
});
