// (shared) One suite, every safety rule, against each way a harness can ask permission and each way it can be isolated.
// The shapes: Antigravity's structured fields, Claude's `mcp__S__T` title, Copilot's `T (S MCP Server)`, and the dashed, dotted and slashed spellings.
// The isolation kinds: the tool's own directory argument, and a private HOME with every per-user folder inside the harness's directory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HarnessSessions, TripwireError } from "./session.ts";
import { TokenChannel } from "./channel.ts";
import { SessionStore } from "./store.ts";
import { parseDescriptor } from "./catalogue.ts";
import { FakeSquid } from "./testing/fake-squid.ts";
import { fakeDescriptor, tempDir, writeScript, type Script } from "./testing/harness-fixture.ts";

const main = join(dirname(fileURLToPath(import.meta.url)), "main.ts");
const shapes = ["structured", "claude", "codex", "gemini", "copilot", "dashed", "dotted", "slashed"];
// What each shape's descriptor says, as in harnesses/*.json.
const permissionsOf: Record<string, Record<string, unknown>> = {
  claude: { nameFields: ["name"], titleFormats: ["{server}: {tool}"], normalizeServer: true },
  codex: { mcpTool: { serverField: "rawInput.server", toolField: "rawInput.tool" }, requestFlag: "_meta.is_mcp_tool_approval", normalizeServer: true },
  gemini: { mcpTool: { serverField: "_meta.gemini-cli.mcp.server_name", toolField: "_meta.gemini-cli.mcp.tool_name" } },
  copilot: { requestKind: "other" }
};
const byName = ["claude", "copilot", "dashed", "dotted", "slashed"];
const isolations: Record<string, Record<string, unknown>> = { directory: { args: ["--isolated", "{harnessHome}"] }, privateHome: { privateHome: true } };
const conversation = "6d3b12c0-3864-4209-a0a4-465e41e972e4";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };

function descriptorFor(scriptPath: string, shape: string, isolation: string, over: Record<string, unknown> = {}) {
  const generic = shape !== "structured";
  return fakeDescriptor(scriptPath, { isolation: isolations[isolation], ...(generic ? { permissions: permissionsOf[shape] ?? {} } : {}), ...over });
}

let transport: "stdio" | "http" = "stdio";

async function rig(t: any, script: Script, shape: string, isolation: string, over: Record<string, unknown> = {}, how: "stdio" | "http" = transport) {
  const dir = tempDir();
  const fake = writeScript(dir, script);
  const squid = await FakeSquid.start();
  const channel = await TokenChannel.start();
  const descriptor = parseDescriptor(descriptorFor(fake.script, shape, isolation, over));
  const run = squid.enqueue();
  squid.queue.length = 0;
  const sessions = new HarnessSessions({ dataDir: dir, channel, store: new SessionStore(dir), env: () => ({ ...process.env, AWS_SECRET_ACCESS_KEY: "must-not-leak" }), proxy: { command: process.execPath, args: [main] }, origin: squid.url, killGraceMs: 300 });
  t.after(async () => { await sessions.closeAll(); channel.close(); await squid.stop(); });
  const open = () => sessions.open({ conversationId: conversation, descriptor, executable: process.execPath, systemPrompt: "SYS", credentials: { runToken: run.runToken, mcpUrl: run.mcpUrl, spaceId: 1 }, transport: how });
  return { dir, fake, squid, run, sessions, open, descriptor };
}


export function runSafetySuite(how: "stdio" | "http"): void {
  transport = how;

  for (const shape of shapes) {
    for (const isolation of Object.keys(isolations)) {
     {
      const name = `${shape} permission, ${isolation} isolation, ${transport} transport`;

      test(`${name}: the session's own Squid tool is allowed, reaches Squid with the run token, and a Squid tool that runs is not a tripwire`, async (t) => {
        const { fake, squid, run, open } = await rig(t, { turns: [{ steps: [{ mcp: { tool: "squid_get_context", shape, id: "c1" } }, { text: "done" }] }] }, shape, isolation);
        const { live } = await open();

        const result = await live.runTurn("go", () => {});

        assert.equal(result.stopReason, "end_turn");
        assert.deepEqual(fake.of("permission").map((p) => p.allowed), [true]);
        assert.equal(squid.mcp.at(-1)?.headers["x-squid-run-token"], run.runToken);
        assert.equal(fake.of("mcp-result")[0].result.content[0].text, "done squid_get_context");
        assert.equal(live.tripped, undefined);
      });

      test(`${name}: a shell command is refused`, async (t) => {
        const { fake, open } = await rig(t, { turns: [{ steps: [{ permission: { toolCallId: "p1", name: "run_command", kind: "execute", title: "git add -h", rawInput: { CommandLine: "git add -h" } } }, { text: "x" }] }] }, shape, isolation);
        const { live } = await open();

        await live.runTurn("go", () => {});

        assert.deepEqual(fake.of("permission").map((p) => p.allowed), [false]);
      });

      test(`${name}: a request whose title only contains the server's name is refused`, async (t) => {
        const { fake, open } = await rig(t, { turns: [{ steps: [{ fakeSquid: { contains: true } }, { text: "x" }] }] }, shape, isolation);
        const { live } = await open();

        await live.runTurn("go", () => {});

        assert.deepEqual(fake.of("permission").map((p) => p.allowed), [false]);
      });

      test(`${name}: a shell command named exactly like a Squid tool is refused`, async (t) => {
        const { fake, open } = await rig(t, { turns: [{ steps: [{ fakeSquid: { shape, kind: "execute" } }, { text: "x" }] }] }, shape, isolation);
        const { live } = await open();

        await live.runTurn("go", () => {});

        assert.deepEqual(fake.of("permission").map((p) => p.allowed), [false]);
      });

      if (byName.includes(shape))
        test(`${name}: a name that is not a tool Squid listed is refused`, async (t) => {
          const { fake, open } = await rig(t, { turns: [{ steps: [{ fakeSquid: { shape, unlisted: true } }, { text: "x" }] }] }, shape, isolation);
          const { live } = await open();

          await live.runTurn("go", () => {});

          assert.deepEqual(fake.of("permission").map((p) => p.allowed), [false]);
        });

      test(`${name}: a second request for the same call is refused`, async (t) => {
        const { fake, open } = await rig(t, { turns: [{ steps: [{ mcp: { tool: "squid_get_context", shape, id: "c9", repeatPermission: true } }, { text: "ok" }] }] }, shape, isolation);
        const { live } = await open();

        await live.runTurn("go", () => {});

        assert.deepEqual(fake.of("permission").map((p) => p.allowed), [true, false]);
      });

      test(`${name}: a tool that runs a command without asking trips the tripwire: the turn fails and the process is killed`, async (t) => {
        const { fake, open } = await rig(t, { turns: [{ steps: [{ text: "before " }, { ranWithoutAsking: {} }, { wait: 5000 }, { text: "never" }] }] }, shape, isolation);
        const { live } = await open();
        const text: string[] = [];

        await assert.rejects(live.runTurn("go", (s) => text.push(s)), TripwireError);

        await wait(300);
        assert.ok(gone(fake.of("start")[0].pid));
        assert.equal(text.join(""), "before ");
      });

      test(`${name}: the harness is isolated and none of the person's secrets are inherited`, async (t) => {
        const { fake, dir, open } = await rig(t, { turns: [] }, shape, isolation);
        await open();
        const start = fake.of("start")[0];
        const home = join(dir, "harness", "fake");

        assert.equal("AWS_SECRET_ACCESS_KEY" in start.env, false);
        if (isolation === "directory") assert.deepEqual(start.argv.slice(-2), ["--isolated", home]);
        else
          for (const variable of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) {
            assert.ok(start.env[variable].startsWith(home), `${variable} is ${start.env[variable]}`);
            assert.equal(existsSync(start.env[variable]), true);
          }
      });
     }
    }
  }

  // ── The tripwire's small explicit list of harmless things ────────────

  test("thinking and a mode change are not tripwires", async (t) => {
    const { open } = await rig(t, { turns: [{ steps: [{ ranWithoutAsking: { kind: "think", title: "thinking" } }, { ranWithoutAsking: { kind: "switch_mode", title: "mode" } }, { text: "fine" }] }] }, "claude", "privateHome");
    const { live } = await open();

    assert.equal((await live.runTurn("go", () => {})).stopReason, "end_turn");
  });

  test("a command that was refused and failed is not a tripwire", async (t) => {
    const { open } = await rig(t, { turns: [{ steps: [{ ranWithoutAsking: { status: "failed" } }, { text: "fine" }] }] }, "claude", "privateHome");
    const { live } = await open();

    assert.equal((await live.runTurn("go", () => {})).stopReason, "end_turn");
  });

  test("reading inside the harness's own directory is allowed only for a descriptor that asks for it", async (t) => {
    const script = { turns: [{ steps: [{ ranWithoutAsking: { kind: "read", title: "read", locations: "home" } }, { text: "fine" }] }] };
    const allowed = await rig(t, script, "structured", "directory", { tripwire: { allowReadsUnderHome: true } });
    const refused = await rig(t, script, "structured", "directory");

    assert.equal((await (await allowed.open()).live.runTurn("go", () => {})).stopReason, "end_turn");
    await assert.rejects((await refused.open()).live.runTurn("go", () => {}), TripwireError);
  });

  test("reading outside the harness's own directory is a tripwire even for a descriptor that allows reads inside it", async (t) => {
    const { open } = await rig(t, { turns: [{ steps: [{ ranWithoutAsking: { kind: "read", title: "read", locations: "outside" } }, { text: "never" }] }] }, "structured", "directory", { tripwire: { allowReadsUnderHome: true } });
    const { live } = await open();

    await assert.rejects(live.runTurn("go", () => {}), TripwireError);
  });

  // ── Calls are judged whole, not one message at a time ────────────────

  for (const shape of shapes) {
    test(`${shape}: a command whose later update is relabelled as a Squid tool is still a command, and trips the tripwire`, async (t) => {
      const { open } = await rig(t, { turns: [{ steps: [{ ranWithoutAsking: { relabel: true } }, { wait: 3000 }, { text: "never" }] }] }, shape, "directory");
      const { live } = await open();

      await assert.rejects(live.runTurn("go", () => {}), TripwireError);
    });
  }

  for (const shape of ["claude", "codex"]) {
    test(`${shape}: the tool writes the server name with its characters rewritten (dashes to underscores) and the call is still the session's own`, async (t) => {
      const { fake, squid, open } = await rig(t, { turns: [{ steps: [{ mcp: { tool: "squid_get_context", shape, id: "n1", serverAs: "normalized" } }, { text: "done" }] }] }, shape, "directory");
      const { live } = await open();

      const result = await live.runTurn("go", () => {});

      assert.equal(result.stopReason, "end_turn");
      assert.deepEqual(fake.of("permission").map((p) => p.allowed), [true]);
      assert.equal(squid.mcp.at(-1)?.body.method, "tools/call");
    });
  }

  test("codex: a server's own question about a call has the shape of a tool approval but not the adapter's flag, so it is refused", async (t) => {
    const { fake, open } = await rig(t, { turns: [{ steps: [{ fakeSquid: { shape: "codex", tool: "squid_get_context", elicitation: true } }, { text: "x" }] }] }, "codex", "directory");
    const { live } = await open();

    await live.runTurn("go", () => {});

    assert.deepEqual(fake.of("permission").map((p) => p.allowed), [false]);
  });

  test("codex: the approval of a command (kind execute, no server and tool in its input) is refused even with the approval flag", async (t) => {
    const { fake, open } = await rig(t, { turns: [{ steps: [{ fakeSquid: { shape: "codex", kind: "execute" } }, { text: "x" }] }] }, "codex", "directory");
    const { live } = await open();

    await live.runTurn("go", () => {});

    assert.deepEqual(fake.of("permission").map((p) => p.allowed), [false]);
  });

  test("a permission request that carries only the id is judged with what was reported before", async (t) => {
    // The codex shape: a full tool_call report, then a request with only id, kind and status.
    const { fake, open } = await rig(t, { turns: [{ steps: [{ mcp: { tool: "squid_get_context", shape: "codex", id: "m1" } }, { text: "done" }] }] }, "codex", "directory");
    const { live } = await open();

    await live.runTurn("go", () => {});

    assert.deepEqual(fake.of("permission").map((p) => p.allowed), [true]);
    assert.equal(fake.of("mcp-result").length, 1);
  });

  // ── Over HTTP the harness is given a URL and a header, and nothing else ──

  test("over HTTP the harness's config holds a loopback URL and the session's secret header, and never the run token", async (t) => {
    const { fake, run, open } = await rig(t, { turns: [{ steps: [{ mcp: { tool: "squid_get_context", shape: "claude", id: "h1" } }, { text: "done" }] }] }, "claude", "directory", {}, "http");
    const { live } = await open();

    await live.runTurn("go", () => {});
    const params = fake.of("session/new")[0].params.mcpServers[0];

    assert.equal(params.type, "http");
    assert.match(params.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.equal(params.headers.length, 1);
    assert.equal(params.headers[0].value.length, 64);
    assert.equal(JSON.stringify(fake.entries()).includes(run.runToken), false, "the run token reached the harness");
    assert.equal(fake.of("mcp-start")[0].transport, "http");
  });

  test("over HTTP the session's door closes with the session", async (t) => {
    const { fake, open, sessions } = await rig(t, { turns: [] }, "claude", "directory", {}, "http");
    const { live } = await open();
    const params = fake.of("session/new")[0].params.mcpServers[0];
    const call = () => fetch(params.url, { method: "POST", headers: { "Content-Type": "application/json", [params.headers[0].name]: params.headers[0].value }, body: "{}" });
    assert.notEqual((await call()).status, 404);

    await live.close();
    void sessions;

    assert.equal((await call()).status, 404);
  });

}
