// A scripted ACP agent for tests, speaking the same JSON-RPC over stdio as `agy acp`.
// Usage: node fake-harness.ts --script <script.json> [any other arguments, which are only logged]
// The script says what to do for each prompt; everything it receives is appended to the script's log so a test can assert on it.
// Recorded shapes (permission requests, tool calls, usage, session/load replay) follow the real Antigravity traffic in the design notes.

import { readFileSync, appendFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";

type Step = Record<string, any>;
type Turn = { when?: string; once?: boolean; steps: Step[] };
type Script = { log: string; store: string; loadSession?: boolean; hang?: string; needsLogin?: boolean; loginFails?: boolean; stray?: boolean; ignoreTerm?: boolean; stderrAtStart?: string; authError?: boolean; failNew?: { code: number; message: string }; turns: Turn[] };

const argv = process.argv.slice(2);
const script: Script = JSON.parse(readFileSync(argv[argv.indexOf("--script") + 1], "utf8"));
const loadSession = script.loadSession !== false;
const used = new Set<Turn>();
const sessions = new Map<string, { cwd: string; history: { role: string; text: string }[]; mcp: any[] }>();
let cancelWaiter: (() => void) | undefined;
let cancelled = false;
let mcp: { child: ChildProcess; next: () => Promise<any>; send: (m: any) => void } | undefined;
let nextClientRequest = 1000;
const pending = new Map<number, (m: any) => void>();

const log = (entry: Record<string, unknown>) => appendFileSync(script.log, `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
const send = (m: unknown) => process.stdout.write(`${JSON.stringify(m)}\n`);
const update = (sessionId: string, body: Record<string, unknown>) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: body } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function storePath(): string {
  mkdirSync(script.store, { recursive: true });
  return join(script.store, "sessions.json");
}

function saveStore(): void {
  writeFileSync(storePath(), JSON.stringify(Object.fromEntries(sessions)));
}

function loadStore(): Record<string, any> {
  return existsSync(storePath()) ? JSON.parse(readFileSync(storePath(), "utf8")) : {};
}

const homeArg = argv.includes("--isolated") ? argv[argv.indexOf("--isolated") + 1] : undefined;
const signedIn = () => !script.needsLogin || (homeArg !== undefined && existsSync(join(homeArg, "signed-in")));

// The harness's own sign-in command: records that it ran (with its environment) and marks the directory signed in.
if (argv.includes("--login")) {
  const home = argv[argv.indexOf("--login") + 1];
  log({ event: "login", home, argv, env: process.env });
  if (!script.loginFails) writeFileSync(join(home, "signed-in"), "1");
  process.exit(script.loginFails ? 1 : 0);
}

if (script.ignoreTerm) process.on("SIGTERM", () => {});
if (script.stray) log({ event: "stray-start", pid: spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }).pid });
if (script.stderrAtStart) process.stderr.write(`${script.stderrAtStart}\n`);
log({ event: "start", pid: process.pid, argv, env: process.env, cwd: process.cwd(), cwdEntries: readdirSync(process.cwd()) });

// ── Requests the harness makes of the client ─────────────────────────

function askClient(method: string, params: unknown): Promise<any> {
  const id = nextClientRequest++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

async function requestPermission(sessionId: string, toolCall: Record<string, unknown>): Promise<{ allowed: boolean; reply: any }> {
  const options = [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
  const reply = await askClient("session/request_permission", { sessionId, toolCall: { sessionUpdate: "tool_call", status: "pending", kind: "execute", ...toolCall }, options });
  const allowed = reply.result?.outcome?.optionId === "allow";

  log({ event: "permission", id: toolCall.toolCallId, name: toolCall.name, title: toolCall.title, allowed, outcome: reply.result?.outcome ?? reply.error });
  return { allowed, reply };
}

// ── The Squid MCP server (the runner's stdio proxy) ──────────────────

function startMcp(config: any): void {
  const env = { ...process.env, ...Object.fromEntries((config.env ?? []).map((e: any) => [e.name, e.value])) };
  const child = spawn(config.command, config.args, { env, stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  child.stderr.on("data", (chunk) => log({ event: "mcp-stderr", text: String(chunk).slice(0, 500) }));
  mcp = { child, send: (m) => child.stdin.write(`${JSON.stringify(m)}\n`), next: async () => JSON.parse((await lines.next()).value) };
  log({ event: "mcp-start", pid: child.pid, command: config.command, args: config.args, env: config.env });
}

async function mcpRequest(id: number, method: string, params: unknown): Promise<any> {
  mcp!.send({ jsonrpc: "2.0", id, method, params });

  for (;;) {
    const message = await mcp!.next();
    if (message.id === id) return message;
  }
}

async function callSquidTool(step: Step): Promise<any> {
  const init = await mcpRequest(1, "initialize", { protocolVersion: "2025-11-25", capabilities: { elicitation: { form: {} }, roots: {}, _meta: { nested: { elicitation: {} } } }, clientInfo: { name: "fake-harness", version: "1" } });
  mcp!.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const result = await mcpRequest(2, "tools/call", { name: step.tool, arguments: step.arguments ?? {} });

  log({ event: "mcp-result", tool: step.tool, init: init.result ?? init.error, result: result.result ?? result.error });
  return result;
}

async function mcpStep(sessionId: string, step: Step, config: any): Promise<boolean> {
  const id = step.id ?? `call_${Math.random().toString(36).slice(2)}`;
  const toolCall = { toolCallId: id, name: "call_mcp_tool", title: `MCP Tool ${step.tool}`, rawInput: { ServerName: config.name, ToolName: step.tool, Arguments: step.arguments ?? {} } };
  const { allowed } = await requestPermission(sessionId, toolCall);

  if (allowed) {
    if (!mcp) startMcp(config);
    await callSquidTool(step);
  }

  // Squid's "ask the person" arrives as a second request for the same call.
  if (step.repeatPermission) await requestPermission(sessionId, toolCall);

  return allowed;
}

// ── A turn ───────────────────────────────────────────────────────────

type TurnEnd = { stopReason: string; usage?: Record<string, number>; error?: { code: number; message: string } };

async function runStep(sessionId: string, step: Step, end: TurnEnd, session: { mcp: any[] }): Promise<boolean> {
  if (step.text !== undefined) {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: step.text } });
    sessions.get(sessionId)!.history.push({ role: "assistant", text: step.text });
  } else if (step.thought !== undefined) update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: step.thought } });
  else if (step.wait !== undefined) await sleep(step.wait);
  else if (step.tool) {
    const t = { toolCallId: step.tool.id ?? "t1", name: step.tool.name ?? "read_file", kind: step.tool.kind ?? "read", title: step.tool.title ?? "File x", rawInput: step.tool.rawInput ?? {} };
    update(sessionId, { sessionUpdate: "tool_call", status: "in_progress", ...t });
    update(sessionId, { sessionUpdate: "tool_call_update", status: step.tool.status ?? "completed", ...t, rawOutput: "result" });
  } else if (step.permission) {
    const { allowed } = await requestPermission(sessionId, step.permission);
    if (!allowed && step.onReject === "end") return false;
  } else if (step.mcp) {
    const allowed = await mcpStep(sessionId, step.mcp, sessions.get(sessionId)!.mcp[0]);
    if (!allowed && step.mcp.onReject === "end") return false;
  } else if (step.stderr !== undefined) process.stderr.write(`${step.stderr}\n`);
  else if (step.crash !== undefined) process.exit(step.crash);
  else if (step.waitForCancel) {
    if (!cancelled) await new Promise<void>((resolve) => (cancelWaiter = resolve));
    if (step.afterCancelWait) await sleep(step.afterCancelWait);
    end.stopReason = "cancelled";
    return false;
  } else if (step.stop) end.stopReason = step.stop;
  else if (step.usage) end.usage = step.usage;
  else if (step.error) end.error = step.error;

  return true;
}

function pickTurn(prompt: string): Turn {
  const turn = script.turns.find((t) => !(t.once && used.has(t)) && new RegExp(t.when ?? ".*", "s").test(prompt));
  if (!turn) return { steps: [{ text: "(no scripted turn)" }] };

  used.add(turn);
  return turn;
}

async function prompt(id: unknown, params: any): Promise<void> {
  const text = (params.prompt ?? []).map((p: any) => p.text ?? "").join("");
  const session = sessions.get(params.sessionId);
  if (!session) return send({ jsonrpc: "2.0", id, error: { code: -32602, message: "session not found" } });

  cancelled = false;
  cancelWaiter = undefined;
  session.history.push({ role: "user", text });
  saveStore();
  log({ event: "prompt", sessionId: params.sessionId, text });

  const end: TurnEnd = { stopReason: "end_turn" };
  for (const step of pickTurn(text).steps) if (!(await runStep(params.sessionId, step, end, session))) break;
  saveStore();

  if (end.error) return send({ jsonrpc: "2.0", id, error: end.error });
  send({ jsonrpc: "2.0", id, result: { stopReason: end.stopReason, usage: end.usage ?? { inputTokens: 11, outputTokens: 7, cachedReadTokens: 0, thoughtTokens: 0, totalTokens: 18 } } });
}

// ── Methods ──────────────────────────────────────────────────────────

const sessionResult = (sessionId: string) => ({ sessionId, models: { availableModels: [{ modelId: "fake-model-high", name: "Fake" }], currentModelId: "fake-model-high" }, modes: { currentModeId: "default", availableModes: [] } });

function newSession(id: unknown, params: any): void {
  if (script.authError || !signedIn()) return send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } });
  if (script.failNew) return send({ jsonrpc: "2.0", id, error: script.failNew });

  const sessionId = `sess-${Math.random().toString(16).slice(2, 10)}`;
  sessions.set(sessionId, { cwd: params.cwd, history: [], mcp: params.mcpServers ?? [] });
  saveStore();
  log({ event: "session/new", params, sessionId });
  send({ jsonrpc: "2.0", id, result: sessionResult(sessionId) });
}

function load(id: unknown, params: any): void {
  const known = loadStore()[params.sessionId];
  log({ event: "session/load", params, known: Boolean(known) });
  if (!known) return send({ jsonrpc: "2.0", id, error: { code: -32602, message: "session not found" } });

  sessions.set(params.sessionId, { cwd: params.cwd, history: known.history, mcp: params.mcpServers ?? [] });
  for (const item of known.history)
    update(params.sessionId, { sessionUpdate: item.role === "user" ? "user_message_chunk" : "agent_message_chunk", content: { type: "text", text: item.text } });

  send({ jsonrpc: "2.0", id, result: sessionResult(params.sessionId) });
}

function handle(message: any): void {
  if (script.hang && message.method === script.hang) return;
  if (message.id !== undefined && !message.method) return void pending.get(message.id)?.(message);

  if (message.method === "initialize") {
    log({ event: "initialize", params: message.params });
    return send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession, mcpCapabilities: { http: true } }, agentInfo: { name: "Fake ACP", version: "9.9.9" }, authMethods: [] } });
  }

  if (message.method === "session/new") return newSession(message.id, message.params);
  if (message.method === "session/load") return load(message.id, message.params);
  if (message.method === "session/prompt") return void prompt(message.id, message.params);

  if (message.method === "session/cancel") {
    cancelled = true;
    log({ event: "cancel" });
    return cancelWaiter?.();
  }

  if (message.id !== undefined) send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "not supported" } });
}

createInterface({ input: process.stdin }).on("line", (line) => line.trim() && handle(JSON.parse(line)));
process.stdin.on("end", () => process.exit(0));
