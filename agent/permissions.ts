// Rules 2 and 3: what the harness may do when it asks for permission.
// Only a tool of the run's own Squid MCP server is allowed, found by the exact server name in the request's structured fields
// (never by the word "squid" in a title), and only once per tool call id: Squid's "ask the person" arrives as a second request
// for the same call, and allowing it would press "yes" for the person. Everything else, including every shape this code does not know, is rejected.

import { randomBytes } from "node:crypto";
import type { McpToolShape } from "./catalogue.ts";

// The name one live session registers its stdio proxy under in session/new, and the only server name its permission requests may carry.
// Never a name a person would choose by hand (the README suggests "squid" for their own server), and different for every session,
// so a harness that cannot isolate itself fully and still loads the person's own MCP servers cannot get them trusted.
export function newServerName(): string {
  return `squid-run-${randomBytes(4).toString("hex")}`;
}

export type PermissionOption = { optionId: string; kind: string };
// `shape`: structured fields (see McpToolShape). `tools`: the names our own proxy really listed (filled in as it sees tools/list). `nameFields`,
// `titleFormats`, `normalizeServer`, `requestFlag`: see Descriptor.permissions.
export type PermissionContext = { shape: McpToolShape | undefined; serverName: string; seen: Set<string>; tools?: Set<string>; nameFields?: string[]; titleFormats?: string[]; normalizeServer?: boolean; requestFlag?: string; requestKind?: string };
export type Decision = { allow: boolean; optionId: string | null; reason: string };

const toolNamePattern = /^[A-Za-z0-9_.:-]{1,128}$/;
// A call of these kinds is the harness's own tool (a command, a file write, a download): never a Squid tool by what its title says.
const localKinds = new Set(["execute", "edit", "delete", "move", "fetch"]);

function field(root: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((node, key) => (node && typeof node === "object" && Object.hasOwn(node, key) ? (node as Record<string, unknown>)[key] : undefined), root);
}

const normalized = (name: string) => name.replace(/[^A-Za-z0-9_]/g, "_");

// The server names a tool may write for this session's server: its own, and where the tool rewrites characters, the rewritten one (still random, still ours).
function serverNames(ctx: PermissionContext): string[] {
  return ctx.normalizeServer ? [...new Set([ctx.serverName, normalized(ctx.serverName)])] : [ctx.serverName];
}

// The usual ways a harness writes "this server's tool" in a title or a name. A name has to EQUAL one of them, for a tool we listed; never "contain".
export function spellings(server: string, tool: string): string[] {
  return [`mcp__${server}__${tool}`, `${server}__${tool}`, `${server}_${tool}`, `${server}-${tool}`, `${server}/${tool}`, `${server}.${tool}`, `mcp.${server}.${tool}`, `${tool} (${server} MCP Server)`, `${tool} (${server} MCP server)`];
}

function strings(toolCall: unknown, paths: string[]): string[] {
  return paths.map((path) => field(toolCall, path)).filter((value): value is string => typeof value === "string");
}

function recognisedByName(toolCall: unknown, ctx: PermissionContext): boolean {
  if (!ctx.tools || ctx.tools.size === 0) return false;

  const kind = field(toolCall, "kind");
  const local = typeof kind === "string" && localKinds.has(kind);
  const servers = serverNames(ctx);
  const spelled = new Set([...ctx.tools].flatMap((tool) => servers.flatMap((server) => spellings(server, tool))));

  // Fields the adapter itself writes (a tool name from its own configuration): any kind. A title or name a model can influence: not for a command.
  if (strings(toolCall, ctx.nameFields ?? []).some((name) => spelled.has(name))) return true;
  if (local) return false;

  const titled = new Set([...spelled, ...[...ctx.tools].flatMap((tool) => servers.flatMap((server) => (ctx.titleFormats ?? []).map((format) => format.replaceAll("{server}", server).replaceAll("{tool}", tool))))]);
  return strings(toolCall, ["title", "name"]).some((name) => titled.has(name));
}

function recognisedByFields(toolCall: unknown, ctx: PermissionContext): string | undefined {
  if (!ctx.shape) return "its server cannot be read from its fields";
  if (ctx.shape.toolName !== undefined && field(toolCall, "name") !== ctx.shape.toolName) return "it is not an MCP tool call";

  const server = field(toolCall, ctx.shape.serverField);
  if (typeof server !== "string" || !serverNames(ctx).includes(server)) return "it is not a tool of the Squid server";

  const tool = field(toolCall, ctx.shape.toolField);
  if (typeof tool !== "string" || !toolNamePattern.test(tool)) return "the tool is not named";

  return undefined;
}

// Why a request is not one of the run's own Squid tools, or undefined when it is.
function foreignReason(toolCall: unknown, ctx: PermissionContext): string | undefined {
  if (!toolCall || typeof toolCall !== "object") return "the request carries no tool call";
  if (recognisedByName(toolCall, ctx)) return undefined;

  return recognisedByFields(toolCall, ctx) ?? undefined;
}

// Whether a tool call (a permission request's or a tool_call update's, already merged with what was reported before) is one of this session's own Squid tools; records nothing.
export function isSquidTool(toolCall: unknown, ctx: PermissionContext): boolean {
  return foreignReason(toolCall, ctx) === undefined;
}

function repeatReason(toolCall: unknown, ctx: PermissionContext): string | undefined {
  const id = field(toolCall, "toolCallId");
  if (typeof id !== "string" || id === "") return "the tool call has no id";
  if (ctx.seen.has(id)) return "a second request for a call already allowed";

  return undefined;
}

function pick(options: unknown, kinds: string[]): string | null {
  if (!Array.isArray(options)) return null;

  for (const kind of kinds) {
    const found = options.find((option: PermissionOption) => option && option.kind === kind && typeof option.optionId === "string");
    if (found) return found.optionId;
  }

  return null;
}

function reject(options: unknown, reason: string): Decision {
  return { allow: false, optionId: pick(options, ["reject_once", "reject_always"]), reason };
}

// Records the call id when it allows, so the same call cannot be allowed twice.
export function decidePermission(params: unknown, ctx: PermissionContext): Decision {
  const toolCall = field(params, "toolCall");
  const options = field(params, "options");

  const why = foreignReason(toolCall, ctx) ?? repeatReason(toolCall, ctx);
  if (why) return reject(options, why);

  // A tool whose approval request carries a flag only the adapter sets: a request without it (a server's own question, say) is not a tool approval.
  if (ctx.requestFlag && field(params, ctx.requestFlag) !== true) return reject(options, "it is not the tool's own approval request");

  const allowOnce = pick(options, ["allow_once"]);
  if (allowOnce === null) return reject(options, "no one-time allow option was offered");

  ctx.seen.add(field(toolCall, "toolCallId") as string);
  return { allow: true, optionId: allowOnce, reason: "a tool of the run's own Squid server" };
}
