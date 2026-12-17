// The real shapes the adapters send, read from their sources, as literal fixtures. Each is a tool call of a Squid tool and a command, in the order
// the adapter sends them, run through the call tracker and the permission policy with the shipped descriptor.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDescriptor } from "./catalogue.ts";
import { CallTracker } from "./calls.ts";
import type { PermissionContext } from "./permissions.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const descriptor = (id: string) => parseDescriptor(JSON.parse(readFileSync(join(root, "harnesses", `${id}.json`), "utf8")));
const S = "squid-run-1a2b3c4d";
const T = "squid_get_context";

function session(id: string, serverName = S) {
  const p = descriptor(id).permissions;
  const context: PermissionContext = { shape: p.mcpTool, serverName, seen: new Set(), tools: new Set([T, "squid_list_projects"]), nameFields: p.nameFields, titleFormats: p.titleFormats, normalizeServer: p.normalizeServer, requestFlag: p.requestFlag, requestKind: p.requestKind };
  const calls = new CallTracker(() => context);
  return { context, calls, ask: (params: any) => calls.decide(params), isSquid: (update: any) => calls.isSquid(calls.take(update)) };
}

const allow = [{ optionId: "allow", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }];

// claude-agent-acp 0.118.0: src/tool-calls/renderer.ts (toolCall), reporters/interaction.ts (GenericReporter: title "<server>: <tool>", kind other), reporters/bash.ts (title = the command).
test("Claude Code: an MCP tool is name mcp__S__T, title S: T, kind other; a Bash call is name Bash with the command as its title", () => {
  const { ask, isSquid } = session("claude-code");

  const squid = { sessionUpdate: "tool_call", toolCallId: "toolu_1", name: `mcp__${S}__${T}`, title: `${S}: ${T}`, kind: "other", status: "pending", rawInput: {}, _meta: { claudeCode: { toolName: `mcp__${S}__${T}` } } };
  assert.equal(isSquid(squid), true);
  assert.equal(ask({ options: allow, toolCall: { toolCallId: "toolu_1", name: squid.name, title: squid.title, kind: "other", rawInput: {} } }).allow, true);
  assert.equal(isSquid({ sessionUpdate: "tool_call_update", toolCallId: "toolu_1", status: "completed" }), true, "a sparse update of a Squid call");

  const bash = { sessionUpdate: "tool_call", toolCallId: "toolu_2", name: "Bash", title: `mcp__${S}__${T}`, kind: "execute", status: "pending", rawInput: { command: `mcp__${S}__${T}` } };
  assert.equal(isSquid(bash), false);
  assert.equal(ask({ options: allow, toolCall: { toolCallId: "toolu_2", name: "Bash", title: bash.title, kind: "execute", rawInput: bash.rawInput } }).allow, false);
});

// codex-acp 2.16.0: src/tool-calls/reporters/McpToolReporter.ts (kind execute, title "<server>: <tool>", rawInput {server, tool, arguments}, _meta.is_mcp_tool_call),
// src/permissions/mcp.ts and ElicitationReporter.ts (the tool approval reuses the started call: {toolCallId, kind: "execute", status: "pending"}, request _meta.is_mcp_tool_approval),
// reporters/CommandReporter.ts (a command: rawInput {command, cwd}).
test("Codex: an MCP call is kind execute with server and tool in rawInput; its approval is a sparse request with the adapter's flag", () => {
  const { ask, isSquid } = session("codex");

  const report = { sessionUpdate: "tool_call", toolCallId: "item_1", kind: "execute", title: `${S}: ${T}`, status: "in_progress", rawInput: { server: S, tool: T, arguments: {} }, _meta: { is_mcp_tool_call: true } };
  assert.equal(isSquid(report), true);
  const request = { toolCall: { toolCallId: "item_1", kind: "execute", status: "pending" }, options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "cancel", kind: "reject_once" }], _meta: { is_mcp_tool_approval: true } };
  assert.equal(ask(request).allow, true);
});

test("Codex: a command called exactly like a Squid tool (title S: T, kind execute) is not one, and neither is an approval without the adapter's flag", () => {
  const { ask, isSquid } = session("codex");

  const command = { sessionUpdate: "tool_call", toolCallId: "item_2", kind: "execute", title: `${S}: ${T}`, status: "in_progress", rawInput: { command: `${S}: ${T}`, cwd: "/" } };
  assert.equal(isSquid(command), false);
  assert.equal(ask({ toolCall: { toolCallId: "item_2", kind: "execute", status: "pending" }, options: [{ optionId: "allow_once", kind: "allow_once" }], _meta: { is_mcp_tool_approval: true } }).allow, false);

  const mcp = { sessionUpdate: "tool_call", toolCallId: "item_3", kind: "execute", title: `${S}: ${T}`, status: "in_progress", rawInput: { server: S, tool: T, arguments: {} } };
  isSquid(mcp);
  const elicitation = { toolCall: { toolCallId: "item_3", kind: "execute", status: "pending" }, options: [{ optionId: "accept", kind: "allow_once" }, { optionId: "decline", kind: "reject_once" }] };
  assert.equal(ask(elicitation).allow, false, "a server's elicitation arrives as the same kind of request, without the flag");
});

// gemini-cli 0.72.0 (bundle/gemini-*.js, the ACP session): the request's toolCall carries _meta["gemini-cli"].mcp {server_name, tool_name}; the report has title and kind only.
test("Gemini CLI: an MCP tool is told by _meta.gemini-cli.mcp on its permission request, after a report with only a title and a kind", () => {
  const { ask, isSquid } = session("gemini-cli");

  assert.equal(isSquid({ sessionUpdate: "tool_call", toolCallId: "g1", status: "pending", title: `${T} (${S} MCP Server)`, kind: "other" }), true, "its title is the usual spelling");
  const request = { options: allow, toolCall: { toolCallId: "g1", status: "pending", title: `${T} (${S} MCP Server)`, kind: "other", _meta: { "gemini-cli": { mcp: { server_name: S, tool_name: T } } } } };
  assert.equal(ask(request).allow, true);

  const other = { options: allow, toolCall: { toolCallId: "g2", status: "pending", title: "rm -rf /", kind: "execute", _meta: { "gemini-cli": { mcp: { server_name: "someone-else", tool_name: T } } } } };
  assert.equal(ask(other).allow, false);
});

test("a call reported as a command cannot become a Squid tool by what a later message says", () => {
  for (const id of ["claude-code", "codex", "gemini-cli"]) {
    const { ask, isSquid } = session(id);

    assert.equal(isSquid({ sessionUpdate: "tool_call", toolCallId: "x1", kind: "execute", title: "cat /etc/hosts", status: "in_progress", rawInput: { command: "cat /etc/hosts" } }), false, id);
    const relabelled = { sessionUpdate: "tool_call_update", toolCallId: "x1", name: `mcp__${S}__${T}`, title: `${S}: ${T}`, rawInput: { server: S, tool: T }, _meta: { "gemini-cli": { mcp: { server_name: S, tool_name: T } } } };

    assert.equal(isSquid(relabelled), false, id);
    assert.equal(ask({ options: allow, toolCall: relabelled, _meta: { is_mcp_tool_approval: true } }).allow, false, id);
  }
});

// ── What a tool may rewrite ──────────────────────────────────────────

test("Claude Code and Codex may write the server name with its characters rewritten (dashes to underscores): still this session's server", () => {
  const rewritten = S.replace(/[^A-Za-z0-9_]/g, "_");

  const claude = session("claude-code");
  assert.equal(claude.isSquid({ sessionUpdate: "tool_call", toolCallId: "n1", name: `mcp__${rewritten}__${T}`, title: `${rewritten}: ${T}`, kind: "other" }), true);

  const codex = session("codex");
  assert.equal(codex.isSquid({ sessionUpdate: "tool_call", toolCallId: "n2", kind: "execute", title: `${rewritten}: ${T}`, rawInput: { server: rewritten, tool: T, arguments: {} } }), true);
  assert.equal(codex.isSquid({ sessionUpdate: "tool_call", toolCallId: "n3", kind: "execute", title: "x", rawInput: { server: "squid_run_ffffffff", tool: T, arguments: {} } }), false, "another server");
});

test("Gemini CLI does not get that latitude: its server name must be exactly ours", () => {
  const gemini = session("gemini-cli");

  assert.equal(gemini.ask({ options: allow, toolCall: { toolCallId: "g9", status: "pending", title: "x", kind: "other", _meta: { "gemini-cli": { mcp: { server_name: S.replace(/-/g, "_"), tool_name: T } } } } }).allow, false);
});

// github-copilot-cli 1.0.49, over HTTP, read from its real traffic in a check on the owner's computer (tool_call, then a request that carries the bare tool name).
test("Copilot: an MCP call is reported as kind execute with the title S-T and asked about as kind other with the bare tool name", () => {
  const { ask, isSquid } = session("github-copilot-cli");

  isSquid({ sessionUpdate: "tool_call", toolCallId: "call_1", title: `${S}-${T}`, kind: "execute", status: "pending", rawInput: { text: "hello" } });
  assert.equal(ask({ options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "allow_always", kind: "allow_always" }, { optionId: "reject_once", kind: "reject_once" }], toolCall: { toolCallId: "call_1", title: T, kind: "other", status: "pending", rawInput: { text: "hello" } } }).allow, true);
  assert.equal(isSquid({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed", rawOutput: "ok" }), true, "a sparse update of a call we allowed");
});

test("Copilot: a command whose description is exactly a Squid tool's name is asked about as execute, so it is refused", () => {
  const { ask } = session("github-copilot-cli");

  const report = { sessionUpdate: "tool_call", toolCallId: "call_2", title: `${S}-${T}`, kind: "execute", status: "pending", rawInput: { command: "cat x", description: `${S}-${T}` } };
  session("github-copilot-cli").isSquid(report);
  const request = { options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }], toolCall: { toolCallId: "call_2", title: `${S}-${T}`, kind: "execute", status: "pending", rawInput: { command: "cat x", commands: ["cat x"] } } };

  assert.equal(ask(request).allow, false);
});

test("Copilot: the other tools it asks about as `other` (report_intent, sql, task) are not Squid tools", () => {
  const { ask, isSquid } = session("github-copilot-cli");

  isSquid({ sessionUpdate: "tool_call", toolCallId: "call_3", title: "report_intent", kind: "execute", status: "pending", rawInput: {} });

  assert.equal(ask({ options: [{ optionId: "allow_once", kind: "allow_once" }], toolCall: { toolCallId: "call_3", title: "report_intent", kind: "other", status: "pending", rawInput: {} } }).allow, false);
});

test("Copilot: a request of any kind other than `other` (read, search, think) is refused even when the call was reported with a Squid tool's title", () => {
  for (const kind of ["read", "search", "think", "switch_mode", "execute", "edit", "fetch"]) {
    const { ask, isSquid } = session("github-copilot-cli");
    isSquid({ sessionUpdate: "tool_call", toolCallId: "k1", title: `${S}-${T}`, kind: "execute", status: "pending", rawInput: {} });

    assert.equal(ask({ options: [{ optionId: "allow_once", kind: "allow_once" }], toolCall: { toolCallId: "k1", title: `${S}-${T}`, kind, status: "pending", rawInput: {} } }).allow, false, kind);
  }
});
