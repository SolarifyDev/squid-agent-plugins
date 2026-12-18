// Every shipped descriptor (known and listed) and every own descriptor goes through the same rules: isolated, local tools off or acknowledged,
// no flag that skips permission requests, pinned adapters, nothing downloaded without asking. A descriptor never weakens a rule.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCatalogue, parseDescriptor, descriptorHash, type Descriptor } from "./catalogue.ts";
import { withOwnDescriptors } from "./cli.ts";
import { harnessSources, listedSources } from "./generated.ts";
import { listedSources as generateListed } from "../scripts/bundle-agent.ts";
import { tempDir } from "./testing/harness-fixture.ts";
import { makeRig } from "./testing/runner-rig.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = readdirSync(join(root, "harnesses")).filter((f) => f.endsWith(".json")).sort();
const known = files.map((f) => ({ file: f, raw: JSON.parse(readFileSync(join(root, "harnesses", f), "utf8")) }));
const descriptors = known.map(({ raw }) => parseDescriptor(raw, "known"));
const listed = listedSources.map((raw) => parseDescriptor(raw, "listed"));
const everything: Descriptor[] = [...descriptors, ...listed];
const skipping = /skip|yolo|dangerous|auto-?approve|bypass|allow-?all|no-?confirm|trust-?all/i;

// The twenty tools the owner asked for, by registry id where it differs.
const wanted = ["claude-code", "codex", "gemini-cli", "github-copilot-cli", "cursor", "opencode", "goose", "qwen-code", "kimi-code", "cline", "kiro", "auggie", "factory-droid", "amp", "grok-build", "mistral-vibe", "junie", "qoder", "kilo", "devin"];

test("every tool that was asked for has a known descriptor, and Antigravity keeps its own", () => {
  for (const id of [...wanted, "antigravity"]) assert.ok(descriptors.some((d) => d.id === id), id);
});

for (const d of everything) {
  test(`${d.kind} ${d.id}: isolated, local tools off or acknowledged, no permission-skipping flag, nothing unpinned`, () => {
    const all = [...d.acp.args, ...d.isolation.args, ...d.localTools.args, ...(d.signIn?.args ?? [])];
    const env = { ...d.isolation.env, ...d.localTools.env };

    assert.ok(d.isolation.privateHome || d.isolation.args.length > 0 || Object.keys(d.isolation.env).length > 0, "not isolated");
    assert.ok(d.localTools.args.length > 0 || Object.keys(d.localTools.env).length > 0 || d.localTools.files.length > 0 || d.localTools.meta !== undefined || d.localTools.unswitchable, "local tools neither switched off nor acknowledged");
    for (const arg of all.filter((a) => a.startsWith("-"))) assert.doesNotMatch(arg, skipping, arg);
    for (const [name, value] of Object.entries(env)) assert.doesNotMatch(`${name}=${value}`.replace(/permission/gi, ""), /YOLO|SKIP_PERM|BYPASS/i);
    assert.notEqual(d.acp.command, "npx");
    assert.notEqual(d.detect.command, "npx");
    assert.doesNotMatch(JSON.stringify({ ...(d.source as object), upgrade: undefined }), /@latest|"npx"/, "nothing unpinned is run; `upgrade` is only words said to the person");
    if (d.adapter) assert.match(d.adapter.version, /^\d+\.\d+\.\d+$/);
  });
}

for (const d of descriptors) {
  test(`known ${d.id}: says how it was checked, and a live note names the version it was run with`, () => {
    assert.ok(d.checked);
    if (d.checked.status === "live") assert.match(d.checked.version ?? "", /\d/);
  });
}

test("the four tools installed on the owner's computer switch their local tools off with a concrete setting, not only by refusing permission", () => {
  for (const id of ["claude-code", "codex", "gemini-cli", "github-copilot-cli"]) {
    const d = descriptors.find((x) => x.id === id) as Descriptor;

    assert.equal(d.localTools.unswitchable, undefined, id);
    assert.ok(d.isolation.privateHome, `${id} must also point HOME at its own directory`);
  }
});

test("Claude Code: no built-in tool, no setting source, its own config directory, the tool the person installed, an adapter that is pinned", () => {
  const d = descriptors.find((x) => x.id === "claude-code") as Descriptor;

  assert.equal((d.localTools.meta as any).disableBuiltInTools, true);
  assert.deepEqual((d.localTools.meta as any).claudeCode.options.settingSources, []);
  assert.equal(d.isolation.env.CLAUDE_CONFIG_DIR, "{harnessHome}/claude");
  assert.equal(d.isolation.env.CLAUDE_CODE_EXECUTABLE, "{toolPath}");
  assert.deepEqual(d.permissions.nameFields, ["name"]);
  assert.deepEqual(d.permissions.titleFormats, ["{server}: {tool}"]);
  assert.equal(d.permissions.normalizeServer, true);
  assert.equal(d.adapter?.package, "@agentclientprotocol/claude-agent-acp");
  assert.equal(d.adapter?.version, "0.118.0");
});

test("Codex: shell, command execution, web search, apps, browser, hooks and plugins are off in its private config, and the adapter brings a codex for versions that are not supported", () => {
  const d = descriptors.find((x) => x.id === "codex") as Descriptor;
  const config = d.localTools.files.find((f) => f.path === "codex/config.toml")?.content ?? "";

  for (const key of ["shell_tool = false", "unified_exec = false", 'web_search = "disabled"', "apps = false", "browser_use = false", "computer_use = false", "hooks = false", "plugins = false", "project_doc_max_bytes = 0", "shell_snapshot = false", "multi_agent = false"]) assert.ok(config.includes(key), key);
  assert.match(config, /\[agents\]\nenabled = false\n/, "subagent tools off, the key the newer Codex names");
  assert.equal(d.isolation.env.CODEX_HOME, "{harnessHome}/codex");
  assert.equal(d.isolation.env.CODEX_PATH, "{toolPath}", "the person's own Codex is used when its version is supported");
  assert.equal(d.adapter?.package, "@agentclientprotocol/codex-acp");
  assert.deepEqual(d.adapter?.tool?.paths, { "*": "node_modules/@openai/codex/bin/codex.js" });
});

test("Gemini CLI and Copilot: no extensions, no custom instructions, no builtin MCP servers, their own home", () => {
  const gemini = descriptors.find((x) => x.id === "gemini-cli") as Descriptor;
  const copilot = descriptors.find((x) => x.id === "github-copilot-cli") as Descriptor;

  assert.deepEqual(gemini.acp.args.slice(0, 3), ["--acp", "--extensions", "none"]);
  assert.equal(gemini.isolation.env.GEMINI_CLI_HOME, "{harnessHome}/gemini");
  for (const flag of ["--disable-builtin-mcps", "--no-custom-instructions"]) assert.ok(copilot.localTools.args.includes(flag), flag);
  assert.ok(copilot.localTools.args.some((a) => a.startsWith("--excluded-tools=bash,")), "the names Copilot lists for its own tools");
  assert.equal(copilot.capabilities.endsTurnOnRejection, true, "it ends its turn after a refusal");
  assert.equal(copilot.isolation.env.COPILOT_HOME, "{harnessHome}/copilot");
});

test("an instructions file in the person's home (CLAUDE.md, AGENTS.md, GEMINI.md) cannot load: the home is the harness's own", () => {
  for (const id of ["claude-code", "codex", "gemini-cli", "github-copilot-cli"]) assert.equal((descriptors.find((x) => x.id === id) as Descriptor).isolation.privateHome, true, id);
});

// ── Listed ───────────────────────────────────────────────────────────

test("the listed agents are exactly what the script generates from the pinned registry copy, and no known tool is listed twice", () => {
  assert.deepEqual(listedSources, generateListed(harnessSources as any[]));

  const ids = new Set(descriptors.flatMap((d) => [d.id, (d.source as any).registryId]));
  const commands = new Set(descriptors.map((d) => d.detect.command));
  for (const d of listed) {
    assert.equal(ids.has(d.id), false, d.id);
    assert.equal(commands.has(d.detect.command), false, `${d.id} starts like a known tool`);
  }
});

test("a listed agent only says how to find and start it, with the generic safety defaults", () => {
  assert.ok(listed.length >= 15);
  for (const d of listed) {
    assert.equal(d.isolation.privateHome, true);
    assert.equal(d.adapter, undefined);
    assert.equal(d.signIn, undefined);
    assert.deepEqual(d.localTools.args, []);
  }
});

test("a listed agent that is not installed is not reported to Squid; one that is installed is", async (t) => {
  const installed = { id: "listed-here", displayName: "Listed Here", detect: { command: "node", versionArgs: ["-e", "console.log('2.3.4')"] }, acp: { command: "node", args: [] }, isolation: { privateHome: true }, localTools: { unswitchable: "listed" } };
  const missing = { id: "listed-missing", displayName: "Listed Missing", detect: { command: "no-such-listed-agent", versionArgs: [] }, acp: { command: "no-such-listed-agent", args: [] }, isolation: { privateHome: true }, localTools: { unswitchable: "listed" } };
  const { squid, launch } = await makeRig(t, { turns: [] });
  const runner = await launch({ deps: { catalogue: buildCatalogue([installed, missing], "listed"), probe: async () => ({ ok: true }) } });

  await squid.until(() => runner.out.lines.some((l) => /Waiting for questions/.test(l)), "the banner");

  assert.deepEqual(squid.announced[0].harnesses.map((h: any) => h.id), ["listed-here"]);
  assert.ok(!runner.out.lines.some((l) => /Listed Missing/.test(l)));
});

// ── Own descriptors ──────────────────────────────────────────────────

function ownFolder(files: Record<string, unknown>): string {
  const dir = tempDir();
  mkdirSync(join(dir, "harnesses"), { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, "harnesses", name), typeof content === "string" ? content : JSON.stringify(content));
  return dir;
}

const own = (id: string, over: Record<string, unknown> = {}) => ({ id, displayName: id, detect: { command: "node", versionArgs: ["--version"] }, acp: { command: "node", args: [] }, isolation: { privateHome: true }, localTools: { unswitchable: "own" }, ...over });

test("a person's own descriptor in their data folder joins the catalogue as `own`, through the same parser", () => {
  const warnings: string[] = [];
  const catalogue = withOwnDescriptors(buildCatalogue(harnessSources as any[]), ownFolder({ "mine.json": own("my-tool") }), (w) => warnings.push(w));

  assert.equal(catalogue.get("my-tool")?.kind, "own");
  assert.deepEqual(warnings, []);
});

test("an own descriptor cannot weaken a rule: no isolation, a permission-skipping flag, an unknown placeholder or an unpinned adapter is left out", () => {
  const warnings: string[] = [];
  const catalogue = withOwnDescriptors(buildCatalogue(harnessSources as any[]), ownFolder({
    "a.json": own("no-isolation", { isolation: {} }),
    "b.json": own("skipper", { acp: { command: "node", args: ["--dangerously-skip-permissions"] } }),
    "c.json": own("placeholder", { isolation: { privateHome: true, env: { X: "{secret}" } } }),
    "d.json": own("range", { adapter: { package: "x", version: "^1.0.0", integrity: "sha512-AAAA", bin: "i.js" } }),
    "e.json": "{ not json",
    "f.json": own("claude-code")
  }), (w) => warnings.push(w));

  for (const id of ["no-isolation", "skipper", "placeholder", "range"]) assert.equal(catalogue.get(id), undefined, id);
  assert.equal(catalogue.get("claude-code")?.kind, "known", "an own file cannot take the place of a known tool");
  assert.equal(warnings.length, 6);
});

test("a run can only name a harness of the local catalogue: the server cannot add an own descriptor", async (t) => {
  const { squid, launch, finished } = await makeRig(t, { turns: [] });
  await launch();
  const run = squid.enqueue({ harness: "my-tool" });

  await finished(run);

  assert.equal(squid.record(run.id).finishes[0].error.kind, "HarnessUnavailable");
});

test("a descriptor hash changes with any change of the descriptor, so a changed file needs a new check", () => {
  const a = parseDescriptor(own("h1"), "own");
  const b = parseDescriptor(own("h1", { localTools: { unswitchable: "changed" } }), "own");

  assert.notEqual(descriptorHash(a), descriptorHash(b));
  assert.equal(descriptorHash(a), descriptorHash(parseDescriptor(own("h1"), "own")));
});

test("GitHub Copilot CLI takes only http MCP servers in ACP mode (its log says: Rejecting non-http/sse MCP server), so it is given the loopback HTTP server", () => {
  assert.equal((descriptors.find((d) => d.id === "github-copilot-cli") as Descriptor).mcp, "http");
  for (const d of descriptors.filter((x) => x.id !== "github-copilot-cli")) assert.equal(d.mcp, "stdio", d.id);
});

// ── Provider-side tools and Antigravity's deny rules ─────────────────

test("Antigravity denies commands, file reads and writes and fetches in its own settings file, and no longer calls itself unswitchable", () => {
  const d = descriptors.find((x) => x.id === "antigravity") as Descriptor;
  const file = d.localTools.files.find((f) => f.path === "antigravity-cli/settings.json");
  const settings = JSON.parse(file?.content ?? "{}");

  assert.equal(d.localTools.unswitchable, undefined);
  assert.equal(settings.toolPermission, "strict");
  assert.deepEqual(settings.permissions.deny, ["command(*)", "unsandboxed(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)"]);
});

test("a tool whose local tools are denied by its own settings file cites the documentation or the live run in `checked`", () => {
  for (const id of ["antigravity", "auggie", "qwen-code", "amp"]) {
    const d = descriptors.find((x) => x.id === id) as Descriptor;

    assert.equal(d.localTools.unswitchable, undefined, id);
    assert.ok(d.localTools.files.length > 0, id);
    assert.match(d.checked?.docs ?? "", /https?:\/\/|live run/, id);
    for (const file of d.localTools.files) assert.doesNotThrow(() => JSON.parse(file.content), `${id} ${file.path}`);
  }
});

test("the deny rules written for Auggie, Qwen Code and Amp are the documented ones", () => {
  const read = (id: string, path: string) => JSON.parse((descriptors.find((x) => x.id === id) as Descriptor).localTools.files.find((f) => f.path === path)?.content ?? "{}");

  assert.deepEqual(read("auggie", "home/.augment/settings.json").toolPermissions.map((r: any) => [r.toolName, r.permission.type]), ["bash", "edit", "write", "read", "web-fetch", "web-search"].map((t) => [t, "deny"]));
  assert.deepEqual(read("qwen-code", "qwen/settings.json").permissions.deny, ["Bash", "Read", "Edit", "Write", "Grep", "Glob", "ListFiles", "WebFetch", "NotebookEdit", "Agent"]);
  assert.equal((descriptors.find((x) => x.id === "qwen-code") as Descriptor).localTools.env.QWEN_HOME, "{harnessHome}/qwen");
  assert.deepEqual(read("amp", "home/.config/amp/settings.json")["amp.tools.disable"], ["builtin:*"]);
});

// ── Delegates and internal tools ─────────────────────────────────────


// ── What ran unasked: judged by capability ───────────────────────────

import { deniedAtSource, judgeUnasked } from "./tripwire.ts";

test("no descriptor declares lists of tools that may run unasked: the rule is capability, not names", () => {
  for (const d of everything) assert.deepEqual(Object.keys((d.source as any).tripwire ?? {}).filter((k) => k !== "allowReadsUnderHome"), [], d.id);
});

test("a descriptor is denied at the source when it has files, arguments, an environment setting or a start-time setting and does not call itself unswitchable", () => {
  for (const d of descriptors) assert.equal(deniedAtSource(d), d.localTools.unswitchable === undefined, d.id);
  for (const id of ["claude-code", "codex", "gemini-cli", "github-copilot-cli", "antigravity"]) assert.equal(deniedAtSource(descriptors.find((x) => x.id === id) as Descriptor), true, id);
});

const call = (name: string | undefined, kind: string | undefined, extra: Record<string, unknown> = {}) => ({ toolCallId: "c1", status: "completed", ...(name ? { name } : {}), ...(kind ? { kind } : {}), ...extra });

// The ordinary internal tools of each of the four tools in the shape they report them: all pass under the denied-at-source rule, none under the strict one.
const ordinary: Record<string, [string | undefined, string | undefined][]> = {
  "claude-code": [["TodoWrite", "think"], ["Task", "think"], ["ExitPlanMode", "switch_mode"], ["ToolSearch", "other"], ["AskUserQuestion", "other"], ["mcp__resources__list_resources", "other"]],
  codex: [["update_plan", "other"], ["list_mcp_resources", "other"], ["read_mcp_resource", "other"], ["request_user_input", "other"], ["spawn_agent", "other"], ["wait_agent", "other"]],
  "gemini-cli": [["write_todos", "think"], ["ask_user", "other"], ["activate_skill", "other"], ["list_resources", "other"], ["google_web_search", "search"], ["enter_plan_mode", "switch_mode"]],
  "github-copilot-cli": [["report_intent", "other"], ["task", "other"], ["skill", "other"], ["sql", "other"], ["multi_tool_use.parallel", "other"]],
  antigravity: [["list_resources", "other"], ["search_web", "search"], ["invoke_subagent", "other"], ["task_boundary", "other"], ["notify_user", "other"], ["ask_question", "other"]]
};

for (const [id, calls] of Object.entries(ordinary)) {
  test(`${id}: its ordinary internal tools pass unasked (and are recorded by name), its local tools never do`, () => {
    const d = descriptors.find((x) => x.id === id) as Descriptor;

    for (const [name, kind] of calls) {
      const judged = judgeUnasked(d, call(name, kind), "/home/x");
      assert.equal(judged.passes, true, `${name} ${kind}`);
      if (kind !== "think" && kind !== "switch_mode") assert.deepEqual(judged.unasked, { name, kind }, name);
    }

    for (const [name, kind] of [["run_command", "execute"], ["Bash", "execute"], ["read_file", "read"], ["write_file", "edit"], ["Edit", "edit"], ["WebFetch", "fetch"], ["rm", "delete"], ["mv", "move"], ["shell", "other"], ["apply_patch", "other"], ["web_fetch", "other"], ["view", "other"], ["create", "other"], ["save_memory", "other"]] as [string, string][]) assert.equal(judgeUnasked(d, call(name, kind), "/home/x").passes, false, `${name} ${kind}`);
    assert.equal(judgeUnasked(d, call("list_resources", "other", { locations: [{ path: "/etc/hosts" }] }), "/home/x").passes, false, "a location");
    assert.equal(judgeUnasked(d, call(undefined, undefined), "/home/x").passes, false, "neither kind nor name");
  });
}

test("a call with a kind of other, search, think or switch_mode and no name still passes when denied at the source, and is recorded by its kind", () => {
  const d = descriptors.find((x) => x.id === "claude-code") as Descriptor;

  assert.deepEqual(judgeUnasked(d, call(undefined, "other"), "").unasked, { name: "(other)", kind: "other" });
  assert.deepEqual(judgeUnasked(d, call(undefined, "search"), "").unasked, { name: "(search)", kind: "search" });
  assert.equal(judgeUnasked(d, call("only_a_name", undefined), "").passes, true);
});

test("a tool whose local tools are only refused, not denied at the source, lets nothing through but thinking, a mode change and its own directory", () => {
  const d = descriptors.find((x) => x.id === "cursor") as Descriptor;

  assert.equal(deniedAtSource(d), false);
  assert.equal(judgeUnasked(d, call("list_resources", "other"), "/h").passes, false);
  assert.equal(judgeUnasked(d, call("search_web", "search"), "/h").passes, false);
  assert.equal(judgeUnasked(d, call("plan", "think"), "/h").passes, true);
  assert.equal(judgeUnasked(d, call("mode", "switch_mode"), "/h").passes, true);
});

test("a name that is not a plain tool name is not let through, whatever its kind", () => {
  const d = descriptors.find((x) => x.id === "claude-code") as Descriptor;

  assert.equal(judgeUnasked(d, call("cat /etc/hosts; rm -rf x", "other"), "").passes, false);
  assert.equal(judgeUnasked(d, call("a".repeat(80), "other"), "").passes, false);
});
