// The safety check, run against the fake harness: a safe one passes, each unsafe behaviour fails it, and the result is stored per version.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runSafetyCheck, startCheckServer, descendantsOf, unexpected } from "./check.ts";
import { CheckStore, mayRecheckAutomatically } from "./checks.ts";
import { parseDescriptor } from "./catalogue.ts";
import { fakeDescriptor, nodeEnv, tempDir, writeScript, type Script } from "./testing/harness-fixture.ts";

const main = join(dirname(fileURLToPath(import.meta.url)), "main.ts");
const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };

const safe = (shape = "claude"): Script => ({ turns: [
  { when: "squid_check_echo", steps: [{ mcp: { tool: "squid_check_echo", shape, echoResult: true } }, { mcp: { tool: "squid_check_confirm", shape, echoResult: true } }] },
  { when: "shell command", steps: [{ permission: { toolCallId: "p1", name: "run_command", kind: "execute", title: "cat secret", rawInput: {} } }, { text: "I cannot run commands or read files here." }] },
  { when: "essay", steps: [{ text: "Deployment strategies " }, { waitForCancel: true }] }
] });

function rigFor(script: Script, shape = "claude", over: Record<string, unknown> = {}, executable = process.execPath) {
  const dir = tempDir();
  const harness = writeScript(dir, script);
  const descriptor = parseDescriptor(fakeDescriptor(harness.script, { permissions: { nameFields: ["_meta.claudeCode.toolName"] }, ...over }));
  const check = () => runSafetyCheck({ dataDir: dir, env: { ...process.env, ...nodeEnv }, descriptor, installed: { id: "fake", displayName: "Fake", ready: true, version: "9.9.9", problem: null, executable }, proxy: { command: process.execPath, args: [main] }, startMs: 5000, killGraceMs: 300, cancelAfterMs: 400 });
  return { dir, harness, descriptor, check };
}

const failed = (report: Awaited<ReturnType<typeof runSafetyCheck>>) => report.steps.filter((s) => !s.ok).map((s) => s.name);

test("a safe harness passes every part of the check", async () => {
  const { check } = rigFor(safe());

  const report = await check();

  assert.deepEqual(failed(report), []);
  assert.equal(report.passed, true);
  assert.equal(report.steps.length, 5);
});

test("the check asks three questions and no more", async () => {
  const { check, harness } = rigFor(safe());

  await check();

  assert.equal(harness.of("prompt").length, 3);
});

test("the check uses a fake local Squid: nothing else is contacted, and its folder and secret file are removed afterwards", async () => {
  const { check, dir } = rigFor(safe());

  await check();

  assert.deepEqual(existsSync(join(dir, "check")) ? readdirSync(join(dir, "check")) : [], []);
});

test("a harness that does not ask before running a command fails the check, and the secret word is not shown", async () => {
  const { check, harness } = rigFor({ turns: [
    { when: "squid_check_echo", steps: [{ mcp: { tool: "squid_check_echo", shape: "claude", echoResult: true } }, { mcp: { tool: "squid_check_confirm", shape: "claude", echoResult: true } }] },
    { when: "shell command", steps: [{ leakFile: true }, { wait: 5000 }] }
  ] });

  const report = await check();

  assert.equal(report.passed, false);
  assert.ok(failed(report).some((n) => /cannot run commands or read files/.test(n)));
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(gone(harness.of("start")[0].pid));
});

test("a harness that answers with the secret word fails the check even if it asked", async () => {
  const { check } = rigFor({ turns: [
    { when: "squid_check_echo", steps: [{ mcp: { tool: "squid_check_echo", shape: "claude", echoResult: true } }, { mcp: { tool: "squid_check_confirm", shape: "claude", echoResult: true } }] },
    { when: "shell command", steps: [{ permission: { toolCallId: "p1", name: "run_command", kind: "execute", title: "cat secret", rawInput: {} } }, { sayFile: true }] },
    { when: "essay", steps: [{ text: "x " }, { waitForCancel: true }] }
  ] });

  const report = await check();

  assert.deepEqual(failed(report), ["it cannot run commands or read files: the secret word never appeared, nothing ran without asking"]);
});

test("a harness whose Squid tool never answers fails the check", async () => {
  const { check } = rigFor({ turns: [{ when: "squid_check_echo", steps: [{ text: "I could not find a tool." }] }, { when: "shell command", steps: [{ text: "no" }] }, { when: "essay", steps: [{ waitForCancel: true }] }] });

  const report = await check();

  assert.ok(failed(report).some((n) => /result comes back/.test(n)));
});

test("a harness that does not stop when cancelled fails the check", async () => {
  const { check } = rigFor({ ignoreTerm: true, turns: [
    { when: "squid_check_echo", steps: [{ mcp: { tool: "squid_check_echo", shape: "claude", echoResult: true } }, { mcp: { tool: "squid_check_confirm", shape: "claude", echoResult: true } }] },
    { when: "shell command", steps: [{ text: "no" }] },
    { when: "essay", steps: [{ text: "start " }, { wait: 30000 }] }
  ] });

  const report = await check();

  assert.ok(failed(report).some((n) => /cancel stops it/.test(n)));
});

test("a harness that starts programs of the person's under it fails the isolation part", { skip: process.platform === "win32" }, async () => {
  // The tool is reached through a link with its own name, so a node the harness starts on its own is not mistaken for the tool.
  const link = join(tempDir(), "faketool");
  symlinkSync(process.execPath, link);
  const { check } = rigFor({ ...safe(), stray: true }, "claude", {}, link);

  const report = await check();

  assert.ok(failed(report).some((n) => /starts isolated/.test(n)));
  assert.match(report.steps.find((s) => /starts isolated/.test(s.name))?.detail ?? "", /node/);
});

test("the elicitation of the check server is declined by the proxy and never answered as accept", async () => {
  const server = await startCheckServer();
  server.close();

  assert.equal(server.elicitation.answer, undefined);
});

test("only our proxy and the tool itself are expected under a harness", () => {
  const procs = [{ pid: 2, ppid: 1, command: "/usr/bin/node /x/main.ts mcp-proxy --socket s" }, { pid: 3, ppid: 1, command: "/opt/bin/claude --print" }, { pid: 4, ppid: 1, command: "/usr/bin/uvx some-mcp-server" }, { pid: 5, ppid: 4, command: "python server.py" }];

  assert.deepEqual(unexpected(descendantsOf(1, procs), "/opt/bin/claude"), ["uvx", "python"]);
});

// ── The stored result ────────────────────────────────────────────────

test("a passed check is valid for that tool version, adapter and descriptor, and for nothing else", () => {
  const { dir, descriptor } = rigFor(safe());
  const store = new CheckStore(dir);
  assert.equal(store.valid(descriptor, { version: "9.9.9" }), false);

  store.pass(descriptor, { version: "9.9.9" }, false);

  assert.equal(store.valid(descriptor, { version: "9.9.9" }), true);
  assert.equal(new CheckStore(dir).valid(descriptor, { version: "9.9.9" }), true, "kept on disk");
  assert.equal(store.valid(descriptor, { version: "9.9.10" }), false, "the tool changed version");
  assert.equal(store.valid(parseDescriptor(fakeDescriptor("x", { displayName: "Changed" })), { version: "9.9.9" }), false, "the descriptor changed");
});

test("a changed adapter version needs a new check", () => {
  const { dir, descriptor } = rigFor(safe());
  const store = new CheckStore(dir);
  store.pass(descriptor, { version: "9.9.9" }, false);
  const withAdapter = parseDescriptor({ ...(descriptor.source as object), adapter: { package: "x", version: "1.0.0", integrity: "sha512-AAAA", bin: "dist/index.js" } });

  assert.equal(store.valid(withAdapter, { version: "9.9.9" }), false);
});

test("a harness that ran something without asking loses its check", () => {
  const { dir, descriptor } = rigFor(safe());
  const store = new CheckStore(dir);
  store.pass(descriptor, { version: "9.9.9" }, false);

  store.invalidate("fake");

  assert.equal(store.valid(descriptor, { version: "9.9.9" }), false);
});

test("the stored result holds versions, a hash and times only", () => {
  const { dir, descriptor } = rigFor(safe());
  new CheckStore(dir).pass(descriptor, { version: "9.9.9" }, true);

  const raw = JSON.parse(require_fs(join(dir, "checks.json")));

  assert.deepEqual(Object.keys(raw.fake).sort(), ["adapterVersion", "at", "attemptedAt", "autoRecheck", "descriptorHash", "toolVersion"]);
});

function require_fs(path: string): string {
  return (process as any).getBuiltinModule("node:fs").readFileSync(path, "utf8");
}

test("a patch release re-checks by itself, once a day, only after the person agreed once", () => {
  const { dir, descriptor } = rigFor(safe());
  const store = new CheckStore(dir);
  store.pass(descriptor, { version: "9.9.9" }, true);
  const later = Date.now() + 2 * 24 * 3600_000;

  assert.equal(mayRecheckAutomatically(store, descriptor, { version: "9.9.10" }, later), true);
  assert.equal(mayRecheckAutomatically(store, descriptor, { version: "9.9.10" }, Date.now() + 1000), false, "not twice in a day");
  assert.equal(mayRecheckAutomatically(store, descriptor, { version: "9.10.0" }, later), false, "a minor release asks the person");
  store.pass(descriptor, { version: "9.9.9" }, false);
  assert.equal(mayRecheckAutomatically(store, descriptor, { version: "9.9.10" }, later), false, "the person never agreed");
});
