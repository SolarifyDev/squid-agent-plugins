// One harness process and one ACP session per conversation.
// A session starts with the descriptor's own settings (rule 1), an environment from the allow list (rule 5) and a fresh empty folder (rule 6);
// it answers the harness's permission requests with the policy (rules 2 and 3) and nudges an empty turn once after a rejection (rule 4).
// A process in use stays alive; an idle one is closed after a few minutes and a later run loads the session again.

import { AcpClient, AcpError, AcpExitError } from "./acp.ts";
import { launchSpec, systemPromptParams, type Catalogue, type Descriptor } from "./catalogue.ts";
import { harnessEnvironment } from "./env.ts";
import { decidePermission, squidServerName, type PermissionContext } from "./permissions.ts";
import { assertGuid, createWorkdir, removeWorkdir } from "./workdir.ts";
import type { Credentials, Link, TokenChannel } from "./channel.ts";
import type { SessionStore } from "./store.ts";

export type OpenRequest = { conversationId: string; descriptor: Descriptor; executable: string; systemPrompt: string; credentials: Credentials };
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
  onRefused?: (conversationId: string, toolName: string) => void;
};

const defaultIdleMs = 5 * 60_000;

// Rule 4: said once, in the harness's own turn, after a refusal ended it without an answer.
export const nudgeText = "Only Squid's tools exist here: there are no files, shell, browser or web. Answer the person using the Squid tools only, and say plainly what cannot be done with them.";

// ── A live session ───────────────────────────────────────────────────

type TurnState = { permissions: PermissionContext; refused: number; textChars: number; nudged: boolean; onText: (text: string) => void };

export class LiveSession {
  readonly conversationId: string;
  readonly descriptor: Descriptor;
  readonly workdir: string;
  sessionId = "";
  model: string | null = null;
  idleTimer: NodeJS.Timeout | undefined;
  private acp!: AcpClient;
  private link!: Link;
  private loading = false;
  private agentLoads = false;
  private turn: TurnState | undefined;
  private readonly onRefused: (conversationId: string, toolName: string) => void;

  constructor(conversationId: string, descriptor: Descriptor, workdir: string, onRefused: (conversationId: string, toolName: string) => void) {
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

  get stderrTail(): string {
    return this.acp.stderrTail;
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
    if (update?.sessionUpdate !== "agent_message_chunk" || update.content?.type !== "text" || typeof update.content.text !== "string") return;

    this.turn?.onText(update.content.text);
    if (this.turn) this.turn.textChars += update.content.text.length;
  }

  private async onRequest(method: string, params: any): Promise<unknown> {
    if (method !== "session/request_permission") throw new AcpError(-32601, "not supported");

    const turn = this.turn;
    const decision = turn ? decidePermission(params, turn.permissions) : { allow: false, optionId: this.rejectOptionOf(params), reason: "no turn" };

    if (!decision.allow) {
      if (turn) turn.refused++;
      this.onRefused(this.conversationId, String(params?.toolCall?.name ?? "a tool").slice(0, 60));
    }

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

  async runTurn(text: string, onText: (text: string) => void): Promise<TurnResult> {
    this.turn = { permissions: { shape: this.descriptor.permissions.mcpTool, serverName: squidServerName, seen: new Set() }, refused: 0, textChars: 0, nudged: false, onText };

    try {
      let result = await this.prompt(text);
      if (this.shouldNudge(result.stopReason)) result = this.add(result, await this.nudge());
      return result;
    } finally {
      this.turn = undefined;
    }
  }

  private async prompt(text: string): Promise<TurnResult> {
    const result = await this.acp.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text }] });
    const usage = result?.usage;

    return { stopReason: String(result?.stopReason ?? "end_turn"), usage: this.descriptor.capabilities.usage && usage ? { inputTokens: Number(usage.inputTokens ?? 0), outputTokens: Number(usage.outputTokens ?? 0) } : null };
  }

  private shouldNudge(stopReason: string): boolean {
    const turn = this.turn as TurnState;
    return this.descriptor.capabilities.endsTurnOnRejection && stopReason === "end_turn" && turn.refused > 0 && turn.textChars === 0 && !turn.nudged;
  }

  private nudge(): Promise<TurnResult> {
    (this.turn as TurnState).nudged = true;
    return this.prompt(nudgeText);
  }

  private add(first: TurnResult, second: TurnResult): TurnResult {
    const usage = first.usage && second.usage ? { inputTokens: first.usage.inputTokens + second.usage.inputTokens, outputTokens: first.usage.outputTokens + second.usage.outputTokens } : (second.usage ?? first.usage);
    return { stopReason: second.stopReason, usage };
  }

  cancel(): void {
    if (this.descriptor.capabilities.cancel) this.acp.notify("session/cancel", { sessionId: this.sessionId });
    else this.acp.kill();
  }

  async close(): Promise<void> {
    clearTimeout(this.idleTimer);
    this.link.close();
    this.acp.kill();
    await this.acp.exited;
  }
}

// ── The pool ─────────────────────────────────────────────────────────

export class HarnessSessions {
  private readonly deps: SessionsDeps;
  private readonly live = new Map<string, LiveSession>();
  private readonly idleMs: number;

  constructor(deps: SessionsDeps) {
    this.deps = deps;
    this.idleMs = deps.idleMs ?? defaultIdleMs;
  }

  get size(): number {
    return this.live.size;
  }

  async open(request: OpenRequest): Promise<Opened> {
    const key = assertGuid("conversationId", request.conversationId);
    const existing = this.live.get(key);

    if (existing?.alive && existing.descriptor.id === request.descriptor.id) {
      clearTimeout(existing.idleTimer);
      existing.begin(request.credentials);
      return { live: existing, how: "reused" };
    }

    if (existing) await this.drop(key, existing);
    return this.start(key, request);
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

  private async start(key: string, request: OpenRequest): Promise<Opened> {
    const workdir = createWorkdir(this.deps.dataDir, request.conversationId);
    const link = this.deps.channel.register();
    const live = new LiveSession(key, request.descriptor, workdir, (id, tool) => this.deps.onRefused?.(id, tool));

    try {
      link.setCredentials(request.credentials);
      await live.start(this.launch(request, workdir), link);
      const how = await live.openSession(this.mcpServers(link), request.systemPrompt, this.storedFor(request));
      this.deps.store.set(request.conversationId, { harness: request.descriptor.id, sessionId: live.sessionId });
      this.live.set(key, live);
      return { live, how };
    } catch (error) {
      await live.close().catch(() => {});
      removeWorkdir(this.deps.dataDir, request.conversationId);
      throw error;
    }
  }

  private storedFor(request: OpenRequest): string | undefined {
    const stored = this.deps.store.get(request.conversationId);
    return request.descriptor.capabilities.loadSession && stored?.harness === request.descriptor.id ? stored.sessionId : undefined;
  }

  private launch(request: OpenRequest, workdir: string): ConstructorParameters<typeof AcpClient>[0] {
    const spec = launchSpec(request.descriptor, request.executable);
    const env = { ...harnessEnvironment(this.deps.env(), request.descriptor.envPass), ...spec.env };

    return { command: spec.command, args: spec.args, env, cwd: workdir };
  }

  private mcpServers(link: Link): unknown[] {
    const { command, args } = this.deps.proxy;
    return [{ name: squidServerName, command, args: [...args, "mcp-proxy", "--socket", this.deps.channel.address, "--origin", this.deps.origin, "--nonce", link.nonce], env: [] }];
  }

  private async drop(key: string, live: LiveSession): Promise<void> {
    if (this.live.get(key) === live) this.live.delete(key);

    await live.close();
    removeWorkdir(this.deps.dataDir, live.conversationId);
  }
}
