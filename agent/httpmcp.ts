// A second way for a harness to reach Squid's tools: a loopback HTTP MCP server, for tools that do not start a stdio proxy (GitHub Copilot's ACP mode
// rejects every MCP server that is not http or sse). It does exactly what the stdio proxy does, with the same core: the run token stays in the runner
// and never reaches the harness, the elicitation capability is removed, the server is fixed (the paired one), and it works only while the session has a run.
//
// What it adds is a door that has to be kept shut:
// - it listens on 127.0.0.1 only, on a random port, one server for the whole runner;
// - every session has its own 256-bit secret, sent in a header (ACP http servers carry headers), never in the URL, compared in constant time;
// - only POST /mcp is answered, everything else (a wrong path, a wrong method, a missing or wrong secret) is 404;
// - a request with an Origin header (a web page) or a Host other than 127.0.0.1:<port> (DNS rebinding) is refused;
// - a body is limited in size, and a secret stops working when its session closes.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AddressInfo } from "node:net";
import { createSession, forward, isInitialize, messagesOf, type Reply, type Session } from "../bridge/forwarding.ts";
import { hooksFor, withoutElicitation, type State } from "./proxy.ts";
import type { Link } from "./channel.ts";

export const sessionHeader = "x-squid-session";
const maxBody = 4 * 1024 * 1024;

type Registered = { digest: Buffer; origin: string; link: Link; state: State; session: Session };
export type Registration = { url: string; headers: { name: string; value: string }[]; close: () => void };

const digestOf = (value: string) => createHash("sha256").update(value).digest();

function notFound(res: ServerResponse): void {
  res.writeHead(404, { "Content-Type": "application/json" }).end("{}");
}

// What Squid sends before the answer (progress on a slow call) goes on at once, as an event of a stream, to a client that takes one, and is left out
// for one that does not: it must never stand in the answer's place. An answer that comes alone stays plain JSON.
function relayTo(res: ServerResponse, streams: boolean, batch: boolean): { write: (reply: Reply) => void; end: () => void } {
  const answers: Reply[] = [];
  const send = (reply: Reply) => void res.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);

  const write = (reply: Reply) => {
    if (res.headersSent) return send(reply);
    if (messagesOf(reply).every((m) => m.method === undefined)) return void answers.push(reply);
    if (!streams) return;

    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    [...answers, reply].forEach(send);
  };

  const end = () => {
    if (res.headersSent) return void res.end();
    if (answers.length === 0) return void res.writeHead(202).end();
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(batch ? answers.flat() : answers[0]));
  };

  return { write, end };
}

async function readBody(req: IncomingMessage): Promise<string | undefined> {
  let size = 0;
  const chunks: Buffer[] = [];

  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBody) return undefined;
    chunks.push(chunk as Buffer);
  }

  return Buffer.concat(chunks).toString("utf8");
}

export class LocalMcpServer {
  readonly port: number;
  readonly address = "127.0.0.1";
  private readonly server: Server;
  private readonly sessions = new Set<Registered>();

  private constructor(server: Server, port: number) {
    this.server = server;
    this.port = port;
  }

  static async start(): Promise<LocalMcpServer> {
    let self: LocalMcpServer | undefined;
    const server = createServer((req, res) => void self?.handle(req, res).catch(() => (res.headersSent ? res.end() : res.writeHead(500).end())));
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    self = new LocalMcpServer(server, (server.address() as AddressInfo).port);
    return self;
  }

  // `origin` is the paired server's origin: the only place the run token is ever sent.
  register(link: Link, origin: string): Registration {
    const secret = randomBytes(32).toString("hex");
    const state: State = { get current() { return link.credentials; }, secrets: [], report: (tools) => tools.forEach((tool) => link.tools.add(tool)), reportCall: (tool) => link.noteCall(tool) } as State;
    const entry: Registered = { digest: digestOf(secret), origin, link, state, session: createSession() };
    this.sessions.add(entry);

    return { url: `http://127.0.0.1:${this.port}/mcp`, headers: [{ name: sessionHeader, value: secret }], close: () => void this.sessions.delete(entry) };
  }

  close(): void {
    this.sessions.clear();
    this.server.close();
    this.server.closeAllConnections?.();
  }

  // Constant time over the whole list: neither which session nor how much of a secret matched is visible.
  private find(secret: string | undefined): Registered | undefined {
    const given = digestOf(secret ?? "");
    let found: Registered | undefined;

    for (const entry of this.sessions) if (timingSafeEqual(entry.digest, given) && !found) found = entry;
    return secret === undefined ? undefined : found;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const entry = this.find(typeof req.headers[sessionHeader] === "string" ? (req.headers[sessionHeader] as string) : undefined);
    if (req.url !== "/mcp" || !entry) return notFound(res);
    // The spec: a server that offers no stream to GET (or no session to DELETE) answers 405, which a client reads as "not offered" and not as an error.
    if (req.method !== "POST") return void res.writeHead(405, { Allow: "POST" }).end();

    // A web page in the person's browser can reach 127.0.0.1 too: it sends an Origin, and DNS rebinding changes the Host.
    if (req.headers.origin !== undefined || req.headers.host !== `127.0.0.1:${this.port}`) return void res.writeHead(403).end();

    const text = await readBody(req);
    if (text === undefined) return void res.writeHead(413).end();

    entry.link.markConnected();
    await this.serve(entry, text, res, req.headers.accept?.includes("text/event-stream") === true);
  }

  private async serve(entry: Registered, text: string, res: ServerResponse, streams: boolean): Promise<void> {
    let message: Reply;
    try {
      message = JSON.parse(text) as Reply;
    } catch {
      return void res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "not JSON" } }));
    }

    if (entry.link.credentials && !entry.state.secrets.includes(entry.link.credentials.runToken)) entry.state.secrets.push(entry.link.credentials.runToken);

    const relay = relayTo(res, streams, Array.isArray(message));
    const hooks = { ...hooksFor(entry.origin, entry.state, () => entry.session.protocolVersion), write: relay.write, diagnostic: () => {} };
    const task = forward(hooks, entry.session, withoutElicitation(message));
    if (isInitialize(message)) entry.session.initializing = task;
    await task;

    relay.end();
  }
}
