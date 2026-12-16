// Adapters: Claude Code and Codex speak ACP through separate npm packages. A descriptor names the package, an exact version and its integrity;
// the runner installs it (after asking) into <dataDir>/adapters/<id>/<version> with install scripts off and the integrity checked, and starts it by path.
// No unpinned npx, and never a download without the person's say-so.

import { existsSync, readFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Adapter, Descriptor } from "./catalogue.ts";
import { execFile, type Exec } from "./secrets.ts";

export function adapterDir(dataDir: string, descriptor: Descriptor): string {
  const adapter = descriptor.adapter as Adapter;
  return join(dataDir, "adapters", descriptor.id, adapter.version);
}

// The script that starts the adapter, or undefined when it is not installed (or not as the descriptor pins it).
export function adapterEntry(dataDir: string, descriptor: Descriptor): string | undefined {
  const adapter = descriptor.adapter;
  if (!adapter) return undefined;

  const dir = adapterDir(dataDir, descriptor);
  const marker = join(dir, "installed.json");
  if (!existsSync(marker)) return undefined;

  try {
    const done = JSON.parse(readFileSync(marker, "utf8"));
    if (done.package !== adapter.package || done.version !== adapter.version || done.integrity !== adapter.integrity) return undefined;
  } catch {
    return undefined;
  }

  const entry = join(dir, "node_modules", ...adapter.package.split("/"), adapter.bin);
  return existsSync(entry) ? entry : undefined;
}

export type InstallResult = { ok: true } | { ok: false; message: string };

// The integrity npm recorded for the package we asked for, read from the lock file the install wrote.
function lockedIntegrity(dir: string, packageName: string): string | undefined {
  try {
    const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
    return lock.packages?.[`node_modules/${packageName}`]?.integrity;
  } catch {
    return undefined;
  }
}

// Installs the pinned adapter. The caller has already asked the person. Scripts are off (--ignore-scripts): nothing of the package or of its
// dependencies runs at install time. If the integrity is not the pinned one the install is removed again.
export async function installAdapter(options: { dataDir: string; descriptor: Descriptor; exec?: Exec; npm?: string }): Promise<InstallResult> {
  const adapter = options.descriptor.adapter as Adapter;
  const dir = adapterDir(options.dataDir, options.descriptor);
  const exec = options.exec ?? execFile;

  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "squid-agent-adapter", private: true }));

  try {
    const result = await exec(options.npm ?? (process.platform === "win32" ? "npm.cmd" : "npm"), ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--save-exact", "--package-lock", "--prefix", dir, `${adapter.package}@${adapter.version}`]);
    if (result.code !== 0) return failed(dir, `npm could not install ${adapter.package}@${adapter.version}`);
  } catch (error) {
    return failed(dir, `npm could not be run: ${(error as Error).message}`);
  }

  const integrity = lockedIntegrity(dir, adapter.package);
  if (integrity !== adapter.integrity) return failed(dir, `${adapter.package}@${adapter.version} is not the package this version of squid-agent was checked against (integrity differs); it was not installed`);

  writeFileSync(join(dir, "installed.json"), JSON.stringify({ package: adapter.package, version: adapter.version, integrity }));
  return adapterEntry(options.dataDir, options.descriptor) ? { ok: true } : failed(dir, `${adapter.package} has no ${adapter.bin}`);
}

function failed(dir: string, message: string): InstallResult {
  rmSync(dir, { recursive: true, force: true });
  return { ok: false, message };
}
