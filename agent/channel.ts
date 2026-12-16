// The private channel between the runner and the stdio proxy its harness starts (a Unix socket in a 0700 folder, a named pipe on Windows).
// The run's token travels only here. The proxy is given a nonce on its command line, which proves nothing but "I am the proxy of this session":
// it names no secret, works for one live connection at a time, and stops working when the session closes.

import { createServer, type Server, type Socket } from "node:net";
import { mkdtempSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { LocalMcpServer } from "./httpmcp.ts";

export type Credentials = { runToken: string; mcpUrl: string; spaceId: number };
// `tools` are the tool names the proxy has seen the server list (filled in by the proxy over the channel): a harness may only call those.
// `credentials`: what the run holds now (null between runs). `connected`: the harness has reached the proxy (stdio: it said hello; http: it made a request).
// `called`: how many times the proxy has seen the harness call each of those tools (a tool that runs a read-only MCP tool without asking is recognised by that).
export type Link = { nonce: string; tools: Set<string>; called: Map<string, number>; noteCall: (tool: string) => void; credentials: Credentials | null; connected: boolean; markConnected: () => void; setCredentials: (credentials: Credentials | null) => void; close: () => void };

type Entry = { current: Credentials | null; socket?: Socket; tools: Set<string>; called: Map<string, number>; connected: boolean };

// Only a tool the server listed counts.
function noteCall(entry: { tools: Set<string>; called: Map<string, number> }, tool: string): void {
  if (entry.tools.has(tool)) entry.called.set(tool, (entry.called.get(tool) ?? 0) + 1);
}

export class TokenChannel {
  readonly address: string;
  private readonly server: Server;
  private readonly dir: string | undefined;
  private readonly links = new Map<string, Entry>();
  private httpServer: Promise<LocalMcpServer> | undefined;

  private constructor(server: Server, address: string, dir: string | undefined) {
    this.server = server;
    this.address = address;
    this.dir = dir;
    server.on("connection", (socket) => this.onConnection(socket));
  }

  static async start(): Promise<TokenChannel> {
    const windows = process.platform === "win32";
    const dir = windows ? undefined : mkdtempSync(join(tmpdir(), "sqa-"));
    if (dir) chmodSync(dir, 0o700);

    const address = windows ? `\\\\.\\pipe\\squid-agent-${randomBytes(12).toString("hex")}` : join(dir as string, "c.sock");
    const server = createServer();
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(address, resolve));

    return new TokenChannel(server, address, dir);
  }

  register(): Link {
    const nonce = randomBytes(24).toString("hex");
    const entry: Entry = { current: null, tools: new Set(), called: new Map(), connected: false };
    this.links.set(nonce, entry);

    return {
      nonce,
      tools: entry.tools,
      called: entry.called,
      noteCall: (tool) => noteCall(entry, tool),
      get credentials() {
        return entry.current;
      },
      get connected() {
        return entry.connected;
      },
      markConnected: () => void (entry.connected = true),
      setCredentials: (credentials) => {
        entry.current = credentials;
        const socket = entry.socket;
        // A proxy that has already gone is not an error: its credentials are simply not needed any more.
        if (socket && socket.writable && !socket.destroyed) socket.write(`${JSON.stringify({ credentials })}\n`, () => {});
      },
      close: () => {
        this.links.delete(nonce);
        entry.socket?.destroy();
      }
    };
  }

  // The loopback HTTP server for harnesses that cannot start a stdio proxy: one for the whole runner, started when the first session needs it.
  http(): Promise<LocalMcpServer> {
    this.httpServer ??= LocalMcpServer.start();
    return this.httpServer;
  }

  close(): void {
    void this.httpServer?.then((server) => server.close());
    for (const entry of this.links.values()) entry.socket?.destroy();
    this.links.clear();
    this.server.close();
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
  }

  private onConnection(socket: Socket): void {
    const lines = createInterface({ input: socket });
    socket.on("error", () => {});
    // readline passes its input's errors on to its own listeners, and one with none would throw.
    lines.on("error", () => {});
    socket.setTimeout(10_000, () => socket.destroy());

    let entry: Entry | undefined;
    lines.on("line", (line) => {
      if (!entry) entry = this.hello(socket, line);
      else this.learn(entry, line);
    });
    lines.on("close", () => socket.destroy());
  }

  // The proxy reports the tool names it saw the server list.
  private learn(entry: Entry, line: string): void {
    try {
      const message = JSON.parse(line);
      if (typeof message?.called === "string") noteCall(entry, message.called);
      const tools = message?.tools;
      if (Array.isArray(tools)) for (const name of tools) if (typeof name === "string" && name.length <= 128) entry.tools.add(name);
    } catch {
      // Not for us.
    }
  }

  private hello(socket: Socket, line: string): Entry | undefined {
    const nonce = parseNonce(line);
    const entry = nonce === undefined ? undefined : this.links.get(nonce);
    if (!entry || entry.socket) return void socket.destroy();

    entry.socket = socket;
    entry.connected = true;
    socket.setTimeout(0);
    socket.on("close", () => {
      if (entry.socket === socket) entry.socket = undefined;
    });

    socket.write(`${JSON.stringify({ ok: true })}\n${JSON.stringify({ credentials: entry.current })}\n`);
    return entry;
  }
}

function parseNonce(line: string): string | undefined {
  try {
    const hello = JSON.parse(line)?.hello;
    return typeof hello === "string" ? hello : undefined;
  } catch {
    return undefined;
  }
}
