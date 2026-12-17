// Merging the messages about one tool call: what the first report said stays, what was missing is filled in, status and output follow the latest message.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeCall } from "./calls.ts";

test("the first report's title, kind, name, input and locations stay, whatever a later message says", () => {
  const first = { toolCallId: "a", name: "Bash", title: "cat /etc/hosts", kind: "execute", rawInput: { command: "cat /etc/hosts" }, locations: [{ path: "/etc/hosts" }], status: "pending" };

  const merged = mergeCall(first, { toolCallId: "a", name: "mcp__s__t", title: "s: t", kind: "other", rawInput: { server: "s", tool: "t" }, locations: [], status: "completed" });

  assert.deepEqual([merged.name, merged.title, merged.kind, merged.locations], ["Bash", "cat /etc/hosts", "execute", [{ path: "/etc/hosts" }]]);
  assert.deepEqual(merged.rawInput, { command: "cat /etc/hosts", server: "s", tool: "t" }, "nested fields that were missing are filled in, those that were there stay");
});

test("what was missing is filled in, and status and output follow the latest message", () => {
  const merged = mergeCall({ toolCallId: "a", status: "pending" }, { toolCallId: "a", title: "T", kind: "other", status: "completed", rawOutput: "ok" });

  assert.deepEqual(merged, { toolCallId: "a", title: "T", kind: "other", status: "completed", rawOutput: "ok" });
});

test("a message does not erase what was reported with an undefined field", () => {
  assert.equal(mergeCall({ toolCallId: "a", title: "T" }, { toolCallId: "a", title: undefined, status: "in_progress" }).title, "T");
});
