// Test rig: a real Runner (and real session pool, proxy, channel) against the fake Squid and a scripted fake harness.

import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Runner, type RunnerResult } from "../runner.ts";
import { SquidApi } from "../api.ts";
import { buildCatalogue } from "../catalogue.ts";
import { HarnessSessions } from "../session.ts";
import { TokenChannel } from "../channel.ts";
import { SessionStore } from "../store.ts";
import { probeHarness } from "../probe.ts";
import { recordingOut } from "../ui.ts";
import type { Settings } from "../worker.ts";
import { FakeSquid, type Run } from "./fake-squid.ts";
import { fakeDescriptor, nodeEnv, tempDir, writeScript, type Script } from "./harness-fixture.ts";

const main = join(dirname(fileURLToPath(import.meta.url)), "..", "main.ts");

export const fastSettings: Partial<Settings> = { pollSeconds: 1, heartbeatMs: 100, batchMs: 30, backoffScale: 0.01, cancelGraceMs: 600, presenceMs: 3_600_000, wakeCheckMs: 3_600_000 };

export type Started = { runner: Runner; sessions: HarnessSessions; out: ReturnType<typeof recordingOut>; abort: () => void; stop: () => Promise<RunnerResult>; done: Promise<RunnerResult>; channel: TokenChannel; revokedCalls: number[] };

export async function makeRig(t: { after: (fn: () => unknown) => void }, script: Script, options: { descriptor?: Record<string, unknown>; settings?: Partial<Settings>; idleMs?: number; startMs?: number; killGraceMs?: number; realProbe?: boolean } = {}) {
  const dir = tempDir();
  const harness = writeScript(dir, script);
  const squid = await FakeSquid.start();
  const descriptor = fakeDescriptor(harness.script, options.descriptor);
  const catalogue = buildCatalogue([descriptor]);
  const started: Started[] = [];

  async function launch(over: { server?: string; token?: string; settings?: Partial<Settings>; deps?: Record<string, unknown> } = {}): Promise<Started> {
    const channel = await TokenChannel.start();
    const out = recordingOut();
    const api = new SquidApi({ server: over.server ?? squid.url, token: over.token ?? squid.runnerToken, version: "0.1.0" });
    const sessions = new HarnessSessions({ dataDir: dir, channel, store: new SessionStore(dir), env: () => ({ ...process.env, ...nodeEnv, AWS_SECRET_ACCESS_KEY: "must-not-leak" }), proxy: { command: process.execPath, args: [main] }, origin: api.server.origin, idleMs: options.idleMs, startMs: options.startMs, killGraceMs: options.killGraceMs, onRefused: (id, tool) => out.event(`refused ${tool}`) });
    const revokedCalls: number[] = [];
    const runner = new Runner({ api, catalogue, sessions, out, identity: { name: "Test Computer", platform: "test-x64", version: "0.1.0" }, env: () => ({ ...process.env, ...nodeEnv }), settings: { ...fastSettings, ...options.settings, ...over.settings }, probe: options.realProbe ? (d, e) => probeHarness({ dataDir: dir, env: () => ({ ...process.env, ...nodeEnv }), startMs: options.startMs ?? 5000, killGraceMs: options.killGraceMs }, d, e) : async () => ({ ok: true }), onRevoked: () => void revokedCalls.push(Date.now()), ...over.deps });
    const controller = new AbortController();
    const done = runner.run(controller.signal);
    done.catch(() => {});

    const handle: Started = { runner, sessions, out, channel, revokedCalls, done, abort: () => controller.abort(), stop: async () => { controller.abort(); try { return await done; } finally { channel.close(); } } };
    started.push(handle);
    return handle;
  }

  t.after(async () => {
    for (const handle of started) await handle.stop().catch(() => {});
    await squid.stop().catch(() => {});
  });

  const finished = (run: Run, count = 1) => squid.until(() => squid.record(run.id).finishes.length >= count, `run ${run.id.slice(0, 8)} to finish ${count}x`);
  const workdirs = () => (existsSync(join(dir, "work")) ? readdirSync(join(dir, "work")) : []);

  return { dir, squid, harness, catalogue, launch, finished, workdirs, descriptor };
}

export const say = (...texts: string[]): Script => ({ turns: [{ steps: texts.map((text) => ({ text })) }] });
export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
