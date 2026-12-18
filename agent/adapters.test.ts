// What an adapter install pins and how the tool it brings is used: descriptor rules, the lock files, the launch, the sign-in command.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { adapterPackageJson, lockProblem, resolveToolPath, toolKeys, ownToolVersion, bundledRun } from "./adapters.ts";
import { adapterLocks as generateLocks } from "../scripts/bundle-agent.ts";
import { toolVersionsFromLock } from "./adapters.ts";
import { buildCatalogue, parseAdapterTool, parseDescriptor, signInSpec, launchSpec, type Descriptor } from "./catalogue.ts";
import { adapterLocks, harnessSources } from "./generated.ts";
import { buildLaunch } from "./launch.ts";
import { harnessHomeOf } from "./workdir.ts";
import { fakeDescriptor, tempDir } from "./testing/harness-fixture.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const catalogue = buildCatalogue(harnessSources);
const known = (id: string) => catalogue.get(id) as Descriptor;
const withAdapters = harnessSources.filter((s: any) => s.adapter) as any[];

// A descriptor writes "/" where a path joins with "\\" on Windows.
const slashes = (path: string) => path.replaceAll("\\", "/");

const base = { package: "@acme/a", version: "1.0.0", integrity: "sha512-AAAA", bin: "dist/index.js" };

// ── The descriptor ───────────────────────────────────────────────────

test("adapter.tool is optional, kept as written, and must stay inside the adapter's folder", () => {
  const parse = (tool: unknown) => parseDescriptor(fakeDescriptor("x", { adapter: { ...base, tool } }));

  assert.equal(parse(undefined).adapter?.tool, undefined);
  assert.deepEqual(parse("node_modules/@acme/t/bin/t.js").adapter?.tool, { run: "node", paths: { "*": "node_modules/@acme/t/bin/t.js" }, version: undefined, rangePackage: "@acme/t" });
  for (const bad of ["/usr/bin/codex", "../codex.js", "a/../../b", "C:\\tools\\codex.js", "", 7]) assert.throws(() => parse(bad), /adapter\.tool/, String(bad));
});

test("Codex's descriptor: its adapter brings a tool, the supported versions come from the adapter's own dependency, and the person's tool is passed as CODEX_PATH", () => {
  const codex = known("codex");

  assert.deepEqual(codex.adapter?.tool?.paths, { "*": "node_modules/@openai/codex/bin/codex.js" });
  assert.equal(codex.adapter?.tool?.run, "node");
  assert.equal(codex.versions, ">=0.177.4 <0.178.0");
  assert.match(codex.upgrade as string, /npm install -g @openai\/codex@latest/);
  assert.equal(launchSpec(codex, "/person/bin/codex", "/home/h").env.CODEX_PATH, "/person/bin/codex");
  assert.equal(launchSpec(codex, "/bundled/codex.js", "/home/h", true).env.CODEX_PATH, undefined, "the adapter finds the one it brought");
  assert.equal(known("claude-code").versions, ">=2.1.327");
});

test("versions and upgrade are read, and a versions that is not a range is refused", () => {
  const parse = (over: Record<string, unknown>) => parseDescriptor(fakeDescriptor("x", over));

  assert.deepEqual([parse({ versions: ">=1.2.3 <2.0.0", upgrade: "x update" }).versions, parse({ versions: ">=1.2.3" }).upgrade, parse({}).versions], [">=1.2.3 <2.0.0", undefined, undefined]);
  for (const bad of ["^1.2.3", ">=1.2", "1.2.3", ">=1.2.3 <", 5]) assert.throws(() => parse({ versions: bad }), /versions/, String(bad));
});

// ── The launch and the sign-in use the one tool ──────────────────────

function installFakeAdapter(dataDir: string, descriptor: Descriptor): string {
  const adapter = descriptor.adapter!;
  const dir = join(dataDir, "adapters", descriptor.id, adapter.version);
  for (const file of [join("node_modules", ...adapter.package.split("/"), adapter.bin), ...Object.values(adapter.tool!.paths).slice(0, 1)]) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), "");
  }

  writeFileSync(join(dir, "installed.json"), JSON.stringify({ package: adapter.package, version: adapter.version, integrity: adapter.integrity }));
  return dir;
}

test("Codex with the person's own tool: CODEX_PATH is theirs and the sign-in runs it, in the same private home as the session", () => {
  const dataDir = tempDir();
  const codex = known("codex");
  installFakeAdapter(dataDir, codex);
  const home = harnessHomeOf(dataDir, "codex");

  const launch = buildLaunch({ dataDir, env: { PATH: "/usr/bin", HOME: "/Users/someone" }, descriptor: codex, executable: "/person/bin/codex", cwd: dataDir });
  const signIn = signInSpec(codex, "/person/bin/codex", home)!;

  assert.equal(launch.env.CODEX_PATH, "/person/bin/codex");
  assert.deepEqual([signIn.command, signIn.args], ["/person/bin/codex", ["login"]]);
  for (const name of ["CODEX_HOME", "HOME", "CODEX_PATH"]) assert.equal(signIn.env[name], launch.env[name], name);
});

test("Codex with the bundled tool: no CODEX_PATH (not even the person's own), the sign-in runs the bundled codex.js with the very same private home", () => {
  const dataDir = tempDir();
  const codex = known("codex");
  const dir = installFakeAdapter(dataDir, codex);
  const bundled = join(dir, codex.adapter!.tool!.paths["*"]);
  const home = harnessHomeOf(dataDir, "codex");

  const launch = buildLaunch({ dataDir, env: { PATH: "/usr/bin", CODEX_PATH: "/person/bin/codex", HOME: "/Users/someone" }, descriptor: codex, executable: bundled, cwd: dataDir });
  const signIn = signInSpec(codex, bundled, home, "node")!;

  assert.equal(launch.command, process.execPath);
  assert.equal(launch.args[0], join(dir, "node_modules", "@agentclientprotocol", "codex-acp", "dist", "index.js"));
  assert.equal("CODEX_PATH" in launch.env, false);
  assert.equal("CODEX_PATH" in signIn.env, false);
  assert.deepEqual([signIn.command, signIn.args], [process.execPath, [bundled, "login"]]);
  for (const name of ["CODEX_HOME", "HOME", "USERPROFILE", "XDG_CONFIG_HOME"]) assert.equal(signIn.env[name], launch.env[name], name);
  assert.equal(slashes(launch.env.CODEX_HOME), slashes(join(home, "codex")));
  assert.ok(launch.env.HOME.startsWith(home), "HOME is inside the harness's own folder");
});

test("the config.toml holds the keys that switch the shell snapshot and the subagents off", () => {
  const dataDir = tempDir();
  const codex = known("codex");
  installFakeAdapter(dataDir, codex);

  buildLaunch({ dataDir, env: { HOME: dataDir }, descriptor: codex, executable: "/person/bin/codex", cwd: dataDir });

  const config = readFileSync(join(harnessHomeOf(dataDir, "codex"), "codex", "config.toml"), "utf8");
  assert.match(config, /\[agents\]\nenabled = false/);
  assert.match(config, /shell_snapshot = false/);
});

test("a descriptor with no tool of its own signs in with the person's program, as before", () => {
  const claude = known("claude-code");
  const spec = signInSpec(claude, "/person/bin/claude", "/home/h")!;

  assert.equal(spec.command, "/person/bin/claude");
  assert.deepEqual(spec.args, ["auth", "login"]);
  assert.equal(spec.env.CLAUDE_CODE_EXECUTABLE, "/person/bin/claude");
});

// ── A tool that differs by computer and is run directly (Claude Code) ─

test("adapter.tool as an object: how it runs, where it is for each computer, where its version is stated; the rules for a string hold for each path", () => {
  const parse = (tool: unknown) => parseDescriptor(fakeDescriptor("x", { adapter: { ...base, tool } })).adapter?.tool;
  const paths = { "linux-x64": "node_modules/a/claude", "win32-x64": "node_modules/a/claude.exe" };

  assert.deepEqual(parse({ run: "direct", paths, version: { file: "node_modules/s/package.json", field: "claudeCodeVersion" } }), { run: "direct", paths, version: { file: "node_modules/s/package.json", field: "claudeCodeVersion" }, rangePackage: undefined });
  assert.equal(parse({ run: "node", paths, rangePackage: "a" })?.rangePackage, "a");
  for (const bad of [{ paths }, { run: "exec", paths }, { run: "direct" }, { run: "direct", paths: {} }, { run: "direct", paths: { x: "../claude" } }, { run: "direct", paths: { x: "/bin/claude" } }, { run: "direct", paths, version: { file: "../p.json", field: "v" } }, { run: "direct", paths, version: { file: "p.json" } }]) assert.throws(() => parse(bad), /adapter\.tool/, JSON.stringify(bad));
});

test("the keys tried for a computer: its platform and architecture, on Linux its libc first and the other as a fallback, then every computer", () => {
  assert.deepEqual(toolKeys("darwin", "arm64", false), ["darwin-arm64", "*"]);
  assert.deepEqual(toolKeys("win32", "x64", false), ["win32-x64", "*"]);
  assert.deepEqual(toolKeys("linux", "x64", false), ["linux-x64", "linux-x64-musl", "*"]);
  assert.deepEqual(toolKeys("linux", "arm64", true), ["linux-arm64-musl", "linux-arm64", "*"]);
  assert.deepEqual(toolKeys("darwin", "x64", true), ["darwin-x64", "*"], "musl only matters on Linux");
});

test("the tool of this computer is the first of its paths that is there; the version is read where the descriptor says", () => {
  const dir = tempDir();
  const tool = parseAdapterTool("x", { run: "direct", paths: { "linux-x64": "a/glibc", "linux-x64-musl": "a/musl", "darwin-arm64": "a/mac" }, version: { file: "sdk/package.json", field: "claudeCodeVersion" } })!;
  for (const file of ["a/musl", "a/glibc"]) (mkdirSync(join(dir, "a"), { recursive: true }), writeFileSync(join(dir, file), ""));

  assert.equal(resolveToolPath(dir, tool, ["linux-x64", "linux-x64-musl", "*"]), join(dir, "a/glibc"));
  assert.equal(resolveToolPath(dir, tool, ["linux-x64-musl", "linux-x64", "*"]), join(dir, "a/musl"));
  assert.equal(resolveToolPath(dir, tool, ["darwin-arm64", "*"]), undefined, "listed but not installed");
  assert.equal(resolveToolPath(dir, tool, ["freebsd-x64", "*"]), undefined, "no path for this computer");
});

test("Claude Code's descriptor: the adapter's own Claude Code is run directly, from the SDK's platform package, with its version read from the SDK's own field", () => {
  const claude = known("claude-code");
  const tool = claude.adapter!.tool!;

  assert.equal(tool.run, "direct");
  assert.deepEqual(tool.version, { file: "node_modules/@anthropic-ai/claude-agent-sdk/package.json", field: "claudeCodeVersion" });
  for (const key of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "linux-arm64-musl", "linux-x64-musl", "win32-arm64", "win32-x64"]) assert.match(tool.paths[key], new RegExp(`^node_modules/@anthropic-ai/claude-agent-sdk-${key}/claude(\\.exe)?$`), key);
  assert.equal(claude.versions, ">=2.1.327");
  assert.equal(claude.upgrade, "claude update");
  assert.equal(launchSpec(claude, "/person/bin/claude", "/home/h").env.CLAUDE_CODE_EXECUTABLE, "/person/bin/claude");
  assert.equal(launchSpec(claude, "/bundled/claude", "/home/h", true).env.CLAUDE_CODE_EXECUTABLE, undefined, "the adapter runs the one it brought when this is unset");
});

test("Claude Code's bundled binary is signed in directly (never through node), in the same private home as its session, and its version is the SDK's claudeCodeVersion", () => {
  const dataDir = tempDir();
  const claude = known("claude-code");
  const dir = join(dataDir, "adapters", "claude-code", claude.adapter!.version);
  const binary = join(dir, Object.values(claude.adapter!.tool!.paths).find((p) => p.includes(`${process.platform}-${process.arch}`))!);
  for (const file of [binary, join(dir, "node_modules/@anthropic-ai/claude-agent-sdk/package.json"), join(dir, "node_modules", ...claude.adapter!.package.split("/"), claude.adapter!.bin)]) (mkdirSync(dirname(file), { recursive: true }), writeFileSync(file, file.endsWith(".json") ? JSON.stringify({ claudeCodeVersion: "2.1.347", version: "0.3.347" }) : ""));
  writeFileSync(join(dir, "installed.json"), JSON.stringify({ package: claude.adapter!.package, version: claude.adapter!.version, integrity: claude.adapter!.integrity }));
  const home = harnessHomeOf(dataDir, "claude-code");

  const launch = buildLaunch({ dataDir, env: { PATH: "/usr/bin", CLAUDE_CODE_EXECUTABLE: "/person/bin/claude", HOME: "/Users/x" }, descriptor: claude, executable: binary, cwd: dataDir });
  const signIn = signInSpec(claude, binary, home, "direct")!;

  assert.equal(ownToolVersion(dataDir, claude), "2.1.347");
  assert.equal(bundledRun(dataDir, claude, binary), "direct");
  assert.equal(bundledRun(dataDir, claude, "/person/bin/claude"), undefined);
  assert.deepEqual([signIn.command, signIn.args], [binary, ["auth", "login"]]);
  assert.equal("CLAUDE_CODE_EXECUTABLE" in launch.env, false);
  assert.equal("CLAUDE_CODE_EXECUTABLE" in signIn.env, false);
  for (const name of ["CLAUDE_CONFIG_DIR", "HOME"]) assert.equal(signIn.env[name], launch.env[name], name);
  assert.equal(slashes(launch.env.CLAUDE_CONFIG_DIR), slashes(join(home, "claude")));
});

test("a tool path that is in no package of the adapter's lock file stops the generation", () => {
  const claude = withAdapters.find((s) => s.id === "claude-code");
  const typo = { ...claude, adapter: { ...claude.adapter, tool: { ...claude.adapter.tool, paths: { ...claude.adapter.tool.paths, "linux-x64": "node_modules/@anthropic-ai/claude-agent-sdk-linux-x65/claude" } } } };

  assert.throws(() => generateLocks([typo]), /the tool path .*linux-x65.* is not in a package of its lock file/);
  assert.doesNotThrow(() => generateLocks([claude]));
});

// ── Lock files ───────────────────────────────────────────────────────

const pinned = withAdapters.map((s) => s.adapter);
const goodLock = (a = base, extra: Record<string, unknown> = {}) => JSON.stringify({ lockfileVersion: 3, packages: { "": { dependencies: { [a.package]: a.version } }, [`node_modules/${a.package}`]: { version: a.version, integrity: a.integrity }, ...extra } });

test("a lock file is accepted only for the adapter's exact version and integrity, with an integrity for every package", () => {
  assert.equal(lockProblem(base, goodLock()), undefined);
  assert.equal(lockProblem(base, goodLock(base, { "node_modules/x": { version: "1.0.0", integrity: "sha512-BBBB" }, "node_modules/l": { link: true } })), undefined);

  assert.match(lockProblem(base, undefined)!, /no lock file/);
  assert.match(lockProblem(base, "not json")!, /not JSON/);
  assert.match(lockProblem(base, JSON.stringify({ lockfileVersion: 2, packages: {} }))!, /lockfileVersion 3/);
  assert.match(lockProblem(base, goodLock({ ...base, version: "1.0.1" }))!, /does not ask for @acme\/a@1\.0\.0/);
  assert.match(lockProblem(base, goodLock({ ...base, integrity: "sha512-CCCC" }))!, /does not pin/);
  assert.match(lockProblem(base, goodLock(base, { "node_modules/@acme/a": { version: "9.9.9", integrity: base.integrity } }))!, /does not pin/, "the package at another version, with the pinned integrity");
  assert.match(lockProblem(base, goodLock(base, { "node_modules/x": { version: "1.0.0" } }))!, /no integrity for node_modules\/x/);
});

test("the package.json an adapter is installed from asks for exactly the pinned version", () => {
  assert.deepEqual(JSON.parse(adapterPackageJson(base)).dependencies, { "@acme/a": "1.0.0" });
});

test("every descriptor with an adapter has a committed lock file for exactly its version, embedded in the build, and generating fails without one", () => {
  assert.ok(withAdapters.length >= 2);
  for (const source of withAdapters) {
    const file = join(root, "harnesses", "adapters", source.id, "package-lock.json");

    assert.equal(lockProblem(source.adapter, readFileSync(file, "utf8")), undefined, source.id);
    assert.equal(adapterLocks[source.id], readFileSync(file, "utf8").replaceAll("\r\n", "\n"), `${source.id}: agent/generated.ts is not the committed lock (run npm run generate)`);
  }

  assert.throws(() => generateLocks([{ id: "no-such-lock", adapter: base }]), /harnesses\/adapters\/no-such-lock\/package-lock\.json: there is no lock file/);
  assert.throws(() => generateLocks([{ id: "codex", adapter: { ...pinned[0], version: "9.9.9" } }]), /does not ask for/);
});

test("the supported versions of a tool the adapter brings are the adapter's own dependency, and generating fails when the descriptor says otherwise", () => {
  const codex = withAdapters.find((s) => s.id === "codex");
  const text = readFileSync(join(root, "harnesses", "adapters", "codex", "package-lock.json"), "utf8");

  assert.equal(JSON.parse(text).packages["node_modules/@agentclientprotocol/codex-acp"].dependencies["@openai/codex"], "^0.177.4");
  const tool = parseAdapterTool("codex", codex.adapter.tool);
  assert.equal(toolVersionsFromLock({ ...codex.adapter, tool }, text), codex.versions);
  assert.equal(toolVersionsFromLock({ ...codex.adapter, tool: undefined }, text), undefined);
  assert.throws(() => generateLocks([{ ...codex, versions: ">=0.100.0" }]), /"versions" is ">=0\.100\.0" but the adapter's own dependency says ">=0\.177\.4 <0\.178\.0"/);
  assert.throws(() => generateLocks([{ ...codex, versions: undefined }]), /"versions"/);
});

test("the locks hold the optional platform packages of every OS, so the same pin is installed on each", () => {
  const names = (id: string) => Object.keys(JSON.parse(readFileSync(join(root, "harnesses", "adapters", id, "package-lock.json"), "utf8")).packages);

  for (const os of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"]) assert.ok(names("codex").includes(`node_modules/@openai/codex-${os}`), os);
  for (const os of ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "linux-x64-musl", "win32-arm64", "win32-x64"]) assert.ok(names("claude-code").includes(`node_modules/@anthropic-ai/claude-agent-sdk-${os}`), os);
  assert.equal(names("codex").some((n) => n.startsWith("..") || n.includes("squid-adapter-lock")), false, "no machine-specific path in the lock");
  assert.equal(existsSync(join(root, "scripts", "adapter-locks.ts")), true);
});

// ── The program itself ───────────────────────────────────────────────

test("the squid-agent program hands the embedded lock file to npm ci (not a resolve of the package), for a Codex that is too old", { skip: process.platform === "win32" }, () => {
  const bin = tempDir();
  const dataDir = tempDir();
  const calls = join(bin, "npm-calls.txt");
  writeFileSync(join(bin, "codex"), "#!/bin/sh\necho codex-cli 0.142.2\n");
  writeFileSync(join(bin, "npm"), `#!/bin/sh\necho "$@" >> ${calls}\ncat "$(echo "$@" | sed 's/.*--prefix //')/package-lock.json" >> ${calls}\nexit 1\n`);
  chmodSync(join(bin, "codex"), 0o755);
  chmodSync(join(bin, "npm"), 0o755);

  const run = spawnSync(process.execPath, [join(root, "agent", "main.ts"), "install", "codex", "--yes", "--data-dir", dataDir], { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dataDir }, encoding: "utf8" });
  const seen = readFileSync(calls, "utf8");

  assert.match(seen, /^ci --ignore-scripts --no-audit --no-fund --prefix /);
  assert.equal(seen.includes('"lockfileVersion": 3'), true, "the lock file was in the folder npm ran in");
  assert.match(run.stdout, /It also brings a Codex it is built for/);
  assert.equal(run.stdout.includes("no lock file"), false, run.stdout);
});
