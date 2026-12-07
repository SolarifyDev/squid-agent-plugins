// A local stdio MCP server that forwards every message to a Squid server's Streamable HTTP endpoint and adds the API key itself,
// for harnesses that cannot put an environment variable into an MCP header (they send "${SQUID_API_KEY}" literally and Squid answers 401).
// The key comes from SQUID_API_KEY or from a credentials file written by `login`; it never appears in the harness's config.
// Usage: node bridge/squid-mcp.ts --help

import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { createInterface } from "node:readline";
import { createInterface as createPromptInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

type Profile = { url: string; apiKey: string; spaceId?: number };
type Credentials = Record<string, Profile>;
type Options = { command: string; profile?: string; url?: string; space?: string };
type Connection = { endpoint: string; apiKey: string; spaceId?: number };
type JsonRpcId = string | number | null;
type Message = { jsonrpc?: string; id?: JsonRpcId; method?: string; result?: { protocolVersion?: string } };
type Reply = Message | Message[];

const defaultProfile = "default";
const latestProtocolVersion = "2025-11-25";
const serverError = -32000;
const parseError = -32700;
const unauthorized = "Squid rejected the API key — run `squid-mcp login` or check SQUID_API_KEY";
const forbidden = "Squid refused the request (HTTP 403): the key lacks the permission, or the request's origin is not allowed";
const bridgeVersion = (JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")) as { version: string }).version;

const usage = `Usage:
  node squid-mcp.ts [--profile <name>] [--url <url>] [--space <id>]   run the bridge on stdin/stdout
  node squid-mcp.ts login [--profile <name>] [--url <url>] [--space <id>]
  node squid-mcp.ts logout [--profile <name>]

Run: with SQUID_API_KEY set and no --profile, the bridge forwards to SQUID_URL (or --url) with that key.
Otherwise it reads the profile (default "${defaultProfile}") from ${credentialsPath()}.
login asks for the key without echoing it, checks it against Squid and saves the profile; logout removes it.
`;

// Values never written to stdout or stderr: every API key this process has seen.
const secrets: string[] = [];

// The protocol version the initialize result agreed on, sent as MCP-Protocol-Version on every later request,
// and the initialize still in flight, which every later message waits for so it goes out with that version.
const session: { protocolVersion?: string; initializing?: Promise<void> } = {};

class UsageError extends Error {}

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, body: string) {
    super(`HTTP ${status}${body ? `: ${body}` : ""}`);
    this.status = status;
  }
}

// ── Output ───────────────────────────────────────────────────────────

function redact(text: string): string {
  return secrets.filter(Boolean).reduce((result, secret) => result.split(secret).join("[redacted]"), text);
}

function logDiagnostic(text: string): void {
  process.stderr.write(`squid-mcp: ${redact(text)}\n`);
}

// One write per message keeps each line whole while concurrent requests answer in any order.
function writeMessage(message: Reply): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function errorReply(id: JsonRpcId, code: number, message: string): Message {
  return { jsonrpc: "2.0", id, error: { code, message: redact(message) } } as Message;
}

// ── Credentials ──────────────────────────────────────────────────────

function credentialsPath(): string {
  if (process.platform === "win32") return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "squid", "credentials.json");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "squid", "credentials.json");
}

// Like ssh with a private key: a credentials file other users can read is refused, not used.
function ensurePrivate(path: string): void {
  if (process.platform === "win32") return;

  if ((statSync(path).mode & 0o077) !== 0)
    throw new UsageError(`${path} is readable by other users; run \`chmod 600 ${path}\``);
}

function readCredentials(): Credentials {
  const path = credentialsPath();
  if (!existsSync(path)) return {};

  ensurePrivate(path);
  return JSON.parse(readFileSync(path, "utf8")) as Credentials;
}

function writeCredentials(credentials: Credentials): void {
  const path = credentialsPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(path, 0o600);
}

// ── Configuration ────────────────────────────────────────────────────

function parseArgv(argv: string[]): ReturnType<typeof parseArgsStrict> {
  try {
    return parseArgsStrict(argv);
  } catch (error) {
    throw new UsageError(`${(error as Error).message}\n\n${usage}`);
  }
}

function parseArgsStrict(argv: string[]) {
  return parseArgs({ args: argv, allowPositionals: true, options: { profile: { type: "string" }, url: { type: "string" }, space: { type: "string" }, help: { type: "boolean" } } });
}

function parseOptions(argv: string[]): Options {
  const { values, positionals } = parseArgv(argv);
  const command = values.help ? "help" : (positionals[0] ?? "run");

  if (!(command in commands)) throw new UsageError(`unknown command "${command}"\n\n${usage}`);

  return { command, profile: values.profile, url: values.url, space: values.space };
}

// Accepts the base URL with or without a trailing slash or /mcp.
function baseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").replace(/\/mcp$/, "");
}

function parseSpace(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;

  const space = Number(value);
  if (!Number.isInteger(space) || space <= 0) throw new UsageError(`--space must be a positive whole number, got "${value}"`);
  return space;
}

function fromEnvironment(options: Options, apiKey: string): Connection {
  const url = options.url ?? process.env.SQUID_URL;
  if (!url) throw new UsageError("SQUID_API_KEY is set but SQUID_URL is not; set it or pass --url");

  return { endpoint: `${baseUrl(url)}/mcp`, apiKey, spaceId: parseSpace(options.space) };
}

function fromProfile(options: Options): Connection {
  const name = options.profile ?? defaultProfile;
  const profile = readCredentials()[name];
  if (!profile) throw new UsageError(`no profile "${name}" in ${credentialsPath()}; run \`node squid-mcp.ts login --profile ${name}\``);

  return { endpoint: `${baseUrl(options.url ?? profile.url)}/mcp`, apiKey: profile.apiKey, spaceId: parseSpace(options.space) ?? profile.spaceId };
}

// An explicit --profile always wins, so a shell's SQUID_API_KEY is never sent to another profile's server.
function resolveConnection(options: Options): Connection {
  const envKey = process.env.SQUID_API_KEY;
  const connection = envKey && !options.profile ? fromEnvironment(options, envKey) : fromProfile(options);

  secrets.push(connection.apiKey);
  return connection;
}

// ── HTTP ─────────────────────────────────────────────────────────────

function requestHeaders(connection: Connection): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "X-API-KEY": connection.apiKey };

  if (connection.spaceId !== undefined) headers["X-Space-Id"] = String(connection.spaceId);
  if (session.protocolVersion) headers["MCP-Protocol-Version"] = session.protocolVersion;

  return headers;
}

async function post(connection: Connection, message: unknown): Promise<Response> {
  const response = await fetch(connection.endpoint, { method: "POST", headers: requestHeaders(connection), body: JSON.stringify(message) });
  if (response.ok) return response;

  throw new HttpError(response.status, (await response.text()).slice(0, 500));
}

function describeFailure(error: unknown, endpoint: string): string {
  if (error instanceof HttpError && error.status === 401) return unauthorized;
  if (error instanceof HttpError && error.status === 403) return forbidden;
  if (error instanceof HttpError) return `Squid answered HTTP ${error.status} at ${endpoint}`;
  if (error instanceof SyntaxError) return "Squid sent a reply the bridge could not read as JSON";

  const cause = (error as { cause?: { message?: string } }).cause?.message ?? (error as Error).message;
  return `Could not talk to Squid at ${endpoint}: ${cause}`;
}

// ── Streamable HTTP replies ──────────────────────────────────────────

function sseData(line: string): string | undefined {
  if (!line.startsWith("data:")) return undefined;
  return line.slice(5).replace(/^ /, "");
}

// Each SSE event's data lines join into one JSON-RPC message; event, id and retry fields carry nothing the client needs.
async function readEvents(body: ReadableStream<Uint8Array>, emit: (reply: Reply) => void): Promise<void> {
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

function messagesOf(reply: Reply): Message[] {
  return Array.isArray(reply) ? reply : [reply];
}

// Requests (a method and an id) need an answer; notifications and responses do not.
function requestIds(message: Reply): JsonRpcId[] {
  return messagesOf(message).filter((m) => m.method !== undefined && m.id !== undefined).map((m) => m.id as JsonRpcId);
}

function rememberProtocolVersion(sent: Reply, reply: Reply): void {
  const initialize = messagesOf(sent).find((m) => m.method === "initialize");
  const result = messagesOf(reply).find((m) => initialize && m.id === initialize.id)?.result;

  if (result?.protocolVersion) session.protocolVersion = result.protocolVersion;
}

// Every request gets exactly one answer: Squid's, or an error saying why there is none.
async function forward(connection: Connection, message: Reply): Promise<void> {
  const pending = new Set(requestIds(message));
  let failure = "Squid ended the response without answering";

  const emit = (reply: Reply) => {
    rememberProtocolVersion(message, reply);
    messagesOf(reply).forEach((m) => pending.delete(m.id as JsonRpcId));
    writeMessage(reply);
  };

  try {
    await session.initializing;
    await relay(await post(connection, message), emit);
  } catch (error) {
    failure = describeFailure(error, connection.endpoint);
    logDiagnostic(`${failure} (${(error as Error).message})`);
  }

  for (const id of pending) writeMessage(errorReply(id, serverError, failure));
}

function isInitialize(message: Reply): boolean {
  return messagesOf(message).some((m) => m.method === "initialize");
}

function parseLine(line: string): Reply | undefined {
  try {
    return JSON.parse(line) as Reply;
  } catch {
    writeMessage(errorReply(null, parseError, "The bridge received a line that is not JSON"));
    return undefined;
  }
}

// Messages are forwarded as they arrive, so a slow call (squid_wait_task waits up to 25 s) never holds up the others.
// Node stays alive until every forward settles, so closing stdin still delivers the answers in flight.
async function runBridge(connection: Connection): Promise<void> {
  logDiagnostic(`forwarding to ${connection.endpoint}`);

  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const message = line.trim() ? parseLine(line) : undefined;
    if (!message) continue;

    const task = forward(connection, message);
    if (isInitialize(message)) session.initializing = task;
  }
}

// ── Login ────────────────────────────────────────────────────────────

let pipedLines: AsyncIterator<string> | undefined;

// Without a terminal (a script piping the key in), each answer is the next line of stdin.
async function nextPipedLine(): Promise<string> {
  pipedLines ??= createInterface({ input: process.stdin, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const next = await pipedLines.next();
  return next.done ? "" : next.value.trim();
}

async function askVisible(question: string): Promise<string> {
  const prompt = createPromptInterface({ input: process.stdin, output: process.stderr });
  const answer = await prompt.question(question);
  prompt.close();
  return answer.trim();
}

// Raw mode: keystrokes reach us one by one and the terminal echoes nothing.
function askHidden(question: string): Promise<string> {
  process.stderr.write(question);
  process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  process.stdin.resume();

  return new Promise((resolve, reject) => {
    let answer = "";

    const finish = (settle: () => void) => {
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stderr.write("\n");
      settle();
    };

    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") return finish(() => resolve(answer.trim()));
        if (char === "\u0003") return finish(() => reject(new UsageError("cancelled")));
        answer = char === "\u007f" || char === "\b" ? answer.slice(0, -1) : answer + char;
      }
    };

    process.stdin.on("data", onData);
  });
}

function ask(question: string, hidden: boolean): Promise<string> {
  if (!process.stdin.isTTY) return nextPipedLine();
  return hidden ? askHidden(question) : askVisible(question);
}

function initializeRequest(): Message {
  return { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: latestProtocolVersion, capabilities: {}, clientInfo: { name: "squid-mcp-bridge", version: bridgeVersion } } } as Message;
}

async function verifyKey(connection: Connection): Promise<void> {
  try {
    const response = await post(connection, initializeRequest());
    await response.body?.cancel();
  } catch (error) {
    throw new UsageError(describeFailure(error, connection.endpoint));
  }
}

async function login(options: Options): Promise<void> {
  const name = options.profile ?? defaultProfile;
  const credentials = readCredentials();
  const url = baseUrl(options.url ?? credentials[name]?.url ?? process.env.SQUID_URL ?? (await ask("Squid URL: ", false)));
  if (!url) throw new UsageError("no Squid URL given");

  const apiKey = await ask(`API key for ${url} (input hidden): `, true);
  secrets.push(apiKey);
  if (!apiKey) throw new UsageError("no API key given");

  const spaceId = parseSpace(options.space) ?? credentials[name]?.spaceId;
  await verifyKey({ endpoint: `${url}/mcp`, apiKey });

  writeCredentials({ ...credentials, [name]: { url, apiKey, ...(spaceId === undefined ? {} : { spaceId }) } });
  logDiagnostic(`saved profile "${name}" for ${url} in ${credentialsPath()}`);
}

function logout(options: Options): void {
  const name = options.profile ?? defaultProfile;
  const { [name]: removed, ...rest } = readCredentials();
  if (!removed) return logDiagnostic(`no profile "${name}" in ${credentialsPath()}`);

  writeCredentials(rest);
  logDiagnostic(`removed profile "${name}"`);
}

// ── Main ─────────────────────────────────────────────────────────────

const commands: Record<string, (options: Options) => void | Promise<void>> = {
  run: (options) => runBridge(resolveConnection(options)),
  login,
  logout,
  help: () => void process.stdout.write(usage)
};

async function main(): Promise<void> {
  process.stdout.on("error", () => process.exit(0));

  const options = parseOptions(process.argv.slice(2));
  await commands[options.command](options);
}

main().catch((error: Error) => {
  logDiagnostic(error instanceof UsageError ? error.message : (error.stack ?? error.message));
  process.exitCode = 1;
});
