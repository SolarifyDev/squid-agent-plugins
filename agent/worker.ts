// One run, from the moment Squid hands it over to its finish call: check it, open the harness session, give the harness the person's message,
// send its text back in small batches, answer Cancelling and Lost, report how it ended. Squid learns of tool calls and approvals from its own /mcp,
// so the runner reports text and the way the turn ended, and nothing else of substance.

import { SquidApi, ApiError, mcpUrlFor, RunnerRevokedError, AbortedError, retrying, type WorkRun, type FinishBody, type RunState } from "./api.ts";
import { classifyFailure, stopReasonOutcome, type ErrorKind, type Failure, type Outcome } from "./failures.ts";
import { runCommand } from "./command.ts";
import { TextBatcher } from "./batcher.ts";
import { assertGuid } from "./workdir.ts";
import { shortId, type Out } from "./ui.ts";
import { type Catalogue, type Descriptor, type Detected } from "./catalogue.ts";
import { StoppedByItselfError, TripwireError, type HarnessSessions, type LiveSession, type TurnResult } from "./session.ts";

export type Settings = { pollSeconds: number; heartbeatMs: number; maxRuns: number; presenceMs: number; batchMs: number; batchChars: number; cancelGraceMs: number; wakeCheckMs: number; wakeGapMs: number; backoffScale: number; toolFlushMs: number; signInRecheckMs: number; approvalGraceMs: number };

export const defaultSettings: Settings = { pollSeconds: 25, heartbeatMs: 3000, maxRuns: 3, presenceMs: 5 * 60_000, batchMs: 300, batchChars: 400, cancelGraceMs: 10_000, wakeCheckMs: 5_000, wakeGapMs: 20_000, backoffScale: 1, toolFlushMs: 3000, signInRecheckMs: 30_000, approvalGraceMs: 5000 };

export class RunRejected extends Error {
  readonly kind: ErrorKind;

  constructor(kind: ErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}

class TextTooLongError extends Error {}

// Says once when Squid cannot be reached and once when it can again, however many calls fail in between.
export class Connectivity {
  private online = true;
  private readonly out: Out;

  constructor(out: Out) {
    this.out = out;
  }

  failed(error: Error): void {
    if (!this.online) return;

    this.online = false;
    this.out.event(`${error.message}. Still trying; answers already started are kept.`);
  }

  ok(): void {
    if (this.online) return;

    this.online = true;
    this.out.event("Squid is reachable again.");
  }
}

export type WorkerDeps = {
  api: SquidApi;
  sessions: HarnessSessions;
  catalogue: Catalogue;
  out: Out;
  settings: Settings;
  link: Connectivity;
  detect: (descriptor: Descriptor) => Promise<Detected>;
  onSignedOut: (descriptor: Descriptor) => void;
  onTripwire: (descriptor: Descriptor, what: string) => void;
  halt: AbortSignal;
  abandon: AbortSignal;
  onRevoked: () => void;
};

type Plan = { descriptor: Descriptor; detected: Detected; executable: string };
type Verdict = Outcome & { usage: TurnResult["usage"] };

// ── What the harness is told ─────────────────────────────────────────

// The text of the first prompt in a session that has no memory of the conversation: Squid's own history, and the system prompt when the harness has no slot for it.
export function buildPrompt(run: WorkRun, descriptor: Descriptor, how: "new" | "loaded" | "reused"): string {
  if (how !== "new") return run.input.text;

  const parts: string[] = [];
  if (descriptor.systemPrompt.kind === "firstPrompt") parts.push(`Instructions for this conversation:\n${run.systemPrompt}`);

  if (run.history.length > 0) parts.push(`The conversation so far:\n${run.history.map((turn) => `${turn.role === "assistant" ? "Assistant" : "User"}: ${turn.text}`).join("\n\n")}`);
  if (parts.length === 0) return run.input.text;

  return `${parts.join("\n\n")}\n\nNow the person writes:\n${run.input.text}`;
}

export function signInSentence(descriptor: Descriptor): string {
  return `Not signed in for Squid yet. Run \`${runCommand} sign-in ${descriptor.id}\` on that computer`;
}

const hints: Partial<Record<ErrorKind, string>> = {
  HarnessNotSignedIn: "Run the sign-in command on this computer, then ask again.",
  HarnessLimitReached: "The tool's own usage limit was reached; try again later.",
  HarnessUnavailable: "Check that the tool is installed and works from a terminal."
};

// ── The worker ───────────────────────────────────────────────────────

export class RunWorker {
  private readonly run: WorkRun;
  private readonly deps: WorkerDeps;
  private readonly label: string;
  private readonly lost = new AbortController();
  private readonly batcher: TextBatcher;
  private status: "Running" | "Cancelling" | "Lost" = "Running";
  private cancelReason = "Squid asked to stop";
  private live: LiveSession | undefined;
  private released = false;
  private plan: Plan | undefined;
  private readonly opening = new AbortController();
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private killTimer: NodeJS.Timeout | undefined;
  // Squid said a plan waits for the person: the turn gets a short grace to end by itself, then it is cancelled and its later text is dropped.
  private approvalSeen = false;
  private approvalTimer: NodeJS.Timeout | undefined;
  private muted = false;
  private turnEnded = false;
  private beating = false;
  private inflight: Promise<void> | undefined;
  private tooLong = false;
  private revoked = false;
  private readonly onHalt = () => this.requestCancel("this computer is stopping");

  constructor(run: WorkRun, deps: WorkerDeps) {
    this.run = run;
    this.deps = deps;
    this.label = `conversation ${shortId(run.conversationId)}`;
    this.batcher = new TextBatcher({ send: (seq, text) => this.sendText(seq, text), flushMs: deps.settings.batchMs, flushChars: deps.settings.batchChars });
  }

  async execute(): Promise<void> {
    this.deps.halt.addEventListener("abort", this.onHalt, { once: true });
    if (this.deps.halt.aborted) this.onHalt();

    try {
      const plan = (this.plan = await this.validate());
      this.deps.out.event(`Question received (${this.label}). Answering with ${plan.descriptor.displayName}${plan.detected.version ? ` ${plan.detected.version}` : ""}.`);
      this.startHeartbeat();
      await this.finish(await this.answer(plan), plan);
    } catch (error) {
      await this.fail(error);
    } finally {
      this.cleanup();
    }
  }

  // The runner was revoked: stop the harness and send nothing more for this run.
  revoke(): void {
    this.revoked = true;
    this.markLost();
  }

  // A newer attempt of this run now holds it: this one stops quietly and sends nothing more.
  supersede(): void {
    this.revoked = true;
    this.markLost();
  }

  // Sends a heartbeat now, for a computer that has just woken up.
  pulse(): void {
    void this.beat();
  }

  // ── Checking the run ───────────────────────────────────────────────

  // Nothing the server sends can choose a command, argument, path, environment variable or URL: the harness is looked up in the local catalogue,
  // ids must be GUIDs, and the MCP address is never read from the run (it is the paired server's own /mcp).
  private async validate(): Promise<Plan> {
    const run = this.run;
    assertGuid("conversationId", run.conversationId);
    if (!Number.isInteger(run.attempt) || run.attempt < 1) throw new RunRejected("HarnessFailed", "Squid sent a run without a valid attempt number");
    if (typeof run.runToken !== "string" || run.runToken === "" || typeof run.input?.text !== "string") throw new RunRejected("HarnessFailed", "Squid sent a run that is missing its token or its message");

    const descriptor = typeof run.harness === "string" ? this.deps.catalogue.get(run.harness) : undefined;
    if (!descriptor) throw new RunRejected("HarnessUnavailable", `This computer has no "${String(run.harness).slice(0, 40)}" harness set up`);

    const detected = await this.deps.detect(descriptor);
    if (detected.needsSignIn) throw new RunRejected("HarnessNotSignedIn", signInSentence(descriptor));
    if (detected.action === "check") throw new RunRejected("HarnessUnavailable", `${descriptor.displayName} has not passed the safety check yet. Run \`${runCommand} check ${descriptor.id}\` on that computer`);
    if (detected.action === "install-adapter") throw new RunRejected("HarnessUnavailable", `${descriptor.displayName} needs its adapter installed. Run \`${runCommand} install ${descriptor.id}\` on that computer`);
    if (!detected.ready || !detected.executable) throw new RunRejected("HarnessUnavailable", detected.problem ?? `${descriptor.displayName} is not ready`);

    return { descriptor, detected, executable: detected.executable };
  }

  // ── Answering ──────────────────────────────────────────────────────

  private async answer(plan: Plan): Promise<Verdict | undefined> {
    const { run, deps } = this;
    const opened = await deps.sessions.open({ conversationId: run.conversationId, descriptor: plan.descriptor, executable: plan.executable, systemPrompt: run.systemPrompt, credentials: { runToken: run.runToken, mcpUrl: mcpUrlFor(deps.api.server), spaceId: run.space?.id ?? 0 } }, this.opening.signal);
    this.live = opened.live;

    if (this.status !== "Running") return { outcome: "cancelled", error: null, usage: null };

    const result = await opened.live.runTurn(buildPrompt(run, plan.descriptor, opened.how), (text) => { if (!this.muted) this.batcher.push(text); }, () => this.batcher.settle(deps.settings.toolFlushMs)).then((turn) => ({ turn }), (error) => ({ error }));
    this.turnEnded = true;
    clearTimeout(this.approvalTimer);
    await this.askIfFailedAfterApply(result);
    await this.drain();

    if (this.status === "Lost") return undefined;
    return this.verdict(result, opened.live);
  }

  private verdict(result: { turn?: TurnResult; error?: unknown }, live: LiveSession): Verdict {
    if (this.tooLong) return { outcome: "failed", error: { kind: "HarnessFailed", message: "The answer is longer than Squid accepts" }, usage: null };
    if (this.status === "Cancelling") return { outcome: "cancelled", error: null, usage: result.turn?.usage ?? null };
    if (result.error instanceof TripwireError) return { outcome: "failed", error: this.tripwireFailure(result.error), usage: null };
    if (this.approvalSeen) return this.waitingForApproval(result, live);
    if (result.error instanceof StoppedByItselfError) return { outcome: "failed", error: { kind: "HarnessFailed", message: `${this.plan?.descriptor.displayName ?? "The tool"} stopped by itself (only \"Operation cancelled by user\"), so there is no answer. Try again; if it keeps happening, update the tool.`.slice(0, 190) }, usage: null };
    if (result.error) return { outcome: "failed", error: this.withHint(classifyFailure(result.error, live.stderrTail)), usage: null };

    const turn = result.turn as TurnResult;
    return { ...stopReasonOutcome(turn.stopReason), usage: turn.usage };
  }

  // The plan waits for the person, so however the turn ended the attempt is completed: a failure would throw the approval away. A signed-out tool is still marked.
  private waitingForApproval(result: { turn?: TurnResult; error?: unknown }, live: LiveSession): Verdict {
    if (result.error && !(result.error instanceof StoppedByItselfError)) this.withHint(classifyFailure(result.error, live.stderrTail));

    return { outcome: "completed", error: null, usage: result.turn?.usage ?? null };
  }

  // The tool ran something without asking: the run ends as failed, in a plain sentence, and the harness must pass the check again.
  private tripwireFailure(error: TripwireError): Failure {
    if (this.plan) this.deps.onTripwire(this.plan.descriptor, error.what);
    return { kind: "HarnessFailed", message: `The tool stopped: ${error.what}. Run \`${runCommand} check ${this.plan?.descriptor.id ?? ""}\` on that computer`.slice(0, 190) };
  }

  // A harness that is signed out in its private directory (it may be signed in elsewhere, for the person's own use) says what to run; the server keeps only 200 characters.
  private withHint(failure: Failure): Failure {
    if (!this.plan || failure.kind !== "HarnessNotSignedIn") return failure;

    this.deps.onSignedOut(this.plan.descriptor);
    return { kind: failure.kind, message: signInSentence(this.plan.descriptor) };
  }

  // The session goes back to the pool exactly once; after that this worker never touches it again, so a late answer cannot cancel the conversation's next run.
  private releaseSession(): void {
    const live = this.live;
    if (!live || this.released) return;

    this.released = true;
    this.live = undefined;
    this.deps.sessions.release(live);
  }

  private async drain(): Promise<void> {
    try {
      await this.batcher.drain();
    } catch (error) {
      if (error instanceof TextTooLongError) this.tooLong = true;
      else if (!(error instanceof AbortedError)) throw error;
    }
  }

  // ── Telling Squid ──────────────────────────────────────────────────

  private get signal(): AbortSignal {
    return AbortSignal.any([this.lost.signal, this.deps.abandon]);
  }

  private async sendText(seq: number, text: string): Promise<void> {
    try {
      const state = await retrying(() => this.deps.api.text(this.run.id, { attempt: this.run.attempt, seq, text }, this.signal), { signal: this.signal, onRetry: (error) => this.deps.link.failed(error), scale: this.deps.settings.backoffScale });
      this.deps.link.ok();
      this.observe(state);
    } catch (error) {
      throw this.callFailed(error);
    }
  }

  // What a failed call to Squid means for this run.
  private callFailed(error: unknown): Error {
    if (error instanceof RunnerRevokedError) return this.wasRevoked();
    if (error instanceof ApiError && [404, 409, 410].includes(error.status)) return this.markLost();
    if (error instanceof ApiError && error.status === 413) return new TextTooLongError("The answer is longer than Squid accepts");

    return error as Error;
  }

  private wasRevoked(): Error {
    this.revoked = true;
    this.deps.onRevoked();
    return this.markLost();
  }

  private markLost(): Error {
    if (this.status === "Lost") return new AbortedError();

    this.status = "Lost";
    this.lost.abort();
    this.opening.abort();
    this.live?.cancel();
    this.armKill();
    return new AbortedError();
  }

  private requestCancel(reason: string): void {
    if (this.status !== "Running") return;

    this.status = "Cancelling";
    this.cancelReason = reason;
    this.opening.abort();
    this.live?.cancel();
    this.armKill();
  }

  // A harness that ignores session/cancel is stopped for good after a grace period.
  private armKill(): void {
    this.killTimer ??= setTimeout(() => void this.live?.close(), this.deps.settings.cancelGraceMs);
  }

  private observe(state: RunState | undefined): void {
    if (this.released) return;
    if (state?.status === "Lost") this.markLost();
    else if (state?.status === "Cancelling") this.requestCancel("Squid asked to stop");
    else if (state?.status === "Running" && state.awaitingApproval === true) this.startApprovalGrace();
  }

  // A tool that fails within one heartbeat of the apply (rate limited at once) ends before Squid's flag was seen: ask once, with an answer requested after the turn ended.
  private async askIfFailedAfterApply(result: { turn?: TurnResult; error?: unknown }): Promise<void> {
    if (!result.error || result.error instanceof TripwireError || this.approvalSeen || this.status !== "Running") return;

    await this.inflight;
    void this.beat();
    await this.inflight;
  }

  private startApprovalGrace(): void {
    if (this.approvalSeen) return;

    this.approvalSeen = true;
    if (this.turnEnded) return;

    this.approvalTimer = setTimeout(() => this.endTurnForApproval(), this.deps.settings.approvalGraceMs);
  }

  // Nobody asked to stop, so the status stays Running; only the tool's turn is ended, and what it says from now on is not shown.
  private endTurnForApproval(): void {
    if (this.released || this.status !== "Running" || !this.live) return;

    this.muted = true;
    this.live.cancel();
    this.armKill();
  }

  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => void this.beat(), this.deps.settings.heartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  private beat(): Promise<void> {
    if (this.beating || this.status === "Lost") return Promise.resolve();

    this.beating = true;
    return (this.inflight = this.sendBeat());
  }

  private async sendBeat(): Promise<void> {
    try {
      this.observe(await this.deps.api.heartbeat(this.run.id, this.run.attempt, this.signal));
      this.deps.link.ok();
    } catch (error) {
      if (error instanceof RunnerRevokedError) this.wasRevoked();
      else if (error instanceof ApiError && [404, 409, 410].includes(error.status)) this.markLost();
      else if (error instanceof ApiError) this.deps.link.failed(error);
    } finally {
      this.beating = false;
    }
  }

  private async finish(verdict: Verdict | undefined, plan: Plan): Promise<void> {
    if (!verdict || this.status === "Lost") return this.reportLost();

    const body: FinishBody = { attempt: this.run.attempt, outcome: verdict.outcome, error: verdict.error, usage: verdict.usage, harnessVersion: plan.detected.version, model: this.live?.model ?? null };
    this.releaseSession();

    const answer = await this.sendFinish(body);
    if (answer) this.report(answer.status, verdict);
  }

  private async sendFinish(body: FinishBody): Promise<{ status: string } | undefined> {
    try {
      const answer = await retrying(() => this.deps.api.finish(this.run.id, body, this.deps.abandon), { signal: this.deps.abandon, onRetry: (error) => this.deps.link.failed(error), scale: this.deps.settings.backoffScale });
      this.deps.link.ok();
      return answer;
    } catch (error) {
      if (error instanceof RunnerRevokedError) this.wasRevoked();
      else if (!(error instanceof AbortedError)) this.deps.out.warn(`Could not report how ${this.label} ended: ${(error as Error).message}`);
      return undefined;
    }
  }

  // ── Saying what happened ───────────────────────────────────────────

  private report(status: string, verdict: Verdict): void {
    const out = this.deps.out;

    if (status === "Lost") return this.reportLost();
    if (status === "AwaitingApproval") return out.event(`Squid is waiting for your approval in the web page (${this.label}); the answer continues after you decide.`);
    if (verdict.outcome === "completed") return out.event(`Answer sent (${this.label}).`);
    if (verdict.outcome === "cancelled") return out.event(`Stopped (${this.label}): ${this.cancelReason}.`);

    const error = verdict.error as Failure;
    out.event(`The answer could not be completed (${this.label}): ${error.message}. ${hints[error.kind] ?? ""}`.trim());
  }

  private reportLost(): void {
    if (!this.revoked) this.deps.out.event(`Squid took this question back (${this.label}); stopped without sending anything more.`);
  }

  // The run could not even start, or something broke that is not the harness's doing.
  private async fail(error: unknown): Promise<void> {
    if (this.status === "Lost") return this.reportLost();

    const failure: Failure = error instanceof RunRejected ? { kind: error.kind, message: error.message } : this.withHint(classifyFailure(error, (error as { stderrTail?: string }).stderrTail ?? this.live?.stderrTail ?? ""));
    await this.drain().catch(() => {});

    const verdict: Verdict = this.status === "Cancelling" ? { outcome: "cancelled", error: null, usage: null } : { outcome: "failed", error: failure, usage: null };
    const body: FinishBody = { attempt: this.run.attempt, outcome: verdict.outcome, error: verdict.error, usage: null, harnessVersion: null, model: this.live?.model ?? null };
    this.releaseSession();

    const answer = await this.sendFinish(body);
    if (answer) this.report(answer.status, verdict);
  }

  private cleanup(): void {
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.killTimer);
    clearTimeout(this.approvalTimer);
    this.batcher.stop();
    this.deps.halt.removeEventListener("abort", this.onHalt);
    if (this.status === "Lost") this.releaseSession();
  }
}
