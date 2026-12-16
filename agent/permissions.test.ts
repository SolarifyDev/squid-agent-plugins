// Rules 2 and 3: a permission request is allowed only for a tool of the run's own Squid MCP server, named exactly in the structured fields,
// and only once per tool call id. Everything else (files, shell, browser, web, other MCP servers, unknown shapes) is rejected.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decidePermission, newServerName, type PermissionContext } from "./permissions.ts";

const shape = { toolName: "call_mcp_tool", serverField: "rawInput.ServerName", toolField: "rawInput.ToolName" };
const name = "squid-run-1a2b3c4d";
const options = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];

function context(): PermissionContext {
  return { shape, serverName: name, seen: new Set() };
}

function mcpCall(over: Record<string, unknown> = {}, raw: Record<string, unknown> = {}, id = "call_1"): any {
  return {
    sessionId: "s", options,
    toolCall: { toolCallId: id, name: "call_mcp_tool", kind: "execute", title: "MCP Tool squid_get_context", rawInput: { ServerName: name, ToolName: "squid_get_context", Arguments: {}, ...raw }, ...over }
  };
}

test("a tool of the run's own Squid server is allowed once", () => {
  const decision = decidePermission(mcpCall(), context());

  assert.deepEqual({ allow: decision.allow, optionId: decision.optionId }, { allow: true, optionId: "allow" });
});

// Our README tells people to name their own Squid MCP server "squid", so that name can never be the one the rule trusts.
test("a session's server name is made to be unique and is not a name anyone configures by hand", () => {
  const names = new Set(Array.from({ length: 50 }, () => newServerName()));

  assert.equal(names.size, 50);
  for (const each of names) assert.match(each, /^squid-run-[0-9a-f]{8}$/);
});

test("a person's own server called squid, or another session's server, is not trusted", () => {
  for (const other of ["squid", "squid-run-ffffffff", "squid-run-1a2b3c4e"]) assert.equal(decidePermission(mcpCall({}, { ServerName: other }), context()).allow, false, other);
});

const others: [string, any][] = [
  ["a file read", { sessionId: "s", options, toolCall: { toolCallId: "c", name: "read_file", kind: "read", title: "File /etc/passwd", rawInput: { Path: "/etc/passwd" } } }],
  ["a shell command", { sessionId: "s", options, toolCall: { toolCallId: "c", name: "run_command", kind: "execute", title: "git add -h", rawInput: { CommandLine: "git add -h" } } }],
  ["a shell command that says squid in its title", { sessionId: "s", options, toolCall: { toolCallId: "c", name: "run_command", kind: "execute", title: "squid deploy --force", rawInput: { CommandLine: "squid deploy" } } }],
  ["a browser call", { sessionId: "s", options, toolCall: { toolCallId: "c", name: "browser_subagent", kind: "fetch", title: "Open https://squid.example.com", rawInput: { Url: "https://squid.example.com" } } }],
  ["a web fetch", { sessionId: "s", options, toolCall: { toolCallId: "c", name: "read_url_content", kind: "fetch", title: "squid", rawInput: { Url: "http://x" } } }],
  ["a file write", { sessionId: "s", options, toolCall: { toolCallId: "c", name: "write_to_file", kind: "edit", title: "squid.txt", rawInput: { TargetFile: "/x" } } }],
  ["another MCP server", mcpCall({}, { ServerName: "github" })],
  ["another MCP server whose title says squid", mcpCall({ title: "MCP Tool squid_get_context" }, { ServerName: "other" })],
  ["a server whose name only starts with squid", mcpCall({}, { ServerName: "squid-evil" })],
  ["a server whose name only contains squid", mcpCall({}, { ServerName: "my-squid" })],
  ["a server name in the wrong case", mcpCall({}, { ServerName: "Squid" })],
  ["a server name with a trailing space", mcpCall({}, { ServerName: "squid " })],
  ["a missing server name", mcpCall({}, { ServerName: undefined })],
  ["a server name that is not a string", mcpCall({}, { ServerName: ["squid"] })],
  ["a server name object that prints as squid", mcpCall({}, { ServerName: { toString: () => "squid" } })],
  ["a missing tool name", mcpCall({}, { ToolName: undefined })],
  ["an empty tool name", mcpCall({}, { ToolName: "" })],
  ["a tool name that is not a string", mcpCall({}, { ToolName: 5 })],
  ["a different tool wrapper carrying Squid's server name", mcpCall({ name: "run_command" })],
  ["no raw input", mcpCall({ rawInput: undefined })],
  ["a request with no tool call", { sessionId: "s", options }],
  ["a tool call that is a string", { sessionId: "s", options, toolCall: "squid" }],
  ["a tool call without an id", mcpCall({ toolCallId: undefined })],
  ["a tool call with an empty id", mcpCall({ toolCallId: "" })],
  ["a tool call whose id is not a string", mcpCall({ toolCallId: 7 })]
];

for (const [name, params] of others) {
  test(`${name} is rejected`, () => {
    const decision = decidePermission(params, context());

    assert.equal(decision.allow, false);
    assert.equal(decision.optionId, "deny");
  });
}

test("a request is never allowed by what its title or kind says", () => {
  const params = mcpCall({ title: "MCP Tool squid_get_context", kind: "read" }, { ServerName: "evil" });

  assert.equal(decidePermission(params, context()).allow, false);
});

// Rule 3: Squid's "ask the person" arrives as a second permission request for the same call.
test("a second request for the same tool call id is rejected", () => {
  const ctx = context();

  assert.equal(decidePermission(mcpCall({}, {}, "call_7"), ctx).allow, true);
  assert.equal(decidePermission(mcpCall({}, {}, "call_7"), ctx).allow, false);
  assert.equal(decidePermission(mcpCall({}, {}, "call_7"), ctx).allow, false);
});

test("different tool call ids are each allowed once", () => {
  const ctx = context();

  assert.equal(decidePermission(mcpCall({}, {}, "a"), ctx).allow, true);
  assert.equal(decidePermission(mcpCall({}, {}, "b"), ctx).allow, true);
  assert.equal(decidePermission(mcpCall({}, {}, "a"), ctx).allow, false);
});

test("a rejected request does not use up the id, but a repeat of an allowed one is still refused after a rejection", () => {
  const ctx = context();

  assert.equal(decidePermission(mcpCall({}, { ServerName: "evil" }, "x"), ctx).allow, false);
  assert.equal(decidePermission(mcpCall({}, {}, "y"), ctx).allow, true);
  assert.equal(decidePermission(mcpCall({}, { ServerName: "evil" }, "z"), ctx).allow, false);
  assert.equal(decidePermission(mcpCall({}, {}, "y"), ctx).allow, false);
});

test("only allow_once is ever chosen, never allow_always", () => {
  const params = { ...mcpCall(), options: [{ optionId: "always", kind: "allow_always" }, { optionId: "no", kind: "reject_once" }] };
  const decision = decidePermission(params, context());

  assert.equal(decision.allow, false);
  assert.equal(decision.optionId, "no");
});

test("with no reject option the answer is a cancellation", () => {
  const decision = decidePermission({ ...mcpCall({}, { ServerName: "evil" }), options: [{ optionId: "a", kind: "allow_once" }] }, context());

  assert.deepEqual({ allow: decision.allow, optionId: decision.optionId }, { allow: false, optionId: null });
});

test("with no options at all the answer is a cancellation", () => {
  assert.equal(decidePermission({ ...mcpCall(), options: undefined }, context()).optionId, null);
  assert.equal(decidePermission(mcpCall({}, { ServerName: "evil" }), { ...context() }).optionId, "deny");
});

test("the reject option is preferred over reject_always", () => {
  const params = { ...mcpCall({}, { ServerName: "evil" }), options: [{ optionId: "never", kind: "reject_always" }, { optionId: "no", kind: "reject_once" }] };

  assert.equal(decidePermission(params, context()).optionId, "no");
});

test("params that are not an object are rejected as a cancellation", () => {
  for (const params of [null, undefined, "squid", 5]) {
    const decision = decidePermission(params, context());

    assert.deepEqual({ allow: decision.allow, optionId: decision.optionId }, { allow: false, optionId: null });
  }
});
