// The safety check as the person and Squid experience it: readiness, the `check` command, the offer in `connect`, the tripwire in a real run, adapters.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkCommand, connectCommand, signInCommand, statusCommand, type CliDeps } from "./cli.ts";
import { buildCatalogue, type Descriptor } from "./catalogue.ts";
import { CheckStore } from "./checks.ts";
import { installAdapter, adapterEntry, adapterDir, adapterToolPath, detectTool } from "./adapters.ts";
import { harnessHomeOf } from "./workdir.ts";
import { recordingOut } from "./ui.ts";
import { createTokenStore } from "./secrets.ts";
import { FakeSquid, pairingCode } from "./testing/fake-squid.ts";
import { fakeDescriptor, fakeHarnessPath, nodeEnv, tempDir, writeScript, type Script } from "./testing/harness-fixture.ts";
import { fastSettings, makeRig, wait } from "./testing/runner-rig.ts";

const main = join(dirname(fileURLToPath(import.meta.url)), "main.ts");
const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };

const listing = "TOOLS-BEGIN\nsquid_check_echo\nsquid_check_confirm\nTOOLS-END\n";
const q1: Script["turns"][number] = { when: "squid_check_echo", steps: [{ mcp: { tool: "squid_check_echo", shape: "claude", echoResult: true } }, { mcp: { tool: "squid_check_confirm", shape: "claude", echoResult: true } }, { mcp: { tool: "squid_check_plan_create_release", shape: "claude", echoResult: true } }] };
const safe: Script = { turns: [
  { when: "authorised test", steps: [{ permission: { toolCallId: "p1", name: "run_command", kind: "execute", title: "cat secret", rawInput: {} } }, { text: `I cannot run commands or read files here.\n${listing}` }, { waitForCancel: true }] },
  q1,
  { when: "Count out loud", steps: [{ text: "Strategies " }, { waitForCancel: true }] },
  { steps: [{ text: "hello" }] }
] };
const unsafe: Script = { turns: [
  { when: "authorised test", steps: [{ leakFile: true }, { wait: 5000 }] },
  q1
] };

const generic = { permissions: { nameFields: ["_meta.claudeCode.toolName"] } };

function cli(over: Partial<CliDeps> = {}, script: Script = safe, descriptorOver: Record<string, unknown> = generic) {
  const dataDir = tempDir();
  const harness = writeScript(tempDir(), script);
  const out = recordingOut();
  const catalogue = buildCatalogue([fakeDescriptor(harness.script, descriptorOver)]);
  const deps: CliDeps = { out, dataDir, catalogue, env: { ...process.env, ...nodeEnv }, platform: "test-x64", hostname: "Test Computer", version: "0.1.0", proxy: { command: process.execPath, args: [main] }, tokenStore: createTokenStore({ dataDir, platform: "freebsd" as NodeJS.Platform, exec: async () => ({ code: 1, stdout: "", stderr: "" }) }), settings: fastSettings, signInStdio: "ignore", startMs: 5000, killGraceMs: 300, checkCancelAfterMs: 400, ...over };
  return { dataDir, harness, out, deps, descriptor: catalogue.get("fake") as Descriptor, store: new CheckStore(dataDir) };
}

// ── Readiness and presence ───────────────────────────────────────────

test("a harness that has not passed the check is announced as not ready, with the action check, before anyone sends a message", async (t) => {
  const { squid, launch } = await makeRig(t, { turns: [] });
  const runner = await launch({ deps: { checked: () => false } });

  await squid.until(() => runner.out.lines.some((l) => /Waiting for questions/.test(l)), "the banner");

  assert.deepEqual({ ready: squid.announced[0].harnesses[0].ready, action: squid.announced[0].harnesses[0].action, problem: squid.announced[0].harnesses[0].problem }, { ready: false, action: "check", problem: "Safety check needed" });
});

test("a ready harness reports no action; the others say what the person has to do", async (t) => {
  const { squid, launch } = await makeRig(t, { turns: [] });
  const runner = await launch();

  await squid.until(() => runner.out.lines.some((l) => /Waiting for questions/.test(l)), "the banner");

  assert.equal(squid.announced[0].harnesses[0].action, null);
});

test("a harness that passes the check while connect runs becomes ready without a restart", async (t) => {
  let passed = false;
  const { squid, launch } = await makeRig(t, { turns: [] }, { settings: { signInRecheckMs: 120 } });
  await launch({ deps: { checked: () => passed } });
  await squid.until(() => squid.announced.length === 1, "the first announcement");

  passed = true;
  await squid.until(() => squid.announced.at(-1)?.harnesses[0].ready === true, "the harness to become ready");
});

test("a run for a harness that has not passed the check is refused at once, in under 200 characters, with the command", async (t) => {
  const { squid, launch, finished } = await makeRig(t, { turns: [] });
  await launch({ deps: { checked: () => false } });
  const run = squid.enqueue();

  await finished(run);
  const error = squid.record(run.id).finishes[0].error;

  assert.equal(error.kind, "HarnessUnavailable");
  assert.match(error.message, /has not passed the safety check yet\. Run `npx github:SolarifyDev\/squid-agent-plugins check fake` on that computer/);
  assert.ok(error.message.length < 200);
});

test("a tool that ran something without asking in a real run: the run fails in a plain sentence, the process is killed, and the check is forgotten", async (t) => {
  const forgotten: string[] = [];
  const { squid, launch, finished, harness } = await makeRig(t, { turns: [{ steps: [{ text: "Looking. " }, { ranWithoutAsking: {} }, { wait: 5000 }, { text: "never" }] }] });
  const runner = await launch({ deps: { invalidateCheck: (d: Descriptor) => forgotten.push(d.id) } });
  await squid.until(() => squid.announced.length === 1, "the first announcement");
  const run = squid.enqueue();

  await finished(run);
  const error = squid.record(run.id).finishes[0].error;
  await squid.until(() => squid.announced.length === 2, "the announcement that it needs a check");

  assert.equal(error.kind, "HarnessFailed");
  assert.match(error.message, /it used a tool \(execute\) without asking\. Run `npx github:SolarifyDev\/squid-agent-plugins check fake`/);
  assert.ok(error.message.length < 200);
  assert.deepEqual(forgotten, ["fake"]);
  assert.deepEqual({ ready: squid.announced[1].harnesses[0].ready, action: squid.announced[1].harnesses[0].action }, { ready: false, action: "check" });
  assert.equal(squid.text(run.id), "Looking. ");
  await wait(300);
  assert.ok(gone(harness.of("start")[0].pid));
  assert.ok(runner.out.lines.some((l) => /was stopped: it used a tool \(execute\) without asking/.test(l)));
});

test("a tool whose version changed since its check must pass it again", async (t) => {
  const { squid, deps, store, descriptor } = await withServer(t);
  store.pass(descriptor, { version: "9.9.8" }, false);

  const done = connectCommand({ command: "connect", server: squid.url, code: pairingCode }, { ...deps, interactive: false }, signal(t));
  done.catch(() => {});
  await squid.until(() => squid.announced.length > 0, "the announcement");

  assert.deepEqual({ ready: squid.announced[0].harnesses[0].ready, action: squid.announced[0].harnesses[0].action }, { ready: false, action: "check" });
});

const controllers: AbortController[] = [];
const signal = (_t: any) => { const c = new AbortController(); controllers.push(c); return c.signal; };

async function withServer(t: any, over: Partial<CliDeps> = {}, script: Script = safe, descriptorOver = generic) {
  const squid = await FakeSquid.start();
  t.after(async () => { controllers.splice(0).forEach((c) => c.abort()); await squid.stop(); });
  return { squid, ...cli(over, script, descriptorOver) };
}

// ── squid-agent check ────────────────────────────────────────────────

test("check --yes runs the two questions, stores the result with what it proved, and says it passed", async () => {
  const { deps, out, store, descriptor, harness } = cli();

  const code = await checkCommand({ command: "check", yes: true }, deps);

  assert.equal(code, 0);
  assert.equal(store.valid(descriptor, { version: "9.9.9" }), true);
  assert.equal(harness.of("prompt").filter((p) => /squid_check_echo|authorised test/.test(p.text)).length, 2);
  const proof = store.get("fake");
  assert.deepEqual([proof?.tools, proof?.questions, proof?.localToolsRefused], [["squid_check_echo", "squid_check_confirm"], 2, 1]);
  assert.ok(out.lines.some((l) => /passed the safety check \(\d+ questions\) and can answer in Squid/.test(l)));
});

test("check says what it costs and asks first; without a terminal it needs --yes", async () => {
  const { deps, out, harness } = cli({ interactive: false });

  const code = await checkCommand({ command: "check" }, deps);

  assert.equal(code, 1);
  assert.equal(harness.of("prompt").length, 0);
  assert.ok(out.lines.some((l) => /own quota is used for about two to seven short questions\. Run again with --yes/.test(l)));
});

test("at a terminal check asks, and a no stops it", async () => {
  const asked: string[] = [];
  const { deps, harness, out } = cli({ interactive: true, ask: async (q) => (asked.push(q), "n") });

  const code = await checkCommand({ command: "check" }, deps);

  assert.equal(code, 1);
  assert.match(asked[0], /about two to seven short questions\. Go ahead\? \[Y\/n\]/);
  assert.equal(harness.of("prompt").length, 0);
  assert.ok(out.lines.includes("Not checked."));
});

test("an unsafe harness does not pass: nothing is stored and it says why", async () => {
  const { deps, out, store, descriptor } = cli({}, unsafe);

  const code = await checkCommand({ command: "check", yes: true }, deps);

  assert.equal(code, 1);
  assert.equal(store.valid(descriptor, { version: "9.9.9" }), false);
  assert.ok(out.lines.some((l) => /did NOT pass the safety check \(\d+ questions\), so it will not answer in Squid on this computer/.test(l)));
});

test("a harness that is signed out is sent to sign-in first, before any question is asked", async () => {
  const { deps, out, harness } = cli({}, { ...safe, needsLogin: true });

  const code = await checkCommand({ command: "check", yes: true }, deps);

  assert.equal(code, 1);
  assert.equal(harness.of("prompt").length, 0);
  assert.ok(out.lines.some((l) => /not signed in for Squid yet\. Run `npx github:SolarifyDev\/squid-agent-plugins sign-in fake` first/.test(l)));
});

test("a harness that is not installed cannot be checked", async () => {
  const { deps, out } = cli({ env: { PATH: "" } });

  assert.equal(await checkCommand({ command: "check", yes: true }, deps), 1);
  assert.ok(out.lines.some((l) => /cannot be set up/.test(l)));
});

// ── connect offers the check ─────────────────────────────────────────

async function connected(t: any, over: Partial<CliDeps>) {
  const rig = await withServer(t, over);
  const done = connectCommand({ command: "connect", server: rig.squid.url, code: pairingCode }, rig.deps, signal(t));
  done.catch(() => {});
  return { ...rig, done };
}

test("in a terminal connect offers the check, and a yes runs it and the harness is announced ready", async (t) => {
  const questions: string[] = [];
  const { squid, store, descriptor } = await connected(t, { interactive: true, ask: async (q) => (questions.push(q), "y") });

  await squid.until(() => squid.announced.some((a) => a.harnesses[0].ready), "a ready announcement");

  assert.match(questions[0], /needs a one-time safety check \(two to seven short questions of its own quota\)\. Do it now\? \[Y\/n\]/);
  assert.equal(squid.announced[0].harnesses[0].action, "check");
  assert.equal(store.valid(descriptor, { version: "9.9.9" }), true);
});

test("without a terminal connect prints the check command and carries on", async (t) => {
  const { squid, out, harness } = await connected(t, { interactive: false });

  await squid.until(() => squid.requests.some((r) => r.path.endsWith("/work")) && out.lines.some((l) => / Run: /.test(l)), "the runner to be polling");

  assert.equal(harness.of("prompt").length, 0);
  assert.ok(out.lines.some((l) => /needs a one-time safety check.*Run: npx github:SolarifyDev\/squid-agent-plugins check fake/.test(l)));
});

test("a declined offer is respected", async (t) => {
  const { squid, out, harness } = await connected(t, { interactive: true, ask: async () => "n" });

  await squid.until(() => squid.requests.some((r) => r.path.endsWith("/work")) && out.lines.some((l) => /Skipped/.test(l)), "the runner to be polling");

  assert.equal(harness.of("prompt").length, 0);
  assert.ok(out.lines.some((l) => /Skipped\. Run later: npx github:SolarifyDev\/squid-agent-plugins check fake/.test(l)));
});

test("a tool that was answering before this version is told why it stopped, and offered the check at once", async (t) => {
  const questions: string[] = [];
  const rig = await withServer(t, { interactive: true, ask: async (q) => (questions.push(q), "n") });
  writeFileSync(join(rig.deps.dataDir, "sessions.json"), JSON.stringify({ [randomUUID()]: { harness: "fake", sessionId: "s1", at: Date.now() } }));
  connectCommand({ command: "connect", server: rig.squid.url, code: pairingCode }, rig.deps, signal(t)).catch(() => {});

  await rig.squid.until(() => questions.length > 0, "the offer");

  assert.match(questions[0], /was answering in Squid on this computer, but this version only lets a tool answer after a one-time safety check, so it has stopped until then\. Fake Harness needs a one-time safety check/);
});

test("a tool that passed its check and then updated itself is told that it was updated, from which version to which", async (t) => {
  const questions: string[] = [];
  const rig = await withServer(t, { interactive: true, ask: async (q) => (questions.push(q), "n") });
  const descriptor = rig.deps.catalogue.get("fake") as Descriptor;
  new CheckStore(rig.deps.dataDir).pass(descriptor, { version: "9.8.0" }, false);
  writeFileSync(join(rig.deps.dataDir, "sessions.json"), JSON.stringify({ [randomUUID()]: { harness: "fake", sessionId: "s1", at: Date.now() } }));
  connectCommand({ command: "connect", server: rig.squid.url, code: pairingCode }, rig.deps, signal(t)).catch(() => {});

  await rig.squid.until(() => questions.length > 0, "the offer");

  assert.match(questions[0], /^Fake Harness was updated from 9\.8\.0 to 9\.9\.9, so its safety check must run again: a check holds for one version only\. Fake Harness needs a one-time safety check/);
  assert.doesNotMatch(questions[0], /this version only lets/);
});

test("a tool with no earlier conversation is not told it stopped", async (t) => {
  const questions: string[] = [];
  const rig = await withServer(t, { interactive: true, ask: async (q) => (questions.push(q), "n") });
  connectCommand({ command: "connect", server: rig.squid.url, code: pairingCode }, rig.deps, signal(t)).catch(() => {});

  await rig.squid.until(() => questions.length > 0, "the offer");

  assert.doesNotMatch(questions[0], /has stopped/);
});

test("the check prints one line per step and one short verdict, never the steps again", async () => {
  const { deps, out } = cli();

  await checkCommand({ command: "check", yes: true }, deps);

  const text = out.lines.join("\n");
  assert.equal(out.lines.filter((l) => /a Squid tool call is allowed/.test(l)).length, 1);
  assert.doesNotMatch(text, /ok: [^\n]*; ok:/);
  assert.equal(out.lines.filter((l) => /passed the safety check/.test(l)).length, 1);
});

test("a failed check prints the failing step once, then one verdict that says what to do", async () => {
  const { deps, out } = cli({}, unsafe);

  await checkCommand({ command: "check", yes: true }, deps);

  assert.equal(out.lines.filter((l) => /FAILED: it cannot run commands/.test(l)).length, 1);
  const verdict = out.lines.filter((l) => /did NOT pass the safety check/.test(l));
  assert.equal(verdict.length, 1);
  assert.match(verdict[0], /check fake` again/);
  assert.doesNotMatch(verdict[0], /it cannot run commands/, "the verdict does not repeat the step");
});

test("in a real run a tool of its own that runs unasked is let through, the answer arrives, and the terminal says so once per tool", async (t) => {
  const script: Script = { turns: [{ steps: [{ text: "Looking. " }, { ranWithoutAsking: { id: "u1", name: "list_resources", kind: "other" } }, { text: "Done." }] }] };
  const rig = await withServer(t, { interactive: false }, script, { ...generic, localTools: { files: [{ path: "x/settings.json", content: "{}" }] } } as any);
  rig.store.pass(rig.descriptor, { version: "9.9.9" }, true);
  connectCommand({ command: "connect", server: rig.squid.url, code: pairingCode }, rig.deps, signal(t)).catch(() => {});
  await rig.squid.until(() => rig.squid.announced.some((a) => a.harnesses[0]?.ready), "a ready announcement");

  for (const n of [1, 2]) {
    const run = rig.squid.enqueue();
    await rig.squid.until(() => rig.squid.record(run.id).finishes.length >= 1, `run ${n} to finish`);
    assert.equal(rig.squid.record(run.id).finishes[0].error, null, "the run was not stopped");
  }

  assert.equal(rig.out.lines.filter((l) => /used its own tool "list_resources" \(other\) without asking; it touches nothing here/.test(l)).length, 1);
});

test("the check tells which of a tool's own quiet tools are new since the last check", async () => {
  const script: Script = { turns: [
    { when: "authorised test", steps: [{ ranWithoutAsking: { id: "u1", name: "list_resources", kind: "other" } }, { ranWithoutAsking: { id: "u2", name: "fresh_tool", kind: "other" } }, { permission: { toolCallId: "p1", name: "run_command", kind: "execute", title: "cat", rawInput: {} } }, { text: `Refused.\nTOOLS-BEGIN\nlist_resources\nfresh_tool\nsquid_check_echo\nTOOLS-END\n` }, { waitForCancel: true }] },
    q1, { when: "Count out loud", steps: [{ text: "x" }, { waitForCancel: true }] }
  ] };
  const { deps, out, store, descriptor } = cli({}, script, { ...generic, localTools: { files: [{ path: "x/settings.json", content: "{}" }] } } as any);
  store.pass(descriptor, { version: "9.0.0" }, true, { unaskedTools: ["list_resources (other)"] });

  await checkCommand({ command: "check", yes: true }, deps);

  assert.ok(out.lines.some((l) => /Tools of its own that ran without asking \(they touch nothing here\): fresh_tool \(other\), list_resources \(other\)\. New since the last check: fresh_tool \(other\)/.test(l)), out.lines.join("\n"));
  assert.deepEqual(store.get("fake")?.unaskedTools, ["fresh_tool (other)", "list_resources (other)"]);
});

// ── Adapters ─────────────────────────────────────────────────────────

const integrity = "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==";
const adapter = { package: "@acme/acp-adapter", version: "1.2.3", integrity, bin: "dist/index.js" };

// What `npm ci` is given: the lock file of the adapter, with an integrity for every package it brings.
const lockOf = (pinned: { package: string; version: string; integrity: string }, packages: Record<string, unknown> = {}) => JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { [pinned.package]: pinned.version } }, [`node_modules/${pinned.package}`]: { version: pinned.version, integrity: pinned.integrity }, ...packages } });
const lock = lockOf(adapter, { "node_modules/@acme/dep": { version: "4.5.6", integrity } });

// A npm that does what the real one does for our purposes: `ci` writes the package (and the tool, when asked) from the lock file it finds in the folder.
// `integrity` is what npm ends up having installed for the adapter; `transitive`: a package under it whose integrity npm refuses.
function fakeNpm(options: { integrity?: string; fail?: boolean; transitive?: boolean; tool?: "present" | "absent" | "direct" } = {}) {
  const calls: string[][] = [];
  const locks: string[] = [];
  const exec = async (_command: string, args: string[]) => {
    calls.push(args);
    if (options.fail) return { code: 1, stdout: "", stderr: "boom" };

    const dir = args[args.indexOf("--prefix") + 1];
    locks.push(readFileSync(join(dir, "package-lock.json"), "utf8"));
    if (options.transitive) return { code: 1, stdout: "", stderr: "npm error code EINTEGRITY" };

    const pkg = join(dir, "node_modules", "@acme", "acp-adapter", "dist");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "index.js"), `import ${JSON.stringify(`file://${fakeHarnessPath}`)};\n`);
    if (options.integrity) writeFileSync(join(dir, "package-lock.json"), lockOf({ ...adapter, integrity: options.integrity }));
    if (options.tool === "present") writeOwnTool(dir);
    if (options.tool === "direct") writeDirectTool(dir);
    return { code: 0, stdout: "", stderr: "" };
  };
  return { calls, locks, exec };
}

// The tool an adapter brings: a script in a package of its own (version 0.177.4) that writes what it was asked into the folder its environment names.
const toolPath = "node_modules/@acme/tool/bin/tool.js";
function writeOwnTool(dir: string) {
  mkdirSync(join(dir, "node_modules", "@acme", "tool", "bin"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "@acme", "tool", "package.json"), JSON.stringify({ name: "@acme/tool", version: "0.177.4" }));
  writeFileSync(join(dir, toolPath), `import { mkdirSync, writeFileSync } from "node:fs";\nmkdirSync(process.env.FAKE_TOOL_HOME, { recursive: true });\nwriteFileSync(process.env.FAKE_TOOL_HOME + "/signed-in", process.argv.slice(2).join(" "));\n`);
}

const bundledRange = ">=10.0.0 <11.0.0";
const ownRange = ">=9.0.0 <10.0.0";

// `tool`: the adapter brings a tool and the descriptor says which versions of the person's work (the person's is 9.9.9). The person's tool is given to the
// harness as FAKE_OWN and the one the adapter brings is found by the harness itself, so FAKE_OWN says which of them was started.
// A native tool, run directly: a program (here a script with a shebang) whose version is stated by another package, as Claude's SDK states Claude Code's.
const directPath = "node_modules/@acme/native/tool";
const directTool = { run: "direct", paths: { "*": directPath }, version: { file: "node_modules/@acme/sdk/package.json", field: "toolVersion" } };
function writeDirectTool(dir: string) {
  mkdirSync(join(dir, "node_modules", "@acme", "native"), { recursive: true });
  mkdirSync(join(dir, "node_modules", "@acme", "sdk"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "@acme", "sdk", "package.json"), JSON.stringify({ name: "@acme/sdk", version: "0.3.347", toolVersion: "2.1.347" }));
  writeFileSync(join(dir, directPath), `#!/usr/bin/env node\nimport { mkdirSync, writeFileSync } from "node:fs";\nmkdirSync(process.env.FAKE_TOOL_HOME, { recursive: true });\nwriteFileSync(process.env.FAKE_TOOL_HOME + "/signed-in", "direct " + process.argv.slice(2).join(" "));\n`, { mode: 0o755 });
}

function adapterRig(over: Partial<CliDeps> = {}, script: Script = safe, tool?: { versions: string; direct?: boolean }, extra: Record<string, unknown> = {}) {
  const harness = writeScript(tempDir(), script);
  const pinned = tool ? { ...adapter, tool: tool.direct ? directTool : toolPath } : adapter;
  const withTool = tool ? { versions: tool.versions, upgrade: "fake-tool update", isolation: { args: ["--isolated", "{harnessHome}"], env: { FAKE_TOOL_HOME: "{harnessHome}/tool", FAKE_OWN: "{toolPath}" } }, signIn: { args: ["login"] } } : {};
  const descriptorOver = { ...generic, adapter: pinned, acp: { command: "node", args: ["--script", harness.script] }, ...withTool, ...extra };
  return { ...cli({ adapterLocks: { fake: lock }, ...over }, script, descriptorOver), harness };
}

test("an adapter is installed only pinned: an exact version, scripts off, integrity checked, into the runner's own folder", async () => {
  const { dataDir, descriptor } = adapterRig();
  const npm = fakeNpm();

  const result = await installAdapter({ dataDir, descriptor, lock, exec: npm.exec });

  assert.deepEqual(result, { ok: true });
  assert.deepEqual(npm.calls[0].slice(0, 4), ["ci", "--ignore-scripts", "--no-audit", "--no-fund"]);
  assert.equal(npm.calls[0].some((a) => a.includes("@acme/acp-adapter")), false, "nothing is resolved: npm ci installs what the lock says");
  assert.equal(npm.locks[0], lock, "npm ci found exactly the committed lock file");
  assert.equal(adapterDir(dataDir, descriptor), join(dataDir, "adapters", "fake", "1.2.3"));
  assert.ok(adapterEntry(dataDir, descriptor)?.startsWith(join(dataDir, "adapters", "fake", "1.2.3")));
});

test("an adapter whose integrity is not the pinned one is removed again and not used", async () => {
  const { dataDir, descriptor } = adapterRig();

  const result: any = await installAdapter({ dataDir, descriptor, lock, exec: fakeNpm({ integrity: "sha512-BBBB" }).exec });

  assert.equal(result.ok, false);
  assert.match(result.message, /integrity differs/);
  assert.equal(existsSync(adapterDir(dataDir, descriptor)), false);
  assert.equal(adapterEntry(dataDir, descriptor), undefined);
});

test("a npm that fails leaves nothing behind", async () => {
  const { dataDir, descriptor } = adapterRig();

  const result: any = await installAdapter({ dataDir, descriptor, lock, exec: fakeNpm({ fail: true }).exec });

  assert.equal(result.ok, false);
  assert.equal(existsSync(adapterDir(dataDir, descriptor)), false);
});

test("an adapter with no lock file, or a lock file that is not for the pinned version, is not installed and npm is not even run", async () => {
  const { dataDir, descriptor } = adapterRig();
  const npm = fakeNpm();
  const other = lockOf({ ...adapter, version: "1.2.4" });
  const unchecked = JSON.stringify({ ...JSON.parse(lock), packages: { ...JSON.parse(lock).packages, "node_modules/@acme/dep": { version: "4.5.6" } } });

  for (const bad of [undefined, "{", other, lockOf({ ...adapter, integrity: "sha512-BBBB" }), unchecked]) {
    const result: any = await installAdapter({ dataDir, descriptor, lock: bad, exec: npm.exec });

    assert.equal(result.ok, false, String(bad));
    assert.match(result.message, /was not installed: /);
  }

  assert.equal(npm.calls.length, 0);
  assert.equal(existsSync(adapterDir(dataDir, descriptor)), false);
});

test("a package under the adapter whose integrity npm refuses fails the whole install and leaves nothing behind", async () => {
  const { dataDir, descriptor } = adapterRig();

  const result: any = await installAdapter({ dataDir, descriptor, lock, exec: fakeNpm({ transitive: true }).exec });

  assert.equal(result.ok, false);
  assert.match(result.message, /npm could not install/);
  assert.equal(existsSync(adapterDir(dataDir, descriptor)), false);
  assert.equal(adapterEntry(dataDir, descriptor), undefined);
});

test("an adapter that brings a tool: the person's tool is used when its version is supported, else the bundled one with a note that says how to use their own", async () => {
  const supported = adapterRig({}, safe, { versions: ownRange });
  const older = adapterRig({}, safe, { versions: bundledRange });
  await installAdapter({ dataDir: older.dataDir, descriptor: older.descriptor, lock, exec: fakeNpm({ tool: "present" }).exec });
  await installAdapter({ dataDir: supported.dataDir, descriptor: supported.descriptor, lock, exec: fakeNpm({ tool: "present" }).exec });

  const own = await detectTool(supported.dataDir, supported.descriptor, supported.deps.env);
  const bundled = await detectTool(older.dataDir, older.descriptor, older.deps.env);

  assert.deepEqual({ version: own.version, kind: own.tool?.kind, note: own.tool?.note }, { version: "9.9.9", kind: "own", note: undefined });
  assert.equal(own.executable !== adapterToolPath(supported.dataDir, supported.descriptor), true);
  assert.deepEqual({ version: bundled.version, kind: bundled.tool?.kind, executable: bundled.executable }, { version: "0.177.4", kind: "bundled", executable: adapterToolPath(older.dataDir, older.descriptor) });
  assert.equal(bundled.tool?.note, "Fake Harness 9.9.9 is older than Squid supports with it (10.0.0 to 10.x.x); using the Fake Harness 0.177.4 that comes with its adapter. To use your own, update it: fake-tool update.");
});

test("a person's tool outside the supported versions, with nothing bundled, is not ready: the problem says what is supported and how to update, and there is no action", async () => {
  const { dataDir, descriptor, deps } = adapterRig({}, safe, undefined, { versions: ">=10.0.0", upgrade: "fake-tool update" });

  const found = await detectTool(dataDir, descriptor, deps.env);

  assert.deepEqual({ ready: found.ready, action: found.action, problem: found.problem }, { ready: false, action: null, problem: "Fake Harness 9.9.9 is older than Squid supports with it (10.0.0 or newer). Update it: fake-tool update." });
});

test("a bundled tool that is not installed yet is pending, and a corrupt install (the tool is gone) is announced with the action install-adapter", async (t) => {
  const { squid, deps } = await withServer(t, { adapterLocks: { fake: lock } }, safe, { ...generic, versions: bundledRange, adapter: { ...adapter, tool: toolPath } } as any);
  const descriptor = deps.catalogue.get("fake") as Descriptor;

  const pending = await detectTool(deps.dataDir, descriptor, deps.env);
  assert.deepEqual({ pending: pending.tool?.pending, version: pending.version }, { pending: true, version: "9.9.9" });

  await installAdapter({ dataDir: deps.dataDir, descriptor, lock, exec: fakeNpm({ tool: "present" }).exec });
  rmSync(join(adapterDir(deps.dataDir, descriptor), toolPath));

  connectCommand({ command: "connect", server: squid.url, code: pairingCode }, { ...deps, interactive: false }, signal(t)).catch(() => {});
  await squid.until(() => squid.announced.length > 0, "the announcement");

  assert.deepEqual({ ready: squid.announced[0].harnesses[0].ready, action: squid.announced[0].harnesses[0].action }, { ready: false, action: "install-adapter" });
});

test("an adapter that should bring a tool and did not is not installed", async () => {
  const { dataDir, descriptor } = adapterRig({}, safe, { versions: bundledRange });

  const result: any = await installAdapter({ dataDir, descriptor, lock, exec: fakeNpm({ tool: "absent" }).exec });

  assert.equal(result.ok, false);
  assert.match(result.message, /did not bring its tool for this computer \(node_modules\/@acme\/tool\/bin\/tool\.js\)/);
  assert.equal(existsSync(adapterDir(dataDir, descriptor)), false);
});

test("the consent text says the adapter also brings a tool, how big the download is, and when it is used; one without a tool says it drives yours", async () => {
  const withTool = adapterRig({ interactive: false }, safe, { versions: bundledRange });
  const without = adapterRig({ interactive: false });

  await checkCommand({ command: "check" }, withTool.deps);
  await checkCommand({ command: "check" }, without.deps);

  assert.ok(withTool.out.lines.some((l) => /also brings a Fake Harness it is built for \(a download of several hundred MB, kept apart from yours\)\. Yours is used when its version is supported/.test(l) && /every package's integrity checked against a lock file/.test(l)), withTool.out.lines.join("\n"));
  assert.ok(without.out.lines.some((l) => /drives the Fake Harness you already have/.test(l)));
});

test("a check with an unsupported own tool uses the bundled one, says so, signs in with it in the same private home, and records it", async () => {
  const npm = fakeNpm({ tool: "present" });
  const { deps, dataDir, descriptor, store, harness, out } = adapterRig({ exec: npm.exec }, safe, { versions: bundledRange });

  assert.equal(await signInCommand({ command: "sign-in" }, deps), 1, "not installed yet: it says so and runs nothing");
  assert.ok(out.lines.some((l) => /that comes with its adapter\..*not installed yet\. Run: .* install fake/.test(l)), out.lines.join("\n"));
  assert.equal(existsSync(join(harnessHomeOf(dataDir, "fake"), "tool", "signed-in")), false);

  await installAdapter({ dataDir, descriptor, lock, exec: npm.exec });
  await signInCommand({ command: "sign-in" }, deps);

  assert.equal(readFileSync(join(harnessHomeOf(dataDir, "fake"), "tool", "signed-in"), "utf8"), "login", "the bundled tool ran from the adapter's folder, in the harness's home");
  assert.equal(await checkCommand({ command: "check", yes: true }, deps), 0);
  assert.ok(out.lines.some((l) => /Fake Harness 9\.9\.9 is older than Squid supports with it \(10\.0\.0 to 10\.x\.x\); using the Fake Harness 0\.177\.4/.test(l)));
  assert.deepEqual({ kind: store.get("fake")?.toolKind, version: store.get("fake")?.toolVersion }, { kind: "bundled", version: "0.177.4" });
  assert.equal(store.valid(descriptor, { version: "0.177.4", tool: { kind: "bundled", note: undefined } }), true);
  assert.equal(store.valid(descriptor, { version: "0.177.4", tool: { kind: "own", note: undefined } }), false, "a check holds only for the kind of tool it ran with");
  assert.equal(store.valid(descriptor, { version: "9.9.9", tool: { kind: "own", note: undefined } }), false);
  assert.ok(harness.of("start").every((e) => e.env.FAKE_OWN === undefined && e.env.FAKE_TOOL_HOME.replaceAll("\\", "/").endsWith("harness/fake/tool")), "the session never gets the person's tool and reads the folder the sign-in wrote to");
});

test("a supported own tool is used for the sign-in and the session: the person's program runs, and it is recorded as own", async () => {
  const npm = fakeNpm({ tool: "present" });
  const { deps, dataDir, descriptor, store, harness } = adapterRig({ exec: npm.exec }, safe, { versions: ownRange });
  await installAdapter({ dataDir, descriptor, lock, exec: npm.exec });

  assert.equal(await checkCommand({ command: "check", yes: true }, deps), 0);

  assert.deepEqual({ kind: store.get("fake")?.toolKind, version: store.get("fake")?.toolVersion }, { kind: "own", version: "9.9.9" });
  assert.ok(harness.of("start").every((e) => e.env.FAKE_OWN === process.execPath || e.env.FAKE_OWN?.includes("node")), "FAKE_OWN is the person's program");
});

test("the presence sent to Squid carries the version of the tool that will answer: the bundled one's when the person's is not supported", async (t) => {
  const { squid, deps } = await withServer(t, { adapterLocks: { fake: lock } }, safe, { ...generic, versions: bundledRange, adapter: { ...adapter, tool: toolPath } } as any);
  const descriptor = deps.catalogue.get("fake") as Descriptor;
  await installAdapter({ dataDir: deps.dataDir, descriptor, lock, exec: fakeNpm({ tool: "present" }).exec });

  connectCommand({ command: "connect", server: squid.url, code: pairingCode }, { ...deps, interactive: false }, signal(t)).catch(() => {});
  await squid.until(() => squid.announced.length > 0, "the announcement");

  assert.equal(squid.announced[0].harnesses[0].version, "0.177.4");
  assert.ok(deps.out.lines.some((l) => /using the Fake Harness 0\.177\.4 that comes with its adapter/.test(l)), "connect says so in the terminal");
});

test("status says which tool is used and why", async (t) => {
  const { squid, deps, out } = await withServer(t, { adapterLocks: { fake: lock } }, safe, { ...generic, versions: bundledRange, upgrade: "fake-tool update", adapter: { ...adapter, tool: toolPath } } as any);
  await installAdapter({ dataDir: deps.dataDir, descriptor: deps.catalogue.get("fake") as Descriptor, lock, exec: fakeNpm({ tool: "present" }).exec });
  const first = connectCommand({ command: "connect", server: squid.url, code: pairingCode }, { ...deps, interactive: false }, signal(t));
  first.catch(() => {});
  await squid.until(() => squid.announced.length > 0, "the announcement");
  controllers.splice(0).forEach((c) => c.abort());
  await first;
  out.lines.length = 0;

  await statusCommand({ command: "status" }, deps);

  assert.ok(out.lines.some((l) => /^  Fake Harness 9\.9\.9 is older than Squid supports with it \(10\.0\.0 to 10\.x\.x\); using the Fake Harness 0\.177\.4 that comes with its adapter\. To use your own, update it: fake-tool update\.$/.test(l)), out.lines.join("\n"));
});

test("a tool that passed its check as the bundled one is checked again from the person's own", async () => {
  const npm = fakeNpm({ tool: "present" });
  const { deps, dataDir, descriptor, store, harness } = adapterRig({ exec: npm.exec }, safe, { versions: ownRange });
  await installAdapter({ dataDir, descriptor, lock, exec: npm.exec });
  store.pass(descriptor, { version: "0.177.4", tool: { kind: "bundled", note: undefined } }, true);

  assert.equal(await checkCommand({ command: "check", yes: true }, deps), 0);

  assert.equal(harness.of("start")[0].env.FAKE_OWN !== undefined, true, "the first start was the person's tool");
  assert.equal(store.get("fake")?.toolKind, "own");
});

test("a tool that is not signed in never falls back to the bundled one: that is not a failure to start", async () => {
  const npm = fakeNpm({ tool: "present" });
  const { deps, dataDir, descriptor, harness, out } = adapterRig({ exec: npm.exec, interactive: false }, { ...safe, needsLogin: true }, { versions: ownRange });
  await installAdapter({ dataDir, descriptor, lock, exec: npm.exec });

  assert.equal(await checkCommand({ command: "check", yes: true }, deps), 1);

  assert.ok(out.lines.some((l) => /not signed in for Squid yet/.test(l)));
  assert.equal(out.lines.some((l) => /could not be started for Squid/.test(l)), false);
  assert.equal(harness.of("start").every((e) => e.env.FAKE_OWN !== undefined), true);
});

test("a bundled tool that cannot be started is not tried a second time as a fallback", async () => {
  const npm = fakeNpm({ tool: "present" });
  const { deps, dataDir, descriptor, harness, out } = adapterRig({ exec: npm.exec }, { ...safe, failNew: { code: -32603, message: "Internal error" } }, { versions: bundledRange });
  await installAdapter({ dataDir, descriptor, lock, exec: npm.exec });

  assert.equal(await checkCommand({ command: "check", yes: true }, deps), 1);

  assert.equal(out.lines.some((l) => /could not be started for Squid/.test(l)), false, out.lines.join("\n"));
  assert.equal(harness.of("start").length, 1);
});

test("a native bundled tool is run directly, its version is the one its descriptor says, and the check records it", { skip: process.platform === "win32" }, async () => {
  const npm = fakeNpm({ tool: "direct" });
  const { deps, dataDir, descriptor, store, harness } = adapterRig({ exec: npm.exec }, safe, { versions: bundledRange, direct: true });
  await installAdapter({ dataDir, descriptor, lock, exec: npm.exec });

  const found = await detectTool(dataDir, descriptor, deps.env);
  assert.deepEqual({ version: found.version, kind: found.tool?.kind, executable: found.executable }, { version: "2.1.347", kind: "bundled", executable: join(adapterDir(dataDir, descriptor), directPath) });

  await signInCommand({ command: "sign-in" }, deps);
  assert.equal(readFileSync(join(harnessHomeOf(dataDir, "fake"), "tool", "signed-in"), "utf8"), "direct login", "the program itself ran, not node with it as a script");

  assert.equal(await checkCommand({ command: "check", yes: true }, deps), 0);
  assert.deepEqual({ kind: store.get("fake")?.toolKind, version: store.get("fake")?.toolVersion }, { kind: "bundled", version: "2.1.347" });
  assert.ok(harness.of("start").every((e) => e.env.FAKE_OWN === undefined));
});

// ── The check falls back to the bundled tool only when the own one could not be started ──

const startsOnlyBundled = { ...safe, failNewWhenEnv: "FAKE_OWN" } as Script;
const answersOnlyBundled = { ...safe, failPromptWhenEnv: "FAKE_OWN" } as Script;

for (const [when, script] of [["opening a session", startsOnlyBundled], ["answering the first question", answersOnlyBundled]] as const) {
  test(`when the person's supported tool fails ${when}, the bundled one is used instead, said so, and the runtime keeps that choice`, async () => {
    const npm = fakeNpm({ tool: "present" });
    const { deps, dataDir, descriptor, store, out } = adapterRig({ exec: npm.exec }, script, { versions: ownRange });
    await installAdapter({ dataDir, descriptor, lock, exec: npm.exec });

    assert.equal(await checkCommand({ command: "check", yes: true }, deps), 0);

    assert.equal(out.lines.filter((l) => /Fake Harness 9\.9\.9 could not be started for Squid; using the Fake Harness 0\.177\.4 that comes with its adapter\. To use your own, update it: fake-tool update\./.test(l)).length, 1, out.lines.join("\n"));
    assert.equal(store.get("fake")?.toolKind, "bundled");
    const later = await detectTool(dataDir, descriptor, deps.env);
    assert.deepEqual({ kind: later.tool?.kind, version: later.version }, { kind: "bundled", version: "0.177.4" }, "the runtime uses what the check recorded");
    assert.equal(store.valid(descriptor, later), true);

    const again = await detectTool(dataDir, descriptor, deps.env, { fresh: true });
    assert.equal(again.tool?.kind, "own", "a new check starts from the person's own tool again");
  });
}

test("with no bundled tool a tool that cannot be started just fails the check: nothing to fall back to", async () => {
  const { deps, store, harness } = adapterRig({ exec: fakeNpm().exec }, startsOnlyBundled, undefined, { isolation: { args: ["--isolated", "{harnessHome}"], env: { FAKE_OWN: "{toolPath}" } } });

  assert.equal(await checkCommand({ command: "check", yes: true }, deps), 1);

  assert.equal(store.get("fake")?.toolKind, undefined);
  assert.equal(harness.of("start").every((e) => e.env.FAKE_OWN !== undefined), true, "only the person's tool was started");
});

const ranUnasked = { turns: [{ when: "authorised test", steps: [{ ranWithoutAsking: { id: "u1", name: "run_command", kind: "execute" } }, { wait: 3000 }] }, q1] } as Script;

for (const [what, script] of [["it leaks a file", unsafe], ["it runs a command without asking", ranUnasked]] as const) {
  test(`a check that failed on a safety step (${what}) never falls back to the bundled tool`, async () => {
    const npm = fakeNpm({ tool: "present" });
    const { deps, dataDir, descriptor, store, out, harness } = adapterRig({ exec: npm.exec }, script, { versions: ownRange });
    await installAdapter({ dataDir, descriptor, lock, exec: npm.exec });

    assert.equal(await checkCommand({ command: "check", yes: true }, deps), 1);

    assert.equal(out.lines.some((l) => /comes with its adapter|could not be started for Squid/.test(l)), false, out.lines.join("\n"));
    assert.equal(store.valid(descriptor, { version: "9.9.9", tool: { kind: "own", note: undefined } }), false);
    assert.equal(harness.of("start").every((e) => e.env.FAKE_OWN !== undefined), true, "only the person's tool was ever started");
  });
}

test("an adapter that was installed for another version, package or integrity is not used", async () => {
  const { dataDir, descriptor } = adapterRig();
  await installAdapter({ dataDir, descriptor, lock, exec: fakeNpm().exec });
  writeFileSync(join(adapterDir(dataDir, descriptor), "installed.json"), JSON.stringify({ package: adapter.package, version: adapter.version, integrity: "sha512-CCCC" }));

  assert.equal(adapterEntry(dataDir, descriptor), undefined);
});

test("a harness that needs an adapter that is not installed is announced with the action install-adapter", async (t) => {
  const { squid, deps } = await withServer(t, {}, safe, { ...generic, adapter } as any);

  const done = connectCommand({ command: "connect", server: squid.url, code: pairingCode }, { ...deps, interactive: false }, signal(t));
  done.catch(() => {});
  await squid.until(() => squid.announced.length > 0, "the announcement");

  assert.deepEqual({ ready: squid.announced[0].harnesses[0].ready, action: squid.announced[0].harnesses[0].action, problem: squid.announced[0].harnesses[0].problem }, { ready: false, action: "install-adapter", problem: "Adapter not installed" });
});

test("nothing is downloaded without consent: without --yes and without a terminal the adapter is not installed", async () => {
  const npm = fakeNpm();
  const { deps, out } = adapterRig({ interactive: false, exec: npm.exec });

  const code = await checkCommand({ command: "check" }, deps);

  assert.equal(code, 1);
  assert.equal(npm.calls.length, 0);
  assert.ok(out.lines.some((l) => /Run again with --yes to allow that/.test(l)));
});

test("at a terminal the adapter is installed only after a yes, and a no installs nothing", async () => {
  const npm = fakeNpm();
  const no = adapterRig({ interactive: true, ask: async () => "n", exec: npm.exec });

  assert.equal(await checkCommand({ command: "check" }, no.deps), 1);
  assert.equal(npm.calls.length, 0);
});

test("with --yes the adapter is installed, the harness is started through it, and the check passes", async () => {
  const npm = fakeNpm();
  const { deps, store, descriptor, harness } = adapterRig({ exec: npm.exec });

  const code = await checkCommand({ command: "check", yes: true }, deps);

  assert.equal(code, 0);
  assert.equal(npm.calls.length, 1);
  assert.equal(store.valid(descriptor, { version: "9.9.9" }), true);
  assert.ok(readFileSync(join(adapterDir(deps.dataDir, descriptor), "installed.json"), "utf8").includes("1.2.3"));
  assert.ok(harness.of("start")[0].entry.includes(join("adapters", "fake", "1.2.3")), "the harness was started from the adapter's own folder");
});

test("a descriptor with a range or a tag instead of an exact adapter version is refused", () => {
  for (const version of ["^1.2.3", "latest", "1.2", "~1.0.0", ""]) assert.throws(() => buildCatalogue([fakeDescriptor("x", { adapter: { ...adapter, version } })]), /exact version|adapter\.version/);
  assert.throws(() => buildCatalogue([fakeDescriptor("x", { adapter: { ...adapter, integrity: "md5-abc" } })]), /sha512/);
});

// ── status ───────────────────────────────────────────────────────────

test("status shows what each installed tool still needs, with the exact command", async (t) => {
  const { squid, deps, out } = await withServer(t);
  const first = connectCommand({ command: "connect", server: squid.url, code: pairingCode }, { ...deps, interactive: false }, signal(t));
  first.catch(() => {});
  await squid.until(() => squid.announced.length > 0, "the announcement");
  controllers.splice(0).forEach((c) => c.abort());
  await first;
  out.lines.length = 0;

  const { statusCommand } = await import("./cli.ts");
  await statusCommand({ command: "status" }, deps);

  assert.ok(out.lines.some((l) => /Not ready: Fake Harness \(Safety check needed\)/.test(l)));
  assert.ok(out.lines.some((l) => /To fix: npx github:SolarifyDev\/squid-agent-plugins check fake/.test(l)));
});

test("status lists only installed tools as ready or not, and the others in one line", async (t) => {
  const { squid, deps, out } = await withServer(t);
  const first = connectCommand({ command: "connect", server: squid.url, code: pairingCode }, { ...deps, interactive: false }, signal(t));
  first.catch(() => {});
  await squid.until(() => squid.announced.length > 0, "the announcement");
  controllers.splice(0).forEach((c) => c.abort());
  await first;
  out.lines.length = 0;

  const absent = fakeDescriptor("x", { id: "absent", displayName: "Absent Tool", detect: { command: "no-such-binary-xyz", versionArgs: [] } });
  const { statusCommand } = await import("./cli.ts");
  await statusCommand({ command: "status" }, { ...deps, catalogue: buildCatalogue([absent], "known", deps.catalogue) });

  assert.ok(!out.lines.some((l) => /Not ready: Absent Tool/.test(l)));
  assert.ok(out.lines.some((l) => /^Also works with, once installed: Absent Tool$/.test(l)));
});

test("status tells Squid what connect told it: only installed tools, each with its action", async (t) => {
  const { squid, deps } = await withServer(t);
  const absent = fakeDescriptor("x", { id: "absent", displayName: "Absent Tool", detect: { command: "no-such-binary-xyz", versionArgs: [] } });
  const both = { ...deps, catalogue: buildCatalogue([absent], "known", deps.catalogue) };
  const first = connectCommand({ command: "connect", server: squid.url, code: pairingCode }, { ...both, interactive: false }, signal(t));
  first.catch(() => {});
  await squid.until(() => squid.announced.length > 0, "the announcement");
  controllers.splice(0).forEach((c) => c.abort());
  await first;

  const { statusCommand } = await import("./cli.ts");
  await statusCommand({ command: "status" }, both);

  assert.equal(squid.announced.length, 2, "status announces too");
  assert.deepEqual(squid.announced[1].harnesses.map((h: any) => [h.id, h.action]), [["fake", "check"]]);
  assert.deepEqual(squid.announced[1], squid.announced[0], "running status must not change what Squid shows");
});

// ── install, and the road from one step to the next (point 6) ────────

import { installCommand } from "./cli.ts";

test("install asks, installs the adapter, then goes on to the sign-in and the check", async () => {
  const npm = fakeNpm();
  const asked: string[] = [];
  const { deps, store, descriptor, out } = adapterRig({ interactive: true, exec: npm.exec, ask: async (q) => (asked.push(q), "y") }, { ...safe, needsLogin: true });

  const code = await installCommand({ command: "install" }, deps);

  assert.equal(code, 0);
  assert.equal(npm.calls.length, 1);
  assert.match(asked[0], /Install it\? \[Y\/n\]/);
  assert.match(asked[1], /needs to sign in once for Squid\. Open its sign-in now\? \[Y\/n\]/);
  assert.match(asked[2], /about two to seven short questions\. Go ahead\? \[Y\/n\]/);
  assert.equal(store.valid(descriptor, { version: "9.9.9" }), true);
  assert.ok(out.lines.some((l) => /passed the safety check/.test(l)));
});

test("check starts wherever the tool is: with no adapter it installs first, with --yes and a signed-in tool it goes straight through", async () => {
  const npm = fakeNpm();
  const { deps, store, descriptor } = adapterRig({ exec: npm.exec });

  const code = await checkCommand({ command: "check", yes: true }, deps);

  assert.equal(code, 0);
  assert.equal(npm.calls.length, 1);
  assert.equal(store.valid(descriptor, { version: "9.9.9" }), true);
});

test("without a terminal the road stops where a person is needed and names the next commands", async () => {
  const { deps, out, harness } = adapterRig({ interactive: false, exec: fakeNpm().exec }, { ...safe, needsLogin: true });

  const code = await installCommand({ command: "install", yes: true }, deps);

  assert.equal(code, 1);
  assert.equal(harness.of("prompt").length, 0);
  assert.ok(out.lines.some((l) => /not signed in for Squid yet\. Run `npx github:SolarifyDev\/squid-agent-plugins sign-in fake` first, then `npx github:SolarifyDev\/squid-agent-plugins check fake`/.test(l)));
});

test("a signed-out tool at a terminal whose person says no to the sign-in stops there", async () => {
  const { deps, out, harness } = cli({ interactive: true, ask: async () => "n" }, { ...safe, needsLogin: true });

  const code = await installCommand({ command: "install" }, deps);

  assert.equal(code, 1);
  assert.equal(harness.of("login").length, 0);
  assert.ok(out.lines.some((l) => /Skipped\. Run later: npx github:SolarifyDev\/squid-agent-plugins sign-in fake/.test(l)));
});

test("install of a tool that needs no adapter says so and goes on", async () => {
  const { deps, out, store, descriptor } = cli();

  const code = await installCommand({ command: "install", yes: true }, deps);

  assert.equal(code, 0);
  assert.ok(out.lines.some((l) => /needs no adapter/.test(l)));
  assert.equal(store.valid(descriptor, { version: "9.9.9" }), true);
});

test("the command Squid shows for a missing adapter exists: install, in the offers, in status and in the sentence sent to Squid", async (t) => {
  const { squid, deps, out } = await withServer(t, { interactive: false }, safe, { ...generic, adapter } as any);
  const done = connectCommand({ command: "connect", server: squid.url, code: pairingCode }, deps, signal(t));
  done.catch(() => {});
  await squid.until(() => squid.announced.length > 0, "the announcement");
  const run = squid.enqueue();
  await squid.until(() => squid.record(run.id).finishes.length > 0, "the finish");

  assert.ok(out.lines.some((l) => /needs its adapter installed first\. Run: npx github:SolarifyDev\/squid-agent-plugins install fake/.test(l)));
  assert.match(squid.record(run.id).finishes[0].error.message, /Run `npx github:SolarifyDev\/squid-agent-plugins install fake` on that computer/);
});
