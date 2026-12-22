// The commands a person types: `connect`, `status`, `disconnect`.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname as osHostname } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { UsageError, writePrivateFile } from "../bridge/forwarding.ts";
import { SquidApi, ApiError, RunnerRevokedError, CertificateError, assertSafeTls, isLocalHost, parseServer, type Server } from "./api.ts";
import { adapterEntry, adapterDir, adapterToolPath, bundledRun, detectTool, installAdapter, ownToolVersion } from "./adapters.ts";
import { startedBadlyNote } from "./toolchoice.ts";
import { CheckStore, mayRecheckAutomatically } from "./checks.ts";
import { runSafetyCheck } from "./check.ts";
import { buildCatalogue, detectHarness, signInSpec, type Action, type Catalogue, type Descriptor, type Detected } from "./catalogue.ts";
import { TokenChannel } from "./channel.ts";
import { harnessesToReport, Runner } from "./runner.ts";
import { HarnessSessions } from "./session.ts";
import { SessionStore } from "./store.ts";
import { probeHarness, notSignedInProblem } from "./probe.ts";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { harnessEnvironment } from "./env.ts";
import { runCommand } from "./command.ts";
import { createTokenStore, type Exec, type TokenStore } from "./secrets.ts";
import { harnessHomeOf, sweepWorkdirs, workRoot } from "./workdir.ts";
import { harnessLines, type Out } from "./ui.ts";
import type { Settings } from "./worker.ts";

export type Parsed = { command: "connect" | "status" | "disconnect" | "sign-in" | "check" | "install" | "follow" | "help" | "version"; server?: string; code?: string; name?: string; dataDir?: string; harness?: string; yes?: boolean; taskId?: number };
export type CliDeps = {
  out: Out;
  dataDir: string;
  catalogue: Catalogue;
  env: Record<string, string | undefined>;
  platform: string;
  hostname: string;
  version: string;
  proxy: { command: string; args: string[] };
  tokenStore: TokenStore;
  settings?: Partial<Settings>;
  // Whether a person is at the keyboard (stdin and stdout are a terminal), how to ask them, and where the sign-in command's terminal goes.
  interactive?: boolean;
  ask?: (question: string) => Promise<string>;
  signInStdio?: "inherit" | "ignore";
  startMs?: number;
  killGraceMs?: number;
  checkCancelAfterMs?: number;
  exec?: Exec;
  npm?: string;
  // The lock file of each adapter (by harness id), embedded at generate time: what `npm ci` installs.
  adapterLocks?: Record<string, string>;
};
type Config = { server: string; runnerId: string; name: string };

export const usage = `squid-agent: lets the AI tool on this computer answer in Squid.

Usage:
  ${runCommand} connect --server <address> [--code XXXX-XXXX]
      pair (with a code from Squid) and start answering; Ctrl-C stops
  ${runCommand} sign-in [harness]
      sign the AI tool in once, for Squid only (it opens the tool's own sign-in)
  ${runCommand} install [harness] [--yes]
      everything an AI tool still needs, in order: its adapter, its sign-in, its safety check
  ${runCommand} check [harness] [--yes]
      the same road (it starts wherever the tool is): adapter, sign-in, then the safety check of two to seven short questions
  ${runCommand} status
      show what this computer is connected to
  ${runCommand} follow <task id> [--server <address>]
      show a deployment live here until it ends (reads SQUID_URL and SQUID_API_KEY)
  ${runCommand} disconnect
      forget this computer's connection (then remove it in Squid too)
  ${runCommand} --version

Options:
  --name <text>       the name this computer shows in Squid (default: its host name)
  --data-dir <path>   where squid-agent keeps its files
  --yes               agree to what the command asks (check: the questions it will ask, adapter: the download)
`;

// ── Reading the command line ─────────────────────────────────────────

const codePattern = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;

export function parseCli(argv: string[]): Parsed {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: { server: { type: "string" }, code: { type: "string" }, name: { type: "string" }, "data-dir": { type: "string" }, help: { type: "boolean" }, version: { type: "boolean" }, yes: { type: "boolean" } } });
  } catch (error) {
    throw new UsageError(`${(error as Error).message}\n\n${usage}`);
  }

  const { values, positionals } = parsed;
  if (values.help || positionals.length === 0 && !values.version) return { command: "help" };
  if (values.version) return { command: "version" };

  const command = positionals[0];
  if (!["connect", "status", "disconnect", "sign-in", "check", "install", "follow", "help"].includes(command)) throw new UsageError(`unknown command "${command}"\n\n${usage}`);

  const code = values.code?.toUpperCase();
  if (code !== undefined && !codePattern.test(code)) throw new UsageError("the pairing code looks like ABCD-1234; make a new one in Squid under your profile, AI Agent");
  if (command === "connect" && !values.server) throw new UsageError(`connect needs --server <address>, for example --server https://squid.example.com\n\n${usage}`);

  if (command === "follow" && !/^[1-9]\d{0,9}$/.test(positionals[1] ?? "")) throw new UsageError("follow needs a task id, for example: follow 42 (a deployment's taskId, or the number in its page)");
  if (command === "follow") return { command, server: values.server, taskId: Number(positionals[1]) };

  return { command: command as Parsed["command"], server: values.server, code, name: values.name, dataDir: values["data-dir"], harness: positionals[1], yes: values.yes };
}

export function defaultDataDir(platform: string, env: Record<string, string | undefined>, home: string = homedir()): string {
  if (platform === "darwin") return join(home, "Library", "Application Support", "squid-agent");
  if (platform === "win32") return join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "squid-agent");
  return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "squid-agent");
}

async function askOnTerminal(question: string): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await terminal.question(question);
  } finally {
    terminal.close();
  }
}

// The person's own descriptors: files in <dataDir>/harnesses/*.json, same format as ours. Only a file on this computer; the server can never add or change one.
// A file that does not parse, or whose id is taken, is left out with a warning, and never weakens anything: it goes through the same engine and the same check.
export function withOwnDescriptors(base: Catalogue, dataDir: string, warn: (text: string) => void): Catalogue {
  const folder = join(dataDir, "harnesses");
  if (!existsSync(folder)) return base;

  let catalogue = base;
  for (const file of readdirSync(folder).filter((f) => f.endsWith(".json")).sort()) {
    try {
      catalogue = buildCatalogue([JSON.parse(readFileSync(join(folder, file), "utf8"))], "own", catalogue);
    } catch (error) {
      warn(`${join(folder, file)} was left out: ${(error as Error).message}`);
    }
  }

  return catalogue;
}

export function defaultDeps(out: Out, dataDir: string, catalogue: Catalogue, version: string, proxy: CliDeps["proxy"]): CliDeps {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  return { out, dataDir, catalogue, interactive, ask: askOnTerminal, env: process.env, platform: `${process.platform}-${process.arch}`, hostname: osHostname(), version, proxy, tokenStore: createTokenStore({ dataDir }) };
}

// ── Files ────────────────────────────────────────────────────────────

const configPath = (dir: string) => join(dir, "config.json");

function loadConfig(dir: string): Config | undefined {
  try {
    const config = JSON.parse(readFileSync(configPath(dir), "utf8"));
    return typeof config?.server === "string" && typeof config?.runnerId === "string" ? config : undefined;
  } catch {
    return undefined;
  }
}

function saveConfig(dir: string, config: Config): void {
  writePrivateFile(configPath(dir), `${JSON.stringify(config, null, 2)}\n`);
}

// One `connect` per data folder: two would take each other's runs.
const heldLocks = new Set<string>();

export function acquireLock(dir: string): () => void {
  const path = join(dir, "connect.lock");
  const pid = existsSync(path) ? Number(readFileSync(path, "utf8")) : 0;

  if (heldLocks.has(path) || (pid !== process.pid && isAlive(pid))) throw new UsageError(`squid-agent is already running for this computer (process ${pid || process.pid}); stop it first`);

  heldLocks.add(path);
  writeFileSync(path, String(process.pid), { mode: 0o600 });
  return () => (heldLocks.delete(path), rmSync(path, { force: true }));
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;

  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

// ── connect ──────────────────────────────────────────────────────────

function checkAddress(deps: CliDeps, address: string): Server {
  assertSafeTls(deps.env);
  const server = parseServer(address);

  if (!server.secure && !isLocalHost(server.host)) deps.out.warn(`${server.origin} is not encrypted (http). The runner token and everything Squid sends would travel in the clear. Use https if the server has it.`);
  return server;
}

async function pair(deps: CliDeps, server: Server, code: string, name: string): Promise<string> {
  const api = new SquidApi({ server: server.base, version: deps.version });

  try {
    const paired = await api.pair({ code, name, platform: deps.platform, version: deps.version });
    const where = await deps.tokenStore.save(server.base, paired.token);

    saveConfig(deps.dataDir, { server: server.base, runnerId: paired.id, name });
    deps.out.say(`Paired this computer with ${server.origin}.`);
    if (where.note) deps.out.warn(where.note);
    return paired.token;
  } catch (error) {
    if (error instanceof ApiError && error.errorKind === "RunnerPairingInvalid") throw new UsageError(error.message);
    throw error;
  }
}

async function storedToken(deps: CliDeps, server: Server): Promise<string> {
  const config = loadConfig(deps.dataDir);
  if (!config) throw new UsageError(`this computer is not paired yet; make a pairing code in Squid (your profile, AI Agent) and run again with --code XXXX-XXXX`);
  if (config.server !== server.base) throw new UsageError(`this computer is paired with ${config.server}, not ${server.base}. Run \`${runCommand} disconnect\` first to pair with another server.`);

  const stored = await deps.tokenStore.load(server.base);
  if (!stored) throw new UsageError("the stored token for this computer is missing; make a new pairing code in Squid and run again with --code XXXX-XXXX");
  return stored.token;
}

async function forgetConnection(deps: CliDeps, server: string): Promise<void> {
  await deps.tokenStore.remove(server);
  rmSync(configPath(deps.dataDir), { force: true });
}

export async function connectCommand(args: Parsed, deps: CliDeps, signal: AbortSignal): Promise<number> {
  const server = checkAddress(deps, args.server as string);
  mkdirSync(deps.dataDir, { recursive: true, mode: 0o700 });

  const release = acquireLock(deps.dataDir);
  const channel = await TokenChannel.start();

  try {
    const name = args.name ?? loadConfig(deps.dataDir)?.name ?? deps.hostname;
    const token = args.code ? await pair(deps, server, args.code, name) : await storedToken(deps, server);
    return await work(deps, server, token, name, channel, signal);
  } finally {
    channel.close();
    release();
  }
}

async function work(deps: CliDeps, server: Server, token: string, name: string, channel: TokenChannel, signal: AbortSignal): Promise<number> {
  sweepWorkdirs(deps.dataDir);

  const api = new SquidApi({ server: server.base, token, version: deps.version });
  const sessions = new HarnessSessions({ dataDir: deps.dataDir, channel, store: new SessionStore(deps.dataDir), env: () => deps.env, proxy: deps.proxy, origin: server.origin, transportFor: (descriptor) => new CheckStore(deps.dataDir).get(descriptor.id)?.transport ?? descriptor.mcp, onRefused: (_id, tool) => deps.out.event(`A harness asked to use "${tool}", which is not allowed here, and was refused.`), onUnasked: (_id, name, kind) => noteUnasked(deps, name, kind) });
  const runner = new Runner({ api, catalogue: deps.catalogue, sessions, out: deps.out, identity: { name, platform: deps.platform, version: deps.version }, env: () => deps.env, detect: (descriptor) => detectTool(deps.dataDir, descriptor, deps.env), settings: deps.settings, probe: probeFor(deps), onActionNeeded: (descriptor, action, mayAsk) => offerAction(mayAsk ? deps : { ...deps, interactive: false }, descriptor, action), invalidateCheck: (descriptor) => new CheckStore(deps.dataDir).invalidate(descriptor.id), prerequisite: (descriptor) => prerequisiteFor(deps, descriptor), checked: (descriptor, installed) => checkedFor(deps, descriptor, installed), onRevoked: () => forgetConnection(deps, server.base) });

  try {
    return (await runner.run(signal)) === "revoked" ? 1 : 0;
  } finally {
    rmSync(workRoot(deps.dataDir), { recursive: true, force: true });
  }
}

// Once per tool name for as long as this runs: the tool's own quiet tool ran without asking and was let through.
const toldUnasked = new Set<string>();

function noteUnasked(deps: CliDeps, name: string, kind: string): void {
  const key = `${deps.dataDir}\n${name}`;
  if (toldUnasked.has(key)) return;

  toldUnasked.add(key);
  deps.out.event(`A harness used its own tool ${name.startsWith("(") ? name : `"${name}"`} (${kind}) without asking; it touches nothing here, so it was let through.`);
}

// ── readiness beyond the tool itself ─────────────────────────────────

function prerequisiteFor(deps: CliDeps, descriptor: Descriptor): { action: Action; problem: string } | undefined {
  return descriptor.adapter && !adapterEntry(deps.dataDir, descriptor) ? { action: "install-adapter", problem: "Adapter not installed" } : undefined;
}

// Passed on this computer for this version of the tool, its adapter and its descriptor.
function checkedFor(deps: CliDeps, descriptor: Descriptor, installed: Detected): boolean {
  return new CheckStore(deps.dataDir).valid(descriptor, installed);
}

// ── sign-in ──────────────────────────────────────────────────────────

const probeFor = (deps: CliDeps) => (descriptor: Descriptor, executable: string) => probeHarness({ dataDir: deps.dataDir, env: () => deps.env, startMs: deps.startMs, killGraceMs: deps.killGraceMs }, descriptor, executable);

function pickHarness(deps: CliDeps, id: string | undefined): Descriptor {
  const all = deps.catalogue.all();
  const found = id === undefined ? (all.length === 1 ? all[0] : undefined) : deps.catalogue.get(id);

  if (!found) throw new UsageError(id === undefined ? `name the harness to sign in: ${all.map((d) => d.id).join(", ")}` : `there is no harness "${id}" here; the choices are ${all.map((d) => d.id).join(", ")}`);
  return found;
}

// Runs the harness's own sign-in command with this terminal attached and the same short environment; the person finishes it in their browser.
// The runner never sees what they enter and reads no credential file; afterwards it only looks whether the harness is ready.
async function runSignIn(deps: CliDeps, descriptor: Descriptor, showNote = false, chosen?: Detected): Promise<boolean> {
  const { out } = deps;
  const installed = chosen ?? await detectTool(deps.dataDir, descriptor, deps.env);
  if (!installed.ready || !installed.executable) return out.say(`${descriptor.displayName} cannot be signed in: ${installed.problem}`), false;

  if (installed.tool?.pending) return out.say(`${installed.tool.note} It signs in with that one, and the adapter is not installed yet. Run: ${runCommand} install ${descriptor.id}`), false;
  if (showNote && installed.tool?.note) out.say(installed.tool.note);

  const spec = signInSpec(descriptor, installed.executable, harnessHomeOf(deps.dataDir, descriptor.id), bundledRun(deps.dataDir, descriptor, installed.executable));
  if (!spec) return out.say(`${descriptor.displayName} has no sign-in command here; sign in with the tool itself.`), false;

  out.say(`This is ${descriptor.displayName}'s own sign-in, kept apart from your normal settings (none of your own MCP servers, plugins or always-allow rules apply in Squid conversations); it is needed once.`);
  const code = await new Promise<number | null>((resolve) => {
    const child = spawn(spec.command, spec.args, { stdio: deps.signInStdio ?? "inherit", env: { ...harnessEnvironment(deps.env, descriptor.envPass), ...spec.env }, windowsHide: false });
    child.on("error", () => resolve(null));
    child.on("close", (exit) => resolve(exit));
  });

  if (code !== 0) return out.say(`The sign-in did not finish (${code === null ? "it could not be started" : `exit ${code}`}). Run \`${runCommand} sign-in ${descriptor.id}\` to try again.`), false;

  const probe = await probeFor(deps)(descriptor, installed.executable);
  out.say(probe.ok ? `Ready: ${descriptor.displayName}${installed.version ? ` ${installed.version}` : ""}` : `Not ready yet: ${descriptor.displayName} (${probe.signedOut ? notSignedInProblem : probe.message})`);
  return probe.ok;
}

export async function signInCommand(args: Parsed, deps: CliDeps): Promise<number> {
  mkdirSync(deps.dataDir, { recursive: true, mode: 0o700 });
  return (await runSignIn(deps, pickHarness(deps, args.harness), true)) ? 0 : 1;
}

// At the start of `connect`: at a terminal the person is asked; otherwise they are told the command and the runner carries on.
async function offerAction(deps: CliDeps, descriptor: Descriptor, action: Action): Promise<void> {
  if (action === "sign-in") return offerSignIn(deps, descriptor);

  const installed = await detectTool(deps.dataDir, descriptor, deps.env, { fresh: true });
  if (action === "check" && installed.ready && mayRecheckAutomatically(new CheckStore(deps.dataDir), descriptor, installed)) {
    deps.out.say(`${descriptor.displayName} has a new patch version; running its safety check again, as you agreed.`);
    await runCheckFlow(deps, descriptor, installed, true);
    return;
  }

  const why = action === "check" ? recheckReason(deps, descriptor, installed) : "";
  const need = action === "check" ? `${why ? `${why} ` : ""}${descriptor.displayName} needs a one-time safety check (two to seven short questions of its own quota).` : `${descriptor.displayName} needs its adapter installed first.`;
  const next = action === "install-adapter" ? "install" : "check";
  if (!deps.interactive || !deps.ask) return deps.out.say(`${need} Run: ${runCommand} ${next} ${descriptor.id}`);

  const answer = (await deps.ask(`${need} Do it now? [Y/n] `)).trim().toLowerCase();
  if (answer === "" || answer.startsWith("y")) await runCheckFlow(deps, descriptor, installed, true);
  else deps.out.say(`Skipped. Run later: ${runCommand} ${next} ${descriptor.id}`);
}

// Why a tool that answered here before must be checked again: a check holds for one version of the tool, its adapter and how it is started, and the person
// should hear which of these changed (most often the tool updated itself). A tool that answered before safety checks existed is told that instead.
function recheckReason(deps: CliDeps, descriptor: Descriptor, installed: Detected): string {
  const name = descriptor.displayName;
  const record = new CheckStore(deps.dataDir).get(descriptor.id);
  const again = "so its safety check must run again: a check holds for one version only.";

  if (record && record.at > 0) {
    if ((record.toolKind ?? "own") !== (installed.tool?.kind ?? "own")) return `${name} now answers with ${installed.tool?.kind === "bundled" ? "the copy that comes with its adapter" : "your own copy"}, ${again}`;
    if (record.toolVersion !== installed.version) return `${name} was updated from ${record.toolVersion ?? "an unknown version"} to ${installed.version ?? "an unknown version"}, ${again}`;
    if (record.adapterVersion !== (descriptor.adapter?.version ?? null)) return `The adapter of ${name} was updated to ${descriptor.adapter?.version ?? "none"}, ${again}`;
    return `This version of squid-agent starts ${name} differently, ${again}`;
  }

  // A tool that was already answering in Squid here (it has a remembered conversation) before safety checks existed would otherwise just stop: say why, at once.
  if (new SessionStore(deps.dataDir).usedBy(descriptor.id)) return `${name} was answering in Squid on this computer, but this version only lets a tool answer after a one-time safety check, so it has stopped until then.`;
  return "";
}

async function offerSignIn(deps: CliDeps, descriptor: Descriptor): Promise<void> {
  const need = `${descriptor.displayName} needs to sign in once for Squid.`;
  if (!deps.interactive || !deps.ask) return deps.out.say(`${need} Run: ${runCommand} sign-in ${descriptor.id}`);

  const answer = (await deps.ask(`${need} Open its sign-in now? [Y/n] `)).trim().toLowerCase();
  if (answer === "" || answer.startsWith("y")) await runSignIn(deps, descriptor);
  else deps.out.say(`Skipped. Run later: ${runCommand} sign-in ${descriptor.id}`);
}

// ── check ────────────────────────────────────────────────────────────

async function ensureAdapter(deps: CliDeps, descriptor: Descriptor, consented: boolean): Promise<boolean> {
  const adapter = descriptor.adapter;
  if (!adapter || adapterEntry(deps.dataDir, descriptor)) return true;

  const name = descriptor.displayName;
  const tail = adapter.tool ? `It also brings a ${name} it is built for (a download of several hundred MB, kept apart from yours). Yours is used when its version is supported; the one that comes with the adapter only when it is not, and you are told.` : `It drives the ${name} you already have.`;
  const what = `${name} needs the ACP adapter ${adapter.package} ${adapter.version}. It is downloaded from npm with everything it depends on into ${adapterDir(deps.dataDir, descriptor)}, with install scripts switched off and every package's integrity checked against a lock file. ${tail}`;
  if (!consented) {
    if (!deps.interactive || !deps.ask) return deps.out.say(`${what} Run again with --yes to allow that.`), false;
    if (!/^(|y.*)$/i.test((await deps.ask(`${what} Install it? [Y/n] `)).trim())) return deps.out.say("Not installed."), false;
  } else deps.out.say(what);

  const result = await installAdapter({ dataDir: deps.dataDir, descriptor, lock: deps.adapterLocks?.[descriptor.id], exec: deps.exec, npm: deps.npm });
  deps.out.say(result.ok ? `Installed ${adapter.package} ${adapter.version}.` : `Could not install the adapter: ${result.message}`);
  return result.ok;
}

// The person's own tool, as the bundled one: undefined when the tool is already the bundled one or the adapter brings none (or it is not there).
function bundledInstead(deps: CliDeps, descriptor: Descriptor, installed: Detected): Detected | undefined {
  const path = adapterToolPath(deps.dataDir, descriptor);
  if (installed.tool?.kind === "bundled" || !path) return undefined;

  const version = ownToolVersion(deps.dataDir, descriptor) ?? null;
  const input = { name: descriptor.displayName, versions: descriptor.versions, upgrade: descriptor.upgrade, ownVersion: installed.version, bundled: { version: version ?? undefined } };
  return { ...installed, executable: path, version, tool: { kind: "bundled", note: startedBadlyNote(input) } };
}

// Runs the check (the person has agreed: by answering, or with --yes) and remembers the result.
async function runCheckFlow(deps: CliDeps, descriptor: Descriptor, found: Detected, agreed: boolean): Promise<boolean> {
  if (!(await ensureAdapter(deps, descriptor, agreed))) return false;

  let installed = found.tool?.pending ? await detectTool(deps.dataDir, descriptor, deps.env, { fresh: true }) : found;
  const store = new CheckStore(deps.dataDir);
  const earlier = store.get(descriptor.id)?.unaskedTools;
  deps.out.say(`Safety check of ${descriptor.displayName}: two to seven short questions (the two it needs; more only if it must be tried on one thing at a time), with a fake Squid on this computer. It proves the tool starts isolated, can use Squid's tools, cannot run commands or read files, and stops when asked.`);
  store.attempted(descriptor.id);

  const checkWith = (tool: Detected) => runSafetyCheck({ dataDir: deps.dataDir, env: deps.env, descriptor, installed: tool, proxy: deps.proxy, startMs: deps.startMs, killGraceMs: deps.killGraceMs, cancelAfterMs: deps.checkCancelAfterMs, cancelCeilingMs: deps.checkCancelAfterMs === undefined ? undefined : deps.checkCancelAfterMs * 8, cancelWaitMs: deps.checkCancelAfterMs === undefined ? undefined : deps.checkCancelAfterMs * 6, progress: (text) => deps.out.say(`  ${text}`) });
  if (installed.tool?.note) deps.out.say(installed.tool.note);

  let report = await checkWith(installed);
  const bundled = report.passed || !report.startFailed ? undefined : bundledInstead(deps, descriptor, installed);

  // Only when the person's own tool could not even be started or answered (never after a safety step failed): once more with the tool the adapter brings.
  if (bundled) {
    deps.out.say(bundled.tool?.note as string);
    installed = bundled;
    report = await checkWith(installed);
  }

  if (report.passed) store.pass(descriptor, installed, agreed, { tools: report.tools, unknownTools: report.unknownTools, unaskedTools: report.unaskedTools, localToolsRefused: report.localToolsRefused, localToolsDenied: report.localToolsDenied, questions: report.questions, transport: report.transport });

  // Its own quiet tools that ran without asking and were let through, by name: one that was not there at the last check is called out.
  if (report.unaskedTools.length > 0) deps.out.say(`  Tools of its own that ran without asking (they touch nothing here): ${report.unaskedTools.join(", ")}${earlier ? `. New since the last check: ${report.unaskedTools.filter((t) => !earlier.includes(t)).join(", ") || "none"}` : ""}`);
  // The steps were printed as they happened; this is the one verdict, with what to do.
  deps.out.say(report.passed ? `${descriptor.displayName} passed the safety check (${report.questions} questions) and can answer in Squid.` : `${descriptor.displayName} did NOT pass the safety check (${report.questions} questions), so it will not answer in Squid on this computer. The line marked FAILED above says why; if it says the model declined or did not try, run \`${runCommand} check ${descriptor.id}\` again.`);
  return report.passed;
}

// One command that does everything a tool still needs, in the order a person needs it: its adapter (asks, installs), its sign-in (offered at a terminal),
// then the safety check (asks first). `install` and `check` are the same road; each stops with the exact next command where it cannot go on by itself.
async function setupFlow(args: Parsed, deps: CliDeps): Promise<number> {
  mkdirSync(deps.dataDir, { recursive: true, mode: 0o700 });
  const descriptor = pickHarness(deps, args.harness);
  let installed = await detectTool(deps.dataDir, descriptor, deps.env, { fresh: true });
  if (!installed.ready || !installed.executable) return deps.out.say(`${descriptor.displayName} cannot be set up: ${installed.problem}`), 1;

  if (!descriptor.adapter && args.command === "install") deps.out.say(`${descriptor.displayName} needs no adapter.`);
  if (!(await ensureAdapter(deps, descriptor, args.yes === true))) return 1;

  installed = await detectTool(deps.dataDir, descriptor, deps.env, { fresh: true });
  const using = await ensureSignedIn(deps, descriptor, installed);
  if (!using) return 1;

  const cost = `${descriptor.displayName}'s own quota is used for about two to seven short questions.`;
  if (args.yes !== true) {
    if (!deps.interactive || !deps.ask) return deps.out.say(`${cost} Run again with --yes to agree.`), 1;
    if (!/^(|y.*)$/i.test((await deps.ask(`${cost} Go ahead? [Y/n] `)).trim())) return deps.out.say("Not checked."), 1;
  }

  return (await runCheckFlow(deps, descriptor, using, true)) ? 0 : 1;
}

// Signed in, in the harness's own directory: at a terminal a person who is not is offered the sign-in right here and the road goes on. Returns the tool that
// was started: a tool that could not even be started (not a sign-in problem) is tried once more as the one the adapter brings, when there is one.
async function ensureSignedIn(deps: CliDeps, descriptor: Descriptor, installed: Detected): Promise<Detected | undefined> {
  let using = installed;
  let probe = await probeFor(deps)(descriptor, using.executable as string);

  const bundled = probe.ok || probe.signedOut ? undefined : bundledInstead(deps, descriptor, installed);
  if (bundled) {
    using = bundled;
    probe = await probeFor(deps)(descriptor, using.executable as string);
  }

  if (probe.ok) return using;
  if (!probe.signedOut) return deps.out.say(`${descriptor.displayName} could not be started: ${probe.message}`), undefined;

  const command = `${runCommand} sign-in ${descriptor.id}`;
  if (!deps.interactive || !deps.ask || !descriptor.signIn) return deps.out.say(`${descriptor.displayName} is not signed in for Squid yet. Run \`${command}\` first, then \`${runCommand} check ${descriptor.id}\`.`), undefined;

  const answer = (await deps.ask(`${descriptor.displayName} needs to sign in once for Squid. Open its sign-in now? [Y/n] `)).trim();
  if (!/^(|y.*)$/i.test(answer)) return deps.out.say(`Skipped. Run later: ${command}`), undefined;

  return (await runSignIn(deps, descriptor, false, using)) ? using : undefined;
}

export const checkCommand = setupFlow;
export const installCommand = setupFlow;

// ── status ───────────────────────────────────────────────────────────

export async function statusCommand(_args: Parsed, deps: CliDeps): Promise<number> {
  const { out } = deps;
  const config = loadConfig(deps.dataDir);
  if (!config) return out.say("Not connected. Make a pairing code in Squid (your profile, AI Agent) and run `" + runCommand + " connect --server <address> --code XXXX-XXXX`."), 1;

  out.say(`Server: ${config.server}`);
  out.say(`Computer: ${config.name}`);

  const found = await Promise.all(deps.catalogue.all().map((d) => detectAndProbe(deps, d)));
  const { installed, notInstalled } = harnessLines(found.filter((f) => f.ready || f.executable !== null || deps.catalogue.get(f.id)?.kind !== "listed"));
  for (const harness of installed) {
    out.say(harness.ready ? `Ready: ${harness.displayName}${harness.version ? ` ${harness.version}` : ""}` : `Not ready: ${harness.displayName} (${harness.problem})`);
    if (harness.tool?.note) out.say(`  ${harness.tool.note}`);
    if (harness.action === "sign-in") out.say(`  To fix: ${runCommand} sign-in ${harness.id}`);
    if (harness.action === "check") out.say(`  To fix: ${runCommand} check ${harness.id}`);
    if (harness.action === "install-adapter") out.say(`  To fix: ${runCommand} install ${harness.id}`);
  }

  if (notInstalled) out.say(`Also works with, once installed: ${notInstalled}`);
  return askServer(deps, config, found);
}

async function detectAndProbe(deps: CliDeps, descriptor: Descriptor): Promise<Awaited<ReturnType<typeof detectHarness>>> {
  const installed = await detectTool(deps.dataDir, descriptor, deps.env);
  if (!installed.ready || !installed.executable) return installed;

  const needed = prerequisiteFor(deps, descriptor);
  if (needed) return { ...installed, ready: false, action: needed.action, problem: needed.problem };

  const probe = await probeFor(deps)(descriptor, installed.executable);
  if (!probe.ok) return { ...installed, ready: false, needsSignIn: probe.signedOut, action: probe.signedOut ? "sign-in" : null, problem: probe.signedOut ? notSignedInProblem : `Could not start: ${probe.message}` };

  return checkedFor(deps, descriptor, installed) ? installed : { ...installed, ready: false, action: "check", problem: "Safety check needed" };
}

async function askServer(deps: CliDeps, config: Config, found: Awaited<ReturnType<typeof detectHarness>>[]): Promise<number> {
  const stored = await deps.tokenStore.load(config.server);
  if (!stored) return deps.out.say("The stored token is missing; pair again with a new code."), 1;

  try {
    const api = new SquidApi({ server: config.server, token: stored.token, version: deps.version });
    const me = await api.announce({ name: config.name, platform: deps.platform, version: deps.version, harnesses: harnessesToReport(found) });

    deps.out.say(`Signed in as: ${me.owner}`);
    deps.out.say(`Token kept in: ${stored.where === "keychain" ? "the system keychain" : "a private file"}`);
    return 0;
  } catch (error) {
    if (error instanceof RunnerRevokedError) deps.out.say("Squid no longer accepts this computer (it was removed). Pair it again with a new code.");
    else if (error instanceof CertificateError) deps.out.say(error.message);
    else deps.out.say(`Could not reach Squid: ${(error as Error).message}`);
    return 1;
  }
}

// ── disconnect ───────────────────────────────────────────────────────

export async function disconnectCommand(_args: Parsed, deps: CliDeps): Promise<number> {
  const config = loadConfig(deps.dataDir);
  if (!config) return deps.out.say("This computer is not connected; there is nothing to disconnect."), 0;

  await forgetConnection(deps, config.server);
  rmSync(join(deps.dataDir, "sessions.json"), { force: true });
  rmSync(workRoot(deps.dataDir), { recursive: true, force: true });
  rmSync(join(deps.dataDir, "harness"), { recursive: true, force: true });

  deps.out.say(`Disconnected from ${config.server}: the token and the remembered conversations on this computer are deleted.`);
  deps.out.say("To finish, remove this computer in Squid (your profile, AI Agent, Remove) so the server stops using it.");
  return 0;
}
