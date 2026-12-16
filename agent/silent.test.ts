// A tool that runs an MCP tool of the session's Squid server WITHOUT asking (GitHub Copilot does for a tool that says it is read-only) and reports it as a kind
// that sounds local because of the tool's name (squid_plan_create_release is "edit"): the proxy saw the call arrive, so it is the session's own Squid tool.
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HarnessSessions, TripwireError } from "./session.ts";
import { TokenChannel } from "./channel.ts";
import { SessionStore } from "./store.ts";
import { parseDescriptor } from "./catalogue.ts";
import { FakeSquid } from "./testing/fake-squid.ts";
import { fakeDescriptor, tempDir, writeScript, type Script } from "./testing/harness-fixture.ts";

const main = join(dirname(fileURLToPath(import.meta.url)), "main.ts");

async function rig(t: any, script: Script, how: "stdio" | "http") {
  const dir = tempDir();
  const fake = writeScript(dir, script);
  const squid = await FakeSquid.start();
  const channel = await TokenChannel.start();
  const descriptor = parseDescriptor(fakeDescriptor(fake.script, { isolation: { privateHome: true }, permissions: { requestKind: "other" }, ...(how === "http" ? { mcp: "http" } : {}) }));
  const run = squid.enqueue();
  squid.queue.length = 0;
  const sessions = new HarnessSessions({ dataDir: dir, channel, store: new SessionStore(dir), env: () => ({ ...process.env }), proxy: { command: process.execPath, args: [main] }, origin: squid.url, killGraceMs: 300 });
  t.after(async () => { await sessions.closeAll(); channel.close(); await squid.stop(); });
  const open = () => sessions.open({ conversationId: "6d3b12c0-3864-4209-a0a4-465e41e972e4", descriptor, executable: process.execPath, systemPrompt: "SYS", credentials: { runToken: run.runToken, mcpUrl: run.mcpUrl, spaceId: 1 }, transport: how });
  return { fake, squid, open };
}

for (const how of ["stdio", "http"] as const) {
  for (const kind of ["read", "edit", "execute", "delete", "move", "fetch", "other"]) {
    test(`${how}: a Squid tool that ran without asking and was reported as kind ${kind} is the session's own tool, not a tripwire`, async (t) => {
      const { open } = await rig(t, { turns: [{ steps: [{ mcp: { tool: "squid_get_context", shape: "copilot-silent", kindAs: kind, id: "c1" } }, { text: "done" }] }] }, how);
      const { live } = await open();

      const result = await live.runTurn("go", () => {});

      assert.equal(live.tripped, undefined);
      assert.equal(result.stopReason, "end_turn");
    });
  }

  test(`${how}: a spoofed command is judged before the turn can end, so a turn that finishes at once does not let it through`, async (t) => {
    const { open } = await rig(t, { turns: [{ steps: [{ ranWithoutAsking: { id: "sp3", kind: "execute", spoof: "squid_get_context", quick: true } }, { text: "done" }] }] }, how);
    const { live } = await open();

    await assert.rejects(live.runTurn("go", () => {}), TripwireError);
  });

  test(`${how}: one call that reached Squid excuses one report only: a second, spoofed report of the same tool is a tripwire`, async (t) => {
    const { open } = await rig(t, { turns: [{ steps: [{ mcp: { tool: "squid_get_context", shape: "copilot-silent", kindAs: "edit", id: "c1" } }, { ranWithoutAsking: { id: "sp2", kind: "execute", spoof: "squid_get_context" } }, { wait: 3000 }] }] }, how);
    const { live } = await open();

    await assert.rejects(live.runTurn("go", () => {}), TripwireError);
  });

  test(`${how}: a command titled like a Squid tool that ran without asking is still a tripwire, because Squid never saw the call`, async (t) => {
    const { open } = await rig(t, { turns: [{ steps: [{ ranWithoutAsking: { id: "sp1", kind: "execute", spoof: "squid_get_context" } }, { wait: 3000 }] }] }, how);
    const { live } = await open();

    await assert.rejects(live.runTurn("go", () => {}), TripwireError);
  });
}

// ── A turn that the tool aborted by itself is not an answer ──────────

import { StoppedByItselfError } from "./session.ts";

test("a turn that ends with only the tool's own 'Operation cancelled by user' is not a completed answer", async (t) => {
  const { open } = await rig(t, { turns: [{ steps: [{ text: "Info: Operation cancelled by user" }] }] }, "stdio");
  const { live } = await open();

  await assert.rejects(live.runTurn("go", () => {}), StoppedByItselfError);
});

test("the notice with real text around it, or after we cancelled, is left as it is", async (t) => {
  const mixed = await rig(t, { turns: [{ steps: [{ text: "Here is the answer. " }, { text: "Info: Operation cancelled by user" }] }] }, "stdio");
  assert.equal((await (await mixed.open()).live.runTurn("go", () => {})).stopReason, "end_turn");

  const asked = await rig(t, { turns: [{ steps: [{ text: "Info: Operation cancelled by user" }, { waitForCancel: true, stopAs: "end_turn" }] }] }, "stdio");
  const { live } = await asked.open();
  const turn = live.runTurn("go", () => {});
  await new Promise((r) => setTimeout(r, 400));
  live.cancel();

  assert.ok(["cancelled", "end_turn"].includes((await turn).stopReason));
});
