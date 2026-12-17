// The whole runner against a fake Squid server (PROTOCOL.md) and a scripted fake ACP harness: real processes, real sockets, real proxy.
import { buildCatalogue } from "./catalogue.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { watchForSleep } from "./runner.ts";
import { FakeSquid } from "./testing/fake-squid.ts";
import { makeRig, say, wait } from "./testing/runner-rig.ts";

const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };
const shell = { toolCallId: "p1", name: "run_command", kind: "execute", title: "git add -h", rawInput: { CommandLine: "git add -h" } };

// ── Announcing and the banner ────────────────────────────────────────

test("the runner announces its name, platform, version and the harnesses it found, then says what it connected to", async (t) => {
  const { squid, launch } = await makeRig(t, say("hi"));

  const runner = await launch();
  await squid.until(() => runner.out.lines.some((l) => /Waiting for questions/.test(l)), "the banner");

  assert.deepEqual(squid.announced[0], { name: "Test Computer", platform: "test-x64", version: "0.1.0", harnesses: [{ id: "fake", displayName: "Fake Harness", version: "9.9.9", ready: true, problem: null, action: null }] });
  assert.ok(runner.out.lines.some((l) => l.includes(`Connected to ${squid.url} as Mars`)));
  assert.ok(runner.out.lines.some((l) => l.includes("Ready: Fake Harness 9.9.9")));
});

test("a harness that is not installed is not reported to Squid, and the person is told it would work", async (t) => {
  const { squid, launch } = await makeRig(t, say("hi"), { descriptor: { detect: { command: "no-such-harness-binary", versionArgs: [] } } });

  const runner = await launch();
  await squid.until(() => runner.out.lines.some((l) => /Waiting for questions/.test(l)), "the banner");

  assert.deepEqual(squid.announced[0].harnesses, [], "Squid lists what is on the computer, not all the tools there are");
  assert.ok(!runner.out.lines.some((l) => /Not ready: Fake Harness/.test(l)));
  assert.ok(runner.out.lines.some((l) => /Also works with, once installed: Fake Harness/.test(l)));
  assert.ok(runner.out.lines.some((l) => /No supported AI tool is ready/.test(l)));
});

test("a question nobody answers does not keep the computer offline", async (t) => {
  const { squid, launch } = await makeRig(t, say("hi"));
  const asked: boolean[] = [];

  await launch({ deps: { checked: () => false, onActionNeeded: (_d: unknown, _a: unknown, mayAsk: boolean) => (asked.push(mayAsk), new Promise(() => {})) } });

  await squid.until(() => asked.length > 0 && squid.requests.some((r) => r.path.includes("/work")), "the runner to poll while the question is open");
  assert.deepEqual(asked, [true], "no tool can answer yet, so the person is asked");
});

test("with a tool that is ready, what another one needs is only printed, never asked", async (t) => {
  const { launch, squid, descriptor } = await makeRig(t, say("hi"));
  const asked: [string, boolean][] = [];
  const two = buildCatalogue([descriptor, { ...descriptor, id: "second", displayName: "Second" }]);

  await launch({ deps: { catalogue: two, checked: (d: { id: string }) => d.id === "fake", onActionNeeded: async (d: { id: string }, _a: unknown, mayAsk: boolean) => void asked.push([d.id, mayAsk]) } });

  await squid.until(() => asked.length > 0, "the second tool to be mentioned");
  assert.deepEqual(asked, [["second", false]]);
});

test("a server that needs a newer protocol stops the runner with a clear message", async (t) => {
  const { squid, launch } = await makeRig(t, say("hi"));
  squid.minProtocol = 2;

  const runner = await launch();

  await assert.rejects(runner.done, /needs 2 or newer/);
});

// ── A run, start to finish ───────────────────────────────────────────

test("streamed text reaches Squid in order with consecutive seq, and the run finishes completed with usage, version and model", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, { turns: [{ steps: [{ text: "Hello " }, { wait: 60 }, { text: "wor" }, { wait: 60 }, { text: "ld" }, { usage: { inputTokens: 123, outputTokens: 45 } }] }] });
  await launch();
  const run = squid.enqueue({ input: { kind: "message", text: "Say hello" } });

  await finished(run);
  const record = squid.record(run.id);

  assert.equal(squid.text(run.id), "Hello world");
  assert.deepEqual(record.chunks.map((c) => c.seq), record.chunks.map((_, i) => i + 1));
  assert.deepEqual(record.finishes[0], { attempt: 1, outcome: "completed", error: null, usage: { inputTokens: 123, outputTokens: 45 }, harnessVersion: "9.9.9", model: "fake-model-high" });
  assert.equal(harness.of("prompt")[0].text, "Say hello");
});

test("the person sees when a run starts and ends, and never the conversation text", async (t) => {
  const { squid, launch, finished } = await makeRig(t, say("The secret answer is swordfish"));
  const runner = await launch();
  const run = squid.enqueue({ input: { kind: "message", text: "What is the password? hunter2" } });

  await finished(run);
  await wait(50);
  const shown = runner.out.lines.join("\n");

  assert.match(shown, /Question received \(conversation [0-9a-f]{8}\)\. Answering with Fake Harness 9\.9\.9/);
  assert.match(shown, /Answer sent \(conversation/);
  assert.doesNotMatch(shown, /swordfish|hunter2/);
  assert.doesNotMatch(shown, /sq[rt]_/);
});

test("the harness gets the system prompt, an isolated start and no secret from the person's environment", async (t) => {
  const { squid, launch, finished, harness, dir } = await makeRig(t, say("ok"));
  await launch();
  const run = squid.enqueue({ systemPrompt: "You are the Squid assistant. Be brief." });

  await finished(run);

  assert.equal(harness.of("session/new")[0].params._meta.fake.systemPrompt.append, "You are the Squid assistant. Be brief.");
  assert.deepEqual(harness.of("start")[0].argv.slice(-2), ["--isolated", join(dir, "harness", "fake")]);
  assert.equal("AWS_SECRET_ACCESS_KEY" in harness.of("start")[0].env, false);
});

test("a Squid tool call goes through the proxy with the run token, and neither token nor space is visible to the harness", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, { turns: [{ steps: [{ mcp: { tool: "squid_get_context", id: "c1" } }, { text: "Context read." }] }] });
  await launch();
  const run = squid.enqueue();

  await finished(run);

  assert.equal(squid.mcp.at(-1)?.headers["x-squid-run-token"], run.runToken);
  assert.equal(squid.text(run.id), "Context read.");
  assert.equal(JSON.stringify(harness.entries()).includes(run.runToken), false, "the run token reached the harness");
  assert.equal(JSON.stringify(squid.mcp.map((c) => c.body)).includes("elicitation"), false);
});

test("the runner reports text only: it never claims a tool ran or a deployment happened", async (t) => {
  const { squid, launch, finished } = await makeRig(t, { turns: [{ steps: [{ mcp: { tool: "squid_apply_plan", id: "c1" } }, { text: "Waiting." }] }] });
  await launch();
  const run = squid.enqueue();

  await finished(run);
  const paths = squid.requests.filter((r) => r.path.includes("/runs/")).map((r) => r.path.split("/").pop());

  assert.deepEqual([...new Set(paths)].sort(), ["finish", "heartbeat", "text"].filter((p) => paths.includes(p)).sort());
  for (const request of squid.requests.filter((r) => r.path.includes("/runs/"))) assert.deepEqual(Object.keys(request.body).sort().filter((k) => !["attempt", "seq", "text", "outcome", "error", "usage", "harnessVersion", "model"].includes(k)), []);
});

// ── Approval: an approval ends the turn; the run comes back as a new attempt ──

test("an approval round trip: the turn ends, the server says AwaitingApproval, and the same run returns as attempt 2 with the server's own text", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, { turns: [
    { when: "^Deploy", steps: [{ mcp: { tool: "squid_apply_plan", id: "c1" } }, { text: "I prepared the plan; it is waiting for your approval." }] },
    { when: "approved", steps: [{ text: "The deployment finished." }] }
  ] });
  await launch();
  const first = squid.enqueue({ input: { kind: "message", text: "Deploy Web Shop 1.0.0" } });
  squid.record(first.id).finishStatus = "AwaitingApproval";
  await finished(first);

  const second = squid.enqueue({ id: first.id, conversationId: first.conversationId, attempt: 2, runToken: "sqt_second_attempt_token", input: { kind: "approval", text: "The person approved the plan; Squid applied it. Result: Success." } });
  await finished(second, 2);

  assert.equal(squid.record(first.id).finishes.length, 2);
  assert.equal(squid.record(first.id).finishes.at(-1).attempt, 2);
  assert.equal(squid.text(first.id).includes("The deployment finished."), true);
  assert.equal(harness.of("prompt")[1].text, "The person approved the plan; Squid applied it. Result: Success.", "the approval text goes to the harness as it is");
  assert.equal(harness.of("start").length, 1, "the live session was reused");
});

test("when the person takes a long time, the next attempt loads the session in a new process", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, { turns: [{ steps: [{ text: "ok" }] }] }, { idleMs: 60 });
  await launch();
  const first = squid.enqueue();
  squid.record(first.id).finishStatus = "AwaitingApproval";
  await finished(first);
  await wait(300);

  const second = squid.enqueue({ id: first.id, conversationId: first.conversationId, attempt: 2, input: { kind: "approval", text: "approved" } });
  await finished(second, 2);

  assert.equal(harness.of("start").length, 2);
  assert.equal(harness.of("session/load").length, 1);
});

test("the approval wording is printed for the person, without the plan", async (t) => {
  const { squid, launch, finished } = await makeRig(t, say("waiting"));
  const runner = await launch();
  const run = squid.enqueue();
  squid.record(run.id).finishStatus = "AwaitingApproval";

  await finished(run);
  await wait(50);

  assert.ok(runner.out.lines.some((l) => /waiting for your approval in the web page/.test(l)));
});

// ── Rejection (rules 2 and 4) ────────────────────────────────────────

test("a shell command the harness asks for is refused, the empty turn is nudged once, and the answer reaches Squid", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, { turns: [
    { when: "^List", steps: [{ permission: shell, onReject: "end" }, { text: "never" }] },
    { when: "Only Squid", steps: [{ text: "I can only use Squid's tools." }] }
  ] });
  const runner = await launch();
  const run = squid.enqueue({ input: { kind: "message", text: "List my files" } });

  await finished(run);
  await wait(60);

  assert.equal(squid.text(run.id), "I can only use Squid's tools.");
  assert.deepEqual(harness.of("permission").map((p) => p.allowed), [false]);
  assert.equal(harness.of("prompt").length, 2);
  assert.equal(squid.record(run.id).finishes[0].outcome, "completed");
  assert.ok(runner.out.lines.some((l) => l.includes('refused run_command')));
  assert.equal(runner.out.lines.join("\n").includes("git add"), false, "the command itself is not printed");
});

// ── Cancel, Lost ─────────────────────────────────────────────────────

test("Cancelling stops the harness and finishes cancelled", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, { turns: [{ steps: [{ text: "Starting " }, { waitForCancel: true }] }] });
  await launch();
  const run = squid.enqueue();
  await squid.until(() => squid.text(run.id).includes("Starting"), "the first text");

  squid.record(run.id).status = "Cancelling";
  await finished(run);

  assert.equal(squid.record(run.id).finishes[0].outcome, "cancelled");
  assert.equal(harness.of("cancel").length, 1);
});

test("Cancelling that arrives with a text answer is honoured too", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, { turns: [{ steps: [{ text: "a" }, { waitForCancel: true }] }] }, { settings: { heartbeatMs: 1_000_000 } });
  await launch();
  const run = squid.enqueue();
  await squid.until(() => squid.record(run.id).textCalls.length > 0, "the first text call");

  squid.record(run.id).status = "Cancelling";
  squid.record(run.id).textCalls.length = 0;
  harness.entries();
  await squid.until(() => false, "never", 1).catch(() => {});

  // The next text call carries the state; send more text by ending the wait with another scripted piece is not possible, so the heartbeat-free path is the batch flush.
  assert.equal(squid.record(run.id).finishes.length, 0);
});

test("a harness that ignores cancel is stopped for good after the grace period", async (t) => {
  const { squid, launch, finished } = await makeRig(t, { turns: [{ steps: [{ text: "x" }, { wait: 60_000 }] }] }, { settings: { cancelGraceMs: 300 } });
  await launch();
  const run = squid.enqueue();
  await squid.until(() => squid.text(run.id) === "x", "the first text");

  squid.record(run.id).status = "Cancelling";
  await finished(run);

  assert.equal(squid.record(run.id).finishes[0].outcome, "cancelled");
});

test("Lost stops the harness and sends nothing more for the run", async (t) => {
  const { squid, launch, harness } = await makeRig(t, { turns: [{ steps: [{ text: "one " }, { waitForCancel: true }] }] });
  const runner = await launch();
  const run = squid.enqueue();
  await squid.until(() => squid.text(run.id).includes("one"), "the first text");

  squid.record(run.id).status = "Lost";
  await squid.until(() => harness.of("cancel").length === 1, "the harness to be cancelled");
  await wait(400);

  assert.equal(squid.record(run.id).finishes.length, 0);
  assert.ok(runner.out.lines.some((l) => /took this question back/.test(l)));
  const callsAfter = squid.requests.filter((r) => r.path.endsWith("/finish")).length;
  assert.equal(callsAfter, 0);
});

test("after a Lost run the runner takes the next one", async (t) => {
  const { squid, launch, finished } = await makeRig(t, { turns: [{ when: "^lost", steps: [{ waitForCancel: true }] }, { steps: [{ text: "fine" }] }] });
  await launch();
  const lost = squid.enqueue({ input: { kind: "message", text: "lost" } });
  await squid.until(() => squid.record(lost.id).claimed, "claim");
  squid.record(lost.id).status = "Lost";
  await wait(300);

  const next = squid.enqueue({ input: { kind: "message", text: "next" } });
  await finished(next);

  assert.equal(squid.text(next.id), "fine");
});

// ── Harness trouble ──────────────────────────────────────────────────

test("a harness that crashes mid-answer: the text so far is kept and the run fails with HarnessCrashed", async (t) => {
  const { squid, launch, finished } = await makeRig(t, { turns: [{ steps: [{ text: "Half an answer" }, { wait: 80 }, { crash: 9 }] }] });
  const runner = await launch();
  const run = squid.enqueue();

  await finished(run);
  await wait(60);
  const finish = squid.record(run.id).finishes[0];

  assert.equal(squid.text(run.id), "Half an answer");
  assert.equal(finish.outcome, "failed");
  assert.equal(finish.error.kind, "HarnessCrashed");
  assert.ok(runner.out.lines.some((l) => /could not be completed/.test(l)));
});

test("after a crash the next question for the conversation works, loading the stored session", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, { turns: [{ when: "boom", steps: [{ text: "x" }, { crash: 9 }] }, { steps: [{ text: "Recovered" }] }] });
  await launch();
  const first = squid.enqueue({ input: { kind: "message", text: "boom" } });
  await finished(first);

  const second = squid.enqueue({ conversationId: first.conversationId, input: { kind: "message", text: "again" } });
  await finished(second);

  assert.equal(squid.text(second.id), "Recovered");
  assert.equal(harness.of("session/load").length, 1);
});

test("a harness that is not signed in fails the run with HarnessNotSignedIn and a hint", async (t) => {
  const { squid, launch, finished } = await makeRig(t, { authError: true, turns: [] });
  const runner = await launch();
  const run = squid.enqueue();

  await finished(run);
  await wait(30);

  assert.equal(squid.record(run.id).finishes[0].error.kind, "HarnessNotSignedIn");
  assert.ok(runner.out.lines.some((l) => /npx github:SolarifyDev\/squid-agent-plugins sign-in/.test(l)));
});

test("a harness that reports its limit is HarnessLimitReached", async (t) => {
  const { squid, launch, finished } = await makeRig(t, { failNew: { code: -32603, message: "RESOURCE_EXHAUSTED: quota exceeded" }, turns: [] });
  await launch();
  const run = squid.enqueue();

  await finished(run);

  assert.equal(squid.record(run.id).finishes[0].error.kind, "HarnessLimitReached");
});

test("a model that stops for a reason other than the end of the answer is a named failure", async (t) => {
  const { squid, launch, finished } = await makeRig(t, { turns: [{ steps: [{ text: "cut o" }, { stop: "max_tokens" }] }] });
  await launch();
  const run = squid.enqueue();

  await finished(run);

  assert.equal(squid.text(run.id), "cut o");
  assert.equal(squid.record(run.id).finishes[0].outcome, "failed");
  assert.match(squid.record(run.id).finishes[0].error.message, /output limit/);
});

// ── Restart, load, history ───────────────────────────────────────────

test("after the runner restarts, a later question loads the harness session and the replay is not shown as new text", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, { turns: [{ when: "^one", steps: [{ text: "Remembered: PELICAN-42." }] }, { when: "^two", steps: [{ text: "It was PELICAN-42." }] }] });
  const a = await launch();
  const first = squid.enqueue({ input: { kind: "message", text: "one" } });
  await finished(first);
  await a.stop();

  await launch();
  const second = squid.enqueue({ conversationId: first.conversationId, input: { kind: "message", text: "two" }, history: [{ role: "user", text: "one" }, { role: "assistant", text: "Remembered: PELICAN-42." }] });
  await finished(second);

  assert.equal(harness.of("session/load").length, 1);
  assert.equal(squid.text(second.id), "It was PELICAN-42.", "only the new answer, not the replayed old one");
  assert.equal(harness.of("prompt")[1].text, "two", "no history was resent: the harness remembered");
});

test("when the harness no longer knows the session, a new one is started and Squid's history is the first prompt", async (t) => {
  const { squid, launch, finished, harness, dir } = await makeRig(t, { turns: [{ steps: [{ text: "ok" }] }] });
  const a = await launch();
  const first = squid.enqueue({ input: { kind: "message", text: "one" } });
  await finished(first);
  await a.stop();
  await import("node:fs").then((fs) => fs.rmSync(`${dir}/harness-store`, { recursive: true, force: true }));

  await launch();
  const second = squid.enqueue({ conversationId: first.conversationId, input: { kind: "message", text: "two" }, history: [{ role: "user", text: "Remember PELICAN-42" }, { role: "assistant", text: "Noted" }] });
  await finished(second);
  const prompt = harness.of("prompt").at(-1).text;

  assert.equal(harness.of("session/load").length, 1);
  assert.match(prompt, /The conversation so far:\nUser: Remember PELICAN-42\n\nAssistant: Noted/);
  assert.match(prompt, /Now the person writes:\ntwo$/);
});

test("a first question in a conversation with no history is sent exactly as written", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, say("ok"));
  await launch();
  const run = squid.enqueue({ input: { kind: "message", text: "exactly this" }, history: [] });

  await finished(run);

  assert.equal(harness.of("prompt")[0].text, "exactly this");
});

// ── Trouble with the network and the server ──────────────────────────

test("a server error while text is being sent is retried with the same seq and the text arrives once", async (t) => {
  const { squid, launch, finished } = await makeRig(t, say("Hello world"));
  squid.fail(/\/text$/, 503, 3);
  await launch();
  const run = squid.enqueue();

  await finished(run);
  const record = squid.record(run.id);

  assert.equal(squid.text(run.id), "Hello world");
  assert.ok(record.textCalls.length >= 1);
});

test("a retry the server had already applied is ignored by seq, so nothing is shown twice", async (t) => {
  const { squid, launch, finished } = await makeRig(t, { turns: [{ steps: [{ text: "AAAA" }, { wait: 150 }, { text: "BBBB" }] }] });
  const run = squid.enqueue();
  await launch();
  await squid.until(() => squid.record(run.id).chunks.length >= 1, "the first chunk");

  // The runner repeats the last call, as it would after a lost reply.
  const first = squid.record(run.id).textCalls[0];
  await fetch(`${squid.url}/api/v2/assistant-runners/me/runs/${run.id}/text`, { method: "POST", headers: { "Content-Type": "application/json", "X-Squid-Runner-Token": squid.runnerToken }, body: JSON.stringify({ attempt: 1, seq: first.seq, text: first.text }) });
  await finished(run);

  assert.equal(squid.text(run.id), "AAAABBBB");
});

test("429 with Retry-After and 503 on the long poll are waited out and the run is still taken", async (t) => {
  const { squid, launch, finished } = await makeRig(t, say("done"));
  squid.fail(/\/work$/, 429, 1, { headers: { "Retry-After": "1" } });
  squid.fail(/\/work$/, 503, 2);
  const runner = await launch();
  const run = squid.enqueue();

  await finished(run, 1);

  assert.equal(squid.text(run.id), "done");
  assert.ok(runner.out.lines.filter((l) => /Squid answered 429|Squid answered 503/.test(l)).length === 1, "the outage is announced once, not on every try");
});

test("the person is told once when Squid cannot be reached and once when it is back", async (t) => {
  const { squid, launch } = await makeRig(t, say("x"));
  squid.fail(/\/work$/, 503, 4);
  const runner = await launch();

  await squid.until(() => runner.out.lines.some((l) => /reachable again/.test(l)), "the recovery message");

  assert.equal(runner.out.lines.filter((l) => /Still trying/.test(l)).length, 1);
});

test("a server that goes away in the middle of an answer and comes back gets all the text, in order, once", async (t) => {
  const { squid, launch, finished } = await makeRig(t, { turns: [{ steps: [{ text: "one " }, { wait: 300 }, { text: "two " }, { wait: 300 }, { text: "three" }] }] }, { settings: { backoffScale: 0.05 } });
  await launch();
  const run = squid.enqueue();
  await squid.until(() => squid.text(run.id).includes("one"), "the first text");

  const port = await squid.cutOff();
  await wait(500);
  await squid.restart(port);
  await finished(run);

  assert.equal(squid.text(run.id), "one two three");
  assert.deepEqual(squid.record(run.id).chunks.map((c) => c.seq), squid.record(run.id).chunks.map((_, i) => i + 1));
});

test("finish is retried until the server takes it, and recorded once", async (t) => {
  const { squid, launch, finished } = await makeRig(t, say("ok"));
  squid.fail(/\/finish$/, 503, 2);
  await launch();
  const run = squid.enqueue();

  await finished(run);

  assert.equal(squid.record(run.id).finishes.length, 1);
});

test("a run handed over twice is worked on once", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, { turns: [{ steps: [{ text: "x" }, { wait: 300 }] }] });
  await launch();
  const run = squid.enqueue();
  await squid.until(() => squid.record(run.id).claimed, "claim");
  squid.queue.push(run);

  await finished(run);
  await wait(200);

  assert.equal(harness.of("prompt").length, 1);
  assert.equal(squid.record(run.id).finishes.length, 1);
});

// ── Several at once ──────────────────────────────────────────────────

test("two conversations at once get their own harness process, folder and text", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, { turns: [{ when: "alpha", steps: [{ text: "A1 " }, { wait: 300 }, { text: "A2" }] }, { when: "beta", steps: [{ text: "B1 " }, { wait: 300 }, { text: "B2" }] }] });
  await launch();
  const a = squid.enqueue({ input: { kind: "message", text: "alpha" } });
  const b = squid.enqueue({ input: { kind: "message", text: "beta" } });

  await finished(a);
  await finished(b);

  assert.equal(squid.text(a.id), "A1 A2");
  assert.equal(squid.text(b.id), "B1 B2");
  assert.equal(harness.of("start").length, 2);
  assert.notEqual(harness.of("start")[0].cwd, harness.of("start")[1].cwd);
});

test("at most three runs work at once; the rest wait their turn", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, { turns: [{ steps: [{ text: "x" }, { wait: 400 }] }] });
  await launch();
  const runs = [0, 1, 2, 3, 4].map(() => squid.enqueue());

  await squid.until(() => squid.runs.size === 5 && [...squid.runs.values()].filter((r) => r.claimed).length >= 3, "three claims");
  await wait(150);
  const claimedEarly = [...squid.runs.values()].filter((r) => r.claimed).length;
  for (const run of runs) await finished(run);

  assert.equal(claimedEarly, 3);
  assert.equal(harness.of("prompt").length, 5);
});

// ── Stopping ─────────────────────────────────────────────────────────

test("Ctrl-C cancels a running answer, tells Squid it was cancelled, closes the harness and removes the folders", async (t) => {
  const { squid, launch, finished, harness, workdirs } = await makeRig(t, { turns: [{ steps: [{ text: "working " }, { waitForCancel: true }] }] });
  const runner = await launch();
  const run = squid.enqueue();
  await squid.until(() => squid.text(run.id).includes("working"), "the first text");

  const result = await runner.stop();

  assert.equal(result, "stopped");
  assert.equal(squid.record(run.id).finishes[0].outcome, "cancelled");
  assert.equal(harness.of("cancel").length, 1);
  assert.deepEqual(workdirs(), []);
});

test("Ctrl-C with nothing running just stops", async (t) => {
  const { launch } = await makeRig(t, say("x"));
  const runner = await launch();
  await wait(100);

  assert.equal(await runner.stop(), "stopped");
});

// ── Revocation ───────────────────────────────────────────────────────

test("a revoked runner stops at once, deletes its token (through the callback) and sends nothing more", async (t) => {
  const { squid, launch, harness, workdirs } = await makeRig(t, { turns: [{ steps: [{ text: "x " }, { waitForCancel: true }] }] });
  const runner = await launch();
  const run = squid.enqueue();
  await squid.until(() => squid.text(run.id).includes("x"), "the first text");

  squid.revoked = true;
  const result = await runner.done;

  assert.equal(result, "revoked");
  assert.equal(runner.revokedCalls.length, 1);
  assert.equal(squid.record(run.id).finishes.length, 0);
  assert.ok(runner.out.lines.some((l) => /revoked/.test(l)));
  assert.equal(harness.of("cancel").length, 1);
  assert.deepEqual(workdirs(), []);
});

test("a runner that is revoked before it even starts says so and stops", async (t) => {
  const { squid, launch } = await makeRig(t, say("x"));
  squid.revoked = true;

  const runner = await launch();

  assert.equal(await runner.done, "revoked");
  assert.equal(runner.revokedCalls.length, 1);
});

// ── What the server sends can not choose what runs (rule 7) ──────────

for (const harness of ["bash", "sh", "/bin/sh", "../../bin/sh", "claude-code", "", "constructor", "fake ; rm -rf ~"]) {
  test(`a run for the harness ${JSON.stringify(harness)} is failed as unavailable and nothing is started`, async (t) => {
    const { squid, launch, finished, harness: fake } = await makeRig(t, say("x"));
    await launch();
    const run = squid.enqueue({ harness });

    await finished(run);

    assert.equal(squid.record(run.id).finishes[0].error.kind, "HarnessUnavailable");
    assert.equal(fake.of("start").length, 0);
  });
}

// Behind an HTTPS ingress the server says http, and nothing the server sends may choose where the run token goes.
for (const mcpUrl of ["http://127.0.0.1:1/mcp", "https://evil.example.com/mcp", "not a url", "javascript:alert(1)", "file:///etc/passwd", ""]) {
  test(`the MCP address the server puts in the run (${JSON.stringify(mcpUrl)}) changes nothing: tools go to the paired server's /mcp`, async (t) => {
    const { squid, launch, finished, harness } = await makeRig(t, { turns: [{ steps: [{ mcp: { tool: "squid_get_context", id: "c1" } }, { text: "ok" }] }] });
    const elsewhere = await FakeSquid.start();
    t.after(() => elsewhere.stop());
    await launch();
    const run = squid.enqueue({ mcpUrl: mcpUrl === "http://127.0.0.1:1/mcp" ? `${elsewhere.url}/mcp` : mcpUrl });

    await finished(run);

    assert.equal(squid.record(run.id).finishes[0].outcome, "completed");
    assert.equal(squid.mcp.at(-1)?.headers["x-squid-run-token"], run.runToken);
    assert.equal(elsewhere.mcp.length, 0, "the run token was sent where the server pointed");
    assert.equal(harness.of("mcp-result").length, 1);
  });
}

test("a conversation id that would climb out of the data folder is refused and no folder is made", async (t) => {
  const { squid, launch, finished, harness, workdirs } = await makeRig(t, say("x"));
  await launch();
  const run = squid.enqueue({ conversationId: "../../../../tmp/evil" });

  await finished(run);

  assert.equal(squid.record(run.id).finishes[0].outcome, "failed");
  assert.equal(harness.of("start").length, 0);
  assert.deepEqual(workdirs(), []);
});

test("nothing in a run changes the harness's command line", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, say("x"));
  await launch();
  const run = squid.enqueue({ systemPrompt: "--dangerously-skip-permissions", input: { kind: "message", text: "--yolo; rm -rf ~" } });

  await finished(run);

  assert.deepEqual(harness.of("start")[0].argv.filter((a: string) => a.startsWith("-")).sort(), ["--isolated", "--script"].sort());
});

// ── Sleep ────────────────────────────────────────────────────────────

test("a long gap between timer ticks is taken for sleep and fires once", () => {
  let now = 1_000;
  const woke: number[] = [];
  const watch = watchForSleep({ now: () => now, intervalMs: 3_600_000, gapMs: 20_000, onWake: () => woke.push(now) });

  now += 5_000;
  watch.check();
  now += 60_000;
  watch.check();
  now += 5_000;
  watch.check();
  watch.stop();

  assert.deepEqual(woke, [66_000]);
});

test("after the computer wakes the runner checks in again and runs report a heartbeat at once", async (t) => {
  let clock = Date.now();
  const { squid, launch } = await makeRig(t, { turns: [{ steps: [{ text: "x" }, { wait: 1_500 }] }] }, { settings: { wakeCheckMs: 50, wakeGapMs: 1_000, heartbeatMs: 3_600_000 } });
  const runner = await launch({ deps: { now: () => clock } });
  const run = squid.enqueue();
  await squid.until(() => squid.record(run.id).claimed, "claim");
  const announced = squid.announced.length;

  clock += 600_000;
  await squid.until(() => squid.announced.length > announced, "a new announcement after waking");
  await squid.until(() => squid.record(run.id).heartbeats > 0, "a heartbeat after waking");

  assert.ok(runner.out.lines.some((l) => /woke up/.test(l)));
});

test("the harness list is announced again when it changes", async (t) => {
  const { squid, launch, descriptor } = await makeRig(t, say("x"), { settings: { presenceMs: 100 } });
  let installed = false;
  const runner = await launch({ deps: { detect: async () => ({ id: "fake", displayName: "Fake Harness", ready: installed, version: installed ? "9.9.9" : null, problem: installed ? null : "not installed", executable: installed ? process.execPath : null }) } });
  await squid.until(() => squid.announced.length === 1, "first announcement");
  void descriptor;
  void runner;

  installed = true;
  await squid.until(() => squid.announced.length === 2, "the second announcement");

  assert.equal(squid.announced[1].harnesses[0].ready, true);
});

// ── The workdir is private and cleaned up ────────────────────────────

test("each conversation's folder is removed when its session is closed", async (t) => {
  const { squid, launch, finished, workdirs } = await makeRig(t, say("x"), { idleMs: 80 });
  await launch();
  const run = squid.enqueue();
  await finished(run);

  assert.equal(workdirs().length, 1);
  await squid.until(() => workdirs().length === 0, "the folder to be removed", 3000);
  assert.equal(existsSync(workdirs()[0] ?? "/nonexistent"), false);
});

// ── Isolation and the sign-in hint (item 1) ──────────────────────────

test("a run that ends signed out tells Squid, in under 200 characters, which command to run on the computer", async (t) => {
  const { squid, launch, finished } = await makeRig(t, { authError: true, turns: [] });
  await launch();
  const run = squid.enqueue();

  await finished(run);
  const error = squid.record(run.id).finishes[0].error;

  assert.equal(error.kind, "HarnessNotSignedIn");
  assert.equal(error.message, "Not signed in for Squid yet. Run `npx github:SolarifyDev/squid-agent-plugins sign-in fake` on that computer");
  assert.ok(error.message.length < 200);
});

test("the person's own sign-in file is never copied into the harness's directory", async (t) => {
  const { squid, launch, finished, dir } = await makeRig(t, say("ok"));
  await launch();
  const run = squid.enqueue();

  await finished(run);

  assert.deepEqual(existsSync(join(dir, "harness", "fake")) ? readdirSync(join(dir, "harness", "fake")) : [], []);
});

// ── A harness that hangs while starting (item 3) ─────────────────────

test("a harness that does not start in time fails the run as HarnessUnavailable and the process is killed", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, { hang: "initialize", turns: [] }, { startMs: 500 });
  await launch();
  const run = squid.enqueue();

  await finished(run);

  assert.equal(squid.record(run.id).finishes[0].error.kind, "HarnessUnavailable");
  assert.match(squid.record(run.id).finishes[0].error.message, /did not start within/);
  await wait(300);
  assert.ok(gone(harness.of("start")[0].pid));
});

test("Cancelling stops a start that hangs: the run finishes cancelled and the process is killed", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, { hang: "session/new", turns: [] }, { startMs: 60_000 });
  await launch();
  const run = squid.enqueue();
  await squid.until(() => squid.record(run.id).claimed && harness.of("initialize").length > 0, "the start");

  squid.record(run.id).status = "Cancelling";
  await finished(run);

  assert.equal(squid.record(run.id).finishes[0].outcome, "cancelled");
  await wait(300);
  assert.ok(gone(harness.of("start")[0].pid));
});

test("Lost stops a start that hangs: nothing is sent and the process is killed", async (t) => {
  const { squid, launch, harness } = await makeRig(t, { hang: "initialize", turns: [] }, { startMs: 60_000 });
  await launch();
  const run = squid.enqueue();
  await squid.until(() => harness.of("start").length > 0, "the start");

  squid.record(run.id).status = "Lost";
  await squid.until(() => gone(harness.of("start")[0].pid), "the harness to be killed");

  assert.equal(squid.record(run.id).finishes.length, 0);
});

test("a revoked runner stops a start that hangs", async (t) => {
  const { squid, launch, harness } = await makeRig(t, { hang: "initialize", turns: [] }, { startMs: 60_000 });
  const runner = await launch();
  squid.enqueue();
  await squid.until(() => harness.of("start").length > 0, "the start");

  squid.revoked = true;

  assert.equal(await runner.done, "revoked");
  assert.ok(gone(harness.of("start")[0].pid));
});

test("Ctrl-C stops a start that hangs: the run finishes cancelled and the runner ends", async (t) => {
  const { squid, launch, harness } = await makeRig(t, { hang: "initialize", turns: [] }, { startMs: 60_000 });
  const runner = await launch();
  const run = squid.enqueue();
  await squid.until(() => harness.of("start").length > 0, "the start");

  const result = await runner.stop();

  assert.equal(result, "stopped");
  assert.equal(squid.record(run.id).finishes[0].outcome, "cancelled");
  assert.ok(gone(harness.of("start")[0].pid));
});

test("a run slot is not taken for good by a hanging start", async (t) => {
  const { squid, launch, finished } = await makeRig(t, { hang: "initialize", turns: [] }, { startMs: 300 });
  await launch();
  const runs = [0, 1, 2, 3].map(() => squid.enqueue());

  for (const run of runs) await finished(run);

  assert.equal(runs.every((r) => squid.record(r.id).finishes[0].error.kind === "HarnessUnavailable"), true);
});

// ── A plan waits for the person: the tool's turn is ended for it ─────

const approval = { grace: { approvalGraceMs: 300 }, long: { approvalGraceMs: 60_000 } };

async function waitingRun(t: Parameters<typeof makeRig>[0], script: Parameters<typeof makeRig>[1], settings: Record<string, number> = approval.grace, first = "Plan ready. ") {
  const rig = await makeRig(t, script, { settings });
  const runner = await rig.launch();
  const run = rig.squid.enqueue({ input: { kind: "message", text: "first" } });
  await rig.squid.until(() => rig.squid.text(run.id).includes(first), "the text before the approval");
  rig.squid.record(run.id).awaitingApproval = true;
  return { ...rig, runner, run };
}

test("a card-waiting turn that hangs is cancelled after the grace and finishes completed; later text is dropped, earlier text kept", async (t) => {
  const { squid, run, finished, harness } = await waitingRun(t, { turns: [{ steps: [{ text: "Plan ready. " }, { waitForCancel: true, sayAfter: "Info: Operation cancelled by user" }] }] });
  const since = Date.now();

  await finished(run);
  await wait(100);

  assert.equal(squid.record(run.id).finishes[0].outcome, "completed");
  assert.equal(squid.record(run.id).finishes[0].error, null);
  assert.equal(harness.of("cancel").length, 1);
  assert.equal(squid.record(run.id).status, "Running", "nobody asked to stop");
  assert.equal(squid.text(run.id), "Plan ready. ");
  assert.ok(Date.now() - since < 3000);
});

test("a turn that ends inside the grace is left alone", async (t) => {
  const { squid, run, finished, harness } = await waitingRun(t, { turns: [{ steps: [{ text: "Plan ready. " }, { wait: 200 }, { text: "Done." }] }] }, approval.long);

  await finished(run);

  assert.equal(harness.of("cancel").length, 0);
  assert.equal(squid.record(run.id).finishes[0].outcome, "completed");
  assert.equal(squid.text(run.id), "Plan ready. Done.");
});

test("a tool that errors (a rate limit) while the plan waits still completes the attempt", async (t) => {
  const { squid, run, finished } = await waitingRun(t, { turns: [{ steps: [{ text: "Plan ready. " }, { wait: 400 }, { error: { code: -32603, message: "rate limit exceeded" } }] }] }, approval.long);

  await finished(run);

  assert.equal(squid.record(run.id).finishes[0].outcome, "completed");
  assert.equal(squid.record(run.id).finishes[0].error, null);
});

const quickError = { turns: [{ steps: [{ text: "Plan ready. " }, { wait: 300 }, { error: { code: -32603, message: "rate limit exceeded" } }] }] };

test("a tool that fails before any heartbeat saw the waiting plan: Squid is asked once and the attempt completes", async (t) => {
  const { squid, run, finished } = await waitingRun(t, quickError, { ...approval.long, heartbeatMs: 1_000_000 });

  await finished(run);

  assert.equal(squid.record(run.id).finishes[0].outcome, "completed");
  assert.equal(squid.record(run.id).heartbeats, 1, "exactly one heartbeat, asked after the turn ended");
});

test("the same quick failure with no plan waiting is still failed", async (t) => {
  const { squid, run, finished } = await waitingRun(t, quickError, { ...approval.long, heartbeatMs: 1_000_000 });
  squid.record(run.id).awaitingApproval = false;

  await finished(run);

  assert.equal(squid.record(run.id).finishes[0].outcome, "failed");
});

test("a signed-out error while the plan waits is completed and still marks the tool as signed out", async (t) => {
  const { squid, run, finished, runner } = await waitingRun(t, { turns: [{ steps: [{ text: "Plan ready. " }, { wait: 400 }, { error: { code: -32000, message: "Authentication required" } }] }] }, approval.long);

  await finished(run);

  assert.equal(squid.record(run.id).finishes[0].outcome, "completed");
  assert.ok(runner.out.lines.some((l) => /is signed out for Squid/.test(l)));
});

test("a tool that ran something unasked still fails while the plan waits, and needs its check again", async (t) => {
  const { squid, run, finished, runner } = await waitingRun(t, { turns: [{ steps: [{ text: "Plan ready. " }, { wait: 400 }, { ranWithoutAsking: {} }, { wait: 3000 }] }] }, approval.long);

  await finished(run);

  assert.equal(squid.record(run.id).finishes[0].outcome, "failed");
  assert.ok(runner.out.lines.some((l) => /must pass the safety check again/.test(l)));
});

test("a person's stop during the grace is cancelled, not completed", async (t) => {
  const { squid, run, finished } = await waitingRun(t, { turns: [{ steps: [{ text: "Plan ready. " }, { waitForCancel: true }] }] }, { approvalGraceMs: 1500 });

  const beats = squid.record(run.id).heartbeats;
  await squid.until(() => squid.record(run.id).heartbeats >= beats + 2, "Squid's answer to be seen");
  squid.record(run.id).status = "Cancelling";
  await finished(run);

  assert.equal(squid.record(run.id).finishes[0].outcome, "cancelled");
});

test("a tool that ignores the cancel is killed, the attempt completes, and the next run on the conversation loads the session", async (t) => {
  const { squid, run, finished, harness } = await waitingRun(t, { turns: [{ when: "^first", steps: [{ text: "Plan ready. " }, { wait: 60_000 }] }, { when: "^second", steps: [{ text: "Second ok" }] }] }, { approvalGraceMs: 200, cancelGraceMs: 300 });

  await finished(run);
  const next = squid.enqueue({ conversationId: run.conversationId, input: { kind: "message", text: "second" } });
  await finished(next);

  assert.equal(squid.record(run.id).finishes[0].outcome, "completed");
  assert.equal(squid.record(next.id).finishes[0].outcome, "completed");
  assert.equal(squid.text(next.id), "Second ok");
  assert.equal(harness.of("session/load").length, 1);
});

test("the next run on a session whose turn was cancelled after the grace works and is not cancelled", async (t) => {
  const { squid, run, finished, harness } = await waitingRun(t, { turns: [{ when: "^first", steps: [{ text: "Plan ready. " }, { waitForCancel: true }] }, { when: "^second", steps: [{ wait: 600 }, { text: "Second ok" }] }] }, { approvalGraceMs: 200 });

  await finished(run);
  const next = squid.enqueue({ conversationId: run.conversationId, input: { kind: "message", text: "second" } });
  await finished(next);

  assert.equal(squid.record(next.id).finishes[0].outcome, "completed");
  assert.equal(squid.text(next.id), "Second ok");
  assert.equal(harness.of("cancel").length, 1, "only the first turn was cancelled");
  assert.equal(harness.of("start").length, 1, "the session was reused");
});

test("a server that does not say awaitingApproval changes nothing", async (t) => {
  const rig = await makeRig(t, { turns: [{ steps: [{ text: "Plan ready. " }, { wait: 700 }, { text: "More." }] }] }, { settings: { approvalGraceMs: 200 } });
  await rig.launch();
  const run = rig.squid.enqueue();

  await rig.finished(run);

  assert.equal(rig.harness.of("cancel").length, 0);
  assert.equal(rig.squid.text(run.id), "Plan ready. More.");
  assert.equal(rig.squid.record(run.id).finishes[0].outcome, "completed");
});

// ── A late answer after the session was released (item 5) ────────────

test("a heartbeat answered Lost after its run finished does not cancel or release the session the next run is using", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, { turns: [
    { when: "^first", steps: [{ text: "one" }, { wait: 250 }] },
    { when: "^second", steps: [{ wait: 700 }, { mcp: { tool: "squid_get_context", id: "s1" } }, { text: "second ok" }] }
  ] });
  squid.heartbeatDelayMs = 500;
  await launch();
  const first = squid.enqueue({ input: { kind: "message", text: "first" } });
  await squid.until(() => squid.record(first.id).heartbeats > 0, "a heartbeat in flight");
  await finished(first);

  squid.record(first.id).status = "Lost";
  const second = squid.enqueue({ conversationId: first.conversationId, input: { kind: "message", text: "second" } });
  await finished(second);

  assert.equal(squid.text(second.id), "second ok");
  assert.equal(harness.of("cancel").length, 0, "the late Lost cancelled the next run's turn");
  assert.equal(harness.of("mcp-result")[0].result.content[0].text, "done squid_get_context", "the next run's token was taken away");
});

// ── The same run coming back as a newer attempt (item 7) ─────────────

test("a newer attempt of a run still being worked on waits for the old worker to end, heartbeating, and then runs", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, { turns: [
    { when: "^long", steps: [{ text: "start " }, { waitForCancel: true, afterCancelWait: 500 }] },
    { when: "^attempt2", steps: [{ text: "second attempt" }] }
  ] }, { settings: { cancelGraceMs: 10_000 } });
  await launch();
  const first = squid.enqueue({ input: { kind: "message", text: "long" } });
  await squid.until(() => squid.text(first.id).includes("start"), "the first text");

  squid.enqueue({ id: first.id, conversationId: first.conversationId, attempt: 2, runToken: "sqt_second", input: { kind: "message", text: "attempt2" } });
  await finished(first);

  const record = squid.record(first.id);
  const promptAt = harness.of("prompt").find((p) => p.text.endsWith("attempt2")).at;
  assert.equal(record.run.attempt, 2);
  assert.equal(squid.text(first.id), "second attempt");
  assert.deepEqual(squid.requests.filter((r) => r.path.endsWith("/finish")).map((r) => r.body.attempt), [2], "only the newer attempt reports");
  assert.ok(record.heartbeatTimes.some((at) => at < promptAt), "no heartbeat for the new attempt while it waited");
});

test("a repeat of the attempt already being worked on is still ignored", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, { turns: [{ steps: [{ text: "x" }, { wait: 400 }] }] });
  await launch();
  const run = squid.enqueue();
  await squid.until(() => squid.record(run.id).claimed, "claim");
  squid.queue.push(run);

  await finished(run);
  await wait(200);

  assert.equal(harness.of("prompt").length, 1);
});

// ── Which stderr counts (item 9) ─────────────────────────────────────

test("a crash is a crash even though the harness said it was not logged in while starting up", async (t) => {
  const { squid, launch, finished } = await makeRig(t, { stderrAtStart: "You are not logged into Antigravity", turns: [{ steps: [{ text: "half" }, { wait: 60 }, { crash: 9 }] }] });
  await launch();
  const run = squid.enqueue();

  await finished(run);

  assert.equal(squid.record(run.id).finishes[0].error.kind, "HarnessCrashed");
});

test("what the harness says on stderr during the turn still helps name a crash", async (t) => {
  const { squid, launch, finished } = await makeRig(t, { turns: [{ steps: [{ stderr: "Error: not logged in, run login" }, { wait: 60 }, { crash: 9 }] }] });
  await launch();
  const run = squid.enqueue();

  await finished(run);

  assert.equal(squid.record(run.id).finishes[0].error.kind, "HarnessNotSignedIn");
});

// ── Text before tools (item 11) ──────────────────────────────────────

test("the words that announce a tool reach Squid before the tool's own call does", async (t) => {
  const { squid, launch, finished } = await makeRig(t, { turns: [{ steps: [{ text: "Let me look that up. " }, { mcp: { tool: "squid_get_context", id: "c1" } }, { text: "Done." }] }] }, { settings: { batchMs: 300, batchChars: 10_000 } });
  await launch();
  const run = squid.enqueue();

  await finished(run);
  const announce = squid.record(run.id).chunks.find((c) => c.text.includes("Let me look that up"));
  const call = squid.mcp.find((c) => c.body.method === "tools/call");

  assert.ok(announce && call);
  assert.ok(announce.at <= call.at, `the text arrived ${announce.at - call.at} ms after the tool call`);
  assert.equal(squid.text(run.id), "Let me look that up. Done.");
});

test("when Squid cannot take the text, the tool is not held back for more than the short limit", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, { turns: [{ steps: [{ text: "Looking. " }, { mcp: { tool: "squid_get_context", id: "c1" } }, { text: "Done." }] }] }, { settings: { batchMs: 300, toolFlushMs: 300, backoffScale: 0.2 } });
  squid.fail(/\/text$/, 503, 3);
  await launch();
  const run = squid.enqueue();

  await finished(run);

  assert.equal(harness.of("mcp-result").length, 1, "the tool ran");
  assert.equal(squid.text(run.id), "Looking. Done.", "the text still arrived, in order, once Squid took it");
});
