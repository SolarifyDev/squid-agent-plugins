// Opt-in, needs npm and the network (about 400 MB): SQUID_AGENT_REAL_NPM=1 npm test. Installs Codex's adapter for real into a fresh temp data folder (never the
// default one) and starts the tool it brought, with a HOME and CODEX_HOME inside that folder. Nothing signs in and no prompt is sent.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { adapterToolPath, adapterDir, installAdapter, ownToolVersion } from "./adapters.ts";
import { buildCatalogue, writeHarnessFiles, launchSpec, type Descriptor } from "./catalogue.ts";
import { adapterLocks, harnessSources } from "./generated.ts";
import { harnessHomeOf } from "./workdir.ts";
import { execFile } from "./secrets.ts";
import { tempDir } from "./testing/harness-fixture.ts";

const enabled = process.env.SQUID_AGENT_REAL_NPM === "1";
const codex = buildCatalogue(harnessSources).get("codex") as Descriptor;
const dataDir = tempDir();
const lock = adapterLocks.codex;
const folders = [dataDir];
after(() => folders.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

// Runs the bundled tool's app-server and asks it to initialize; returns everything it printed.
function appServer(tool: string, env: Record<string, string>): Promise<{ answer: any; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tool, "app-server"], { env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    let answer: any;
    const timer = setTimeout(() => (child.kill(), reject(new Error(`app-server did not answer initialize: ${output}`))), 60_000);

    const read = (chunk: Buffer) => {
      output += chunk;
      for (const line of output.split("\n")) if (line.includes('"id":1') && !answer) try { answer = JSON.parse(line); } catch { /* partial line */ }
      if (answer) setTimeout(() => child.kill(), 1500);
    };
    child.stdout.on("data", read);
    child.stderr.on("data", (c) => (output += c));
    child.on("close", () => (clearTimeout(timer), resolve({ answer, output })));
    child.stdin.write(`${JSON.stringify({ id: 1, method: "initialize", params: { clientInfo: { name: "squid-agent-test", version: "0" }, capabilities: {} } })}\n`);
  });
}

test("the real adapter install brings Codex 0.177.4, which runs and accepts our config.toml", { skip: !enabled, timeout: 600_000 }, async () => {
  const result = await installAdapter({ dataDir, descriptor: codex, lock });
  assert.deepEqual(result, { ok: true });

  const tool = adapterToolPath(dataDir, codex) as string;
  const home = harnessHomeOf(dataDir, "codex");
  writeHarnessFiles(codex, home, tool);
  const env = launchSpec(codex, tool, home, true).env;

  assert.match(execFileSync(process.execPath, [tool, "--version"], { env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8" }), /0\.177\.4/);

  const { answer, output } = await appServer(tool, env);

  assert.ok(answer?.result, `initialize was answered: ${output}`);
  assert.match(answer.result.userAgent, /0\.177\.4/);
  assert.doesNotMatch(output, /unrecognized|failed to (load|parse)|invalid (config|type)/i, output);

  // The check above can fail: a key this Codex does not know is reported by it.
  writeFileSync(join(home, "codex", "config.toml"), `bogus_key_zzz = true\n${readFileSync(join(home, "codex", "config.toml"), "utf8")}`);
  assert.match((await appServer(tool, env)).output, /unrecognized configuration setting[\s\S]*bogus_key_zzz/);
  assert.ok(readFileSync(join(home, "codex", "config.toml"), "utf8").includes("shell_snapshot = false"));
  assert.ok(existsSync(join(adapterDir(dataDir, codex), "node_modules", "@openai", "codex-" + process.platform + "-" + process.arch)) || process.platform === "win32", "the platform package of this OS was installed");
});

test("npm ci refuses a package under the adapter whose integrity is not the locked one", { skip: !enabled, timeout: 600_000 }, async () => {
  const tampered = JSON.parse(lock);
  tampered.packages["node_modules/zod"].integrity = `sha512-${"A".repeat(86)}==`;
  const other = tempDir();
  folders.push(other);

  let said = "";
  const exec = async (command: string, args: string[]) => {
    const done = await execFile(command, args);
    said = done.stderr;
    return done;
  };

  const result: any = await installAdapter({ dataDir: other, descriptor: codex, lock: JSON.stringify(tampered), exec });

  assert.equal(result.ok, false);
  assert.match(said, /EINTEGRITY|corrupted|integrity/i, "it failed for the integrity, not for something else");
  assert.match(result.message, /npm could not install/);
  assert.equal(existsSync(adapterDir(other, codex)), false);
});

test("the real Claude Code adapter brings a Claude Code for this computer, 2.1.347, that runs its --version in a private home, and uses it when CLAUDE_CODE_EXECUTABLE is unset", { skip: !enabled, timeout: 600_000 }, async () => {
  const claude = buildCatalogue(harnessSources).get("claude-code") as Descriptor;
  const folder = tempDir();
  folders.push(folder);

  assert.deepEqual(await installAdapter({ dataDir: folder, descriptor: claude, lock: adapterLocks["claude-code"] }), { ok: true });

  const tool = adapterToolPath(folder, claude) as string;
  const home = harnessHomeOf(folder, "claude-code");
  const env = launchSpec(claude, tool, home, true).env;
  writeHarnessFiles(claude, home, tool);

  assert.ok(existsSync(tool), `the bundled Claude Code for ${process.platform}-${process.arch}: ${tool}`);
  assert.equal(ownToolVersion(folder, claude), "2.1.347", "the SDK's claudeCodeVersion");
  assert.equal("CLAUDE_CODE_EXECUTABLE" in env, false);
  assert.match(execFileSync(tool, ["--version"], { env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8", timeout: 60_000 }), /^2\.1\.347 \(Claude Code\)/);

  const source = readFileSync(join(adapterDir(folder, claude), "node_modules", "@agentclientprotocol", "claude-agent-acp", "dist", "claude-cli.js"), "utf8");
  assert.match(source, /const named = process\.env\.CLAUDE_CODE_EXECUTABLE;\s+if \(named\)[\s\S]*return installedClaudeCliPath\(\);/, "unset: the adapter runs the Claude Code of the SDK's platform package");
});
