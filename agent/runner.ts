// The runner's main loop: announce this computer and its harnesses, long-poll for work, run up to three runs at once,
// notice when the computer has slept, and stop cleanly (cancel running work, close harnesses, remove folders).

import { SquidApi, RunnerRevokedError, AbortedError, retrying, type Harness, type Me } from "./api.ts";
import { detectHarness, type Catalogue, type Descriptor, type Detected } from "./catalogue.ts";
import { RunWorker, Connectivity, defaultSettings, type Settings } from "./worker.ts";
import type { HarnessSessions } from "./session.ts";
import type { Out } from "./ui.ts";

export const protocolVersion = 1;

export type RunnerDeps = {
  api: SquidApi;
  catalogue: Catalogue;
  sessions: HarnessSessions;
  out: Out;
  identity: { name: string; platform: string; version: string };
  env: () => Record<string, string | undefined>;
  settings?: Partial<Settings>;
  now?: () => number;
  onRevoked?: () => void | Promise<void>;
  // Runs `detect` for tests that do not want the real version commands.
  detect?: (descriptor: Descriptor) => Promise<Detected>;
};

export type RunnerResult = "stopped" | "revoked";

// A run being worked on: its attempt, the worker (not there yet while a newer attempt waits for an older one), and when it is over.
type Entry = { attempt: number; worker: RunWorker | undefined; done: Promise<void> };

// ── Sleep ────────────────────────────────────────────────────────────

// A timer that fires much later than it should means the computer was asleep (or frozen); `onWake` runs then.
export function watchForSleep(options: { now: () => number; intervalMs: number; gapMs: number; onWake: () => void }): { check: () => void; stop: () => void } {
  let last = options.now();

  const check = () => {
    const now = options.now();
    const gap = now - last;
    last = now;

    if (gap > options.gapMs) options.onWake();
  };

  const timer = setInterval(check, options.intervalMs);
  timer.unref?.();

  return { check, stop: () => clearInterval(timer) };
}

// ── The runner ───────────────────────────────────────────────────────

function toHarness(found: Detected): Harness {
  return { id: found.id, displayName: found.displayName, version: found.version, ready: found.ready, problem: found.problem };
}

export class Runner {
  private readonly deps: RunnerDeps;
  private readonly settings: Settings;
  private readonly link: Connectivity;
  private readonly workers = new Map<string, Entry>();
  private readonly abandon = new AbortController();
  private halt!: AbortSignal;
  private wake = new AbortController();
  private detected = new Map<string, Detected>();
  private announced = "";
  private revoked = false;

  constructor(deps: RunnerDeps) {
    this.deps = deps;
    this.settings = { ...defaultSettings, ...deps.settings };
    this.link = new Connectivity(deps.out);
  }

  async run(stop: AbortSignal): Promise<RunnerResult> {
    this.halt = stop;
    await this.refreshHarnesses();

    const me = await this.announce(stop);
    if (!me) return this.revoked ? "revoked" : "stopped";

    this.checkProtocol(me);
    this.banner(me);

    const watch = watchForSleep({ now: this.deps.now ?? Date.now, intervalMs: this.settings.wakeCheckMs, gapMs: this.settings.wakeGapMs, onWake: () => this.onWake() });
    const presence = setInterval(() => void this.refreshAndAnnounce(), this.settings.presenceMs);
    presence.unref?.();

    try {
      await this.loop(stop);
    } finally {
      watch.stop();
      clearInterval(presence);
      await this.shutdown();
    }

    return this.revoked ? "revoked" : "stopped";
  }

  // ── Presence ───────────────────────────────────────────────────────

  private async refreshHarnesses(): Promise<void> {
    const found = await Promise.all(this.deps.catalogue.all().map((descriptor) => this.detect(descriptor, true)));
    this.detected = new Map(found.map((f) => [f.id, f]));
  }

  private async detect(descriptor: Descriptor, fresh = false): Promise<Detected> {
    const cached = this.detected.get(descriptor.id);
    if (cached?.ready && !fresh) return cached;

    const found = await (this.deps.detect ?? ((d) => detectHarness(d, this.deps.env())))(descriptor);
    this.detected.set(descriptor.id, found);
    return found;
  }

  private body() {
    return { ...this.deps.identity, harnesses: [...this.detected.values()].map(toHarness) };
  }

  private async announce(stop: AbortSignal): Promise<Me | undefined> {
    const body = this.body();

    try {
      const me = await retrying(() => this.deps.api.announce(body, stop), { signal: stop, onRetry: (error) => this.link.failed(error), scale: this.settings.backoffScale });
      this.link.ok();
      this.announced = JSON.stringify(body);
      return me;
    } catch (error) {
      if (error instanceof AbortedError) return undefined;
      if (!(error instanceof RunnerRevokedError)) throw error;

      await this.markRevoked();
      return undefined;
    }
  }

  private async refreshAndAnnounce(): Promise<void> {
    await this.refreshHarnesses();
    if (JSON.stringify(this.body()) !== this.announced) await this.announce(this.halt).catch(() => {});
  }

  private checkProtocol(me: Me): void {
    if (me.minProtocol > protocolVersion) throw new Error(`This squid-agent speaks protocol ${protocolVersion} but this Squid server needs ${me.minProtocol} or newer. Update squid-agent and start it again.`);
  }

  private banner(me: Me): void {
    const { out, api, identity } = this.deps;
    const found = [...this.detected.values()];

    out.say(`Connected to ${api.server.origin} as ${me.owner}. This computer shows up in Squid as "${identity.name}".`);
    for (const harness of found.filter((f) => f.ready)) out.say(`Ready: ${harness.displayName}${harness.version ? ` ${harness.version}` : ""}`);
    for (const harness of found.filter((f) => !f.ready)) out.say(`Not ready: ${harness.displayName} (${harness.problem})`);
    if (!found.some((f) => f.ready)) out.say("No supported AI tool is ready on this computer, so Squid cannot use it yet. Install one, then start squid-agent again.");

    out.say(`Waiting for questions from Squid. Press Ctrl-C to stop.`);
  }

  // The computer slept: the long poll is probably dead, the runs' leases may have lapsed, and a harness may have appeared or gone.
  private onWake(): void {
    this.deps.out.event("This computer woke up; checking in with Squid again.");
    this.wake.abort();
    this.wake = new AbortController();
    for (const { worker } of this.workers.values()) worker?.pulse();
    void this.refreshHarnesses().then(() => this.announce(this.halt)).catch(() => {});
  }

  // ── Working ────────────────────────────────────────────────────────

  private async loop(stop: AbortSignal): Promise<void> {
    while (!stop.aborted && !this.revoked) {
      if (this.workers.size >= this.settings.maxRuns) {
        await this.slotFree(stop);
        continue;
      }

      const run = await this.poll(stop);
      if (run) this.start(run);
    }
  }

  private slotFree(stop: AbortSignal): Promise<void> {
    const stopped = new Promise<void>((resolve) => stop.addEventListener("abort", () => resolve(), { once: true }));
    return Promise.race([stopped, ...[...this.workers.values()].map((w) => w.done)]);
  }

  private async poll(stop: AbortSignal) {
    const signal = AbortSignal.any([stop, this.wake.signal]);

    try {
      const run = await retrying(() => this.deps.api.work(this.settings.pollSeconds, signal), { signal, onRetry: (error) => this.link.failed(error), scale: this.settings.backoffScale });
      this.link.ok();
      return run;
    } catch (error) {
      if (error instanceof AbortedError) return null;
      if (!(error instanceof RunnerRevokedError)) throw error;

      await this.markRevoked();
      return null;
    }
  }

  private start(run: Awaited<ReturnType<SquidApi["work"]>> & object): void {
    const current = this.workers.get(run.id);
    if (!current) return this.launch(run, undefined);
    if (run.attempt <= current.attempt) return;

    // The server gave the run to a newer attempt (a lease lapsed, perhaps in sleep) while the old worker is still stopping:
    // the old one is told to stop, and the newer one runs when it has, heartbeating meanwhile so the lease does not lapse again.
    current.worker?.supersede();
    this.launch(run, current);
  }

  private launch(run: Awaited<ReturnType<SquidApi["work"]>> & object, after: Entry | undefined): void {
    const entry: Entry = { attempt: run.attempt, worker: undefined, done: Promise.resolve() };
    this.workers.set(run.id, entry);
    entry.done = this.work(run, entry, after).catch((error) => this.deps.out.error(`A run failed unexpectedly: ${(error as Error).message}`)).finally(() => this.workers.get(run.id) === entry && this.workers.delete(run.id));
  }

  private async work(run: Awaited<ReturnType<SquidApi["work"]>> & object, entry: Entry, after: Entry | undefined): Promise<void> {
    if (after) await this.waitHeartbeating(run, after.done);
    if (this.revoked || this.workers.get(run.id) !== entry) return;

    entry.worker = new RunWorker(run, { api: this.deps.api, sessions: this.deps.sessions, catalogue: this.deps.catalogue, out: this.deps.out, settings: this.settings, link: this.link, detect: (descriptor) => this.detect(descriptor), halt: this.halt, abandon: this.abandon.signal, onRevoked: () => void this.markRevoked() });
    await entry.worker.execute();
  }

  private async waitHeartbeating(run: Awaited<ReturnType<SquidApi["work"]>> & object, previous: Promise<void>): Promise<void> {
    const beat = setInterval(() => void this.deps.api.heartbeat(run.id, run.attempt, this.abandon.signal).catch(() => {}), this.settings.heartbeatMs);
    try {
      await previous;
    } finally {
      clearInterval(beat);
    }
  }

  private async markRevoked(): Promise<void> {
    if (this.revoked) return;

    this.revoked = true;
    this.abandon.abort();
    for (const { worker } of this.workers.values()) worker?.revoke();
    this.deps.out.error("This computer was removed in Squid (its runner was revoked). Stopping and deleting the stored token. To connect again, create a new pairing code in Squid.");
    await this.deps.onRevoked?.();
  }

  // ── Stopping ───────────────────────────────────────────────────────

  private async shutdown(): Promise<void> {
    const pending = [...this.workers.values()].map((w) => w.done);

    if (pending.length > 0) {
      this.deps.out.event(`Stopping: cancelling ${pending.length} running ${pending.length === 1 ? "question" : "questions"}.`);
      const grace = new Promise<void>((resolve) => setTimeout(resolve, this.settings.cancelGraceMs + 5000).unref?.());
      await Promise.race([Promise.all(pending), grace]);
      this.abandon.abort();
      await Promise.race([Promise.all(pending), new Promise<void>((resolve) => setTimeout(resolve, 3000).unref?.())]);
    }

    await this.deps.sessions.closeAll();
  }
}
