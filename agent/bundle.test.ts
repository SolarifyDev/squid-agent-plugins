// The shipped file: dist/squid-agent.js must run as plain JavaScript (no type stripping, as under node_modules) and behave like the sources.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { writeFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeSquid } from "./testing/fake-squid.ts";
import { tempDir } from "./testing/harness-fixture.ts";

const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "squid-agent.js");
const plain = ["--no-experimental-strip-types", dist];

function run(args: string[]) {
  // An empty PATH: nothing of this computer is detected, so the test does not start real tools.
  const child = spawn(process.execPath, [...plain, ...args], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PATH: "" } });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));
  const exit = new Promise<number | null>((r) => child.on("close", (code) => r(code)));
  return { child, exit, out: () => stdout, err: () => stderr };
}

test("the bundle exists and is plain JavaScript with a node shebang", () => {
  assert.ok(existsSync(dist));
  assert.match(readFileSync(dist, "utf8").split("\n")[0], /^#!\/usr\/bin\/env node\r?$/);
});

test("--version and --help work without type stripping", async () => {
  const version = run(["--version"]);
  assert.equal(await version.exit, 0);
  assert.match(version.out(), /^\d+\.\d+\.\d+/);

  const help = run(["--help"]);
  await help.exit;
  assert.match(help.out(), /npx github:SolarifyDev\/squid-agent-plugins connect --server/);
});

test("an unknown command is an error with a message, not a stack trace", async () => {
  const bad = run(["frobnicate"]);

  assert.equal(await bad.exit, 1);
  assert.match(bad.err(), /unknown command "frobnicate"/);
  assert.doesNotMatch(bad.err(), /at .*\.js:\d+/);
});

test("the proxy subcommand is in the bundle and explains itself when started by hand", async () => {
  const proxy = run(["mcp-proxy"]);

  assert.equal(await proxy.exit, 1);
  assert.match(proxy.err(), /started by squid-agent/);
});

test("connect from the bundle announces to the server, lists the catalogue's harnesses, and stops cleanly on SIGINT", { skip: process.platform === "win32" }, async (t) => {
  const squid = await FakeSquid.start();
  t.after(() => squid.stop());
  const dir = tempDir();
  writeFileSync(join(dir, "config.json"), JSON.stringify({ server: squid.url, runnerId: squid.runnerId, name: "Bundle Test" }), { mode: 0o600 });
  writeFileSync(join(dir, "credentials.json"), JSON.stringify({ [squid.url]: squid.runnerToken }), { mode: 0o600 });

  const agent = run(["connect", "--server", squid.url, "--data-dir", dir]);
  await squid.until(() => squid.announced.length > 0, "the announcement from the bundle");
  agent.child.kill("SIGINT");

  assert.equal(await agent.exit, 0);
  const ids = squid.announced[0].harnesses.map((h: any) => h.id);
  assert.ok(ids.includes("antigravity") && ids.includes("claude-code") && ids.includes("codex"));
  assert.ok(squid.announced[0].harnesses.every((h: any) => h.ready === false), "nothing is installed with an empty PATH");
  assert.equal(squid.announced[0].name, "Bundle Test");
  assert.match(agent.out(), /Connected to .* as Mars/);
  assert.match(agent.out(), /Stopping/);
});
