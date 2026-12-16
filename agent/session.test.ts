// One harness process and ACP session per conversation, started in isolation, with permissions answered by the policy.
import { test } from "node:test";
import assert from "node:assert/strict";
import { statSync, existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HarnessSessions, nudgeText, type OpenRequest } from "./session.ts";
import { TokenChannel } from "./channel.ts";
import { SessionStore } from "./store.ts";
import { parseDescriptor } from "./catalogue.ts";
import { AcpExitError } from "./acp.ts";
import { FakeSquid } from "./testing/fake-squid.ts";
import { fakeDescriptor, tempDir, writeScript, type Script } from "./testing/harness-fixture.ts";

const main = join(dirname(fileURLToPath(import.meta.url)), "main.ts");
const posix = process.platform !== "win32";
const conversation = "6d3b12c0-3864-4209-a0a4-465e41e972e4";
const secrets = { AWS_SECRET_ACCESS_KEY: "aws-secret-value", GITHUB_TOKEN: "gh-secret-value", ANTHROPIC_API_KEY: "anthropic-secret-value" };

async function rig(t: any, script: Script, over: { idleMs?: number; dir?: string; descriptor?: Record<string, unknown> } = {}) {
  const dir = over.dir ?? tempDir();
  const fake = writeScript(dir, script);
  const squid = await FakeSquid.start();
  const channel = await TokenChannel.start();
  const descriptor = parseDescriptor(fakeDescriptor(fake.script, over.descriptor));
  const run = squid.enqueue();
  squid.queue.length = 0;
  const sessions = new HarnessSessions({ dataDir: dir, channel, store: new SessionStore(dir), env: () => ({ ...process.env, ...secrets }), proxy: { command: process.execPath, args: [main] }, origin: squid.url, idleMs: over.idleMs });
  t.after(async () => { await sessions.closeAll(); channel.close(); await squid.stop(); });

  const request = (id = conversation): OpenRequest => ({ conversationId: id, descriptor, executable: process.execPath, systemPrompt: "SYS PROMPT", credentials: { runToken: run.runToken, mcpUrl: run.mcpUrl, spaceId: 1 } });
  return { dir, fake, squid, channel, descriptor, sessions, run, request };
}

const say = (...texts: string[]) => ({ turns: [{ steps: texts.map((text) => ({ text })) }] });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── Starting a harness (rules 1, 5, 6) ───────────────────────────────

test("the harness starts with its own settings, a short environment, and an empty private working folder", async (t) => {
  const { fake, sessions, request, dir } = await rig(t, say("hi"));

  const { live } = await sessions.open(request());
  const start = fake.of("start")[0];

  assert.deepEqual(start.argv.slice(-2), ["--isolated", "squid-agent"]);
  for (const name of Object.keys(secrets)) assert.equal(name in start.env, false, `${name} leaked into the harness`);
  assert.equal(start.cwd.endsWith(join("work", conversation)) || start.cwd.includes(conversation), true);
  assert.deepEqual(start.cwdEntries, []);
  if (posix) assert.equal(statSync(live.workdir).mode & 0o777, 0o700);
  assert.equal(live.workdir.startsWith(join(dir, "work")), true);
});

test("a descriptor's isolation environment is added to the harness's", async (t) => {
  const { fake, sessions, request } = await rig(t, say("hi"), { descriptor: { isolation: { args: ["--isolated"], env: { FAKE_CONFIG_DIR: "squid-agent" } } } });

  await sessions.open(request());

  assert.equal(fake.of("start")[0].env.FAKE_CONFIG_DIR, "squid-agent");
});

test("session/new gets the proxy as the only MCP server, named squid, with no token in its arguments or environment", async (t) => {
  const { fake, sessions, request, run, channel } = await rig(t, say("hi"));

  await sessions.open(request());
  const params = fake.of("session/new")[0].params;
  const server = params.mcpServers[0];

  assert.equal(params.mcpServers.length, 1);
  assert.equal(server.name, "squid");
  assert.equal(server.command, process.execPath);
  assert.deepEqual(server.args.slice(0, 2), [main, "mcp-proxy"]);
  assert.ok(server.args.includes(channel.address));
  assert.deepEqual(server.env, []);
  assert.equal(JSON.stringify(fake.entries()).includes(run.runToken), false, "the run token reached the harness");
  assert.equal(JSON.stringify(fake.entries()).includes("sqt_"), false);
});

test("the system prompt goes in the place the descriptor names", async (t) => {
  const { fake, sessions, request } = await rig(t, say("hi"));

  await sessions.open(request());

  assert.equal(fake.of("session/new")[0].params._meta.fake.systemPrompt.append, "SYS PROMPT");
});

test("the harness is told only what a client needs to say: no file system, no terminal", async (t) => {
  const { fake, sessions, request } = await rig(t, say("hi"));

  await sessions.open(request());
  const capabilities = fake.of("initialize")[0].params.clientCapabilities;

  assert.deepEqual(capabilities.fs ?? { readTextFile: false, writeTextFile: false }, { readTextFile: false, writeTextFile: false });
  assert.equal(capabilities.terminal ?? false, false);
});

test("a conversation id that is not a GUID is refused before anything is created", async (t) => {
  const { sessions, request, dir } = await rig(t, say("hi"));

  await assert.rejects(sessions.open(request("../../etc")), /not a valid id/);
  assert.equal(existsSync(join(dir, "work")), false);
});

test("two conversations get two processes and two separate folders", async (t) => {
  const { sessions, request, fake } = await rig(t, say("hi"));
  const other = "11111111-1111-4111-8111-111111111111";

  const a = await sessions.open(request());
  const b = await sessions.open(request(other));

  assert.notEqual(a.live.workdir, b.live.workdir);
  assert.equal(fake.of("start").length, 2);
});

// ── Reuse, idle, restart ─────────────────────────────────────────────

test("a conversation in use keeps its process: the second run reuses it", async (t) => {
  const { fake, sessions, request } = await rig(t, say("hi"));

  const first = await sessions.open(request());
  sessions.release(first.live);
  const second = await sessions.open(request());

  assert.equal(first.how, "new");
  assert.equal(second.how, "reused");
  assert.equal(second.live, first.live);
  assert.equal(fake.of("start").length, 1);
});

test("an idle session is closed after the idle time, its process stopped and its folder removed", async (t) => {
  const { sessions, request } = await rig(t, say("hi"), { idleMs: 80 });
  const { live } = await sessions.open(request());
  const pid = live.pid as number;

  sessions.release(live);
  await wait(300);

  assert.equal(existsSync(live.workdir), false);
  assert.throws(() => process.kill(pid, 0));
});

test("a session in use is not closed by the idle timer", async (t) => {
  const { sessions, request } = await rig(t, say("hi"), { idleMs: 60 });
  const { live } = await sessions.open(request());

  await wait(250);

  assert.equal(existsSync(live.workdir), true);
});

test("opening again after idle starts a new process that loads the stored session", async (t) => {
  const { fake, sessions, request } = await rig(t, say("hi"), { idleMs: 50 });
  const first = await sessions.open(request());
  sessions.release(first.live);
  await wait(250);

  const again = await sessions.open(request());

  assert.equal(again.how, "loaded");
  assert.equal(fake.of("session/load")[0].params.sessionId, first.live.sessionId);
  assert.equal(fake.of("session/load")[0].params.mcpServers[0].name, "squid");
});

test("after a runner restart (a new object over the same data folder) the session is loaded, not started over", async (t) => {
  const first = await rig(t, say("hi"));
  const opened = await first.sessions.open(first.request());
  await first.sessions.closeAll();

  const dir = first.dir;
  const sessions = new HarnessSessions({ dataDir: dir, channel: first.channel, store: new SessionStore(dir), env: () => process.env, proxy: { command: process.execPath, args: [main] }, origin: first.squid.url });
  t.after(() => sessions.closeAll());
  const again = await sessions.open(first.request());

  assert.equal(again.how, "loaded");
  assert.equal(again.live.sessionId, opened.live.sessionId);
});

test("history replayed while loading is not reported as new text", async (t) => {
  const first = await rig(t, say("The answer is 42."));
  const a = await first.sessions.open(first.request());
  await a.live.runTurn("question", () => {});
  await first.sessions.closeAll();

  const again = await first.sessions.open(first.request());
  const text: string[] = [];
  await again.live.runTurn("question two", (s) => text.push(s));

  assert.equal(again.how, "loaded");
  assert.equal(text.join("").includes("The answer is 42."), true, "the new answer is reported");
  assert.equal(text.filter((s) => s === "The answer is 42.").length, 1, "the replay of the old answer is not");
});

test("when the harness does not know the session any more, a new one is started and the caller is told", async (t) => {
  const first = await rig(t, say("hi"));
  const a = await first.sessions.open(first.request());
  await first.sessions.closeAll();
  const dir = first.dir;
  // The harness's own store is gone.
  await import("node:fs").then((fs) => fs.rmSync(join(dir, "harness-store"), { recursive: true, force: true }));

  const again = await first.sessions.open(first.request());

  assert.equal(again.how, "new");
  assert.notEqual(again.live.sessionId, a.live.sessionId);
  assert.equal(first.fake.of("session/load").length, 1);
});

test("a harness that cannot load sessions is never asked to", async (t) => {
  const { fake, sessions, request } = await rig(t, { loadSession: false, turns: [{ steps: [{ text: "x" }] }] }, { idleMs: 50 });
  const first = await sessions.open(request());
  sessions.release(first.live);
  await wait(250);

  const again = await sessions.open(request());

  assert.equal(again.how, "new");
  assert.equal(fake.of("session/load").length, 0);
});

test("a descriptor that says loadSession is false is respected even if the harness could", async (t) => {
  const { fake, sessions, request } = await rig(t, say("x"), { idleMs: 50, descriptor: { capabilities: { loadSession: false, cancel: true, usage: true } } });
  const first = await sessions.open(request());
  sessions.release(first.live);
  await wait(250);

  assert.equal((await sessions.open(request())).how, "new");
  assert.equal(fake.of("session/load").length, 0);
});

test("a harness process that died while idle is replaced on the next open", async (t) => {
  const { sessions, request } = await rig(t, say("hi"));
  const first = await sessions.open(request());
  sessions.release(first.live);
  process.kill(first.live.pid as number);
  await wait(150);

  const again = await sessions.open(request());

  assert.notEqual(again.live, first.live);
  assert.equal(again.how, "loaded");
});

test("closeAll stops every process and removes every folder", async (t) => {
  const { sessions, request, dir } = await rig(t, say("hi"));
  await sessions.open(request());
  await sessions.open(request("11111111-1111-4111-8111-111111111111"));

  await sessions.closeAll();

  assert.deepEqual(readdirSync(join(dir, "work")), []);
});

// ── Failing to start ─────────────────────────────────────────────────

test("a harness that is not signed in is reported as a sign-in problem", async (t) => {
  const { sessions, request } = await rig(t, { authError: true, turns: [] });

  await assert.rejects(sessions.open(request()), (error: any) => /Authentication/.test(error.message));
});

test("a failed open leaves no process and no folder behind", async (t) => {
  const { sessions, request, dir } = await rig(t, { authError: true, turns: [] });

  await assert.rejects(sessions.open(request()));

  assert.deepEqual(readdirSync(join(dir, "work")), []);
});

test("a harness that cannot be started rejects the open with a start failure", async (t) => {
  const { sessions, request } = await rig(t, say("x"));

  await assert.rejects(sessions.open({ ...request(), executable: join(tempDir(), "no-such-binary") }), AcpExitError);
});

// ── Turns: permissions (rules 2, 3, 4) ───────────────────────────────

test("a tool of the run's Squid server is allowed and reaches Squid through the proxy with the run's token", async (t) => {
  const { fake, sessions, request, squid, run } = await rig(t, { turns: [{ steps: [{ mcp: { tool: "squid_get_context", id: "c1" } }, { text: "done" }] }] });
  const { live } = await sessions.open(request());

  const result = await live.runTurn("go", () => {});

  assert.equal(result.stopReason, "end_turn");
  assert.equal(fake.of("permission")[0].allowed, true);
  assert.equal(squid.mcp.at(-1)?.headers["x-squid-run-token"], run.runToken);
  assert.equal(fake.of("mcp-result")[0].result.content[0].text, "done squid_get_context");
  assert.equal(JSON.stringify(fake.of("mcp-start")).includes(run.runToken), false);
});

test("the harness's own environment and arguments for the proxy carry no token even after a tool call", async (t) => {
  const { fake, sessions, request, run } = await rig(t, { turns: [{ steps: [{ mcp: { tool: "squid_get_context", id: "c1" } }] }] });
  const { live } = await sessions.open(request());

  await live.runTurn("go", () => {});

  assert.equal(JSON.stringify(fake.entries()).includes(run.runToken), false);
});

test("the harness's elicitation capability never reaches Squid", async (t) => {
  const { sessions, request, squid } = await rig(t, { turns: [{ steps: [{ mcp: { tool: "squid_get_context", id: "c1" } }] }] });
  const { live } = await sessions.open(request());

  await live.runTurn("go", () => {});

  assert.equal(JSON.stringify(squid.mcp.map((c) => c.body)).includes("elicitation"), false);
});

for (const [name, permission] of [
  ["a shell command", { toolCallId: "p1", name: "run_command", kind: "execute", title: "git add -h", rawInput: { CommandLine: "git add -h" } }],
  ["a file read", { toolCallId: "p1", name: "read_file", kind: "read", title: "File /etc/hosts", rawInput: { Path: "/etc/hosts" } }],
  ["a browser", { toolCallId: "p1", name: "browser_subagent", kind: "fetch", title: "squid", rawInput: { Url: "https://example.com" } }],
  ["another MCP server", { toolCallId: "p1", name: "call_mcp_tool", kind: "execute", title: "MCP Tool squid_get_context", rawInput: { ServerName: "github", ToolName: "squid_get_context" } }]
] as const) {
  test(`${name} is refused`, async (t) => {
    const { fake, sessions, request } = await rig(t, { turns: [{ steps: [{ permission }, { text: "continued" }] }] });
    const { live } = await sessions.open(request());

    await live.runTurn("go", () => {});

    assert.equal(fake.of("permission")[0].allowed, false);
  });
}

// Rule 3: Squid's "ask the person" is a second permission request for the same call.
test("a second permission request for the same tool call is refused", async (t) => {
  const { fake, sessions, request } = await rig(t, { turns: [{ steps: [{ mcp: { tool: "squid_apply_plan", id: "c9", repeatPermission: true } }, { text: "ok" }] }] });
  const { live } = await sessions.open(request());

  await live.runTurn("go", () => {});

  assert.deepEqual(fake.of("permission").map((p) => p.allowed), [true, false]);
});

// Rule 4: a rejection ends Antigravity's turn with no text, so the runner tells it once that only Squid's tools exist.
test("a turn that ends empty after a rejection is nudged once, and the answer to the nudge is reported", async (t) => {
  const { fake, sessions, request } = await rig(t, { turns: [
    { when: "^go$", steps: [{ permission: { toolCallId: "p1", name: "run_command", kind: "execute", title: "ls", rawInput: {} }, onReject: "end" }, { text: "never said" }] },
    { when: "Only Squid", steps: [{ text: "I can only use Squid's tools here." }] }
  ] });
  const { live } = await sessions.open(request());
  const text: string[] = [];

  const result = await live.runTurn("go", (s) => text.push(s));

  assert.equal(result.stopReason, "end_turn");
  assert.equal(text.join(""), "I can only use Squid's tools here.");
  assert.equal(fake.of("prompt").length, 2);
  assert.match(fake.of("prompt")[1].text, /Only Squid's tools/);
});

test("the nudge says what to do in plain words", () => {
  assert.match(nudgeText, /Only Squid's tools exist here/);
  assert.match(nudgeText, /answer/i);
});

test("a second empty ending after the nudge is not nudged again", async (t) => {
  const { fake, sessions, request } = await rig(t, { turns: [{ steps: [{ permission: { toolCallId: "p1", name: "run_command", kind: "execute", title: "ls", rawInput: {} }, onReject: "end" }] }, { when: "Only Squid", steps: [{ permission: { toolCallId: "p2", name: "run_command", kind: "execute", title: "ls", rawInput: {} }, onReject: "end" }] }] });
  const { live } = await sessions.open(request());

  const result = await live.runTurn("go", () => {});

  assert.equal(result.stopReason, "end_turn");
  assert.equal(fake.of("prompt").length, 2);
});

test("a turn that produced text is not nudged even when something was refused", async (t) => {
  const { fake, sessions, request } = await rig(t, { turns: [{ steps: [{ text: "Some text first. " }, { permission: { toolCallId: "p1", name: "run_command", kind: "execute", title: "ls", rawInput: {} }, onReject: "end" }] }] });
  const { live } = await sessions.open(request());

  await live.runTurn("go", () => {});

  assert.equal(fake.of("prompt").length, 1);
});

test("a turn that ends empty with nothing refused is not nudged", async (t) => {
  const { fake, sessions, request } = await rig(t, { turns: [{ steps: [] }] });
  const { live } = await sessions.open(request());

  await live.runTurn("go", () => {});

  assert.equal(fake.of("prompt").length, 1);
});

test("a harness that does not end its turn on rejection is not nudged", async (t) => {
  const { fake, sessions, request } = await rig(t, { turns: [{ steps: [{ permission: { toolCallId: "p1", name: "run_command", kind: "execute", title: "ls", rawInput: {} }, onReject: "end" }] }] }, { descriptor: { capabilities: { loadSession: true, cancel: true, usage: true, endsTurnOnRejection: false } } });
  const { live } = await sessions.open(request());

  await live.runTurn("go", () => {});

  assert.equal(fake.of("prompt").length, 1);
});

test("the nudge counts only once per turn but a new turn can be nudged again", async (t) => {
  const { fake, sessions, request } = await rig(t, { turns: [
    { when: "^go", steps: [{ permission: { toolCallId: "p1", name: "run_command", kind: "execute", title: "ls", rawInput: {} }, onReject: "end" }] },
    { when: "Only Squid", steps: [{ text: "fine" }] }
  ] });
  const { live } = await sessions.open(request());

  await live.runTurn("go 1", () => {});
  await live.runTurn("go 2", () => {});

  assert.equal(fake.of("prompt").length, 4);
});

// ── Turns: result, usage, cancel, crash ──────────────────────────────

test("a turn reports text in order, the stop reason and the usage", async (t) => {
  const { sessions, request } = await rig(t, { turns: [{ steps: [{ text: "a" }, { thought: "secret thinking" }, { text: "b" }, { tool: { id: "t1" } }, { usage: { inputTokens: 100, outputTokens: 25 } }] }] });
  const { live } = await sessions.open(request());
  const text: string[] = [];

  const result = await live.runTurn("go", (s) => text.push(s));

  assert.deepEqual(text, ["a", "b"]);
  assert.deepEqual(result, { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 25 } });
});

test("the model the session runs on is known", async (t) => {
  const { sessions, request } = await rig(t, say("x"));

  assert.equal((await sessions.open(request())).live.model, "fake-model-high");
});

test("cancel stops a turn that is waiting, and the stop reason says so", async (t) => {
  const { fake, sessions, request } = await rig(t, { turns: [{ steps: [{ text: "start " }, { waitForCancel: true }] }] });
  const { live } = await sessions.open(request());
  const turn = live.runTurn("go", () => {});
  await wait(150);

  live.cancel();

  assert.equal((await turn).stopReason, "cancelled");
  assert.equal(fake.of("cancel").length, 1);
});

test("a harness that crashes in the middle of a turn rejects it with an exit error", async (t) => {
  const { sessions, request } = await rig(t, { turns: [{ steps: [{ text: "half" }, { crash: 9 }] }] });
  const { live } = await sessions.open(request());

  await assert.rejects(live.runTurn("go", () => {}), AcpExitError);
  assert.equal(live.alive, false);
});

test("after a crash the next open starts again from the stored session", async (t) => {
  const { sessions, request } = await rig(t, { turns: [{ when: "boom", steps: [{ crash: 9 }] }, { steps: [{ text: "fine" }] }] });
  const first = await sessions.open(request());
  await assert.rejects(first.live.runTurn("boom", () => {}));
  sessions.release(first.live);

  const again = await sessions.open(request());

  assert.notEqual(again.live, first.live);
  assert.equal(again.how, "loaded");
});

test("a session/prompt error comes back as an error carrying the harness's message", async (t) => {
  const { sessions, request } = await rig(t, { turns: [{ steps: [{ error: { code: -32603, message: "RESOURCE_EXHAUSTED quota" } }] }] });
  const { live } = await sessions.open(request());

  await assert.rejects(live.runTurn("go", () => {}), /RESOURCE_EXHAUSTED/);
});

// Wiring: the proxy's token is taken back when the run's turn is over.
test("once a session is released the proxy has no token to give: a tool call then fails and reaches nobody", async (t) => {
  const { fake, sessions, request, squid } = await rig(t, { turns: [{ when: "^first", steps: [{ mcp: { tool: "squid_get_context", id: "a1" } }] }, { when: "^second", steps: [{ mcp: { tool: "squid_get_context", id: "a2" } }] }] });
  const { live } = await sessions.open(request());
  await live.runTurn("first", () => {});
  const before = squid.mcp.length;

  sessions.release(live);
  await wait(100);
  await live.runTurn("second", () => {});

  const results = fake.of("mcp-result");
  assert.equal(results[0].result.content[0].text, "done squid_get_context");
  assert.match(results[1].result.message, /not working on a request/);
  assert.equal(squid.mcp.length, before, "nothing reached Squid after the release");
});
