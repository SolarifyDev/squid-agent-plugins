// The harness catalogue is data: how to detect a harness, start it, isolate it, give it a system prompt, and what it supports.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, parse } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDescriptor, buildCatalogue, launchSpec, writeHarnessFiles, signInHint, detectHarness, resolveExecutable, systemPromptParams, type Descriptor } from "./catalogue.ts";

const here = dirname(fileURLToPath(import.meta.url));
const harnessDir = join(here, "..", "harnesses");
const sources = readdirSync(harnessDir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(harnessDir, f), "utf8")));
const antigravity = sources.find((s) => s.id === "antigravity");

function variant(change: (d: any) => void): any {
  const copy = structuredClone(antigravity);
  change(copy);
  return copy;
}

test("every shipped descriptor parses", () => {
  assert.ok(sources.length >= 1);
  for (const source of sources) parseDescriptor(source);
});

// Rule 1: the harness starts with its own settings, never the person's, and never with a skip-permissions flag.
test("Antigravity starts with its own Gemini directory and none of the person's customizations", () => {
  const spec = launchSpec(parseDescriptor(antigravity), "/bin/agy", "/data/harness/antigravity");

  assert.equal(spec.command, "/bin/agy");
  assert.deepEqual(spec.args, ["acp", "--gemini-dir", "/data/harness/antigravity", "--include-default-customizations=false"]);
});

test("the shipped Antigravity descriptor no longer relies on --cli_dir_name, which leaves the person's MCP servers, plugins, hooks and skills loaded", () => {
  assert.doesNotMatch(JSON.stringify(antigravity.isolation), /cli_dir_name/);
  assert.match(JSON.stringify(antigravity.isolation), /--gemini-dir/);
  assert.match(JSON.stringify(antigravity.isolation), /include-default-customizations=false/);
});

test("{harnessHome} is the only placeholder a descriptor may use, in isolation args, isolation env and sign-in args", () => {
  for (const change of [(d: any) => d.isolation.args.push("{home}"), (d: any) => (d.isolation.env = { X: "{workdir}" }), (d: any) => d.signIn.args.push("{token}"), (d: any) => d.isolation.args.push("{")]) {
    if (change.toString().includes('"{"')) assert.doesNotThrow(() => parseDescriptor(variant(change)));
    else assert.throws(() => parseDescriptor(variant(change)), /placeholder/i);
  }
});

test("the placeholder is replaced in arguments and in environment values", () => {
  const d = parseDescriptor(variant((x) => (x.isolation.env = { CONFIG: "{harnessHome}/cfg" })));
  const spec = launchSpec(d, "/bin/agy", "/h");

  assert.equal(spec.env.CONFIG, "/h/cfg");
  assert.ok(spec.args.includes("/h"));
});

test("the sign-in hint is the exact command for the harness's own directory", () => {
  const d = parseDescriptor(antigravity);

  assert.equal(signInHint(d, "/data/harness/antigravity"), "agy acp --login --gemini-dir /data/harness/antigravity");
  assert.equal(signInHint(d, "/Users/me/Library/Application Support/squid-agent/harness/antigravity"), 'agy acp --login --gemini-dir "/Users/me/Library/Application Support/squid-agent/harness/antigravity"');
  assert.equal(signInHint(parseDescriptor(variant((x) => delete x.signIn)), "/h"), undefined);
});

test("a descriptor without isolation is refused", () => {
  assert.throws(() => parseDescriptor(variant((d) => delete d.isolation)), /isolation/);
  assert.throws(() => parseDescriptor(variant((d) => (d.isolation = { args: [] }))), /isolation/);
});

for (const flag of ["--dangerously-skip-permissions", "--yolo", "--auto-approve", "--bypass-permissions", "--allow-all", "--skip-permissions", "-y"]) {
  test(`a descriptor that passes ${flag} is refused`, () => {
    assert.throws(() => parseDescriptor(variant((d) => d.acp.args.push(flag))), /permission|approve|flag/i);
    assert.throws(() => parseDescriptor(variant((d) => d.isolation.args.push(flag))), /permission|approve|flag/i);
  });
}

test("no shipped descriptor carries a flag that skips permission requests", () => {
  for (const source of sources) {
    const all = [...source.acp.args, ...(source.isolation.args ?? []), ...(source.localTools?.args ?? [])].join(" ");
    assert.doesNotMatch(all, /skip|yolo|dangerous|auto-?approve|bypass|allow-?all/i, source.id);
  }
});

test("required fields are checked with a message that names the descriptor and the field", () => {
  for (const field of ["id", "displayName", "detect", "acp"])
    assert.throws(() => parseDescriptor(variant((d) => delete d[field])), new RegExp(field));
});

test("an id that could be a path or command is refused", () => {
  for (const id of ["../x", "a b", "A", "", "x/y"]) assert.throws(() => parseDescriptor(variant((d) => (d.id = id))), /id/);
});

test("only stdio MCP is supported", () => {
  assert.throws(() => parseDescriptor(variant((d) => (d.mcp = "http"))), /mcp/);
});

test("the catalogue refuses two descriptors with one id", () => {
  assert.throws(() => buildCatalogue([antigravity, antigravity]), /twice|duplicate/i);
});

test("the catalogue looks a harness up by id only, and an unknown id is not found", () => {
  const catalogue = buildCatalogue(sources);

  assert.equal(catalogue.get("antigravity")?.displayName, "Antigravity");
  for (const id of ["bash", "sh", "../../bin/sh", "/bin/sh", "no-such-tool", "", "constructor", "__proto__", "toString"]) assert.equal(catalogue.get(id), undefined, id);
});

test("the system prompt goes where the descriptor says in session/new's _meta", () => {
  const meta = systemPromptParams(parseDescriptor(antigravity), "You are the Squid assistant");

  assert.deepEqual(meta, { _meta: { antigravity: { systemPrompt: { append: "You are the Squid assistant" } } } });
});

test("a harness without a system prompt slot gets it in front of the first prompt", () => {
  const d = parseDescriptor(variant((x) => (x.systemPrompt = { kind: "firstPrompt" })));

  assert.deepEqual(systemPromptParams(d, "SYS"), {});
});

// ── Detection ────────────────────────────────────────────────────────

const nodeName = parse(process.execPath).name;
const nodeEnv = { PATH: dirname(process.execPath), PATHEXT: ".EXE;.CMD" };

function descriptorFor(command: string, args: string[], extra: Record<string, unknown> = {}): Descriptor {
  return parseDescriptor(variant((d) => {
    d.detect = { command, versionArgs: args, ...extra };
    d.acp.command = command;
  }));
}

test("a harness that answers its version command is ready, with the version it printed", async () => {
  const d = descriptorFor(nodeName, ["-e", "console.log('Antigravity CLI 1.5.31 (abc)')"]);
  const found = await detectHarness(d, nodeEnv);

  assert.deepEqual({ ready: found.ready, version: found.version, problem: found.problem }, { ready: true, version: "1.5.31", problem: null });
  assert.equal(found.executable, process.execPath);
});

test("a harness that is not installed is reported as not ready, with a reason a person can act on", async () => {
  const found = await detectHarness(descriptorFor("definitely-not-installed-harness-xyz", ["--version"]), { PATH: "" });

  assert.equal(found.ready, false);
  assert.equal(found.version, null);
  assert.match(found.problem ?? "", /not installed|not found/i);
});

test("a harness whose version command fails is not ready", async () => {
  const found = await detectHarness(descriptorFor(nodeName, ["-e", "process.exit(3)"]), nodeEnv);

  assert.equal(found.ready, false);
  assert.match(found.problem ?? "", /could not run|exit/i);
});

test("a version command that hangs is cut off", async () => {
  const found = await detectHarness(descriptorFor(nodeName, ["-e", "setTimeout(()=>{}, 60000)"]), nodeEnv, 300);

  assert.equal(found.ready, false);
});

test("a fallback path is used when the command is not on PATH", async () => {
  const d = descriptorFor("fake-harness", ["-e", "console.log('fake 4.5.6')"], { fallbackPaths: [process.execPath] });
  const found = await detectHarness(d, { PATH: "" });

  assert.equal(found.executable, process.execPath);
  assert.equal(found.version, "4.5.6");
});

test("resolveExecutable finds a command on PATH and nothing for a name that is not there", () => {
  const dir = dirname(process.execPath);
  const name = process.platform === "win32" ? "node.exe" : "node";

  assert.equal(resolveExecutable(name, [], { PATH: dir, PATHEXT: ".EXE" }), join(dir, name));
  assert.equal(resolveExecutable("nope-not-here", [], { PATH: dir }), undefined);
});

test("the descriptor's own command cannot be a path chosen by anything but the descriptor", () => {
  assert.throws(() => parseDescriptor(variant((d) => (d.detect.command = ""))), /command/);
});

// ── Files a descriptor writes into the harness's own directory ───────

test("a settings file a descriptor writes stays inside the harness's own directory", () => {
  for (const path of ["../outside.txt", "/etc/passwd", "a/../../b", "C:\\x"]) {
    if (path === "C:\\x" && process.platform !== "win32") continue;
    assert.throws(() => parseDescriptor(variant((d) => (d.localTools = { files: [{ path, content: "x" }] }))), /inside the harness's own directory/, path);
  }
});

test("the files are written with the placeholders filled in, privately", () => {
  const home = mkdtempSync(join(tmpdir(), "sqa-home-"));
  const d = parseDescriptor(variant((x) => (x.localTools = { files: [{ path: "cfg/settings.json", content: '{"dir":"{harnessHome}","tool":"{toolPath}"}' }] })));

  writeHarnessFiles(d, home, "/bin/tool");

  assert.equal(readFileSync(join(home, "cfg", "settings.json"), "utf8"), `{"dir":"${home}","tool":"/bin/tool"}`);
});

test("a private home points HOME and every per-user folder into the harness's own directory", () => {
  const spec = launchSpec(parseDescriptor(variant((x) => (x.isolation = { privateHome: true }))), "/bin/tool", "/data/harness/x");

  for (const name of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) assert.ok(spec.env[name].startsWith(join("/data/harness/x", "home")), name);
});
