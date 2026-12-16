// The harness catalogue: one JSON descriptor per harness (harnesses/*.json), embedded at generate time.
// A descriptor says how to detect a harness, start it, isolate it from the person's own settings, give it a system prompt,
// how to recognise a permission request for the run's own Squid tools, and what it supports.
// Everything here comes from the local catalogue; nothing the server sends can add to it.

import { statSync, accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, isAbsolute } from "node:path";
import { spawn } from "node:child_process";
import { harnessEnvironment } from "./env.ts";

export type McpToolShape = { toolName: string; serverField: string; toolField: string };

export type Descriptor = {
  id: string;
  displayName: string;
  detect: { command: string; versionArgs: string[]; versionPattern: RegExp; fallbackPaths: string[] };
  acp: { command: string; args: string[] };
  isolation: { args: string[]; env: Record<string, string> };
  signIn: { args: string[] } | undefined;
  systemPrompt: { kind: "meta"; path: string[] } | { kind: "firstPrompt" };
  permissions: { mcpTool: McpToolShape };
  capabilities: { loadSession: boolean; cancel: boolean; usage: boolean; endsTurnOnRejection: boolean };
  envPass: string[];
};

export type Detected = { id: string; displayName: string; ready: boolean; version: string | null; problem: string | null; executable: string | null; needsSignIn?: boolean };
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

// The one value the runner fills in is the harness's own settings directory; a descriptor cannot ask for anything else.
const placeholderPattern = /\{([^{}]*)\}/g;

function onlyKnownPlaceholders(id: unknown, values: string[]): void {
  for (const value of values)
    for (const match of value.matchAll(placeholderPattern))
      if (match[1] !== "harnessHome") fail(id, `unknown placeholder {${match[1]}}; only {harnessHome} is known`);
}

function parseSystemPrompt(id: unknown, value: unknown): Descriptor["systemPrompt"] {
  const prompt = object(id, value, "systemPrompt");
  if (prompt.kind === "firstPrompt") return { kind: "firstPrompt" };
  if (prompt.kind !== "meta") fail(id, `"systemPrompt.kind" must be "meta" or "firstPrompt"`);

  const path = strings(id, prompt.path, "systemPrompt.path");
  if (path.length === 0) fail(id, `"systemPrompt.path" is empty`);
  return { kind: "meta", path };
}

export function parseDescriptor(source: unknown): Descriptor {
  const raw = object("?", source, "descriptor");
  const id = text("?", raw.id, "id");
  if (!idPattern.test(id)) fail(id, `"id" must be lower-case letters, digits and dashes`);

  const detect = object(id, raw.detect, "detect");
  const acp = object(id, raw.acp, "acp");
  const isolation = object(id, raw.isolation, "isolation");
  const mcpTool = object(id, object(id, raw.permissions, "permissions").mcpTool, "permissions.mcpTool");
  const capabilities = object(id, raw.capabilities, "capabilities");
  if (raw.mcp !== "stdio" && raw.mcp !== undefined) fail(id, `"mcp" must be "stdio": only stdio MCP is supported`);

  const acpArgs = strings(id, acp.args, "acp.args");
  const isolationArgs = strings(id, isolation.args ?? [], "isolation.args");
  const isolationEnv = (isolation.env ?? {}) as Record<string, string>;
  if (isolationArgs.length === 0 && Object.keys(isolationEnv).length === 0) fail(id, `"isolation" must give the harness its own settings (args or env)`);
  noPermissionSkipping(id, acpArgs, "acp.args");
  noPermissionSkipping(id, isolationArgs, "isolation.args");
  const signIn = raw.signIn === undefined ? undefined : { args: strings(id, object(id, raw.signIn, "signIn").args, "signIn.args") };
  onlyKnownPlaceholders(id, [...isolationArgs, ...Object.values(isolationEnv), ...(signIn?.args ?? [])]);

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
    isolation: { args: isolationArgs, env: isolationEnv },
    signIn,
    systemPrompt: parseSystemPrompt(id, raw.systemPrompt),
    permissions: { mcpTool: { toolName: text(id, mcpTool.toolName, "permissions.mcpTool.toolName"), serverField: text(id, mcpTool.serverField, "permissions.mcpTool.serverField"), toolField: text(id, mcpTool.toolField, "permissions.mcpTool.toolField") } },
    capabilities: { loadSession: capabilities.loadSession === true, cancel: capabilities.cancel === true, usage: capabilities.usage === true, endsTurnOnRejection: capabilities.endsTurnOnRejection === true },
    envPass: strings(id, object(id, raw.env ?? { pass: [] }, "env").pass ?? [], "env.pass")
  };
}

export function buildCatalogue(sources: unknown[]): Catalogue {
  const byId = new Map<string, Descriptor>();

  for (const descriptor of sources.map(parseDescriptor)) {
    if (byId.has(descriptor.id)) throw new Error(`harness "${descriptor.id}" is described twice`);
    byId.set(descriptor.id, descriptor);
  }

  return { get: (id) => byId.get(id), all: () => [...byId.values()] };
}

// ── Starting ─────────────────────────────────────────────────────────

// The command and arguments to start a harness's ACP server: its own arguments, then the ones that isolate it from the person's settings.
export function launchSpec(descriptor: Descriptor, executable: string, harnessHome: string): { command: string; args: string[]; env: Record<string, string> } {
  const fill = (value: string) => value.replaceAll("{harnessHome}", harnessHome);

  return { command: executable, args: [...descriptor.acp.args, ...descriptor.isolation.args].map(fill), env: Object.fromEntries(Object.entries(descriptor.isolation.env).map(([name, value]) => [name, fill(value)])) };
}

// The command that signs the harness in for its own directory, ready to run: undefined when the descriptor has none.
export function signInSpec(descriptor: Descriptor, executable: string, harnessHome: string): { command: string; args: string[]; env: Record<string, string> } | undefined {
  if (!descriptor.signIn) return undefined;

  const fill = (value: string) => value.replaceAll("{harnessHome}", harnessHome);
  return { command: executable, args: descriptor.signIn.args.map(fill), env: Object.fromEntries(Object.entries(descriptor.isolation.env).map(([name, value]) => [name, fill(value)])) };
}

// The command that signs the harness in for its own directory (a person who is signed in elsewhere may look signed out there), or undefined.
export function signInHint(descriptor: Descriptor, harnessHome: string): string | undefined {
  if (!descriptor.signIn) return undefined;

  const quote = (text: string) => (/\s/.test(text) ? `"${text}"` : text);
  return [descriptor.detect.command, ...descriptor.signIn.args.map((arg) => quote(arg.replaceAll("{harnessHome}", harnessHome)))].join(" ");
}

// Where the descriptor puts the system prompt in session/new; a harness with no such slot gets it in front of the first prompt instead.
export function systemPromptParams(descriptor: Descriptor, prompt: string): Record<string, unknown> {
  if (descriptor.systemPrompt.kind !== "meta") return {};

  const path = [...descriptor.systemPrompt.path];
  const leaf = path.pop() as string;
  const meta: Record<string, any> = {};
  const inner = path.reduce((node, key) => (node[key] = {}), meta);
  inner[leaf] = prompt;

  return { _meta: meta };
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
