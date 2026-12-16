// A minimal Agent Client Protocol client: newline-delimited JSON-RPC 2.0 over a harness's stdin and stdout.
// It sends requests and notifications, answers the harness's own requests (permissions) through a handler,
// and turns the harness's death into a rejection of everything still waiting.

import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

export type Launch = { command: string; args: string[]; env: Record<string, string>; cwd: string; killGraceMs?: number };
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
  private stderrTotal = 0;
  private readonly killGraceMs: number;

  constructor(launch: Launch, handlers: AcpHandlers) {
    this.handlers = handlers;
    this.killGraceMs = launch.killGraceMs ?? 3000;
    // Its own process group (POSIX), so stopping the harness stops what it started too: its MCP servers, shells, helpers.
    this.child = spawn(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    this.exited = new Promise((resolve) => {
      this.child.on("error", (error) => this.end(new AcpExitError(`could not start ${launch.command}: ${(error as Error).message}`), resolve, null, null));
      this.child.on("close", (code, signal) => this.end(new AcpExitError(`the harness exited (${code ?? signal})`), resolve, code, signal));
    });

    const lines = createInterface({ input: this.child.stdout!, crlfDelay: Infinity });
    lines.on("line", (line) => this.onLine(line));
    // readline passes its input's errors on to its own listeners, and one with none would throw (killing a process group can reset the pipe).
    lines.on("error", () => {});
    this.child.stderr!.on("data", (chunk) => {
      this.stderrTotal += String(chunk).length;
      this.stderr = (this.stderr + chunk).slice(-stderrKeep);
    });
    this.child.stdin!.on("error", () => {});
    // Killing the whole process group can reset these pipes; that is the end of the harness, not an error of ours.
    this.child.stdout!.on("error", () => {});
    this.child.stderr!.on("error", () => {});
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get alive(): boolean {
    return !this.gone;
  }

  // How much the harness has written to stderr so far; a later stderrSince(mark) is only what came after.
  get stderrMark(): number {
    return this.stderrTotal;
  }

  // The end of what the harness wrote to stderr after the mark; only for choosing an error kind, never shown.
  stderrSince(mark: number): string {
    const fresh = Math.max(0, this.stderrTotal - mark);
    return fresh === 0 ? "" : this.stderr.slice(-fresh);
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

  // Asks the harness and everything it started to stop, and forces them to after the grace period.
  kill(): void {
    if (this.gone) return;

    signalTree(this.child, "SIGTERM");
    const timer = setTimeout(() => signalTree(this.child, "SIGKILL"), this.killGraceMs);
    timer.unref?.();
    void this.exited.then(() => {
      clearTimeout(timer);
      // The harness is gone, but something it started may have outlived it.
      signalTree(this.child, "SIGKILL");
    });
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

// The harness's whole process tree: the group on macOS and Linux, taskkill /T /F on Windows (without /F it cannot stop a process that has no window). Errors mean it is already gone.
function signalTree(child: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  if (child.pid === undefined) return;

  try {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {});
    else process.kill(-child.pid, signal);
  } catch {
    // Already gone.
  }
}
