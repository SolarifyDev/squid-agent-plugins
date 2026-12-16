// The private channel between the runner and the stdio proxy its harness starts (a Unix socket in a 0700 folder, a named pipe on Windows).
// The run's token travels only here. The proxy is given a nonce on its command line, which proves nothing but "I am the proxy of this session":
// it names no secret, works for one live connection at a time, and stops working when the session closes.

import { createServer, type Server, type Socket } from "node:net";
import { mkdtempSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";

export type Credentials = { runToken: string; mcpUrl: string; spaceId: number };
export type Link = { nonce: string; setCredentials: (credentials: Credentials | null) => void; close: () => void };

export class TokenChannel {
  readonly address: string;
  private readonly server: Server;
  private readonly dir: string | undefined;
  private readonly links = new Map<string, { current: Credentials | null; socket?: Socket }>();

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
    const entry: { current: Credentials | null; socket?: Socket } = { current: null };
    this.links.set(nonce, entry);

    return {
      nonce,
      setCredentials: (credentials) => {
        entry.current = credentials;
        entry.socket?.write(`${JSON.stringify({ credentials })}\n`);
      },
      close: () => {
        this.links.delete(nonce);
        entry.socket?.destroy();
      }
    };
  }

  close(): void {
    for (const entry of this.links.values()) entry.socket?.destroy();
    this.links.clear();
    this.server.close();
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
  }

  private onConnection(socket: Socket): void {
    const lines = createInterface({ input: socket });
    socket.on("error", () => {});
    socket.setTimeout(10_000, () => socket.destroy());

    lines.once("line", (line) => this.hello(socket, line));
    lines.on("close", () => socket.destroy());
  }

  private hello(socket: Socket, line: string): void {
    const nonce = parseNonce(line);
    const entry = nonce === undefined ? undefined : this.links.get(nonce);
    if (!entry || entry.socket) return void socket.destroy();

    entry.socket = socket;
    socket.setTimeout(0);
    socket.on("close", () => {
      if (entry.socket === socket) entry.socket = undefined;
    });

    socket.write(`${JSON.stringify({ ok: true })}\n${JSON.stringify({ credentials: entry.current })}\n`);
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
