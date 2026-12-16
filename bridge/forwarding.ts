// The part of a stdio-to-Streamable-HTTP MCP bridge that does not depend on how the request is authenticated:
// reading JSON-RPC lines, forwarding each one, parsing JSON or SSE replies, and answering every request exactly once.
// Shared by bridge/squid-mcp.ts (API key) and the runner's mcp-proxy (run token).

import { statSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";

export type JsonRpcId = string | number | null;
export type Message = { jsonrpc?: string; id?: JsonRpcId; method?: string; result?: { protocolVersion?: string } };
export type Reply = Message | Message[];

// The protocol version the initialize result agreed on, sent as MCP-Protocol-Version on every later request,
// and the initialize still in flight, which every later message waits for so it goes out with that version.
export type Session = { protocolVersion?: string; initializing?: Promise<void> };

// What differs between bridges: how a message is posted, how a failure reads, what is secret.
export type Hooks = {
  post: (message: Reply) => Promise<Response>;
  describeFailure: (error: unknown) => string;
  redact: (text: string) => string;
  diagnostic: (text: string) => void;
  // A message the server sent that must not reach the harness (returns true when it handled it).
  intercept?: (message: Message) => boolean;
  // Where a reply goes: stdout by default (a stdio bridge); an HTTP response for a bridge that serves HTTP.
  write?: (reply: Reply) => void;
};

export const serverError = -32000;
export const parseError = -32700;

export class UsageError extends Error {}

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, body: string) {
    super(`HTTP ${status}${body ? `: ${body}` : ""}`);
    this.status = status;
  }
}

export function createSession(): Session {
  return {};
}

// ── Output ───────────────────────────────────────────────────────────

// Replaces every secret in the text. Values never written to stdout or stderr: every secret this process has seen.
export function redactSecrets(secrets: string[], text: string): string {
  return secrets.filter(Boolean).reduce((result, secret) => result.split(secret).join("[redacted]"), text);
}

// One write per message keeps each line whole while concurrent requests answer in any order.
export function writeMessage(message: Reply): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

export function errorReply(id: JsonRpcId, code: number, message: string, redact: (text: string) => string): Message {
  return { jsonrpc: "2.0", id, error: { code, message: redact(message) } } as Message;
}

// ── Private files ────────────────────────────────────────────────────

// Like ssh with a private key: a credentials file other users can read is refused, not used.
export function ensurePrivate(path: string): void {
  if (process.platform === "win32") return;

  if ((statSync(path).mode & 0o077) !== 0)
    throw new UsageError(`${path} is readable by other users; run \`chmod 600 ${path}\``);
}

export function writePrivateFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, content, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(path, 0o600);
}

// ── Streamable HTTP replies ──────────────────────────────────────────

function sseData(line: string): string | undefined {
  if (!line.startsWith("data:")) return undefined;
  return line.slice(5).replace(/^ /, "");
}

// Each SSE event's data lines join into one JSON-RPC message; event, id and retry fields carry nothing the client needs.
export async function readEvents(body: ReadableStream<Uint8Array>, emit: (reply: Reply) => void): Promise<void> {
  let buffer = "";
  let data: string[] = [];

  const dispatch = () => {
    if (data.length > 0) emit(JSON.parse(data.join("\n")) as Reply);
    data = [];
  };

  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    const lines = (buffer + chunk).split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines.map((l) => l.replace(/\r$/, ""))) {
      const value = sseData(line);

      if (line === "") dispatch();
      else if (value !== undefined) data.push(value);
    }
  }

  dispatch();
}

async function relay(response: Response, emit: (reply: Reply) => void): Promise<void> {
  const type = response.headers.get("content-type") ?? "";

  if (response.status === 202 || !response.body) return void (await response.body?.cancel());
  if (type.includes("text/event-stream")) return readEvents(response.body, emit);

  const text = await response.text();
  if (text.trim()) emit(JSON.parse(text) as Reply);
}

// ── Bridge ───────────────────────────────────────────────────────────

export function messagesOf(reply: Reply): Message[] {
  return Array.isArray(reply) ? reply : [reply];
}

// Requests (a method and an id) need an answer; notifications and responses do not.
function requestIds(message: Reply): JsonRpcId[] {
  return messagesOf(message).filter((m) => m.method !== undefined && m.id !== undefined).map((m) => m.id as JsonRpcId);
}

function rememberProtocolVersion(session: Session, sent: Reply, reply: Reply): void {
  const initialize = messagesOf(sent).find((m) => m.method === "initialize");
  const result = messagesOf(reply).find((m) => initialize && m.id === initialize.id)?.result;

  if (result?.protocolVersion) session.protocolVersion = result.protocolVersion;
}

// Every request gets exactly one answer: Squid's, or an error saying why there is none.
export async function forward(hooks: Hooks, session: Session, message: Reply): Promise<void> {
  const pending = new Set(requestIds(message));
  let failure = "Squid ended the response without answering";

  const emit = (reply: Reply) => {
    rememberProtocolVersion(session, message, reply);
    const kept = messagesOf(reply).filter((m) => !hooks.intercept?.(m));

    kept.forEach((m) => pending.delete(m.id as JsonRpcId));
    if (kept.length > 0) (hooks.write ?? writeMessage)(Array.isArray(reply) ? kept : kept[0]);
  };

  try {
    await session.initializing;
    await relay(await hooks.post(message), emit);
  } catch (error) {
    failure = hooks.describeFailure(error);
    hooks.diagnostic(`${failure} (${(error as Error).message})`);
  }

  for (const id of pending) (hooks.write ?? writeMessage)(errorReply(id, serverError, failure, hooks.redact));
}

export function isInitialize(message: Reply): boolean {
  return messagesOf(message).some((m) => m.method === "initialize");
}

function parseLine(hooks: Hooks, line: string): Reply | undefined {
  try {
    return JSON.parse(line) as Reply;
  } catch {
    writeMessage(errorReply(null, parseError, "The bridge received a line that is not JSON", hooks.redact));
    return undefined;
  }
}

// Messages are forwarded as they arrive, so a slow call (squid_wait_task waits up to 25 s) never holds up the others.
// Node stays alive until every forward settles, so closing stdin still delivers the answers in flight.
// `prepare` may change a message before it goes out (the runner's proxy removes the elicitation capability there).
export async function runLines(hooks: Hooks, session: Session, prepare: (message: Reply) => Reply = (m) => m): Promise<void> {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const message = line.trim() ? parseLine(hooks, line) : undefined;
    if (!message) continue;

    const task = forward(hooks, session, prepare(message));
    if (isInitialize(message)) session.initializing = task;
  }
}
