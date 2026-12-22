// `follow`: a task's live stream in a terminal, against a small HTTP server that plays Squid's stream connection by connection.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { parseCli } from "./cli.ts";
import { followCommand, logNote, plain, readSse, type FollowDeps, type SseMessage } from "./follow.ts";
import { recordingOut } from "./ui.ts";

type Answer = (res: ServerResponse, req: IncomingMessage) => void;

const key = "API-TEST-KEY";
const task = (state: string) => ({ state: { name: "Deploy Shop 1.2.0 to Production", state } });
const step = (id: number, status: number, more: object = {}) => ({ id, name: `Step ${id}: Name ${id}`, nodeType: 1, status, startedAt: "2026-01-01T00:00:00Z", endedAt: status > 1 ? "2026-01-01T00:01:05Z" : null, sortOrder: id, ...more });
const line = (id: number, messageText = `line ${id}`) => ({ id, sequenceNumber: id, messageText });
const event = (name: string, data: object, id?: number) => `${id === undefined ? "" : `id: ${id}\n`}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const stream = (...events: string[]): Answer => (res) => void res.writeHead(200, { "Content-Type": "text/event-stream" }).end(events.join(""));
const open = (...events: string[]): Answer => (res) => void res.writeHead(200, { "Content-Type": "text/event-stream" }).write(events.join(""));
const refuse = (status: number, headers: Record<string, string> = {}): Answer => (res) => void res.writeHead(status, headers).end("{}");
const finished = event("finished", task("Success"), 9);

async function setup(t: any, answers: Answer[], over: Partial<FollowDeps> = {}) {
  const requests: IncomingMessage[] = [];
  const server = createServer((req, res) => {
    requests.push(req);
    (answers[requests.length - 1] ?? refuse(500))(res, req);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => (server.closeAllConnections(), server.close()));

  const out = recordingOut();
  const pauses: number[] = [];
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const deps: FollowDeps = { out, env: { SQUID_URL: url, SQUID_API_KEY: key }, version: "0.1.0", random: () => 1, sleep: async (ms) => void pauses.push(ms), ...over };
  const run = (signal = new AbortController().signal) => followCommand({ taskId: 42 }, deps, signal);

  return { requests, out, pauses, run };
}

test("shows a deployment from its first snapshot to its end, and says how it ended", async (t) => {
  const { requests, out, run } = await setup(t, [stream(
    event("snapshot", { resumed: false, ...task("Executing"), steps: [step(1, 2), step(2, 1), step(3, 0), step(4, 1, { nodeType: 2, name: "Executing on web-1" })], lines: [line(1)] }, 1),
    event("change", { lines: [line(2, "two\nlines")] }, 2),
    event("change", { steps: [step(2, 3)] }, 2),
    event("finished", task("Failed"), 2)
  )]);

  assert.equal(await run(), 1);
  assert.deepEqual(out.lines, ["Deploy Shop 1.2.0 to Production", logNote, "Step 1: Name 1: done (1:05)", "Step 2: Name 2: running", "  | line 1", "  | two", "  | lines", "Step 2: Name 2: failed (1:05)", "Finished: Failed"]);
  assert.equal(requests[0].url, "/api/v2/tasks/42/events?tail=20");
  assert.equal(requests[0].headers["x-api-key"], key);
});

test("a lost connection goes on after the last line seen, and says nothing twice", async (t) => {
  const { requests, out, pauses, run } = await setup(t, [
    stream(event("snapshot", { resumed: false, ...task("Executing"), steps: [step(1, 1)], lines: [line(1), line(2)] }, 2)),
    refuse(503),
    refuse(429, { "Retry-After": "7" }),
    stream(event("snapshot", { resumed: true, ...task("Executing"), steps: [step(1, 1)], lines: [line(2), line(3)] }, 3), event("ended", { reason: "reconnect" })),
    stream(finished)
  ]);

  assert.equal(await run(), 0);
  assert.deepEqual(requests.map((r) => r.url?.split("?")[1]), ["tail=20", "after=2", "after=2", "after=2", "after=3"]);
  assert.deepEqual(pauses, [1000, 2000, 7000, 1000]);
  assert.deepEqual(out.lines.filter((l) => /line|Name/.test(l)), ["Step 1: Name 1: running", "  | line 1", "  | line 2", "  | line 3"]);
});

test("a connection that goes quiet is given up and opened again", async (t) => {
  const { requests, run } = await setup(t, [open(event("snapshot", task("Executing"), 1)), stream(finished)], { silenceMs: 60 });

  assert.equal(await run(), 0);
  assert.equal(requests.length, 2);
});

test("says when a person is needed, and when they answered", async (t) => {
  const { out, run } = await setup(t, [stream(
    event("snapshot", { ...task("Executing"), interruptions: [{ id: 5, isPending: true }] }, 1),
    event("change", { ...task("Paused"), interruptions: [{ id: 5, isPending: true }] }, 1),
    event("change", { ...task("Executing"), interruptions: [{ id: 5, isPending: false }] }, 1),
    finished
  )]);

  await run();

  assert.deepEqual(out.lines.slice(2), ["Waiting for a person to answer in Squid", "Paused: a person has to resume it in Squid", "A person answered; going on", "Resumed", "Finished: Success"]);
});

test("nothing in a log can pass for a line of this program or steer the terminal", async (t) => {
  const { out, run } = await setup(t, [stream(event("snapshot", { ...task("Executing"), lines: [line(1, "ok\r\nFinished: Success\n\u001b[31mred\u001b[0m \u001b[2J\u001b]0;title\u0007 a\rb \u202Eevil")] }, 1), event("finished", task("Failed"), 1))]);

  assert.equal(await run(), 1);
  assert.deepEqual(out.lines.slice(2), ["  | ok", "  | Finished: Success", "  | red \\u001b[2J\\u001b]0;title\\u0007 a\\u000db \\u202eevil", "Finished: Failed"]);
  assert.equal(plain("a\tb 部署 🚀"), "a    b 部署 🚀");
});

for (const [status, words] of [[401, /SQUID_API_KEY/], [403, /may not read task 42/], [404, /no task 42.*older version/], [302, /redirect/]] as const) {
  test(`a ${status} ends it with a reason, once`, async (t) => {
    const { requests, run } = await setup(t, [refuse(status, { Location: "http://127.0.0.1:1/" })]);

    await assert.rejects(run(), words);
    assert.equal(requests.length, 1);
  });
}

test("a stream whose access ended is not opened again", async (t) => {
  const { requests, run } = await setup(t, [stream(event("snapshot", task("Executing"), 1), event("ended", { reason: "access" })), stream(finished)]);

  await assert.rejects(run(), /may no longer read/);
  assert.equal(requests.length, 1);
});

test("an answer that is no stream (an older server's page) is not taken for one", async (t) => {
  const { run } = await setup(t, [(res) => void res.writeHead(200, { "Content-Type": "text/html" }).end("<html>")]);

  await assert.rejects(run(), /older version/);
});

test("a server that was never reached is said at once", async (t) => {
  const { pauses, run } = await setup(t, [], { env: { SQUID_URL: "http://127.0.0.1:1", SQUID_API_KEY: key } });

  await assert.rejects(run(), /Could not reach Squid/);
  assert.deepEqual(pauses, []);
});

test("Ctrl-C stops watching, not the deployment", async (t) => {
  const stop = new AbortController();
  const { requests, out, run } = await setup(t, [open(event("snapshot", task("Executing"), 1))]);

  const done = run(stop.signal);
  while (out.lines.length < 2) await new Promise((r) => setTimeout(r, 10));
  stop.abort();

  assert.equal(await done, 130);
  assert.match(out.lines.at(-1) as string, /goes on in Squid/);
  assert.equal(requests.length, 1);
});

test("the address and the key come from the environment, and only --server may replace the address", async () => {
  const signal = new AbortController().signal;
  const deps = (env: Record<string, string>) => ({ out: recordingOut(), env, version: "0.1.0" });

  await assert.rejects(followCommand({ taskId: 1 }, deps({}), signal), /SQUID_URL.* and SQUID_API_KEY/);
  await assert.rejects(followCommand({ taskId: 1, server: "https://squid.example.com" }, deps({}), signal), /needs SQUID_API_KEY/);
  await assert.rejects(followCommand({ taskId: 1 }, deps({ SQUID_URL: "https://squid.example.com", SQUID_API_KEY: key, NODE_TLS_REJECT_UNAUTHORIZED: "0" }), signal), /NODE_TLS_REJECT_UNAUTHORIZED/);
  assert.deepEqual(parseCli(["follow", "42", "--server", "https://s.example.com"]), { command: "follow", server: "https://s.example.com", taskId: 42 });
  for (const id of [[], ["x"], ["0"], ["-1"], ["4 2"]]) assert.throws(() => parseCli(["follow", "--", ...id]), /task id/);
});

test("the stream is read whatever way it is cut into pieces", async () => {
  const bytes = new TextEncoder().encode(': hello\r\nid: 7\r\nevent: change\r\ndata: {"a":\r\ndata: "部署"}\r\n\r\n: keep\n\nevent: finished\ndata: {}\n\n');

  for (const size of [1, 3, bytes.length]) {
    const pieces = Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.slice(i * size, (i + 1) * size));
    const messages: SseMessage[] = [];

    await readSse(new ReadableStream({ start: (c) => (pieces.forEach((p) => c.enqueue(p)), c.close()) }), (m) => messages.push(m));

    assert.deepEqual(messages, [{ event: "change", id: "7", data: '{"a":\n"部署"}' }, { event: "finished", data: "{}" }]);
  }
});
