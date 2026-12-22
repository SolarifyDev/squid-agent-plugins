// The runner's client for Squid's runner endpoints (PROTOCOL.md): the envelope, the runner token, errors and retries.
// The token goes to one address only (the paired server), redirects are never followed, and a certificate that cannot be verified is an error.

// `action` is what the person has to do to make a harness ready; the web turns it into the exact command.
export type Harness = { id: string; displayName: string; version: string | null; ready: boolean; problem: string | null; action?: "sign-in" | "check" | "install-adapter" | null };
export type Announce = { name: string; platform: string; version: string; harnesses: Harness[] };
export type Me = { id: string; owner: string; protocol: number; minProtocol: number };
export type RunState = { status: "Running" | "Cancelling" | "Lost"; awaitingApproval?: boolean };
export type FinishBody = { attempt: number; outcome: "completed" | "cancelled" | "failed"; error: { kind: string; message: string } | null; usage: { inputTokens: number; outputTokens: number } | null; harnessVersion: string | null; model: string | null };
export type RunInput = { kind: "message" | "approval"; text: string };
export type WorkRun = {
  id: string; attempt: number; conversationId: string; harness: string; space: { id: number; name: string }; runToken: string; mcpUrl: string; leaseSeconds: number;
  systemPrompt: string; input: RunInput; history: { role: string; text: string }[];
};

const certificateCodes = new Set([
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_UNTRUSTED", "CERT_REVOKED", "HOSTNAME_MISMATCH", "ERR_SSL_WRONG_VERSION_NUMBER"
]);

export class ApiError extends Error {
  readonly status: number;
  readonly errorKind: string;
  readonly retryAfterMs: number | undefined;

  constructor(status: number, errorKind: string, message: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.errorKind = errorKind;
    this.retryAfterMs = retryAfterMs;
  }

  get retryable(): boolean {
    return this.status === 0 || this.status >= 500 || this.status === 429 || this.status === 408;
  }
}

// The server no longer accepts this runner's token: it was revoked (RunnerRevoked) or is not a runner token at all (RunnerTokenInvalid).
export class RunnerRevokedError extends ApiError {
  constructor(errorKind = "RunnerRevoked") {
    super(401, errorKind, errorKind === "RunnerRevoked" ? "This computer's runner was revoked in Squid" : "Squid does not accept this computer's runner token");
  }
}

export class CertificateError extends Error {
  readonly retryable = false;
  readonly code: string;

  constructor(server: string, code: string) {
    super(`The certificate of ${server} could not be verified (${code}). Not connecting. Fix the server's certificate; there is no option to skip this check.`);
    this.code = code;
  }
}

export class AbortedError extends Error {
  constructor() {
    super("aborted");
    this.name = "AbortError";
  }
}

// ── Addresses ────────────────────────────────────────────────────────

export type Server = { origin: string; base: string; secure: boolean; host: string };

// The address a person typed, reduced to its origin plus an optional path prefix. The origin is also what an MCP address must match.
export function parseServer(text: string): Server {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`"${text}" is not a server address; use the full address, such as https://squid.example.com`);
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error(`The server address must start with https:// (or http:// for this computer), not ${url.protocol}`);
  if (url.username || url.password) throw new Error("The server address must not contain a user name or password");
  if (url.search || url.hash) throw new Error("The server address must not contain a query or fragment");

  return { origin: url.origin, base: `${url.origin}${url.pathname.replace(/\/+$/, "")}`, secure: url.protocol === "https:", host: url.hostname };
}

// Where the run's tool calls go: always the paired server's own /mcp, whatever address the server put in the run
// (behind an HTTPS ingress it says http, and nothing the server sends may choose where the run token is sent).
export function mcpUrlFor(server: Server): string {
  return `${server.base}/mcp`;
}

export function isLocalHost(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, "");
  return name === "localhost" || name === "::1" || /^127(\.\d{1,3}){3}$/.test(name) || /^[a-z0-9-]+(\.[a-z0-9-]+)*\.localhost$/.test(name);
}

// Node switches off certificate checking for the whole process with this variable. The runner refuses to start that way.
export function assertSafeTls(env: Record<string, string | undefined>): void {
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === "0") throw new Error("NODE_TLS_REJECT_UNAUTHORIZED=0 turns off certificate checking, which would let anyone on the network read the runner token. Unset it and fix the server's certificate.");
}

// ── Retrying ─────────────────────────────────────────────────────────

const maxDelay = 30_000;

export function backoffDelay(attempt: number, random: number): number {
  const base = Math.min(maxDelay, 1000 * 2 ** attempt);
  return Math.round(base * (0.8 + 0.4 * random));
}

export type RetryOptions = { signal?: AbortSignal; sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; onRetry?: (error: Error, waitMs: number) => void; random?: () => number; attempts?: number; scale?: number };

export function sleepFor(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortedError());

    const timer = setTimeout(() => (signal?.removeEventListener("abort", stop), resolve()), ms);
    const stop = () => (clearTimeout(timer), reject(new AbortedError()));
    signal?.addEventListener("abort", stop, { once: true });
  });
}

// Repeats `action` while it fails in a way that may pass (network, 5xx, 429), waiting longer each time or as long as the server asked.
export async function retrying<T>(action: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const sleep = options.sleep ?? sleepFor;
  const random = options.random ?? Math.random;

  for (let attempt = 0; ; attempt++) {
    if (options.signal?.aborted) throw new AbortedError();

    try {
      return await action();
    } catch (error) {
      const retryable = (error as { retryable?: boolean }).retryable === true;
      if (!retryable || (options.attempts !== undefined && attempt + 1 >= options.attempts)) throw error;

      if (options.signal?.aborted) throw new AbortedError();

      const wait = Math.round(((error as ApiError).retryAfterMs ?? backoffDelay(attempt, random())) * (options.scale ?? 1));
      options.onRetry?.(error as Error, wait);
      await sleep(wait, options.signal);
    }
  }
}

// ── Client ───────────────────────────────────────────────────────────

type Call = { method: string; path: string; body?: unknown; token: boolean; signal?: AbortSignal; timeoutMs: number };

function retryAfter(response: Response): number | undefined {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 120) * 1000 : undefined;
}

async function readEnvelope(response: Response): Promise<{ data: any; errorKind?: string; msg?: string }> {
  const text = await response.text();
  if (!text) return { data: undefined };

  try {
    const envelope = JSON.parse(text);
    return { data: envelope && typeof envelope === "object" && "data" in envelope ? envelope.data : envelope, errorKind: envelope?.errorKind ?? envelope?.data?.errorKind, msg: envelope?.msg };
  } catch {
    return { data: undefined, msg: text.slice(0, 200) };
  }
}

/** What a request that got no answer says, and whether trying again may help. */
export function transportError(error: unknown, server: Server): Error {
  const code = (error as { cause?: { code?: string } }).cause?.code ?? "";
  if (certificateCodes.has(code)) return new CertificateError(server.origin, code);
  if ((error as Error).name === "TimeoutError") return new ApiError(0, "Timeout", `Squid at ${server.origin} did not answer in time`);

  const reason = (error as { cause?: { message?: string } }).cause?.message ?? (error as Error).message;
  return new ApiError(0, "Network", `Could not reach Squid at ${server.origin}: ${reason}`);
}

export class SquidApi {
  readonly server: Server;
  private readonly token: string | undefined;
  private readonly version: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: { server: string; token?: string; version: string; fetch?: typeof fetch }) {
    this.server = parseServer(options.server);
    this.token = options.token;
    this.version = options.version;
    this.fetchImpl = options.fetch ?? fetch;
  }

  pair(body: { code: string; name: string; platform: string; version: string }): Promise<{ id: string; token: string }> {
    return this.call({ method: "POST", path: "/api/v2/assistant-runners", body, token: false, timeoutMs: 30_000 });
  }

  announce(body: Announce, signal?: AbortSignal): Promise<Me> {
    return this.call({ method: "PUT", path: "/api/v2/assistant-runners/me", body, token: true, signal, timeoutMs: 30_000 });
  }

  async work(waitSeconds: number, signal?: AbortSignal): Promise<WorkRun | null> {
    const data = await this.call({ method: "GET", path: `/api/v2/assistant-runners/me/work?wait=${waitSeconds}`, token: true, signal, timeoutMs: (waitSeconds + 15) * 1000 });
    return data?.run ?? null;
  }

  text(runId: string, body: { attempt: number; seq: number; text: string }, signal?: AbortSignal): Promise<RunState> {
    return this.runCall(runId, "text", body, signal);
  }

  heartbeat(runId: string, attempt: number, signal?: AbortSignal): Promise<RunState> {
    return this.runCall(runId, "heartbeat", { attempt }, signal);
  }

  finish(runId: string, body: FinishBody, signal?: AbortSignal): Promise<{ status: string }> {
    return this.runCall(runId, "finish", body, signal);
  }

  private runCall(runId: string, kind: string, body: unknown, signal?: AbortSignal): Promise<any> {
    return this.call({ method: "POST", path: `/api/v2/assistant-runners/me/runs/${encodeURIComponent(runId)}/${kind}`, body, token: true, signal, timeoutMs: 30_000 });
  }

  private async call(call: Call): Promise<any> {
    const response = await this.send(call);
    const { data, errorKind, msg } = await readEnvelope(response);

    if (response.status >= 300 && response.status < 400) throw new ApiError(response.status, "Redirected", "Squid answered with a redirect, which the runner does not follow (it would send the token elsewhere). Use the server's final address.");
    if (response.ok) return data;
    if (response.status === 401 && (errorKind === "RunnerRevoked" || errorKind === "RunnerTokenInvalid")) throw new RunnerRevokedError(errorKind);

    throw new ApiError(response.status, errorKind ?? "Unknown", `Squid answered ${response.status}${errorKind ? ` ${errorKind}` : ""}${msg && msg !== errorKind ? `: ${msg}` : ""}`, retryAfter(response));
  }

  private async send(call: Call): Promise<Response> {
    const headers: Record<string, string> = { Accept: "application/json", "User-Agent": `squid-agent/${this.version}` };
    if (call.body !== undefined) headers["Content-Type"] = "application/json";
    if (call.token && this.token) headers["X-Squid-Runner-Token"] = this.token;

    const signal = call.signal ? AbortSignal.any([call.signal, AbortSignal.timeout(call.timeoutMs)]) : AbortSignal.timeout(call.timeoutMs);

    try {
      return await this.fetchImpl(`${this.server.base}${call.path}`, { method: call.method, headers, body: call.body === undefined ? undefined : JSON.stringify(call.body), redirect: "manual", signal });
    } catch (error) {
      throw call.signal?.aborted ? new AbortedError() : transportError(error, this.server);
    }
  }
}
