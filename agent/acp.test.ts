// The ACP client: JSON-RPC over a harness's stdio.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AcpClient, AcpError, AcpExitError } from "./acp.ts";
import { fakeHarnessPath, tempDir, writeScript, nodeEnv } from "./testing/harness-fixture.ts";

function start(dir: string, script: Parameters<typeof writeScript>[1], handlers: Partial<ConstructorParameters<typeof AcpClient>[1]> = {}) {
  const fake = writeScript(dir, script);
  const updates: any[] = [];
  const client = new AcpClient({ command: process.execPath, args: [fakeHarnessPath, "--script", fake.script], env: { ...nodeEnv }, cwd: dir }, { onNotification: (method, params) => updates.push({ method, params }), onRequest: async () => { throw new AcpError(-32601, "no") }, ...handlers });
  return { client, fake, updates };
}

const init = { protocolVersion: 1, clientCapabilities: {} };

test("initialize, new session, prompt: replies and streamed updates arrive in order", async (t) => {
  const { client, updates } = start(tempDir(), { turns: [{ steps: [{ text: "Hello " }, { text: "there" }] }] });
  t.after(() => client.kill());

  const hello = await client.request("initialize", init);
  const session = await client.request("session/new", { cwd: process.cwd(), mcpServers: [] });
  const done = await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "hi" }] });

  assert.equal(hello.agentCapabilities.loadSession, true);
  assert.equal(done.stopReason, "end_turn");
  assert.deepEqual(updates.map((u) => u.params.update.content.text), ["Hello ", "there"]);
});

test("a request from the harness is answered with whatever the handler returns", async (t) => {
  const { client, fake } = start(tempDir(), { turns: [{ steps: [{ permission: { toolCallId: "c1", name: "run_command", rawInput: {} } }] }] }, {
    onRequest: async (method) => (method === "session/request_permission" ? { outcome: { outcome: "selected", optionId: "deny" } } : Promise.reject(new AcpError(-32601, "no")))
  });
  t.after(() => client.kill());

  await client.request("initialize", init);
  const session = await client.request("session/new", { cwd: process.cwd(), mcpServers: [] });
  await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "go" }] });

  assert.equal(fake.of("permission")[0].allowed, false);
});

test("a request the handler throws on is answered with a JSON-RPC error, not ignored", async (t) => {
  const { client, fake } = start(tempDir(), { turns: [{ steps: [{ permission: { toolCallId: "c1", name: "x", rawInput: {} } }] }] });
  t.after(() => client.kill());

  await client.request("initialize", init);
  const session = await client.request("session/new", { cwd: process.cwd(), mcpServers: [] });
  await client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "go" }] });

  assert.equal(fake.of("permission")[0].outcome.code, -32601);
});

test("an error reply rejects the request with its code and message", async (t) => {
  const { client } = start(tempDir(), { authError: true, turns: [] });
  t.after(() => client.kill());

  await client.request("initialize", init);

  await assert.rejects(client.request("session/new", { cwd: process.cwd(), mcpServers: [] }), (error: AcpError) => error instanceof AcpError && error.code === -32000 && /Authentication/.test(error.message));
});

test("when the harness dies, the request in flight rejects and exited resolves", async (t) => {
  const { client } = start(tempDir(), { turns: [{ steps: [{ crash: 3 }] }] });
  t.after(() => client.kill());

  await client.request("initialize", init);
  const session = await client.request("session/new", { cwd: process.cwd(), mcpServers: [] });
  const prompt = client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "go" }] });

  await assert.rejects(prompt, AcpExitError);
  assert.equal((await client.exited).code, 3);
});

test("a request made after the harness exited rejects at once", async () => {
  const { client } = start(tempDir(), { turns: [] });
  await client.request("initialize", init);
  client.kill();
  await client.exited;

  await assert.rejects(client.request("session/new", {}), AcpExitError);
});

test("a command that cannot start rejects with a start failure, not a hang", async () => {
  const client = new AcpClient({ command: "/definitely/not/here", args: [], env: {}, cwd: process.cwd() }, { onNotification: () => {}, onRequest: async () => ({}) });

  await assert.rejects(client.request("initialize", init), (error: AcpExitError) => error instanceof AcpExitError && /could not start/i.test(error.message));
});

test("notifications are sent to the harness", async (t) => {
  const { client, fake } = start(tempDir(), { turns: [{ steps: [{ waitForCancel: true }] }] });
  t.after(() => client.kill());

  await client.request("initialize", init);
  const session = await client.request("session/new", { cwd: process.cwd(), mcpServers: [] });
  const prompt = client.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "go" }] });
  setTimeout(() => client.notify("session/cancel", { sessionId: session.sessionId }), 100);

  assert.equal((await prompt).stopReason, "cancelled");
  assert.equal(fake.of("cancel").length, 1);
});
