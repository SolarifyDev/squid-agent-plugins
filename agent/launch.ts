// How a harness process is started: its own arguments, the ones that isolate it and switch its local tools off, an environment from the short
// allow list plus the descriptor's own, the settings files the descriptor wants in the harness's own directory, and an adapter started by path.
// One place for the session pool, the readiness probe and the safety check, so all three start the harness the same way.

import { homedir } from "node:os";
import { adapterEntry, isBundledTool } from "./adapters.ts";
import { launchSpec, writeHarnessFiles, type Descriptor } from "./catalogue.ts";
import { harnessEnvironment } from "./env.ts";
import { harnessHomeOf } from "./workdir.ts";
import type { Launch } from "./acp.ts";

export type LaunchOptions = { dataDir: string; env: Record<string, string | undefined>; descriptor: Descriptor; executable: string; cwd: string; killGraceMs?: number };

export function buildLaunch(options: LaunchOptions): Launch {
  const { descriptor, executable } = options;
  const home = harnessHomeOf(options.dataDir, descriptor.id);
  const spec = launchSpec(descriptor, executable, home, isBundledTool(options.dataDir, descriptor, executable));
  const env = { ...harnessEnvironment(options.env, descriptor.envPass), ...spec.env };
  writeHarnessFiles(descriptor, home, executable, { realHome: options.env.HOME ?? homedir() });

  if (!descriptor.adapter) return { command: spec.command, args: spec.args, env, cwd: options.cwd, killGraceMs: options.killGraceMs };

  const entry = adapterEntry(options.dataDir, descriptor);
  if (!entry) throw new Error(`the ${descriptor.displayName} adapter is not installed`);

  return { command: process.execPath, args: [entry, ...spec.args], env, cwd: options.cwd, killGraceMs: options.killGraceMs };
}
