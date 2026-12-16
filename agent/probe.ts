// Is a harness ready to answer? Installed is not enough: it must also be signed in, in the runner's own isolated settings directory.
// The check starts the harness there, opens one session and stops it: no prompt is sent and Squid is not involved.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AcpClient } from "./acp.ts";
import { launchSpec, type Descriptor } from "./catalogue.ts";
import { harnessEnvironment } from "./env.ts";
import { classifyFailure } from "./failures.ts";
import { StartTimeoutError } from "./session.ts";
import { harnessHomeOf } from "./workdir.ts";

export type ProbeResult = { ok: true } | { ok: false; signedOut: boolean; message: string };
export type ProbeOptions = { dataDir: string; env: () => Record<string, string | undefined>; startMs?: number; killGraceMs?: number };

export const notSignedInProblem = "Not signed in for Squid yet";

export async function probeHarness(options: ProbeOptions, descriptor: Descriptor, executable: string): Promise<ProbeResult> {
  mkdirSync(join(options.dataDir, "probe"), { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(options.dataDir, "probe", "p-"));
  const spec = launchSpec(descriptor, executable, harnessHomeOf(options.dataDir, descriptor.id));
  const env = { ...harnessEnvironment(options.env(), descriptor.envPass), ...spec.env };
  const startMs = options.startMs ?? StartTimeoutError.defaultMs;
  const acp = new AcpClient({ command: spec.command, args: spec.args, env, cwd: dir, killGraceMs: options.killGraceMs }, { onNotification: () => {}, onRequest: async () => ({}) });
  let timer: NodeJS.Timeout | undefined;

  try {
    const opening = (async () => {
      await acp.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "squid-agent", version: "0.1.0" } });
      await acp.request("session/new", { cwd: dir, mcpServers: [] });
    })();
    opening.catch(() => {});

    await Promise.race([opening, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new StartTimeoutError(startMs)), startMs)))]);
    return { ok: true };
  } catch (error) {
    const failure = classifyFailure(error, acp.stderrSince(0));
    return { ok: false, signedOut: failure.kind === "HarnessNotSignedIn", message: failure.message };
  } finally {
    clearTimeout(timer);
    acp.kill();
    await Promise.race([acp.exited, new Promise((resolve) => setTimeout(resolve, 8000).unref?.())]);
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
