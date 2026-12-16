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
export type PermissionContext = { shape: McpToolShape; serverName: string; seen: Set<string> };
export type Decision = { allow: boolean; optionId: string | null; reason: string };

const toolNamePattern = /^[A-Za-z0-9_.:-]{1,128}$/;

function field(root: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((node, key) => (node && typeof node === "object" && Object.hasOwn(node, key) ? (node as Record<string, unknown>)[key] : undefined), root);
}

// Why a request is not one of the run's own Squid tools, or undefined when it is.
function foreignReason(toolCall: unknown, ctx: PermissionContext): string | undefined {
  if (!toolCall || typeof toolCall !== "object") return "the request carries no tool call";
  if (field(toolCall, "name") !== ctx.shape.toolName) return "it is not an MCP tool call";
  if (field(toolCall, ctx.shape.serverField) !== ctx.serverName) return "it is not a tool of the Squid server";

  const tool = field(toolCall, ctx.shape.toolField);
  if (typeof tool !== "string" || !toolNamePattern.test(tool)) return "the tool is not named";

  return undefined;
}

// Whether a tool call (a permission request's or a tool_call update's) is one of this session's own Squid tools; records nothing.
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

  const allowOnce = pick(options, ["allow_once"]);
  if (allowOnce === null) return reject(options, "no one-time allow option was offered");

  ctx.seen.add(field(toolCall, "toolCallId") as string);
  return { allow: true, optionId: allowOnce, reason: "a tool of the run's own Squid server" };
}
