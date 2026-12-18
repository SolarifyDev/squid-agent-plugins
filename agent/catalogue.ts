// The harness catalogue: one JSON descriptor per harness (harnesses/*.json), embedded at generate time.
// A descriptor says how to detect a harness, start it, isolate it from the person's own settings, give it a system prompt,
// how to recognise a permission request for the run's own Squid tools, and what it supports.
// Everything here comes from the local catalogue; nothing the server sends can add to it.

import { statSync, accessSync, constants, existsSync, lstatSync, mkdirSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, isAbsolute, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { harnessEnvironment } from "./env.ts";
import { parseVersions } from "./toolchoice.ts";

// Where an adapter writes which server and tool a call is for, in fields a model cannot write; `toolName` (optional) is the value of the call's `name`.
export type McpToolShape = { toolName: string | undefined; serverField: string; toolField: string };
export type HarnessFile = { path: string; content: string };
export type Action = "sign-in" | "check" | "install-adapter";
// The tool program the adapter package itself brings, used only when the person's own tool is not one of the descriptor's `versions`.
// run: "node" for a script, "direct" for a native program. paths: where it is inside the adapter's install folder, by `<platform>-<arch>` (`linux-x64-musl` for musl),
// or "*" for every computer. version: the file (a package.json) and field that state its version, else the version of the package it lies in.
// rangePackage: the package whose dependency the adapter declares on it: the descriptor's `versions` is written from that (absent: `versions` is written by hand).
export type AdapterTool = { run: "node" | "direct"; paths: Record<string, string>; version: { file: string; field: string } | undefined; rangePackage: string | undefined };
export type Adapter = { package: string; version: string; integrity: string; bin: string; tool: AdapterTool | undefined };

// Known: written by us with what we learned about the tool. Listed: only how to find and start it (generated from the ACP registry).
// Own: a file of the person's on this computer. The server can never add or change any of them.
export type Kind = "known" | "listed" | "own";

export type Descriptor = {
  id: string;
  kind: Kind;
  displayName: string;
  // How the harness reaches Squid's tools: a stdio proxy it starts (default), or the runner's loopback HTTP server (for a tool that only takes http MCP servers).
  mcp: "stdio" | "http";
  detect: { command: string; versionArgs: string[]; versionPattern: RegExp; fallbackPaths: string[] };
  acp: { command: string; args: string[] };
  // The tool's own switches to keep the person's settings out; `privateHome` points HOME and every per-user folder into {harnessHome}.
  isolation: { args: string[]; env: Record<string, string>; privateHome: boolean; files: HarnessFile[] };
  // How the tool's own local tools (shell, files, web) are switched off, in addition to refusing their permission requests.
  localTools: { args: string[]; env: Record<string, string>; files: HarnessFile[]; meta: Record<string, unknown> | undefined; unswitchable: string | undefined };
  signIn: { args: string[] } | undefined;
  systemPrompt: { kind: "meta"; path: string[] } | { kind: "firstPrompt" };
  // mcpTool: structured fields. nameFields: fields the adapter writes a spelling of "server + tool" in (any kind). titleFormats: titles like "{server}: {tool}"
  // (a title can hold model text, so only for kinds that are not a command, an edit, a delete, a move or a fetch). normalizeServer: the tool rewrites
  // characters of the server name (compared that way). requestKind: the kind a permission REQUEST of a Squid tool carries (a tool reports every call as a command
  // but asks about its MCP tools as "other"); the request's own kind is then the one judged, because the permission type is the adapter's and a call's description is a model's. requestFlag: a field of the permission REQUEST that must be true, so a server's own elicitation is not mistaken for a tool approval.
  permissions: { mcpTool: McpToolShape | undefined; nameFields: string[]; titleFormats: string[]; normalizeServer: boolean; requestFlag: string | undefined; requestKind: string | undefined };
  tripwire: { allowReadsUnderHome: boolean };
  capabilities: { loadSession: boolean; cancel: boolean; usage: boolean; endsTurnOnRejection: boolean };
  envPass: string[];
  // The versions of the person's tool that work with this harness (">=1.2.3" or ">=1.2.3 <1.3.0"; for an adapter that brings its tool, written by scripts/adapter-locks.ts
  // from the adapter's own dependency and kept in step by the generator), and the commands that update that tool, said to a person whose version is not one of them.
  versions: string | undefined;
  upgrade: string | undefined;
  adapter: Adapter | undefined;
  checked: { status: "live" | "docs"; version: string | undefined; docs: string | undefined } | undefined;
  source: unknown;
};

// `tool`: which tool will answer. "own": the person's. "bundled": the one the adapter brings (`pending` while the adapter is not installed yet); `executable` is then
// that tool's own script and `version` its version. `note` says in plain words why, and how to get the person's own supported.
export type Detected = { id: string; displayName: string; ready: boolean; version: string | null; problem: string | null; executable: string | null; needsSignIn?: boolean; action?: Action | null; tool?: { kind: "own" | "bundled"; note: string | undefined; pending?: boolean } };
export type Catalogue = { get: (id: string) => Descriptor | undefined; all: () => Descriptor[] };

const idPattern = /^[a-z][a-z0-9-]{0,39}$/;
const defaultVersionPattern = "(\\d+\\.\\d+\\.\\d+(?:[-+][0-9A-Za-z.-]+)?)";
// A flag like these would answer the harness's own permission questions for it, so a descriptor may not carry one.
const permissionSkippingFlag = /skip|yolo|dangerous|auto-?approve|bypass|allow-?all|no-?confirm|trust-?all/i;

// ── Parsing ──────────────────────────────────────────────────────────

function fail(id: unknown, message: string): never {
  throw new Error(`harness descriptor "${String(id)}": ${message}`);
}

function object(id: unknown, value: unknown, field: string): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(id, `"${field}" is missing`);
  return value as Record<string, any>;
}

function text(id: unknown, value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") fail(id, `"${field}" must be a non-empty string`);
  return value;
}

function strings(id: unknown, value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) fail(id, `"${field}" must be a list of strings`);
  return value;
}

function noPermissionSkipping(id: unknown, args: string[], field: string): void {
  const bad = args.find((arg) => arg.startsWith("-") && permissionSkippingFlag.test(arg)) ?? (args.some((arg) => arg === "-y") ? "-y" : undefined);
  if (bad) fail(id, `"${field}" carries ${bad}, a flag that skips permission requests`);
}

// The values the runner fills in: the harness's own settings directory and the path of the tool the person installed. Nothing else.
const placeholderPattern = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const knownPlaceholders = new Set(["harnessHome", "toolPath"]);

function onlyKnownPlaceholders(id: unknown, values: string[]): void {
  for (const value of values)
    for (const match of value.matchAll(placeholderPattern))
      if (!knownPlaceholders.has(match[1])) fail(id, `unknown placeholder {${match[1]}}; only {harnessHome} and {toolPath} are known`);
}

function files(id: unknown, value: unknown, field: string): HarnessFile[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(id, `"${field}" must be a list of files`);

  return value.map((file: any) => {
    const path = text(id, file?.path, `${field}.path`);
    if (isAbsolute(path) || path.split(/[\\/]/).includes("..")) fail(id, `"${field}" path "${path}" must stay inside the harness's own directory`);
    return { path, content: typeof file.content === "string" ? file.content : fail(id, `"${field}" content must be text`) };
  });
}

// "{server}: {tool}": exactly these two placeholders and fixed text around them, nothing else.
function titleFormats(id: unknown, value: unknown): string[] {
  const formats = strings(id, value ?? [], "permissions.titleFormats");
  for (const format of formats) if (!format.includes("{server}") || !format.includes("{tool}") || format.replaceAll("{server}", "").replaceAll("{tool}", "").includes("{")) fail(id, `"permissions.titleFormats" entry "${format}" must contain {server} and {tool} and no other placeholder`);
  return formats;
}

function versionsOf(id: unknown, value: unknown): string {
  try {
    return (parseVersions(text(id, value, "versions")), value as string);
  } catch (error) {
    return fail(id, `"versions": ${(error as Error).message}`);
  }
}

function insideAdapter(id: unknown, path: unknown, field: string): string {
  const value = text(id, path, field);
  if (isAbsolute(value) || /^([A-Za-z]:|[\\/])/.test(value) || value.split(/[\\/]/).includes("..")) fail(id, `"${field}" "${value}" must stay inside the adapter's own folder`);
  return value;
}

// A string is a script run by node, in every computer's folder; an object says how and where (see AdapterTool).
export function parseAdapterTool(id: unknown, value: unknown): AdapterTool | undefined {
  if (value === undefined) return undefined;

  const packageOf = (path: string) => /^node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(path)?.[1];
  if (typeof value === "string") return { run: "node", paths: { "*": insideAdapter(id, value, "adapter.tool") }, version: undefined, rangePackage: packageOf(value) };

  const tool = object(id, value, "adapter.tool");
  if (tool.run !== "node" && tool.run !== "direct") fail(id, `"adapter.tool.run" must be "node" or "direct"`);

  const paths = Object.fromEntries(Object.entries(object(id, tool.paths, "adapter.tool.paths")).map(([key, path]) => [key, insideAdapter(id, path, `adapter.tool.paths.${key}`)]));
  if (Object.keys(paths).length === 0) fail(id, `"adapter.tool.paths" is empty`);

  const version = tool.version === undefined ? undefined : { file: insideAdapter(id, object(id, tool.version, "adapter.tool.version").file, "adapter.tool.version.file"), field: text(id, tool.version.field, "adapter.tool.version.field") };
  return { run: tool.run, paths, version, rangePackage: tool.rangePackage === undefined ? undefined : text(id, tool.rangePackage, "adapter.tool.rangePackage") };
}

function parseAdapter(id: unknown, value: unknown): Adapter | undefined {
  if (value === undefined) return undefined;

  const adapter = object(id, value, "adapter");
  const integrity = text(id, adapter.integrity, "adapter.integrity");
  if (!/^sha512-[A-Za-z0-9+/=]+$/.test(integrity)) fail(id, `"adapter.integrity" must be an npm sha512 integrity`);
  if (!/^\d+\.\d+\.\d+$/.test(text(id, adapter.version, "adapter.version"))) fail(id, `"adapter.version" must be an exact version, never a range or a tag`);

  return { package: text(id, adapter.package, "adapter.package"), version: adapter.version, integrity, bin: text(id, adapter.bin, "adapter.bin"), tool: parseAdapterTool(id, adapter.tool) };
}

function parseSystemPrompt(id: unknown, value: unknown): Descriptor["systemPrompt"] {
  const prompt = object(id, value, "systemPrompt");
  if (prompt.kind === "firstPrompt") return { kind: "firstPrompt" };
  if (prompt.kind !== "meta") fail(id, `"systemPrompt.kind" must be "meta" or "firstPrompt"`);

  const path = strings(id, prompt.path, "systemPrompt.path");
  if (path.length === 0) fail(id, `"systemPrompt.path" is empty`);
  return { kind: "meta", path };
}

export function parseDescriptor(source: unknown, kind: Kind = "known"): Descriptor {
  const raw = object("?", source, "descriptor");
  const id = text("?", raw.id, "id");
  if (!idPattern.test(id)) fail(id, `"id" must be lower-case letters, digits and dashes`);

  const detect = object(id, raw.detect, "detect");
  const acp = object(id, raw.acp, "acp");
  const isolation = object(id, raw.isolation, "isolation");
  const permissions = raw.permissions === undefined ? {} : object(id, raw.permissions, "permissions");
  const mcpTool = permissions.mcpTool === undefined ? undefined : object(id, permissions.mcpTool, "permissions.mcpTool");
  const tripwire = raw.tripwire === undefined ? {} : object(id, raw.tripwire, "tripwire");
  const localTools = raw.localTools === undefined ? {} : object(id, raw.localTools, "localTools");
  const checked = raw.checked === undefined ? undefined : object(id, raw.checked, "checked");
  const capabilities = raw.capabilities === undefined ? {} : object(id, raw.capabilities, "capabilities");
  if (raw.mcp !== "stdio" && raw.mcp !== "http" && raw.mcp !== undefined) fail(id, `"mcp" must be "stdio" or "http"`);

  const acpArgs = strings(id, acp.args, "acp.args");
  const isolationArgs = strings(id, isolation.args ?? [], "isolation.args");
  const isolationEnv = (isolation.env ?? {}) as Record<string, string>;
  const privateHome = isolation.privateHome === true;
  const isolationFiles = files(id, isolation.files, "isolation.files");
  if (isolationArgs.length === 0 && Object.keys(isolationEnv).length === 0 && !privateHome) fail(id, `"isolation" must give the harness its own settings (args, env or privateHome)`);
  const toolArgs = strings(id, localTools.args ?? [], "localTools.args");
  const toolEnv = (localTools.env ?? {}) as Record<string, string>;
  noPermissionSkipping(id, acpArgs, "acp.args");
  noPermissionSkipping(id, isolationArgs, "isolation.args");
  noPermissionSkipping(id, toolArgs, "localTools.args");
  if (kind === "known" && !checked) fail(id, `"checked" is required: "live" with the version it was run with, or "docs"`);
  if (checked && !["live", "docs"].includes(checked.status)) fail(id, `"checked.status" must be "live" or "docs"`);
  if (checked?.status === "live" && typeof checked.version !== "string") fail(id, `"checked.version" is required when "checked" is "live"`);
  const signIn = raw.signIn === undefined ? undefined : { args: strings(id, object(id, raw.signIn, "signIn").args, "signIn.args") };
  const toolFiles = files(id, localTools.files, "localTools.files");
  onlyKnownPlaceholders(id, [...isolationArgs, ...Object.values(isolationEnv), ...(signIn?.args ?? []), ...toolArgs, ...Object.values(toolEnv), ...isolationFiles.map((f) => f.content), ...toolFiles.map((f) => f.content), ...strings(id, acp.args, "acp.args")]);

  return {
    id,
    displayName: text(id, raw.displayName, "displayName"),
    detect: {
      command: text(id, detect.command, "detect.command"),
      versionArgs: strings(id, detect.versionArgs, "detect.versionArgs"),
      versionPattern: new RegExp(typeof detect.versionPattern === "string" ? detect.versionPattern : defaultVersionPattern),
      fallbackPaths: strings(id, detect.fallbackPaths ?? [], "detect.fallbackPaths")
    },
    acp: { command: text(id, acp.command, "acp.command"), args: acpArgs },
    kind,
    mcp: raw.mcp === "http" ? "http" : "stdio",
    isolation: { args: isolationArgs, env: isolationEnv, privateHome, files: isolationFiles },
    localTools: { args: toolArgs, env: toolEnv, files: toolFiles, meta: localTools.meta === undefined ? undefined : object(id, localTools.meta, "localTools.meta"), unswitchable: typeof localTools.unswitchable === "string" ? localTools.unswitchable : undefined },
    signIn,
    systemPrompt: raw.systemPrompt === undefined ? { kind: "firstPrompt" } : parseSystemPrompt(id, raw.systemPrompt),
    permissions: { mcpTool: mcpTool && { toolName: mcpTool.toolName === undefined ? undefined : text(id, mcpTool.toolName, "permissions.mcpTool.toolName"), serverField: text(id, mcpTool.serverField, "permissions.mcpTool.serverField"), toolField: text(id, mcpTool.toolField, "permissions.mcpTool.toolField") }, nameFields: strings(id, permissions.nameFields ?? [], "permissions.nameFields"), titleFormats: titleFormats(id, permissions.titleFormats), normalizeServer: permissions.normalizeServer === true, requestFlag: permissions.requestFlag === undefined ? undefined : text(id, permissions.requestFlag, "permissions.requestFlag"), requestKind: permissions.requestKind === undefined ? undefined : text(id, permissions.requestKind, "permissions.requestKind") },
    tripwire: { allowReadsUnderHome: tripwire.allowReadsUnderHome === true },
    capabilities: { loadSession: capabilities.loadSession !== false, cancel: capabilities.cancel !== false, usage: capabilities.usage !== false, endsTurnOnRejection: capabilities.endsTurnOnRejection === true },
    envPass: strings(id, object(id, raw.env ?? { pass: [] }, "env").pass ?? [], "env.pass"),
    versions: raw.versions === undefined ? undefined : versionsOf(id, raw.versions),
    upgrade: raw.upgrade === undefined ? undefined : text(id, raw.upgrade, "upgrade"),
    adapter: parseAdapter(id, raw.adapter),
    checked: checked && { status: checked.status, version: typeof checked.version === "string" ? checked.version : undefined, docs: typeof checked.docs === "string" ? checked.docs : undefined },
    source
  };
}

export function buildCatalogue(sources: unknown[], kind: Kind = "known", base?: Catalogue): Catalogue {
  const byId = new Map<string, Descriptor>(base?.all().map((d) => [d.id, d]));

  for (const descriptor of sources.map((source) => parseDescriptor(source, kind))) {
    if (byId.has(descriptor.id)) throw new Error(`harness "${descriptor.id}" is described twice`);
    byId.set(descriptor.id, descriptor);
  }

  return { get: (id) => byId.get(id), all: () => [...byId.values()] };
}

// A stable fingerprint of a descriptor: a check is valid only for the descriptor it was run with.
export function descriptorHash(descriptor: Descriptor): string {
  const canonical = (value: unknown): unknown => (Array.isArray(value) ? value.map(canonical) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical((value as Record<string, unknown>)[k])])) : value);
  return createHash("sha256").update(JSON.stringify(canonical(descriptor.source))).digest("hex");
}

// ── Starting ─────────────────────────────────────────────────────────

// The per-user folders a tool looks in: all pointed into the harness's own directory, so none of the person's settings, rules,
// MCP servers, plugins or hooks are found.
function privateHomeEnv(harnessHome: string): Record<string, string> {
  const at = (name: string) => join(harnessHome, "home", name);
  return { HOME: at(""), USERPROFILE: at(""), APPDATA: at("AppData-Roaming"), LOCALAPPDATA: at("AppData-Local"), XDG_CONFIG_HOME: at(".config"), XDG_DATA_HOME: at(".local-share"), XDG_CACHE_HOME: at(".cache"), XDG_STATE_HOME: at(".local-state") };
}

export type Launch = { command: string; args: string[]; env: Record<string, string> };

// The command, arguments and environment to start a harness's ACP server: its own arguments, then the ones that isolate it from the person's
// settings and the ones that switch its local tools off. `toolPath` is the tool in use (an adapter must use it, not a second copy); when it is the one the
// adapter brings (`bundled`) the adapter finds that itself, so what points it at a tool of the person's ({toolPath}) is left out.
export function launchSpec(descriptor: Descriptor, executable: string, harnessHome: string, bundled = false): Launch {
  const fill = (value: string) => value.replaceAll("{harnessHome}", harnessHome).replaceAll("{toolPath}", executable);
  const all = { ...(descriptor.isolation.privateHome ? privateHomeEnv(harnessHome) : {}), ...descriptor.isolation.env, ...descriptor.localTools.env };
  const env = Object.entries(all).filter(([, value]) => !(bundled && value.includes("{toolPath}")));

  return { command: executable, args: [...descriptor.acp.args, ...descriptor.isolation.args, ...descriptor.localTools.args].map(fill), env: Object.fromEntries(env.map(([name, value]) => [name, fill(value)])) };
}

// Writes the settings files a descriptor wants in the harness's own directory (to switch local tools off, for instance). Always inside it.
export type HomeOptions = { realHome?: string; platform?: NodeJS.Platform };

// On macOS a tool looks for its keychain under HOME; with HOME moved the default keychain cannot be found (a sign-in may warn or fall back to a plain file).
// So ONE link is made: <private home>/Library/Keychains to the person's own Library/Keychains. Tools that keep their sign-in there then use their own entry
// as they always do; we read nothing. Nothing else of the person's home is linked, and removing a harness home removes the link, never what it points at.
function linkKeychains(harnessHome: string, options: HomeOptions): void {
  if ((options.platform ?? process.platform) !== "darwin" || !options.realHome) return;

  const target = join(options.realHome, "Library", "Keychains");
  const link = join(harnessHome, "home", "Library", "Keychains");
  if (!existsSync(target)) return;

  try {
    if (lstatSync(link).isSymbolicLink() && readlinkSync(link) === target) return;
    if (!lstatSync(link).isSymbolicLink()) return;
    unlinkSync(link);
  } catch {
    // Nothing there yet.
  }

  mkdirSync(dirname(link), { recursive: true, mode: 0o700 });
  symlinkSync(target, link, "dir");
}

export function writeHarnessFiles(descriptor: Descriptor, harnessHome: string, toolPath: string, home: HomeOptions = {}): void {
  const fill = (value: string) => value.replaceAll("{harnessHome}", harnessHome).replaceAll("{toolPath}", toolPath);

  for (const file of [...descriptor.isolation.files, ...descriptor.localTools.files]) {
    const target = resolve(harnessHome, file.path);
    if (!target.startsWith(resolve(harnessHome))) throw new Error(`harness file ${file.path} is outside the harness's directory`);

    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, fill(file.content), { mode: 0o600 });
  }

  if (!descriptor.isolation.privateHome) return;

  for (const dir of Object.values(privateHomeEnv(harnessHome))) mkdirSync(dir, { recursive: true, mode: 0o700 });
  linkKeychains(harnessHome, home);
}

// The command that signs the harness in for its own directory, ready to run: undefined when the descriptor has none. It runs the tool that will be used, so what
// it saves is what the session reads; the tool an adapter brings (`bundledRun`) is run as its descriptor says:
// a script by node, a native program directly.
export function signInSpec(descriptor: Descriptor, executable: string, harnessHome: string, bundledRun?: AdapterTool["run"]): { command: string; args: string[]; env: Record<string, string> } | undefined {
  if (!descriptor.signIn) return undefined;

  const fill = (value: string) => value.replaceAll("{harnessHome}", harnessHome).replaceAll("{toolPath}", executable);
  const args = descriptor.signIn.args.map(fill);
  const env = launchSpec(descriptor, executable, harnessHome, bundledRun !== undefined).env;

  return bundledRun === "node" ? { command: process.execPath, args: [executable, ...args], env } : { command: executable, args, env };
}

// The command that signs the harness in for its own directory (a person who is signed in elsewhere may look signed out there), or undefined.
export function signInHint(descriptor: Descriptor, harnessHome: string): string | undefined {
  if (!descriptor.signIn) return undefined;

  const quote = (text: string) => (/\s/.test(text) ? `"${text}"` : text);
  return [descriptor.detect.command, ...descriptor.signIn.args.map((arg) => quote(arg.replaceAll("{harnessHome}", harnessHome)))].join(" ");
}

function merged(into: Record<string, any>, from: Record<string, any>): Record<string, any> {
  for (const [key, value] of Object.entries(from)) into[key] = value && typeof value === "object" && !Array.isArray(value) && into[key] && typeof into[key] === "object" ? merged(into[key], value) : structuredClone(value);
  return into;
}

// What the descriptor adds to session/new's _meta: the system prompt where the harness takes it (a harness with no such slot gets it in front
// of the first prompt instead) and whatever switches its local tools off.
export function systemPromptParams(descriptor: Descriptor, prompt: string): Record<string, unknown> {
  const meta: Record<string, any> = descriptor.localTools.meta ? structuredClone(descriptor.localTools.meta) : {};

  if (descriptor.systemPrompt.kind === "meta") {
    const path = [...descriptor.systemPrompt.path];
    const leaf = path.pop() as string;
    const inner = path.reduce((node, key) => (node[key] ??= {}), meta);
    inner[leaf] = prompt;
  }

  return Object.keys(meta).length === 0 ? {} : { _meta: merged({}, meta) };
}

// ── Detection ────────────────────────────────────────────────────────

function expandHome(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

function isExecutable(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (process.platform !== "win32") accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function pathCandidates(name: string, env: Record<string, string | undefined>): string[] {
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
  const extensions = process.platform === "win32" ? ["", ...(env.PATHEXT ?? ".EXE;.CMD").split(";").map((e) => e.toLowerCase())] : [""];

  return dirs.flatMap((dir) => extensions.map((extension) => join(dir, name + extension)));
}

export function resolveExecutable(name: string, fallbackPaths: string[], env: Record<string, string | undefined>): string | undefined {
  const candidates = [...pathCandidates(name, env), ...fallbackPaths.map(expandHome).filter((path) => isAbsolute(path))];
  return candidates.find(isExecutable);
}

function runVersion(executable: string, args: string[], env: Record<string, string>, timeoutMs: number): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    let output = "";
    const child = spawn(executable, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const timer = setTimeout(() => child.kill(), timeoutMs);

    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", () => resolve({ code: null, output }));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

export async function detectHarness(descriptor: Descriptor, envSource: Record<string, string | undefined>, timeoutMs = 10_000): Promise<Detected> {
  const base = { id: descriptor.id, displayName: descriptor.displayName, ready: false, version: null, executable: null };
  const executable = resolveExecutable(descriptor.detect.command, descriptor.detect.fallbackPaths, envSource);
  if (!executable) return { ...base, problem: `${descriptor.displayName} is not installed (no "${descriptor.detect.command}" command found)` };

  const env = harnessEnvironment(envSource, descriptor.envPass);
  const { code, output } = await runVersion(executable, descriptor.detect.versionArgs, env, timeoutMs);
  if (code !== 0) return { ...base, executable, problem: `could not run "${descriptor.detect.command} ${descriptor.detect.versionArgs.join(" ")}" (exit ${code ?? "none"})` };

  return { ...base, executable, ready: true, version: descriptor.detect.versionPattern.exec(output)?.[1] ?? null, problem: null };
}
