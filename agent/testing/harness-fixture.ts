// Test helpers: a scripted fake harness (agent/testing/fake-harness.ts) started the way the runner starts a real one.

import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, parse } from "node:path";
import { fileURLToPath } from "node:url";

export type Script = { loadSession?: boolean; hang?: string; rejectStdio?: boolean; needsLogin?: boolean; loginFails?: boolean; mcpAtStart?: boolean; stray?: boolean; ignoreTerm?: boolean; stderrAtStart?: string; authError?: boolean; failNew?: { code: number; message: string }; failNewWhenEnv?: string; failPromptWhenEnv?: string; failNewNth?: number; failPromptNth?: number; turns: { when?: string; once?: boolean; steps: Record<string, unknown>[] }[] };

const here = dirname(fileURLToPath(import.meta.url));
export const fakeHarnessPath = join(here, "fake-harness.ts");
export const nodeName = parse(process.execPath).name;
export const nodeEnv = { PATH: dirname(process.execPath), PATHEXT: ".EXE;.CMD" };

export function tempDir(prefix = "sqa-t-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export type FakeHarness = { script: string; log: string; store: string; entries: () => any[]; of: (event: string) => any[] };

// Writes the script the fake harness will read; `entries()` re-reads what it has logged so far.
export function writeScript(dir: string, script: Script): FakeHarness {
  const scriptPath = join(dir, "script.json");
  const log = join(dir, "harness.log.jsonl");
  const store = join(dir, "harness-store");

  writeFileSync(scriptPath, JSON.stringify({ ...script, log, store }));
  const entries = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

  return { script: scriptPath, log, store, entries, of: (event) => entries().filter((e) => e.event === event) };
}

// A catalogue descriptor (the JSON shape of harnesses/*.json) that runs the fake harness through the current node.
export function fakeDescriptor(scriptPath: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "fake", displayName: "Fake Harness",
    detect: { command: nodeName, versionArgs: ["-e", "console.log('fake 9.9.9')"] },
    acp: { command: nodeName, args: [fakeHarnessPath, "--script", scriptPath] },
    isolation: { args: ["--isolated", "{harnessHome}"] },
    signIn: { args: [fakeHarnessPath, "--script", scriptPath, "--login", "{harnessHome}"] },
    mcp: "stdio",
    checked: { status: "docs" },
    systemPrompt: { kind: "meta", path: ["fake", "systemPrompt", "append"] },
    permissions: { mcpTool: { toolName: "call_mcp_tool", serverField: "rawInput.ServerName", toolField: "rawInput.ToolName" } },
    capabilities: { loadSession: true, cancel: true, usage: true, endsTurnOnRejection: true },
    ...over
  };
}
