// A fake Squid server for tests: the runner endpoints and the run-token /mcp endpoint exactly as PROTOCOL.md describes them.
// It records what the runner sends and lets a test queue runs, change a run's state, inject failures and cut the connection.

import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { randomUUID } from "node:crypto";

export type Run = {
  id: string; attempt: number; conversationId: string; harness: string; space: { id: number; name: string }; runToken: string; mcpUrl: string; leaseSeconds: number;
  systemPrompt: string; input: { kind: "message" | "approval"; text: string }; history: { role: string; text: string }[];
};
export type RunRecord = { run: Run; status: "Running" | "Cancelling" | "Lost"; heartbeatTimes: number[]; lastSeq: number; chunks: { seq: number; text: string; at: number }[]; textCalls: { seq: number; text: string }[]; heartbeats: number; finishes: any[]; finishStatus: string; claimed: boolean; awaitingApproval?: boolean };
export type Failure = { match: RegExp; status: number; times: number; headers?: Record<string, string>; kind?: string };
export type McpCall = { headers: IncomingMessage["headers"]; body: any; at: number };

export const pairingCode = "ABCD-1234";

type Json = Record<string, any>;

export class FakeSquid {
  readonly requests: { method: string; path: string; url: string; headers: IncomingMessage["headers"]; body: any }[] = [];
  readonly announced: any[] = [];
  readonly runs = new Map<string, RunRecord>();
  readonly mcp: McpCall[] = [];
  readonly pairings: any[] = [];
  readonly queue: Run[] = [];
  failures: Failure[] = [];
  pollWaitMs = 120;
  heartbeatDelayMs = 0;
  owner = "Mars";
  protocol = 1;
  minProtocol = 1;
  revoked = false;
  codeUsed = false;
  runnerToken = `sqr_${randomUUID().replaceAll("-", "")}`;
  runnerId = randomUUID();
  mcpHandler: (call: McpCall, record: RunRecord | undefined) => Json | undefined = () => undefined;
  // Server-initiated messages sent in front of the answer, as an SSE stream, for a request.
  mcpBefore: (body: any) => Json[] = () => [];
  private server!: Server;
  private sockets = new Set<Socket>();
  url = "";

  static async start(port = 0): Promise<FakeSquid> {
    const fake = new FakeSquid();
    fake.server = createServer((req, res) => void fake.handle(req, res));
    fake.server.on("connection", (socket) => {
      fake.sockets.add(socket);
      socket.on("close", () => fake.sockets.delete(socket));
    });
    await new Promise<void>((resolve) => fake.server.listen(port, "127.0.0.1", resolve));
    fake.url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;
    return fake;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  // Stops listening and drops every connection, as a restarting server does; `restart` listens on the same port again.
  async cutOff(): Promise<number> {
    const port = (this.server.address() as AddressInfo).port;
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    return port;
  }

  async restart(port: number): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
    await new Promise<void>((resolve) => this.server.listen(port, "127.0.0.1", resolve));
  }

  // ── Test controls ──────────────────────────────────────────────────

  makeRun(over: Partial<Run> = {}): Run {
    return {
      id: randomUUID(), attempt: 1, conversationId: randomUUID(), harness: "fake", space: { id: 1, name: "Default" }, runToken: `sqt_${randomUUID().replaceAll("-", "")}`,
      mcpUrl: `${this.url}/mcp`, leaseSeconds: 30, systemPrompt: "You are the Squid assistant.", input: { kind: "message", text: "hello" }, history: [], ...over
    };
  }

  enqueue(over: Partial<Run> = {}): Run {
    const run = this.makeRun(over);
    this.queue.push(run);
    const existing = this.runs.get(run.id);
    this.runs.set(run.id, { run, status: "Running", heartbeatTimes: [], lastSeq: 0, chunks: [], textCalls: [], heartbeats: 0, finishes: existing?.finishes ?? [], finishStatus: "Completed", claimed: false });
    return run;
  }

  record(runId: string): RunRecord {
    const record = this.runs.get(runId);
    if (!record) throw new Error(`no run ${runId}`);
    return record;
  }

  text(runId: string): string {
    return this.record(runId).chunks.map((c) => c.text).join("");
  }

  async until(condition: () => boolean, what: string, ms = 8000): Promise<void> {
    const end = Date.now() + ms;
    while (!condition()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  fail(match: RegExp, status: number, times = 1, extra: Partial<Failure> = {}): void {
    this.failures.push({ match, status, times, ...extra });
  }

  // ── HTTP ───────────────────────────────────────────────────────────

  private async body(req: IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString("utf8");
    return text ? JSON.parse(text) : undefined;
  }

  private send(res: ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}): void {
    res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify({ data, msg: "Success", code: status, missingPermission: null, suggestedRoles: null, errorKind: null, fieldErrors: null }));
  }

  private error(res: ServerResponse, status: number, errorKind: string, headers: Record<string, string> = {}): void {
    const messages: Record<string, string> = { RunnerPairingInvalid: "The pairing code is wrong, was already used, or has expired. Make a new one in Squid.", RunnerRevoked: "This computer was removed in Squid. It can no longer work; pair it again to use it.", RunnerTokenInvalid: "The runner token is not valid." };
    res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify({ msg: messages[errorKind] ?? errorKind, code: status, missingPermission: null, suggestedRoles: null, errorKind, fieldErrors: null }));
  }

  private injected(path: string): Failure | undefined {
    const failure = this.failures.find((f) => f.times > 0 && f.match.test(path));
    if (failure) failure.times--;
    return failure;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? "/", this.url).pathname;
    const body = await this.body(req).catch(() => undefined);
    this.requests.push({ method: req.method ?? "", path, url: req.url ?? "", headers: req.headers, body });

    const failure = this.injected(path);
    if (failure) return this.error(res, failure.status, failure.kind ?? "Injected", failure.headers);

    if (path === "/mcp") return this.handleMcp(req, res, body);
    if (path === "/api/v2/assistant-runners" && req.method === "POST") return this.pair(res, body);

    const match = /^\/api\/v2\/assistant-runners\/me(?:\/(work)|\/runs\/([^/]+)\/(text|heartbeat|finish))?$/.exec(path);
    if (!match) return this.error(res, 404, "NotFound");
    if (req.headers["x-squid-runner-token"] !== this.runnerToken) return this.error(res, 401, "RunnerTokenInvalid");
    if (this.revoked) return this.error(res, 401, "RunnerRevoked");

    if (match[1] === "work") return void this.work(req, res);
    if (match[2]) return this.runCall(res, match[2], match[3], body);

    this.announced.push(body);
    this.send(res, 200, { id: this.runnerId, owner: this.owner, protocol: this.protocol, minProtocol: this.minProtocol });
  }

  private pair(res: ServerResponse, body: any): void {
    this.pairings.push(body);
    if (body?.code !== pairingCode || this.codeUsed) return this.error(res, 401, "RunnerPairingInvalid");

    this.codeUsed = true;
    this.send(res, 200, { id: this.runnerId, token: this.runnerToken });
  }

  private async work(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const end = Date.now() + this.pollWaitMs;
    let closed = false;
    res.on("close", () => (closed = true));

    while (this.queue.length === 0 && Date.now() < end && !closed) await new Promise((r) => setTimeout(r, 15));
    if (closed) return;

    const run = this.queue.shift();
    if (run) this.record(run.id).claimed = true;
    this.send(res, 200, { run: run ?? null });
  }

  private runCall(res: ServerResponse, runId: string, kind: string, body: any): void {
    const record = this.runs.get(runId);
    if (!record) return this.error(res, 404, "RunNotFound");
    if (body?.attempt !== record.run.attempt) return this.send(res, 200, { status: "Lost" });

    if (kind === "heartbeat") {
      record.heartbeats++;
      record.heartbeatTimes.push(Date.now());
      if (this.heartbeatDelayMs > 0) return void setTimeout(() => this.send(res, 200, this.state(record)), this.heartbeatDelayMs);
    }
    if (kind === "text") return this.text_(res, record, body);
    if (kind === "finish") return this.finish(res, record, body);

    this.send(res, 200, this.state(record));
  }

  private state(record: RunRecord): Json {
    return record.awaitingApproval === undefined ? { status: record.status } : { status: record.status, awaitingApproval: record.awaitingApproval };
  }

  private text_(res: ServerResponse, record: RunRecord, body: any): void {
    record.textCalls.push({ seq: body.seq, text: body.text });

    if (body.seq === record.lastSeq + 1) {
      record.lastSeq = body.seq;
      record.chunks.push({ seq: body.seq, text: body.text, at: Date.now() });
    }

    this.send(res, 200, this.state(record));
  }

  private finish(res: ServerResponse, record: RunRecord, body: any): void {
    record.finishes.push(body);
    this.send(res, 200, { status: record.status === "Lost" ? "Lost" : record.finishStatus });
  }

  private handleMcp(req: IncomingMessage, res: ServerResponse, body: any): void {
    const token = req.headers["x-squid-run-token"];
    const record = [...this.runs.values()].find((r) => r.run.runToken === token);
    this.mcp.push({ headers: req.headers, body, at: Date.now() });

    if (!record || record.status === "Lost") return this.error(res, 401, "Unauthorized");
    if (body.id === undefined || body.method === undefined) return void res.writeHead(202).end();

    const custom = this.mcpHandler({ headers: req.headers, body, at: Date.now() }, record);
    const answer = { jsonrpc: "2.0", id: body.id, result: custom ?? this.defaultMcp(body) };
    const before = this.mcpBefore(body);
    if (before.length === 0) return void res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(answer));

    res.writeHead(200, { "Content-Type": "text/event-stream" }).end([...before, answer].map((m) => `event: message\ndata: ${JSON.stringify(m)}\n\n`).join(""));
  }

  private defaultMcp(body: any): Json {
    if (body.method === "initialize") return { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fake-squid", version: "1" } };
    if (body.method === "tools/list") return { tools: [{ name: "squid_get_context", description: "ctx", inputSchema: { type: "object" } }] };

    const waits = body.params?.name === "squid_apply_plan";
    return { content: [{ type: "text", text: waits ? "AwaitPersonsApproval: waiting for the person" : `done ${body.params?.name}` }] };
  }
}
