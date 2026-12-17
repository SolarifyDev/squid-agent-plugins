// The commands a person types: connect, status, disconnect. Against the fake Squid, with a fake keychain and a fake harness.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { parseCli, connectCommand, statusCommand, disconnectCommand, defaultDataDir, acquireLock, type CliDeps } from "./cli.ts";
import { buildCatalogue, parseDescriptor, writeHarnessFiles, type Descriptor } from "./catalogue.ts";
import { CheckStore } from "./checks.ts";
import { recordingOut } from "./ui.ts";
import { createTokenStore } from "./secrets.ts";
import { FakeSquid, pairingCode } from "./testing/fake-squid.ts";
import { fakeDescriptor, nodeEnv, tempDir, writeScript } from "./testing/harness-fixture.ts";
import { fastSettings } from "./testing/runner-rig.ts";

async function setup(t: any, over: Partial<CliDeps> = {}) {
  const squid = await FakeSquid.start();
  const dataDir = tempDir();
  const harness = writeScript(tempDir(), { turns: [{ steps: [{ text: "hi" }] }] });
  const out = recordingOut();
  const deps: CliDeps = { out, dataDir, catalogue: buildCatalogue([fakeDescriptor(harness.script)]), env: { ...process.env, ...nodeEnv }, platform: "test-x64", hostname: "Test Computer", version: "0.1.0", proxy: { command: process.execPath, args: [new URL("./main.ts", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")] }, tokenStore: createTokenStore({ dataDir, platform: "freebsd" as NodeJS.Platform, exec: async () => ({ code: 1, stdout: "", stderr: "" }) }), settings: fastSettings, ...over };
  new CheckStore(dataDir).pass(deps.catalogue.get("fake") as Descriptor, { version: "9.9.9" }, false);
  t.after(() => squid.stop());
  return { squid, deps, out, dataDir };
}

// Online means announced to Squid and the banner printed (the server sees the announcement first).
async function online(squid: FakeSquid, deps: CliDeps): Promise<void> {
  await squid.until(() => squid.announced.length > 0 && (deps.out as ReturnType<typeof recordingOut>).lines.some((l) => /Waiting for questions/.test(l)), "the runner to come online");
}

function running(deps: CliDeps, args: Parameters<typeof connectCommand>[0]) {
  const controller = new AbortController();
  const done = connectCommand(args, deps, controller.signal);
  done.catch(() => {});
  return { done, stop: async () => { controller.abort(); return done; } };
}

const shown = (out: { lines: string[] }) => out.lines.join("\n");

// ── Reading the command line ─────────────────────────────────────────

test("connect needs --server; a code must look like XXXX-XXXX", () => {
  assert.deepEqual(parseCli(["connect", "--server", "https://s.example.com", "--code", "ABCD-1234"]), { command: "connect", server: "https://s.example.com", code: "ABCD-1234", name: undefined, dataDir: undefined, harness: undefined, yes: undefined });
  assert.throws(() => parseCli(["connect"]), /--server/);
  assert.throws(() => parseCli(["connect", "--server", "https://s", "--code", "nope"]), /code/i);
  assert.equal(parseCli(["connect", "--server", "https://s", "--code", "abcd-1234"]).code, "ABCD-1234");
});

test("other commands and mistakes", () => {
  assert.equal(parseCli(["status"]).command, "status");
  assert.equal(parseCli(["disconnect"]).command, "disconnect");
  assert.equal(parseCli([]).command, "help");
  assert.equal(parseCli(["--help"]).command, "help");
  assert.equal(parseCli(["--version"]).command, "version");
  assert.throws(() => parseCli(["frobnicate"]), /unknown command/);
  assert.throws(() => parseCli(["connect", "--server", "https://s", "--ignore-certificate-errors"]), /unknown|option/i);
});

test("the data folder follows each platform's custom", () => {
  assert.equal(defaultDataDir("darwin", {}, "/Users/me"), join("/Users/me", "Library", "Application Support", "squid-agent"));
  assert.equal(defaultDataDir("linux", {}, "/home/me"), join("/home/me", ".local", "share", "squid-agent"));
  assert.equal(defaultDataDir("linux", { XDG_DATA_HOME: "/x" }, "/home/me"), join("/x", "squid-agent"));
  assert.match(defaultDataDir("win32", { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" }, "C:\\Users\\me"), /squid-agent$/);
});

// ── connect ──────────────────────────────────────────────────────────

test("connect with a code pairs, stores the token outside the config, and goes online", async (t) => {
  const { squid, deps, out, dataDir } = await setup(t);

  const run = running(deps, { command: "connect", server: squid.url, code: pairingCode });
  await online(squid, deps);

  assert.deepEqual(squid.pairings[0], { code: pairingCode, name: "Test Computer", platform: "test-x64", version: "0.1.0" });
  assert.equal(squid.requests.find((r) => r.method === "PUT")?.headers["x-squid-runner-token"], squid.runnerToken);
  assert.match(shown(out), /Paired this computer with/);
  assert.match(shown(out), /Connected to .* as Mars/);
  assert.match(shown(out), /Ready: Fake Harness 9\.9\.9/);
  const config = JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8"));
  assert.deepEqual({ server: config.server, runnerId: config.runnerId, name: config.name }, { server: squid.url, runnerId: squid.runnerId, name: "Test Computer" });
  assert.equal(readFileSync(join(dataDir, "config.json"), "utf8").includes(squid.runnerToken), false);
  assert.equal(await run.stop(), 0);
});

test("the token and the pairing code are never printed", async (t) => {
  const { squid, deps, out } = await setup(t);

  const run = running(deps, { command: "connect", server: squid.url, code: pairingCode });
  await online(squid, deps);
  await run.stop();

  assert.equal(shown(out).includes(squid.runnerToken), false);
  assert.equal(shown(out).includes(pairingCode), false);
});

test("without a code, connect uses the stored token", async (t) => {
  const { squid, deps } = await setup(t);
  const first = running(deps, { command: "connect", server: squid.url, code: pairingCode });
  await online(squid, deps);
  await first.stop();
  squid.announced.length = 0;

  const second = running(deps, { command: "connect", server: squid.url });
  await squid.until(() => squid.announced.length > 0, "the second announcement");

  assert.equal(squid.pairings.length, 1, "no second pairing");
  await second.stop();
});

test("without a code and nothing stored, connect says how to get one", async (t) => {
  const { squid, deps } = await setup(t);

  await assert.rejects(connectCommand({ command: "connect", server: squid.url }, deps, new AbortController().signal), /pairing code/i);
});

test("a wrong pairing code says so in plain words and stores nothing", async (t) => {
  const { squid, deps, dataDir } = await setup(t);

  await assert.rejects(connectCommand({ command: "connect", server: squid.url, code: "WRONG-CODE" }, deps, new AbortController().signal), /wrong, was already used, or has expired|pairing code/i);
  assert.equal(existsSync(join(dataDir, "config.json")), false);
  assert.equal(existsSync(join(dataDir, "credentials.json")), false);
});

test("a computer paired with one server will not silently talk to another", async (t) => {
  const { squid, deps } = await setup(t);
  const other = await FakeSquid.start();
  t.after(() => other.stop());
  const first = running(deps, { command: "connect", server: squid.url, code: pairingCode });
  await online(squid, deps);
  await first.stop();

  await assert.rejects(connectCommand({ command: "connect", server: other.url }, deps, new AbortController().signal), /paired with/i);
  assert.equal(other.requests.length, 0, "the token was not sent to the other server");
});

test("http to a computer that is not this one gets a warning; this computer does not", async (t) => {
  const { squid, deps, out } = await setup(t);

  const local = running(deps, { command: "connect", server: squid.url, code: pairingCode });
  await online(squid, deps);
  await local.stop();
  assert.equal(shown(out).includes("not encrypted"), false);

  const remote = await setup(t);
  await assert.rejects(connectCommand({ command: "connect", server: "http://squid.example.invalid:5098", code: pairingCode }, remote.deps, AbortSignal.abort()), () => true);
  assert.match(shown(remote.out), /not encrypted/);
});

test("turning certificate checking off through the environment is refused", async (t) => {
  const { squid, deps } = await setup(t, { env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" } });

  await assert.rejects(connectCommand({ command: "connect", server: squid.url, code: pairingCode }, deps, new AbortController().signal), /certificate/i);
  assert.equal(squid.requests.length, 0);
});

test("a revoked computer deletes its stored token and says how to connect again", async (t) => {
  const { squid, deps, out, dataDir } = await setup(t);
  const run = running(deps, { command: "connect", server: squid.url, code: pairingCode });
  await online(squid, deps);

  squid.revoked = true;
  const code = await run.done;

  assert.equal(code, 1);
  assert.equal(existsSync(join(dataDir, "credentials.json")) && readFileSync(join(dataDir, "credentials.json"), "utf8").includes(squid.runnerToken), false);
  assert.equal(existsSync(join(dataDir, "config.json")), false);
  assert.match(shown(out), /revoked/);
});

test("a second connect on the same data folder is refused while the first runs", async (t) => {
  const { squid, deps } = await setup(t);
  const first = running(deps, { command: "connect", server: squid.url, code: pairingCode });
  await online(squid, deps);

  await assert.rejects(connectCommand({ command: "connect", server: squid.url }, deps, new AbortController().signal), /already running/i);
  await first.stop();
});

test("a lock left by a dead process is taken over, and released on stop", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "connect.lock"), "999999");

  const release = acquireLock(dir);
  assert.equal(readFileSync(join(dir, "connect.lock"), "utf8"), String(process.pid));
  release();

  assert.equal(existsSync(join(dir, "connect.lock")), false);
});

test("a run through connect works end to end and leaves no folder behind when stopped", async (t) => {
  const { squid, deps, dataDir } = await setup(t);
  const run = running(deps, { command: "connect", server: squid.url, code: pairingCode });
  await online(squid, deps);
  const queued = squid.enqueue();
  await squid.until(() => squid.record(queued.id).finishes.length > 0, "the finish");

  assert.equal(squid.text(queued.id), "hi");
  await run.stop();
  assert.deepEqual(existsSync(join(dataDir, "work")) ? readdirSync(join(dataDir, "work")) : [], []);
});

// ── status and disconnect ────────────────────────────────────────────

test("status before pairing says so", async (t) => {
  const { deps, out } = await setup(t);

  assert.equal(await statusCommand({ command: "status" }, deps), 1);
  assert.match(shown(out), /not connected/i);
});

test("status after pairing shows the server, the person, the computer and the harnesses, but no secret", async (t) => {
  const { squid, deps, out } = await setup(t);
  const first = running(deps, { command: "connect", server: squid.url, code: pairingCode });
  await online(squid, deps);
  await first.stop();
  out.lines.length = 0;

  const code = await statusCommand({ command: "status" }, deps);

  assert.equal(code, 0);
  assert.match(shown(out), new RegExp(`Server: ${squid.url.replace(/[.]/g, "\\.")}`));
  assert.match(shown(out), /Signed in as: Mars/);
  assert.match(shown(out), /Computer: Test Computer/);
  assert.match(shown(out), /Ready: Fake Harness 9\.9\.9/);
  assert.equal(shown(out).includes(squid.runnerToken), false);
});

test("status with the server unreachable still shows what is known and says it cannot reach Squid", async (t) => {
  const { squid, deps, out } = await setup(t);
  const first = running(deps, { command: "connect", server: squid.url, code: pairingCode });
  await online(squid, deps);
  await first.stop();
  await squid.cutOff();
  out.lines.length = 0;

  assert.equal(await statusCommand({ command: "status" }, deps), 1);
  assert.match(shown(out), /Could not reach Squid/);
  assert.match(shown(out), /Server: /);
});

test("disconnect deletes the token, the settings, the remembered sessions and the folders, and says how to finish in Squid", async (t) => {
  const { squid, deps, out, dataDir } = await setup(t);
  const first = running(deps, { command: "connect", server: squid.url, code: pairingCode });
  await online(squid, deps);
  await first.stop();
  mkdirSync(join(dataDir, "work", "x"), { recursive: true });
  writeFileSync(join(dataDir, "sessions.json"), "{}");
  mkdirSync(join(dataDir, "harness", "fake"), { recursive: true });
  writeFileSync(join(dataDir, "harness", "fake", "state"), "x");

  await disconnectCommand({ command: "disconnect" }, deps);

  assert.equal(existsSync(join(dataDir, "config.json")), false);
  assert.equal(existsSync(join(dataDir, "sessions.json")), false);
  assert.equal(existsSync(join(dataDir, "work")), false);
  assert.equal(existsSync(join(dataDir, "harness")), false, "the harness's own settings directory is removed");
  assert.equal(await deps.tokenStore.load(squid.url), undefined);
  assert.match(shown(out), /remove this computer in Squid|delete this computer in Squid/i);
});

test("disconnect when nothing is connected is not an error", async (t) => {
  const { deps, out } = await setup(t);

  await disconnectCommand({ command: "disconnect" }, deps);

  assert.match(shown(out), /nothing to disconnect|not connected/i);
});

test("disconnect removes the keychain link of a harness's private home and leaves the person's own keychain untouched", { skip: process.platform === "win32" }, async (t) => {
  const { deps, dataDir } = await setup(t);
  const real = tempDir("sqa-realhome-");
  mkdirSync(join(real, "Library", "Keychains"), { recursive: true });
  writeFileSync(join(real, "Library", "Keychains", "login.keychain-db"), "kept");
  const descriptor = parseDescriptor(fakeDescriptor("x", { isolation: { privateHome: true } }));
  const home = join(dataDir, "harness", "fake");
  writeHarnessFiles(descriptor, home, "/bin/tool", { realHome: real, platform: "darwin" });
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ server: "http://127.0.0.1:1", runnerId: "r", name: "n" }));
  assert.equal(lstatSync(join(home, "home", "Library", "Keychains")).isSymbolicLink(), true);

  await disconnectCommand({ command: "disconnect" }, deps);

  assert.equal(existsSync(join(dataDir, "harness")), false);
  assert.equal(readFileSync(join(real, "Library", "Keychains", "login.keychain-db"), "utf8"), "kept");
});

test("at run time a harness uses the transport its check recorded", async (t) => {
  const { squid, deps, dataDir } = await setup(t);
  const descriptor = deps.catalogue.get("fake") as Descriptor;
  new CheckStore(dataDir).pass(descriptor, { version: "9.9.9" }, false, { transport: "http" });

  const stop = new AbortController();
  const done = connectCommand({ command: "connect", server: squid.url, code: pairingCode }, deps, stop.signal);
  done.catch(() => {});
  await squid.until(() => squid.announced.length > 0, "the announcement");
  const run = squid.enqueue();
  await squid.until(() => squid.record(run.id).finishes.length > 0, "the finish");
  stop.abort();
  await done;

  assert.equal(squid.record(run.id).finishes[0].outcome, "completed");
  assert.equal(JSON.parse(readFileSync(join(dataDir, "checks.json"), "utf8")).fake.transport, "http");
});
