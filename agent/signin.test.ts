// Readiness is checked, not assumed: a harness is ready only when it is installed and signed in, in its own isolated directory.
// The one-time sign-in is the harness's own command, run with the terminal attached, guided by `squid-agent sign-in` and offered by `connect`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { probeHarness } from "./probe.ts";
import { buildCatalogue, parseDescriptor, type Descriptor } from "./catalogue.ts";
import { CheckStore } from "./checks.ts";
import { signInCommand, connectCommand, statusCommand, parseCli, type CliDeps } from "./cli.ts";
import { recordingOut } from "./ui.ts";
import { createTokenStore } from "./secrets.ts";
import { FakeSquid, pairingCode } from "./testing/fake-squid.ts";
import { fakeDescriptor, nodeEnv, tempDir, writeScript, type Script } from "./testing/harness-fixture.ts";
import { fastSettings, makeRig, wait } from "./testing/runner-rig.ts";

const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };

// ── The probe ────────────────────────────────────────────────────────

function probeRig(script: Script, startMs = 5000) {
  const dir = tempDir();
  const fake = writeScript(dir, script);
  const descriptor = parseDescriptor(fakeDescriptor(fake.script));
  const probe = () => probeHarness({ dataDir: dir, env: () => ({ ...process.env, ...nodeEnv }), startMs, killGraceMs: 300 }, descriptor, process.execPath);
  return { dir, fake, probe };
}

test("a harness that is signed in is ready; it is opened once in its own directory, no prompt is sent, and it is stopped", async () => {
  const { dir, fake, probe } = probeRig({ turns: [] });

  const result = await probe();

  assert.deepEqual(result, { ok: true });
  assert.deepEqual(fake.of("start")[0].argv.slice(-2), ["--isolated", join(dir, "harness", "fake")]);
  assert.equal(fake.of("prompt").length, 0);
  assert.deepEqual(fake.of("session/new")[0].params.mcpServers, [], "Squid is not involved");
  assert.ok(gone(fake.of("start")[0].pid));
  assert.deepEqual(existsSync(join(dir, "probe")) ? readdirSync(join(dir, "probe")) : [], []);
});

test("Authentication required means signed out, with the short problem text", async () => {
  const { probe } = probeRig({ needsLogin: true, turns: [] });

  const result = await probe();

  assert.equal(result.ok, false);
  assert.equal((result as any).signedOut, true);
});

test("once the harness's own directory holds a sign-in the same check passes", async () => {
  const { dir, probe } = probeRig({ needsLogin: true, turns: [] });
  assert.equal((await probe()).ok, false);

  writeFileSync(join(dir, "harness", "fake", "signed-in"), "1");

  assert.deepEqual(await probe(), { ok: true });
});

test("a harness that hangs is given up on after the start time and is not called signed out", async () => {
  const { fake, probe } = probeRig({ hang: "initialize", turns: [] }, 400);

  const result: any = await probe();

  assert.equal(result.ok, false);
  assert.equal(result.signedOut, false);
  assert.match(result.message, /did not start within/);
  await wait(300);
  assert.ok(gone(fake.of("start")[0].pid));
});

test("another failure to open a session is a problem, not a sign-in", async () => {
  const { probe } = probeRig({ failNew: { code: -32603, message: "internal error" }, turns: [] });

  const result: any = await probe();

  assert.equal(result.signedOut, false);
});

// ── The runner shows the truth ───────────────────────────────────────

test("a signed-out harness is announced as not ready, with the problem, before anyone sends a message", async (t) => {
  const { squid, launch } = await makeRig(t, { needsLogin: true, turns: [] }, { realProbe: true });
  const runner = await launch();

  await squid.until(() => runner.out.lines.some((l) => /Waiting for questions/.test(l)), "the banner");

  assert.equal(squid.announced[0].harnesses[0].ready, false);
  assert.equal(squid.announced[0].harnesses[0].problem, "Not signed in for Squid yet");
  assert.ok(runner.out.lines.some((l) => /Not ready: Fake Harness \(Not signed in for Squid yet\)/.test(l)));
});

test("a harness signed in from another terminal while connect runs becomes ready without a restart", async (t) => {
  const { squid, launch, dir, finished } = await makeRig(t, { needsLogin: true, turns: [{ steps: [{ text: "hello" }] }] }, { realProbe: true, settings: { signInRecheckMs: 150 } });
  await launch();
  await squid.until(() => squid.announced.length === 1, "the first announcement");

  writeFileSync(join(dir, "harness", "fake", "signed-in"), "1");
  await squid.until(() => squid.announced.at(-1)?.harnesses[0].ready === true, "the harness to become ready");
  const run = squid.enqueue();
  await finished(run);

  assert.equal(squid.text(run.id), "hello");
});

test("a ready harness is not opened again on the slow refresh", async (t) => {
  const { squid, launch, harness } = await makeRig(t, { turns: [] }, { realProbe: true, settings: { presenceMs: 80 } });
  await launch();
  await squid.until(() => squid.announced.length >= 1, "the announcement");

  await wait(600);

  assert.equal(harness.of("start").length, 1, "the harness was started again for a check");
});

test("a run for a harness that is signed out is refused at once with the sign-in sentence, without opening a session for it", async (t) => {
  const { squid, launch, finished, harness } = await makeRig(t, { needsLogin: true, turns: [] }, { realProbe: true });
  await launch();
  const run = squid.enqueue();

  await finished(run);

  assert.equal(squid.record(run.id).finishes[0].error.kind, "HarnessNotSignedIn");
  assert.equal(harness.of("prompt").length, 0);
});

test("a run that ends signed out marks the harness not ready and Squid is told", async (t) => {
  const { squid, launch, finished } = await makeRig(t, { turns: [{ steps: [{ error: { code: -32000, message: "Authentication required" } }] }] });
  const runner = await launch();
  await squid.until(() => squid.announced.length === 1, "the first announcement");
  assert.equal(squid.announced[0].harnesses[0].ready, true);
  const run = squid.enqueue();

  await finished(run);
  await squid.until(() => squid.announced.length === 2, "the announcement that it is not ready");

  assert.equal(squid.announced[1].harnesses[0].ready, false);
  assert.equal(squid.announced[1].harnesses[0].problem, "Not signed in for Squid yet");
  assert.ok(runner.out.lines.some((l) => /signed out for Squid/.test(l)));
});

// ── squid-agent sign-in ──────────────────────────────────────────────

function cli(over: Partial<CliDeps> = {}, script: Script = { needsLogin: true, turns: [{ steps: [{ text: "hi" }] }] }) {
  const dataDir = tempDir();
  const harness = writeScript(tempDir(), script);
  const out = recordingOut();
  const deps: CliDeps = { out, dataDir, catalogue: buildCatalogue([fakeDescriptor(harness.script)]), env: { ...process.env, ...nodeEnv, AWS_SECRET_ACCESS_KEY: "must-not-leak" }, platform: "test-x64", hostname: "Test Computer", version: "0.1.0", proxy: { command: process.execPath, args: [new URL("./main.ts", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")] }, tokenStore: createTokenStore({ dataDir, platform: "freebsd" as NodeJS.Platform, exec: async () => ({ code: 1, stdout: "", stderr: "" }) }), settings: fastSettings, signInStdio: "ignore", startMs: 5000, killGraceMs: 300, ...over };
  new CheckStore(dataDir).pass(deps.catalogue.get("fake") as Descriptor, { version: "9.9.9" }, false);
  return { dataDir, harness, out, deps };
}

test("sign-in explains itself in one sentence, runs the harness's own command, and then reports it ready", async () => {
  const { harness, out, deps, dataDir } = cli();

  const code = await signInCommand({ command: "sign-in" }, deps);

  assert.equal(code, 0);
  assert.equal(out.lines.filter((l) => /own sign-in, kept apart from your normal settings/.test(l)).length, 1);
  assert.ok(out.lines.some((l) => /MCP servers, plugins or always-allow rules/.test(l)));
  assert.equal(harness.of("login").length, 1);
  assert.equal(harness.of("login")[0].home, join(dataDir, "harness", "fake"));
  assert.ok(out.lines.some((l) => /^Ready: Fake Harness 9\.9\.9/.test(l)));
});

test("the sign-in command runs with the short environment, so the person's secrets are not inherited", async () => {
  const { harness, deps } = cli();

  await signInCommand({ command: "sign-in" }, deps);

  assert.equal("AWS_SECRET_ACCESS_KEY" in harness.of("login")[0].env, false);
});

test("a sign-in that fails says so and how to try again", async () => {
  const { out, deps } = cli({}, { needsLogin: true, loginFails: true, turns: [] });

  const code = await signInCommand({ command: "sign-in" }, deps);

  assert.equal(code, 1);
  assert.ok(out.lines.some((l) => /did not finish \(exit 1\).*npx github:SolarifyDev\/squid-agent-plugins sign-in fake/.test(l)));
});

test("a sign-in that ends without the harness being signed in is not called ready", async () => {
  const { out, deps } = cli({}, { needsLogin: true, turns: [], authError: true });

  const code = await signInCommand({ command: "sign-in" }, deps);

  assert.equal(code, 1);
  assert.ok(out.lines.some((l) => /Not ready yet: Fake Harness \(Not signed in for Squid yet\)/.test(l)));
});

test("an unknown harness is an error that lists the choices", async () => {
  const { deps } = cli();

  await assert.rejects(signInCommand({ command: "sign-in", harness: "nope" }, deps), /no harness "nope".*fake/);
  assert.equal(parseCli(["sign-in", "antigravity"]).harness, "antigravity");
  assert.equal(parseCli(["sign-in"]).command, "sign-in");
});

test("a harness that is not installed cannot be signed in, and the sign-in is not attempted", async () => {
  const { harness, out, deps } = cli({ env: { PATH: "" } });

  const code = await signInCommand({ command: "sign-in" }, deps);

  assert.equal(code, 1);
  assert.equal(harness.of("login").length, 0);
  assert.ok(out.lines.some((l) => /not installed/.test(l)));
});

test("status shows a signed-out harness as not ready", async (t) => {
  const { squid, deps, out, dataDir } = await withServer(t);
  const first = connectCommand({ command: "connect", server: squid.url, code: pairingCode }, { ...deps, interactive: false }, signal(t));
  await squid.until(() => squid.announced.length > 0, "the announcement");
  stopAll(t);
  await first;
  out.lines.length = 0;

  await statusCommand({ command: "status" }, deps);

  assert.ok(out.lines.some((l) => /Not ready: Fake Harness \(Not signed in for Squid yet\)/.test(l)));
  void dataDir;
});

// ── connect offers it ────────────────────────────────────────────────

const controllers: AbortController[] = [];
const signal = (t: any) => { const c = new AbortController(); controllers.push(c); return c.signal; };
const stopAll = (t: any) => { controllers.splice(0).forEach((c) => c.abort()); };

async function withServer(t: any, over: Partial<CliDeps> = {}, script?: Script) {
  const squid = await FakeSquid.start();
  t.after(async () => { stopAll(t); await squid.stop(); });
  return { squid, ...cli(over, script) };
}

async function connected(t: any, over: Partial<CliDeps>) {
  const rig = await withServer(t, over);
  const done = connectCommand({ command: "connect", server: rig.squid.url, code: pairingCode }, rig.deps, signal(t));
  done.catch(() => {});
  return { ...rig, done };
}

test("in a terminal connect offers the sign-in, and a yes runs it: the harness is announced ready", async (t) => {
  const questions: string[] = [];
  const { squid, out, harness } = await connected(t, { interactive: true, ask: async (q) => (questions.push(q), "y") });

  await squid.until(() => squid.announced.some((a) => a.harnesses[0].ready), "a ready announcement");

  assert.deepEqual(questions, ["Fake Harness needs to sign in once for Squid. Open its sign-in now? [Y/n] "]);
  assert.equal(harness.of("login").length, 1);
  assert.equal(squid.announced[0].harnesses[0].ready, false, "the truth was announced first");
  assert.ok(out.lines.some((l) => /Waiting for questions/.test(l)));
});

test("just pressing Enter means yes", async (t) => {
  const { squid, harness } = await connected(t, { interactive: true, ask: async () => "" });

  await squid.until(() => squid.announced.some((a) => a.harnesses[0].ready), "a ready announcement");

  assert.equal(harness.of("login").length, 1);
});

test("a no is respected: the sign-in is not run, the command is printed, and connect carries on", async (t) => {
  const { squid, out, harness } = await connected(t, { interactive: true, ask: async () => "n" });

  await squid.until(() => squid.requests.some((r) => r.path.endsWith("/work")), "the runner to be polling");

  assert.equal(harness.of("login").length, 0);
  assert.ok(out.lines.some((l) => /Skipped\. Run later: npx github:SolarifyDev\/squid-agent-plugins sign-in fake/.test(l)));
  assert.equal(squid.announced.at(-1).harnesses[0].ready, false);
});

test("without a terminal the command is printed and nobody is asked", async (t) => {
  let asked = 0;
  const { squid, out, harness } = await connected(t, { interactive: false, ask: async () => (asked++, "y") });

  await squid.until(() => squid.requests.some((r) => r.path.endsWith("/work")), "the runner to be polling");

  assert.equal(asked, 0);
  assert.equal(harness.of("login").length, 0);
  assert.ok(out.lines.some((l) => /needs to sign in once for Squid\. Run: npx github:SolarifyDev\/squid-agent-plugins sign-in fake/.test(l)));
});

test("a signed-in harness is not offered anything", async (t) => {
  let asked = 0;
  const rig = await withServer(t, { interactive: true, ask: async () => (asked++, "y") }, { turns: [] });
  const done = connectCommand({ command: "connect", server: rig.squid.url, code: pairingCode }, rig.deps, signal(t));
  done.catch(() => {});

  await rig.squid.until(() => rig.squid.announced.length > 0, "the announcement");

  assert.equal(asked, 0);
  assert.equal(rig.squid.announced[0].harnesses[0].ready, true);
});

// ── Commands that work for somebody who used npx (no squid-agent on their PATH) ──

test("no printed or sent command names a bare squid-agent that npx users do not have", () => {
  const dir = new URL(".", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "generated.ts")) {
    const text = readFileSync(join(dir, file), "utf8");
    assert.doesNotMatch(text, /squid-agent (connect|sign-in|status|disconnect)/, `${file} names a command without the npx prefix`);
  }
});

test("the sentence sent to Squid names the npx command and stays under 200 characters", async (t) => {
  const { squid, launch, finished } = await makeRig(t, { authError: true, turns: [] });
  await launch();
  const run = squid.enqueue();

  await finished(run);
  const message = squid.record(run.id).finishes[0].error.message;

  assert.match(message, /Run `npx github:SolarifyDev\/squid-agent-plugins sign-in fake` on that computer/);
  assert.ok(message.length < 200);
});

test("runs are heartbeated every 3 seconds by default, so a cancel is seen quickly", async () => {
  const { defaultSettings } = await import("./worker.ts");

  assert.equal(defaultSettings.heartbeatMs, 3000);
});
