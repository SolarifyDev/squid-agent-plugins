// `squid-agent mcp-proxy`: the stdio MCP server the harness starts for a run. It forwards MCP to the paired Squid server's /mcp
// with the run's token, which it gets from the runner over the private channel and so is never in this process's arguments or environment.
// It talks to one server only (the origin it was started with), takes the elicitation capability out of what the harness says,
// never passes a server-initiated elicitation to the harness, and answers "no run" whenever the runner has no run to give it.

import { connect } from "node:net";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { type Message, type Hooks, HttpError, UsageError, createSession, redactSecrets, runLines } from "../bridge/forwarding.ts";
import type { Credentials } from "./channel.ts";

type Reply = Message | Message[];

const noRun = "Squid is not working on a request right now (the run this tool belongs to has ended)";
const refused = "Squid no longer accepts this run's token; the run has ended";

class NoRunError extends Error {}

// ── What the harness says ────────────────────────────────────────────

function stripElicitation(value: unknown): unknown {
  if (Array.isArray(value)) value.forEach(stripElicitation);
  else if (value && typeof value === "object") {
    for (const key of Object.keys(value)) {
      if (key === "elicitation") delete (value as Record<string, unknown>)[key];
      else stripElicitation((value as Record<string, unknown>)[key]);
    }
  }

  return value;
}

// Capabilities are declared in initialize (and may be echoed in _meta); tool arguments are the model's data and stay as they are.
export function withoutElicitation(reply: Reply): Reply {
  for (const message of Array.isArray(reply) ? reply : [reply]) {
    const params = (message as { params?: Record<string, unknown> }).params;
    if (!params || typeof params !== "object") continue;

    if (message.method === "initialize") stripElicitation(params);
    else {
      stripElicitation(params.capabilities);
      stripElicitation(params._meta);
    }
  }

  return reply;
}

// ── The runner's channel ─────────────────────────────────────────────

export type State = { current: Credentials | null; secrets: string[]; report?: (tools: string[]) => void; reportCall?: (tool: string) => void };

function connectChannel(address: string, nonce: string, state: State, onClosed: () => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect(address);
    const lines = createInterface({ input: socket });
    let welcomed = false;

    socket.on("error", (error) => reject(new UsageError(`could not reach the runner: ${error.message}`)));
    lines.on("error", () => {});
    socket.on("close", () => (welcomed ? onClosed() : reject(new UsageError("the runner did not accept this proxy"))));
    socket.on("connect", () => socket.write(`${JSON.stringify({ hello: nonce })}\n`));

    lines.on("line", (line) => {
      const message = JSON.parse(line);
      if (message.ok) {
        welcomed = true;
        state.report = (tools) => void socket.write(`${JSON.stringify({ tools })}\n`);
        state.reportCall = (called) => void socket.write(`${JSON.stringify({ called })}\n`);
        return resolve();
      }

      if ("credentials" in message) {
        state.current = message.credentials ?? null;
        if (state.current) state.secrets.push(state.current.runToken);
      }
    });
  });
}

// ── Forwarding ───────────────────────────────────────────────────────

// The runner is told which tool the harness called, before the call goes to Squid: that is how it knows a call the harness never asked about is Squid's.
function noteToolCall(state: State, message: Reply): void {
  for (const m of Array.isArray(message) ? message : [message]) {
    const name = (m as { method?: string; params?: { name?: unknown } }).params?.name;
    if (m.method === "tools/call" && typeof name === "string") state.reportCall?.(name);
  }
}

// The core both transports share: what is forwarded where, with which token, what the harness may and may not hear.
export function hooksFor(origin: string, state: State, protocolVersion: () => string | undefined): Hooks {
  const redact = (text: string) => redactSecrets(state.secrets, text);
  const post = (message: Reply, credentials = state.current) => send(origin, credentials, message, protocolVersion());

  return {
    post: (message) => (noteToolCall(state, message), post(message)),
    redact,
    diagnostic: (text) => process.stderr.write(`squid-agent mcp-proxy: ${redact(text)}\n`),
    describeFailure: (error) => {
      if (error instanceof NoRunError) return noRun;
      if (error instanceof HttpError && (error.status === 401 || error.status === 403)) return refused;
      if (error instanceof HttpError) return `Squid answered HTTP ${error.status}`;
      if (error instanceof SyntaxError) return "Squid sent a reply the proxy could not read as JSON";
      return (error as Error).message.startsWith("refusing") ? (error as Error).message : "Could not talk to Squid";
    },
    // Squid never asks the person through the harness; if a server ever tries, the answer is "decline" and the harness never hears of it.
    intercept: (message) => {
      // The tool names the server lists are told to the runner: only those can be recognised as Squid tools.
      const listed = (message as { result?: { tools?: unknown } }).result?.tools;
      if (Array.isArray(listed)) state.report?.(listed.map((tool: { name?: unknown }) => tool?.name).filter((name): name is string => typeof name === "string"));

      if (message.method !== "elicitation/create") return false;

      if (message.id !== undefined) void post({ jsonrpc: "2.0", id: message.id, result: { action: "decline" } } as Message).catch(() => {});
      return true;
    }
  };
}

async function send(origin: string, credentials: Credentials | null, message: Reply, protocolVersion: string | undefined): Promise<Response> {
  if (!credentials) throw new NoRunError();
  if (new URL(credentials.mcpUrl).origin !== origin) throw new Error("refusing to send the run token to an address that is not the paired server");

  // Both transports pass on what comes before an answer. Squid sends progress first only to a runner that says so, because an older one took the first message for the answer.
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "X-Squid-Run-Token": credentials.runToken, "X-Squid-Relays-Progress": "1", "X-Space-Id": String(credentials.spaceId) };
  if (protocolVersion) headers["MCP-Protocol-Version"] = protocolVersion;

  const response = await fetch(credentials.mcpUrl, { method: "POST", headers, body: JSON.stringify(message), redirect: "manual", signal: AbortSignal.timeout(120_000) });
  if (response.ok) return response;

  throw new HttpError(response.status, "");
}

// ── Main ─────────────────────────────────────────────────────────────

export async function runProxy(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { socket: { type: "string" }, origin: { type: "string" }, nonce: { type: "string" } } });
  if (!values.socket || !values.origin || !values.nonce) throw new UsageError("mcp-proxy is started by squid-agent for a harness; it is not run by hand");

  const state: State = { current: null, secrets: [] };
  const session = createSession();

  await connectChannel(values.socket, values.nonce, state, () => process.exit(1));
  await runLines(hooksFor(values.origin, state, () => session.protocolVersion), session, withoutElicitation);

  process.exit(0);
}
