// A minimal Agent Client Protocol client: newline-delimited JSON-RPC 2.0 over a harness's stdin and stdout.
// It sends requests and notifications, answers the harness's own requests (permissions) through a handler,
// and turns the harness's death into a rejection of everything still waiting.

import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

export type Launch = { command: string; args: string[]; env: Record<string, string>; cwd: string };
export type AcpHandlers = {
  onNotification: (method: string, params: any) => void;
  // Returns the result of a request the harness made of the client, or throws an AcpError to answer with an error.
  onRequest: (method: string, params: any) => Promise<unknown>;
};

export class AcpError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

// The harness process is gone (or never started); `message` says which.
export class AcpExitError extends Error {}

const methodNotFound = -32601;
const stderrKeep = 4096;

export class AcpClient {
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  private readonly child: ChildProcess;
  private readonly waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  private readonly handlers: AcpHandlers;
  private nextId = 0;
  private gone: AcpExitError | undefined;
  private stderr = "";

  constructor(launch: Launch, handlers: AcpHandlers) {
    this.handlers = handlers;
    this.child = spawn(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.exited = new Promise((resolve) => {
      this.child.on("error", (error) => this.end(new AcpExitError(`could not start ${launch.command}: ${(error as Error).message}`), resolve, null, null));
      this.child.on("close", (code, signal) => this.end(new AcpExitError(`the harness exited (${code ?? signal})`), resolve, code, signal));
    });

    createInterface({ input: this.child.stdout!, crlfDelay: Infinity }).on("line", (line) => this.onLine(line));
    this.child.stderr!.on("data", (chunk) => (this.stderr = (this.stderr + chunk).slice(-stderrKeep)));
    this.child.stdin!.on("error", () => {});
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get alive(): boolean {
    return !this.gone;
  }

  // The end of what the harness wrote to stderr; only for choosing an error kind, never shown.
  get stderrTail(): string {
    return this.stderr;
  }

  request(method: string, params: unknown): Promise<any> {
    if (this.gone) return Promise.reject(this.gone);

    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.gone) this.write({ jsonrpc: "2.0", method, params });
  }

  kill(): void {
    this.child.kill();
  }

  private write(message: unknown): void {
    this.child.stdin!.write(`${JSON.stringify(message)}\n`);
  }

  private end(error: AcpExitError, done: (value: { code: number | null; signal: string | null }) => void, code: number | null, signal: string | null): void {
    this.gone ??= error;

    for (const { reject } of this.waiting.values()) reject(this.gone);
    this.waiting.clear();
    done({ code, signal });
  }

  private onLine(line: string): void {
    let message: any;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }

    if (message.id !== undefined && message.method === undefined) return this.onResponse(message);
    if (message.id !== undefined) return void this.answer(message);

    this.handlers.onNotification(message.method, message.params);
  }

  private onResponse(message: any): void {
    const entry = this.waiting.get(message.id);
    if (!entry) return;

    this.waiting.delete(message.id);
    if (message.error) entry.reject(new AcpError(message.error.code ?? -32000, String(message.error.message ?? "error")));
    else entry.resolve(message.result);
  }

  private async answer(message: any): Promise<void> {
    try {
      const result = await this.handlers.onRequest(message.method, message.params);
      if (!this.gone) this.write({ jsonrpc: "2.0", id: message.id, result: result ?? null });
    } catch (error) {
      const code = error instanceof AcpError ? error.code : methodNotFound;
      if (!this.gone) this.write({ jsonrpc: "2.0", id: message.id, error: { code, message: error instanceof AcpError ? error.message : "not supported" } });
    }
  }
}
