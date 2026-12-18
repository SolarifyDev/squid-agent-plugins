// Adapters: Claude Code and Codex speak ACP through separate npm packages. A descriptor names the package, an exact version and its integrity, and a lock
// file pins everything else the package brings (harnesses/adapters/<id>/package-lock.json); the runner installs it (after asking) into
// <dataDir>/adapters/<id>/<version> with `npm ci`, install scripts off and every package's integrity checked, and starts it by path.
// An adapter that brings the tool itself (`adapter.tool`) uses it only when the person's own tool is not a version the descriptor supports.
// No unpinned npx, and never a download without the person's say-so.

import { existsSync, readFileSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { detectHarness, descriptorHash, type Adapter, type AdapterTool, type Descriptor, type Detected } from "./catalogue.ts";
import { CheckStore } from "./checks.ts";
import { chooseTool, rangeOfDependency, startedBadlyNote } from "./toolchoice.ts";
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
  if (adapter.tool && !resolveToolPath(dir, adapter.tool)) return undefined;

  return existsSync(entry) ? entry : undefined;
}

// Linux has glibc and musl builds; which one is the computer's is read the way the Claude SDK reads it: the glibc version is in the process report only on glibc.
function isMusl(): boolean {
  return process.platform === "linux" && !(process.report?.getReport() as any)?.header?.glibcVersionRuntime;
}

// The keys of `paths` to try, best first: `<platform>-<arch>` (on Linux the build for this libc first, the other as a fallback), then "*".
export function toolKeys(platform: string = process.platform, arch: string = process.arch, musl: boolean = isMusl()): string[] {
  const own = `${platform}-${arch}`;
  return [...(platform === "linux" ? (musl ? [`${own}-musl`, own] : [own, `${own}-musl`]) : [own]), "*"];
}

// Where the tool is inside the adapter's folder `dir`: the first of its paths for this computer that exists.
export function resolveToolPath(dir: string, tool: AdapterTool, keys: string[] = toolKeys()): string | undefined {
  return keys.map((key) => tool.paths[key]).filter((path) => path !== undefined).map((path) => join(dir, path)).find((path) => existsSync(path));
}

// The tool program the adapter brought, or undefined when the descriptor names none or it is not there.
export function adapterToolPath(dataDir: string, descriptor: Descriptor): string | undefined {
  const tool = descriptor.adapter?.tool;
  return tool ? resolveToolPath(adapterDir(dataDir, descriptor), tool) : undefined;
}

// The version of the tool the adapter brought: where its descriptor says (a field of a package.json that states it), else the nearest package.json above the
// tool, inside the adapter's folder. Never by running it.
export function ownToolVersion(dataDir: string, descriptor: Descriptor): string | undefined {
  const tool = adapterToolPath(dataDir, descriptor);
  const root = adapterDir(dataDir, descriptor);
  const stated = descriptor.adapter?.tool?.version;
  if (!tool) return undefined;
  if (stated) return readField(join(root, stated.file), stated.field);

  for (let dir = dirname(tool); dir.startsWith(root) && dir !== root; dir = dirname(dir)) {
    const version = readField(join(dir, "package.json"), "version");
    if (version) return version;
  }

  return undefined;
}

function readField(file: string, field: string): string | undefined {
  try {
    const value = JSON.parse(readFileSync(file, "utf8"))[field];
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

// How the bundled tool is run when `executable` is it ("node" or "direct"), undefined when it is not: the person's own.
export function bundledRun(dataDir: string, descriptor: Descriptor, executable: string | null): AdapterTool["run"] | undefined {
  return executable !== null && adapterToolPath(dataDir, descriptor) === executable ? descriptor.adapter?.tool?.run : undefined;
}

export const isBundledTool = (dataDir: string, descriptor: Descriptor, executable: string | null): boolean => bundledRun(dataDir, descriptor, executable) !== undefined;

// Detection of the person's tool, and the choice of the tool that answers: theirs when its version is one the descriptor supports, else the one the adapter brings
// (and a note that says how to get theirs supported). The chosen tool is `executable` and its version is `version`: that is what is shown, reported to Squid,
// started, signed in and recorded by a check. A tool that passed its check only as the bundled one stays the bundled one, unless `fresh` asks for a new choice.
export async function detectTool(dataDir: string, descriptor: Descriptor, env: Record<string, string | undefined>, options: { fresh?: boolean } = {}): Promise<Detected> {
  const found = await detectHarness(descriptor, env);
  if (!found.ready || (!descriptor.versions && !descriptor.adapter?.tool)) return found;

  const input = { name: descriptor.displayName, versions: descriptor.versions, upgrade: descriptor.upgrade, ownVersion: found.version, bundled: descriptor.adapter?.tool ? { version: ownToolVersion(dataDir, descriptor) } : undefined };
  const choice = chooseTool(input);
  if (choice.use === "none") return { ...found, ready: false, action: null, problem: choice.problem };

  const bundledAfterCheck = choice.use === "own" && input.bundled && !options.fresh && recordedBundled(dataDir, descriptor);
  if (choice.use === "own" && !bundledAfterCheck) return { ...found, tool: { kind: "own", note: undefined } };

  const note = choice.use === "bundled" ? choice.note : startedBadlyNote(input);
  const path = adapterToolPath(dataDir, descriptor);
  return path ? { ...found, executable: path, version: input.bundled?.version ?? found.version, tool: { kind: "bundled", note } } : { ...found, tool: { kind: "bundled", note, pending: true } };
}

// The last check of this harness on this computer passed with the tool the adapter brings.
function recordedBundled(dataDir: string, descriptor: Descriptor): boolean {
  const record = new CheckStore(dataDir).get(descriptor.id);
  return record?.at !== undefined && record.at > 0 && record.toolKind === "bundled" && record.adapterVersion === descriptor.adapter?.version && record.descriptorHash === descriptorHash(descriptor);
}

export type InstallResult = { ok: true } | { ok: false; message: string };

// The package.json an adapter is installed from, the same text when the lock is made and when it is used (npm ci needs the two to agree).
export function adapterPackageJson(adapter: Adapter): string {
  return `${JSON.stringify({ name: "squid-agent-adapter", private: true, dependencies: { [adapter.package]: adapter.version } }, null, 2)}\n`;
}

// Why a lock file is not the pinned one for this adapter, or undefined when it is: the adapter at exactly the descriptor's version and integrity,
// and an integrity for every package, so that npm checks each of them.
export function lockProblem(adapter: Adapter, lockText: string | undefined): string | undefined {
  if (!lockText) return `there is no lock file pinning what ${adapter.package} brings`;

  let lock: any;
  try {
    lock = JSON.parse(lockText);
  } catch {
    return "its lock file is not JSON";
  }

  const packages = lock?.packages as Record<string, any> | undefined;
  const entry = packages?.[`node_modules/${adapter.package}`];
  if (lock?.lockfileVersion !== 3 || !packages) return "its lock file is not an npm lockfileVersion 3 file";
  if (packages[""]?.dependencies?.[adapter.package] !== adapter.version) return `its lock file does not ask for ${adapter.package}@${adapter.version}`;
  if (entry?.version !== adapter.version || entry?.integrity !== adapter.integrity) return `its lock file does not pin ${adapter.package}@${adapter.version} with the descriptor's integrity`;

  const unchecked = Object.entries(packages).find(([name, one]) => name !== "" && !one.link && !one.integrity);
  return unchecked ? `its lock file has no integrity for ${unchecked[0]}` : undefined;
}

// The versions of the person's tool the adapter works with, from what the adapter package itself depends on (codex-acp asks for @openai/codex ^0.177.4:
// ">=0.177.4 <0.178.0"). The tool package is the tool's `rangePackage`. Undefined when there is none or the dependency is not understood.
export function toolVersionsFromLock(adapter: Adapter, lockText: string): string | undefined {
  const toolPackage = adapter.tool?.rangePackage;
  if (!toolPackage) return undefined;

  try {
    const dependency = JSON.parse(lockText).packages?.[`node_modules/${adapter.package}`]?.dependencies?.[toolPackage];
    return typeof dependency === "string" ? rangeOfDependency(dependency) : undefined;
  } catch {
    return undefined;
  }
}

// Why the paths of the tool the adapter brings do not fit its lock file: each must lie in a package the lock has.
export function toolProblem(adapter: Adapter, lockText: string): string | undefined {
  const packages = JSON.parse(lockText).packages ?? {};
  const missing = Object.values(adapter.tool?.paths ?? {}).find((path) => !packages[/^(node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(path)?.[1] ?? ""]);
  return missing ? `the tool path ${missing} is not in a package of its lock file` : undefined;
}

// The integrity npm recorded for the package we asked for, read from the lock file the install used.
function lockedIntegrity(dir: string, packageName: string): string | undefined {
  try {
    const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
    return lock.packages?.[`node_modules/${packageName}`]?.integrity;
  } catch {
    return undefined;
  }
}

// Installs the pinned adapter from its lock file. The caller has already asked the person. Scripts are off (--ignore-scripts): nothing of the package or of
// its dependencies runs at install time, and `npm ci` checks every package against the lock's integrity. If anything is off the install is removed again.
export async function installAdapter(options: { dataDir: string; descriptor: Descriptor; lock: string | undefined; exec?: Exec; npm?: string }): Promise<InstallResult> {
  const adapter = options.descriptor.adapter as Adapter;
  const dir = adapterDir(options.dataDir, options.descriptor);
  const exec = options.exec ?? execFile;

  const problem = lockProblem(adapter, options.lock);
  if (problem) return { ok: false, message: `${adapter.package}@${adapter.version} was not installed: ${problem}` };

  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "package.json"), adapterPackageJson(adapter));
  writeFileSync(join(dir, "package-lock.json"), options.lock as string);

  // The real path: npm 11 and later cannot match its lock to a folder it reaches through a symlink (macOS /var, a linked home).
  try {
    const result = await exec(options.npm ?? (process.platform === "win32" ? "npm.cmd" : "npm"), ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", realpathSync(dir)]);
    if (result.code !== 0) return failed(dir, `npm could not install ${adapter.package}@${adapter.version}`);
  } catch (error) {
    return failed(dir, `npm could not be run: ${(error as Error).message}`);
  }

  const integrity = lockedIntegrity(dir, adapter.package);
  if (integrity !== adapter.integrity) return failed(dir, `${adapter.package}@${adapter.version} is not the package this version of squid-agent was checked against (integrity differs); it was not installed`);

  writeFileSync(join(dir, "installed.json"), JSON.stringify({ package: adapter.package, version: adapter.version, integrity }));
  if (adapter.tool && !resolveToolPath(dir, adapter.tool)) return failed(dir, `${adapter.package} did not bring its tool for this computer (${Object.values(adapter.tool.paths).join(", ")})`);

  return adapterEntry(options.dataDir, options.descriptor) ? { ok: true } : failed(dir, `${adapter.package} has no ${adapter.bin}`);
}

function failed(dir: string, message: string): InstallResult {
  rmSync(dir, { recursive: true, force: true });
  return { ok: false, message };
}
