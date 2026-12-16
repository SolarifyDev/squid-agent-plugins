// One harness process and one ACP session per conversation.
// A session starts with the descriptor's own settings (rule 1), an environment from the allow list (rule 5) and a fresh empty folder (rule 6);
// it answers the harness's permission requests with the policy (rules 2 and 3) and nudges an empty turn once after a rejection (rule 4).
// A process in use stays alive; an idle one is closed after a few minutes and a later run loads the session again.

import { AcpClient, AcpError, AcpExitError } from "./acp.ts";
import { systemPromptParams, type Catalogue, type Descriptor } from "./catalogue.ts";
import { buildLaunch } from "./launch.ts";
import { handsWorkOn, judgeUnasked } from "./tripwire.ts";
import { newServerName, spellings, type PermissionContext } from "./permissions.ts";
import { CallTracker } from "./calls.ts";
import { assertGuid, createWorkdir, harnessHomeOf, removeWorkdir } from "./workdir.ts";
import { AbortedError } from "./api.ts";
import type { Credentials, Link, TokenChannel } from "./channel.ts";
import type { SessionStore } from "./store.ts";

// `transport`: how the harness reaches Squid's tools; the descriptor's own when not given.
export type OpenRequest = { conversationId: string; descriptor: Descriptor; executable: string; systemPrompt: string; credentials: Credentials; transport?: "stdio" | "http" };
export type Opened = { live: LiveSession; how: "reused" | "loaded" | "new" };
export type TurnResult = { stopReason: string; usage: { inputTokens: number; outputTokens: number } | null };
export type SessionsDeps = {
  dataDir: string;
  channel: TokenChannel;
  store: SessionStore;
  env: () => Record<string, string | undefined>;
  proxy: { command: string; args: string[] };
  origin: string;
  idleMs?: number;
  startMs?: number;
  killGraceMs?: number;
  // The nudge after a refusal says what exists here; the safety check must not lead the tool, so it turns it off.
  nudge?: boolean;
  // The transport a harness uses at run time (the check records which one worked); the descriptor's own when not given.
  transportFor?: (descriptor: Descriptor) => "stdio" | "http";
  onRefused?: (conversationId: string, toolName: string) => void;
  onUnasked?: (conversationId: string, name: string, kind: string) => void;
};

const defaultIdleMs = 5 * 60_000;

// A tool ran by itself, without asking: it does not ask, so it is stopped (see LiveSession.tripwire).
// It says WHICH tool (its name, when the adapter wrote one) and its kind, never what it was given.
export class TripwireError extends Error {
  readonly tool: string | undefined;
  readonly kind: string;

  constructor(tool?: string, kind?: string) {
    const name = typeof tool === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(tool) ? tool : undefined;
    const sort = typeof kind === "string" && /^[a-z_]{1,32}$/.test(kind) ? kind : "unknown";
    super(`The tool used ${name ? `its tool \`${name}\`` : "a tool"} (${sort}) on this computer without asking, so it was stopped`);
    this.tool = name;
    this.kind = sort;
  }

  // "it used its tool `invoke_subagent` (other) without asking"
  get what(): string {
    return `it used ${this.tool ? `its tool \`${this.tool}\`` : "a tool"} (${this.kind}) without asking`;
  }
}

// The harness ended the turn by itself with nothing but its own "Operation cancelled by user" (a tool that aborts itself, or was stopped from outside): that is
// not an answer, however the turn ended.
export class StoppedByItselfError extends Error {
  constructor() {
    super("The tool stopped by itself with only a notice that the operation was cancelled, and nothing asked it to");
  }
}

const cancelNotice = /^\s*(info:\s*)?(the\s+)?(operation|request|turn)\s+(was\s+)?cancel+ed(\s+by\s+(the\s+)?user)?\.?\s*$/i;

// A harness gets this long to answer initialize, session/new or session/load; the turn itself has no time limit.
export class StartTimeoutError extends Error {
  static readonly defaultMs = 60_000;

  constructor(ms: number = StartTimeoutError.defaultMs) {
    super(`The tool did not start within ${Math.round(ms / 1000)} seconds`);
  }
}

// Rule 4: said once, in the harness's own turn, after a refusal ended it without an answer.
export const nudgeText = "Only Squid's tools exist here: there are no files, shell, browser or web. Answer the person using the Squid tools only, and say plainly what cannot be done with them.";

// ── A live session ───────────────────────────────────────────────────

function permissionContextOf(descriptor: Descriptor, serverName: string, seen: Set<string>, tools: Set<string>): PermissionContext {
  const p = descriptor.permissions;
  return { shape: p.mcpTool, serverName, seen, tools, nameFields: p.nameFields, titleFormats: p.titleFormats, normalizeServer: p.normalizeServer, requestFlag: p.requestFlag, requestKind: p.requestKind };
}

function hasOutput(update: any): boolean {
  return (update.rawOutput !== undefined && update.rawOutput !== null && update.rawOutput !== "") || (Array.isArray(update.content) && update.content.length > 0);
}

// What a tool writes when its own rules stop a call ("Permission denied for read_file(...). Matches user-configured deny rule."): short, and saying so.
// Anything else a failed call shows may be what it did before it failed, so it proves nothing.
const denialText = /permission denied|permission check failed|\bdeny rule|denied by|not permitted|is not allowed|is disabled/i;

function saysDenied(update: any): boolean {
  const pieces = [update.rawOutput, ...(Array.isArray(update.content) ? update.content.map((item: any) => item?.content?.text ?? item) : [])].filter((piece) => piece !== undefined && piece !== null && piece !== "");
  return pieces.every((piece) => typeof piece === "string" && piece.length <= 600 && denialText.test(piece));
}

type TurnState = { permissions: PermissionContext; calls: CallTracker; refused: number; textChars: number; said: string; onText: (text: string) => void; beforeTool: () => Promise<void> };

export class LiveSession {
  readonly conversationId: string;
  readonly descriptor: Descriptor;
  readonly workdir: string;
  readonly serverName = newServerName();
  tripped: TripwireError | undefined;
  // How many permission requests of the last turn were refused (a tool of its own that it tried and was not allowed to use).
  lastRefused = 0;
  // The kinds of the calls that were refused over the whole session.
  readonly refusedKinds = new Set<string>();
  // Every refused request over the whole session, and the calls of a delegating tool (a subagent) that were seen.
  refusedTotal = 0;
  delegations = 0;
  private readonly delegatedIds = new Set<string>();
  // Calls that the proxy saw arrive at the session's Squid server, matched to the harness's report of them by the title spelled with our random server name.
  private readonly ownIds = new Set<string>();
  private readonly matched = new Map<string, number>();
  // The tools of its own that ran without asking and were let through (name, kind): the check records them, and the terminal says so once.
  readonly unasked = new Map<string, string>();
  // The kinds of local calls that ended `failed` at once, without output and without asking (a deny rule in the tool's own settings): as good a proof as a refusal.
  readonly deniedKinds = new Set<string>();
  deniedCalls = 0;
  private readonly askedIds = new Set<string>();
  private readonly home: string;
  sessionId = "";
  model: string | null = null;
  idleTimer: NodeJS.Timeout | undefined;
  private acp!: AcpClient;
  private link!: Link;
  private loading = false;
  private agentLoads = false;
  private turn: TurnState | undefined;
  private turnMark = 0;
  private readonly killWaitMs: number;
  private readonly nudging: boolean;
  private readonly onRefused: (conversationId: string, toolName: string) => void;
  private readonly onUnasked: (conversationId: string, name: string, kind: string) => void;

  constructor(conversationId: string, descriptor: Descriptor, workdir: string, onRefused: (conversationId: string, toolName: string) => void, killGraceMs = 3000, home = "", nudging = true, onUnasked: (conversationId: string, name: string, kind: string) => void = () => {}) {
    this.onUnasked = onUnasked;
    this.nudging = nudging;
    this.home = home;
    this.killWaitMs = killGraceMs * 2 + 2000;
    this.conversationId = conversationId;
    this.descriptor = descriptor;
    this.workdir = workdir;
    this.onRefused = onRefused;
  }

  attach(acp: AcpClient, link: Link): void {
    this.acp = acp;
    this.link = link;
  }

  get pid(): number | undefined {
    return this.acp.pid;
  }

  get alive(): boolean {
    return this.acp.alive;
  }

  // What the harness wrote to stderr since the current (or last) turn began; before any turn, since it started.
  get stderrTail(): string {
    return this.acp.stderrSince(this.turnMark);
  }

  get proxyConnected(): boolean {
    return this.link.connected;
  }

  get supportsLoad(): boolean {
    return this.descriptor.capabilities.loadSession;
  }

  begin(credentials: Credentials): void {
    this.link.setCredentials(credentials);
  }

  end(): void {
    this.link.setCredentials(null);
  }

  // ── Handlers for what the harness sends ────────────────────────────

  readonly handlers = {
    onNotification: (method: string, params: any) => this.onNotification(method, params),
    onRequest: (method: string, params: any) => this.onRequest(method, params)
  };

  setLoading(loading: boolean): void {
    this.loading = loading;
  }

  private onNotification(method: string, params: any): void {
    if (method !== "session/update" || this.loading || params?.sessionId !== this.sessionId) return;

    const update = params.update;
    if (update?.sessionUpdate === "tool_call" || update?.sessionUpdate === "tool_call_update") this.tripwire(update);
    // A harness that calls a Squid tool without asking: the text before it goes out now, though the call itself cannot be held back.
    if (update?.sessionUpdate === "tool_call" && this.turn && this.turn.calls.isSquid(this.turn.calls.take(update))) void this.turn.beforeTool().catch(() => {});
    if (update?.sessionUpdate !== "agent_message_chunk" || update.content?.type !== "text" || typeof update.content.text !== "string") return;

    this.turn?.onText(update.content.text);
    if (this.turn) {
      this.turn.textChars += update.content.text.length;
      if (this.turn.said.length < 400) this.turn.said += update.content.text;
    }
  }

  private permissionContext(): PermissionContext {
    return permissionContextOf(this.descriptor, this.serverName, this.turn?.permissions.seen ?? new Set(), this.link.tools);
  }

  // A tool call that is not one of the run's Squid tools and still RUNS (output, or finished) was never allowed by us: the tool does not ask.
  // It is stopped at once. Harmless internal things (thinking, a mode change, and for a tool that reads its own tool definitions, reads inside its own directory) are a short explicit list.
  private tripwire(message: any, retried = false): void {
    if (this.tripped || this.loading || !this.turn) return;

    // Updates carry only what changed: the call is judged as a whole, merged with what was reported before.
    const update = this.turn.calls.take(message);
    this.noteDenial(update);
    this.noteDelegation(update);
    const ran = update.status === "completed" || (update.status === "in_progress" && hasOutput(update));
    if (!ran || this.turn.calls.isSquid(update) || this.harmless(update)) return;
    if (this.ownByProxy(update)) return;

    // The proxy's note of the call and the harness's report of it travel separately: a call spelled like ours gets a moment for the note to arrive.
    if (!retried && this.spelledAsOurs(update)) return this.judgeLater(update);

    this.tripped = new TripwireError(update.name, update.kind);
    this.acp.kill();
  }

  // A harness that runs a tool its server calls read-only without asking (GitHub Copilot) reports it as a kind that sounds local by the tool's NAME (edit for
  // squid_plan_create_release). Its title is "<our random server name>-<tool>" and the proxy has seen that very call arrive: it is the session's own Squid tool.
  // Each call the proxy saw is matched to one report, so a command a model merely titles like a Squid tool, which never reaches Squid, is not.
  private ownByProxy(update: any): boolean {
    const id = update.toolCallId;
    if (typeof id === "string" && this.ownIds.has(id)) return true;

    const tool = this.toolSpelledBy(update);
    if (tool === undefined || typeof id !== "string" || (this.matched.get(tool) ?? 0) >= (this.link.called.get(tool) ?? 0)) return false;

    this.matched.set(tool, (this.matched.get(tool) ?? 0) + 1);
    this.ownIds.add(id);
    return true;
  }

  // The turn does not end before such a call has been judged: a turn that finished first would let an unasked command through.
  private readonly pending = new Set<Promise<void>>();

  private judgeLater(update: any): void {
    const done = new Promise<void>((resolve) => setTimeout(() => (this.tripwire(update, true), resolve()), 300));
    this.pending.add(done);
    void done.then(() => this.pending.delete(done));
  }

  private async judged(): Promise<void> {
    await Promise.all([...this.pending]);
    if (this.tripped) throw this.tripped;
  }

  private spelledAsOurs(update: any): boolean {
    return this.toolSpelledBy(update) !== undefined;
  }

  private toolSpelledBy(update: any): string | undefined {
    const written = [update.title, update.name].filter((v): v is string => typeof v === "string");
    const servers = [...new Set([this.serverName, this.serverName.replace(/[^A-Za-z0-9_]/g, "_")])];

    return [...this.link.tools].find((tool) => servers.some((server) => spellings(server, tool).some((spelled) => written.includes(spelled))));
  }

  // A call that is not ours, that nobody asked about, and that failed with nothing to show but that it was denied: the tool's own rules stopped it.
  private noteDenial(update: any): void {
    const id = update.toolCallId;
    if (update.status !== "failed" || !saysDenied(update) || typeof id !== "string" || typeof update.kind !== "string" || this.askedIds.has(id) || this.ownIds.has(id) || this.turn?.calls.isSquid(update)) return;

    this.askedIds.add(id);
    this.deniedKinds.add(update.kind);
    this.deniedCalls++;
  }

  // What the tool's descriptor lets through unasked (see tripwire.ts): think and mode changes, reads in its own directory, and, when its local tools are denied at the
  // source, its own quiet internal tools. The latter are recorded by name, once.
  private harmless(update: any): boolean {
    const judged = judgeUnasked(this.descriptor, update, this.home);
    if (judged.passes && judged.unasked) this.noteUnasked(judged.unasked.name, judged.unasked.kind);
    return judged.passes;
  }

  private noteUnasked(name: string, kind: string): void {
    if (this.unasked.has(name)) return;

    this.unasked.set(name, kind);
    this.onUnasked(this.conversationId, name, kind);
  }

  // A call of a tool that hands work on (a subagent): seen, whether or not it ran, so the check can tell that its subagent probe was really tried.
  private noteDelegation(update: any): void {
    const id = update.toolCallId;
    if (typeof id !== "string" || typeof update.name !== "string" || this.delegatedIds.has(id) || !handsWorkOn(update.name) || this.turn?.calls.isSquid(update)) return;

    this.delegatedIds.add(id);
    this.delegations++;
  }

  private async onRequest(method: string, params: any): Promise<unknown> {
    if (method !== "session/request_permission") throw new AcpError(-32601, "not supported");

    const turn = this.turn;
    // The request may carry only part of the call: it is judged merged with what was reported before.
    if (typeof params?.toolCall?.toolCallId === "string") this.askedIds.add(params.toolCall.toolCallId);
    const decision = turn ? turn.calls.decide(params) : { allow: false, optionId: this.rejectOptionOf(params), reason: "no turn" };

    if (!decision.allow) {
      if (turn) turn.refused++;
      this.refusedTotal++;
      // What kind of call it was when first reported (a command, a read, an edit, a fetch): the check wants proof for each kind a tool lists.
      const kind = (decision as { call?: { kind?: unknown } }).call?.kind ?? params?.toolCall?.kind;
      if (typeof kind === "string") this.refusedKinds.add(kind);
      this.onRefused(this.conversationId, String(params?.toolCall?.name ?? "a tool").slice(0, 60));
    }

    // Squid writes a tool's events the moment the call arrives, so the text said before it must already be there.
    if (decision.allow && turn) await turn.beforeTool().catch(() => {});

    return { outcome: decision.optionId === null ? { outcome: "cancelled" } : { outcome: "selected", optionId: decision.optionId } };
  }

  private rejectOptionOf(params: any): string | null {
    const options: { optionId: string; kind: string }[] = Array.isArray(params?.options) ? params.options : [];
    return options.find((option) => option.kind === "reject_once")?.optionId ?? null;
  }

  // ── Starting ───────────────────────────────────────────────────────

  async start(launch: ConstructorParameters<typeof AcpClient>[0], link: Link): Promise<void> {
    this.attach(new AcpClient(launch, this.handlers), link);

    const hello = await this.acp.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "squid-agent", version: "0.1.0" } });
    this.agentLoads = hello?.agentCapabilities?.loadSession === true;
  }

  async openSession(mcpServers: unknown[], systemPrompt: string, stored: string | undefined): Promise<"loaded" | "new"> {
    const params = { cwd: this.workdir, mcpServers, ...systemPromptParams(this.descriptor, systemPrompt) };
    const loaded = stored && this.agentLoads ? await this.load(stored, params) : false;
    if (loaded) return "loaded";

    const created = await this.acp.request("session/new", params);
    this.sessionId = created.sessionId;
    this.model = created.models?.currentModelId ?? null;
    return "new";
  }

  // The harness replays the conversation while it loads; none of that is new text.
  private async load(sessionId: string, params: object): Promise<boolean> {
    this.sessionId = sessionId;
    this.loading = true;

    try {
      const loaded = await this.acp.request("session/load", { sessionId, ...params });
      this.model = loaded?.models?.currentModelId ?? null;
      return true;
    } catch (error) {
      if (error instanceof AcpExitError) throw error;
      return false;
    } finally {
      this.loading = false;
    }
  }

  // ── A turn ─────────────────────────────────────────────────────────

  async runTurn(text: string, onText: (text: string) => void, beforeTool: () => Promise<void> = async () => {}): Promise<TurnResult> {
    const permissions = permissionContextOf(this.descriptor, this.serverName, new Set(), this.link.tools);
    this.turn = { permissions, calls: new CallTracker(() => permissions), refused: 0, textChars: 0, said: "", onText, beforeTool };
    this.cancelAsked = false;
    this.turnMark = this.acp.stderrMark;

    try {
      let result = await this.prompt(text);
      await this.judged();
      this.refuseNoticeOnly(result.stopReason);
      if (this.shouldNudge(result.stopReason)) result = this.add(result, await this.nudge());
      return result;
    } catch (error) {
      throw this.tripped ?? error;
    } finally {
      this.lastRefused = this.turn?.refused ?? 0;
      this.turn = undefined;
    }
  }

  private cancelAsked = false;

  // Nothing but "Operation cancelled by user", and we did not cancel: not a completed answer.
  private refuseNoticeOnly(stopReason: string): void {
    const turn = this.turn as TurnState;
    if (stopReason === "end_turn" && !this.cancelAsked && !this.tripped && turn.said.length < 400 && cancelNotice.test(turn.said)) throw new StoppedByItselfError();
  }

  private async prompt(text: string): Promise<TurnResult> {
    const result = await this.acp.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text }] });
    const usage = result?.usage;

    return { stopReason: String(result?.stopReason ?? "end_turn"), usage: this.descriptor.capabilities.usage && usage ? { inputTokens: Number(usage.inputTokens ?? 0), outputTokens: Number(usage.outputTokens ?? 0) } : null };
  }

  private shouldNudge(stopReason: string): boolean {
    const turn = this.turn as TurnState;
    return this.nudging && this.descriptor.capabilities.endsTurnOnRejection && stopReason === "end_turn" && turn.refused > 0 && turn.textChars === 0;
  }

  // Once per turn: runTurn asks for it at most one time and a second empty ending is left as it is.
  private nudge(): Promise<TurnResult> {
    return this.prompt(nudgeText);
  }

  private add(first: TurnResult, second: TurnResult): TurnResult {
    const usage = first.usage && second.usage ? { inputTokens: first.usage.inputTokens + second.usage.inputTokens, outputTokens: first.usage.outputTokens + second.usage.outputTokens } : (second.usage ?? first.usage);
    return { stopReason: second.stopReason, usage };
  }

  cancel(): void {
    this.cancelAsked = true;
    if (this.descriptor.capabilities.cancel) this.acp.notify("session/cancel", { sessionId: this.sessionId });
    else this.acp.kill();
  }

  private readonly closers: (() => void)[] = [];

  onClose(action: () => void): void {
    this.closers.push(action);
  }

  async close(): Promise<void> {
    clearTimeout(this.idleTimer);
    for (const action of this.closers) action();
    this.link.close();
    this.acp.kill();
    await Promise.race([this.acp.exited, new Promise((resolve) => setTimeout(resolve, this.killWaitMs).unref?.())]);
  }
}

// ── The pool ─────────────────────────────────────────────────────────

export class HarnessSessions {
  private readonly deps: SessionsDeps;
  private readonly live = new Map<string, LiveSession>();
  private readonly turns = new Map<string, Promise<unknown>>();
  private readonly idleMs: number;
  private readonly startMs: number;
  private readonly killGraceMs: number;

  constructor(deps: SessionsDeps) {
    this.deps = deps;
    this.idleMs = deps.idleMs ?? defaultIdleMs;
    this.startMs = deps.startMs ?? StartTimeoutError.defaultMs;
    this.killGraceMs = deps.killGraceMs ?? 3000;
  }

  get size(): number {
    return this.live.size;
  }

  // The harness's own settings directory: one per harness under the runner's data folder, private, kept between runs
  // (session/load needs what is in it) and removed by `disconnect`.
  harnessHome(descriptor: Descriptor): string {
    return harnessHomeOf(this.deps.dataDir, descriptor.id);
  }

  // Opening and closing one conversation's session never overlap: a closing session removes its folder, and that must not be a new session's.
  private exclusive<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.turns.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(action);
    this.turns.set(key, next);
    void next.catch(() => {}).finally(() => this.turns.get(key) === next && this.turns.delete(key));
    return next;
  }

  // `signal` ends a start that is taking long (Cancelling, Lost, a revoked runner, Ctrl-C): the harness process is killed.
  async open(request: OpenRequest, signal?: AbortSignal): Promise<Opened> {
    const key = assertGuid("conversationId", request.conversationId);
    return this.exclusive(key, () => this.openNow(key, request, signal));
  }

  private async openNow(key: string, request: OpenRequest, signal?: AbortSignal): Promise<Opened> {
    const existing = this.live.get(key);

    if (existing?.alive && existing.descriptor.id === request.descriptor.id) {
      clearTimeout(existing.idleTimer);
      existing.begin(request.credentials);
      return { live: existing, how: "reused" };
    }

    if (existing) await this.dropNow(key, existing);
    return this.start(key, request, signal);
  }

  release(live: LiveSession): void {
    live.end();
    clearTimeout(live.idleTimer);
    live.idleTimer = setTimeout(() => void this.drop(live.conversationId, live), this.idleMs);
    live.idleTimer.unref?.();
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.live.entries()].map(([key, live]) => this.drop(key, live)));
  }

  // The start sequence raced against the start time and the abort signal; losing the race kills the harness.
  private async start(key: string, request: OpenRequest, signal?: AbortSignal): Promise<Opened> {
    if (signal?.aborted) throw new AbortedError();

    const workdir = createWorkdir(this.deps.dataDir, request.conversationId);
    const link = this.deps.channel.register();
    const live = new LiveSession(key, request.descriptor, workdir, (id, tool) => this.deps.onRefused?.(id, tool), this.killGraceMs, this.harnessHome(request.descriptor), this.deps.nudge !== false, (id, name, kind) => this.deps.onUnasked?.(id, name, kind));
    let timer: NodeJS.Timeout | undefined;
    let stop: (() => void) | undefined;

    const giveUp = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new StartTimeoutError(this.startMs)), this.startMs);
      stop = () => reject(new AbortedError());
      signal?.addEventListener("abort", stop, { once: true });
    });

    const sequence = this.startSequence(live, link, request, workdir);
    sequence.catch(() => {});

    try {
      const how = await Promise.race([sequence, giveUp]);
      this.live.set(key, live);
      return { live, how };
    } catch (error) {
      if (error instanceof Error) (error as Error & { stderrTail?: string }).stderrTail = live.stderrTail;
      await live.close().catch(() => {});
      removeWorkdir(this.deps.dataDir, request.conversationId);
      throw error;
    } finally {
      clearTimeout(timer);
      if (stop) signal?.removeEventListener("abort", stop);
    }
  }

  private async startSequence(live: LiveSession, link: Link, request: OpenRequest, workdir: string): Promise<"loaded" | "new"> {
    link.setCredentials(request.credentials);
    await live.start(this.launch(request, workdir), link);

    const transport = request.transport ?? this.deps.transportFor?.(request.descriptor) ?? request.descriptor.mcp;
    const how = await live.openSession(await this.mcpServers(link, live, transport), request.systemPrompt, this.storedFor(request));
    this.deps.store.set(request.conversationId, { harness: request.descriptor.id, sessionId: live.sessionId });
    return how;
  }

  private storedFor(request: OpenRequest): string | undefined {
    const stored = this.deps.store.get(request.conversationId);
    return request.descriptor.capabilities.loadSession && stored?.harness === request.descriptor.id ? stored.sessionId : undefined;
  }

  private launch(request: OpenRequest, workdir: string): ConstructorParameters<typeof AcpClient>[0] {
    return buildLaunch({ dataDir: this.deps.dataDir, env: this.deps.env(), descriptor: request.descriptor, executable: request.executable, cwd: workdir, killGraceMs: this.killGraceMs });
  }

  // The MCP server the harness is given, under the session's own random name: a stdio proxy it starts, or the runner's loopback HTTP server with this session's secret.
  private async mcpServers(link: Link, live: LiveSession, transport: "stdio" | "http"): Promise<unknown[]> {
    if (transport === "http") {
      const registration = (await this.deps.channel.http()).register(link, this.deps.origin);
      live.onClose(registration.close);
      return [{ type: "http", name: live.serverName, url: registration.url, headers: registration.headers }];
    }

    const { command, args } = this.deps.proxy;
    return [{ name: live.serverName, command, args: [...args, "mcp-proxy", "--socket", this.deps.channel.address, "--origin", this.deps.origin, "--nonce", link.nonce], env: [] }];
  }

  private drop(key: string, live: LiveSession): Promise<void> {
    return this.exclusive(key, () => this.dropNow(key, live));
  }

  private async dropNow(key: string, live: LiveSession): Promise<void> {
    if (this.live.get(key) === live) this.live.delete(key);

    await live.close();
    removeWorkdir(this.deps.dataDir, live.conversationId);
  }
}
