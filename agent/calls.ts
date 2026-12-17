// The tool calls of one turn, merged by toolCallId. ACP reports a call once in full (`tool_call`) and then only what changed (`tool_call_update`:
// often just the id and a status), and a permission request may carry only a part of it too. So a call is judged on the merged call, never on one message.
// What the first report said stays (title, kind, name, input, locations, _meta): a later message may fill in what was missing, but cannot turn a call that
// was reported as a command into a Squid tool. Status and output always follow the latest message.

import { decidePermission, isSquidTool, type Decision, type PermissionContext } from "./permissions.ts";

export type Call = Record<string, any>;

// What describes WHICH call this is; the first report wins for these.
const identity = new Set(["name", "title", "kind", "rawInput", "locations", "_meta"]);
const localKinds = new Set(["execute", "edit", "delete", "move", "fetch"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// `known` wins wherever it has a value; `next` only fills what is missing.
function fill(known: unknown, next: unknown): unknown {
  if (known === undefined || known === null) return next;
  if (!isObject(known) || !isObject(next)) return known;

  const merged: Record<string, unknown> = { ...known };
  for (const [key, value] of Object.entries(next)) merged[key] = fill(known[key], value);
  return merged;
}

export function mergeCall(known: Call | undefined, message: Call): Call {
  const merged: Call = { ...(known ?? {}) };

  for (const [key, value] of Object.entries(message)) {
    if (value === undefined || key === "sessionUpdate") continue;
    merged[key] = identity.has(key) ? fill(known?.[key], value) : value;
  }

  return merged;
}

type Entry = { call: Call; localAtFirst: boolean; squidAtFirst: boolean };

export class CallTracker {
  private readonly entries = new Map<string, Entry>();
  private readonly context: () => PermissionContext;

  constructor(context: () => PermissionContext) {
    this.context = context;
  }

  // A tool_call or tool_call_update (or a permission request's toolCall): the call as it stands after this message.
  take(message: Call): Call {
    const id = message?.toolCallId;
    if (typeof id !== "string" || id === "") return message;

    const entry = this.entries.get(id);
    const call = mergeCall(entry?.call, message);

    if (!entry) this.entries.set(id, { call, localAtFirst: typeof call.kind === "string" && localKinds.has(call.kind), squidAtFirst: isSquidTool(call, this.context()) });
    else entry.call = call;

    return call;
  }

  // A permission request, judged on the merged call; a call first reported as a command is not a Squid tool whatever the request says.
  decide(params: any): Decision & { call?: Call } {
    const ctx = this.context();
    const taken = params?.toolCall ? this.take(params.toolCall) : undefined;
    const options = Array.isArray(params?.options) ? params.options : [];

    // A tool that reports every call as a command and asks about its MCP tools as "other": the request's own kind is the one that counts, and the call is judged with it.
    if (ctx.requestKind !== undefined && taken && params.toolCall.kind !== ctx.requestKind) return { allow: false, optionId: (options.find((o: any) => o?.kind === "reject_once") ?? options.find((o: any) => o?.kind === "reject_always"))?.optionId ?? null, reason: "its request is not the kind of a Squid tool's", call: taken };

    const merged = taken ? { ...params, toolCall: ctx.requestKind === undefined ? taken : { ...taken, kind: params.toolCall.kind } } : params;

    if (merged?.toolCall && !(ctx.requestKind === undefined ? this.isSquid(merged.toolCall) : isSquidTool(merged.toolCall, ctx))) {
      const reject = options.find((o: any) => o?.kind === "reject_once") ?? options.find((o: any) => o?.kind === "reject_always");
      return { allow: false, optionId: reject?.optionId ?? null, reason: "its first report was not a Squid tool", call: taken };
    }

    return { ...decidePermission(merged, ctx), call: taken };
  }

  // A Squid tool: one we allowed ourselves, or one that reads as such from the merged call, unless its first report was a command that was not.
  isSquid(call: Call): boolean {
    const id = call.toolCallId;
    if (typeof id === "string" && this.context().seen.has(id)) return true;

    const entry = typeof id === "string" ? this.entries.get(id) : undefined;
    if (entry && entry.localAtFirst && !entry.squidAtFirst) return false;

    return isSquidTool(call, this.context());
  }
}
