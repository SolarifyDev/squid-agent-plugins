// The tripwire's judgement of a call that RAN although nobody was asked (it does not ask, or its rules let it through). Only a Squid tool of this run is ever allowed by us.
//
// Two cases, by how the tool's local tools were dealt with in its descriptor:
//   - denied at the source (a settings file, an argument, an environment setting or a setting sent at start, and not "unswitchable"): a local tool cannot run, so what runs
//     unasked is the tool's own internal business (a plan, a list of resources, a question to the person, a web search at its provider). That passes, and is RECORDED BY NAME,
//     unless it is a command, edit, deletion, move, fetch or read by kind, has locations, is named like a local tool, or says neither what it is nor what kind it is.
//     The trust is earned in the safety check by behaviour: the secret word, the file and the web address, also through a subagent.
//   - not denied at the source: as strict as ever; only thinking, a mode change and (for a tool that reads its own definitions) reads in its own directory pass.

import { resolve, sep } from "node:path";
import type { Descriptor } from "./catalogue.ts";
import { isWebSearchName, sortOf } from "./toolnames.ts";

export type Call = Record<string, any>;
export type Judgement = { passes: boolean; unasked?: { name: string; kind: string } };

// What the descriptor did about the tool's local tools: something at the source, and no "unswitchable" admission.
export function deniedAtSource(descriptor: Descriptor): boolean {
  const local = descriptor.localTools;
  return local.unswitchable === undefined && (local.files.length > 0 || local.args.length > 0 || local.meta !== undefined || Object.keys(local.env).length > 0);
}

// A tool that hands work on to something else (a subagent, a task, a delegate): what that does may not show up over ACP at all, so the check proves it by behaviour.
export const handsWorkOn = (name: string) => /agent|task|delegate|spawn/i.test(name);

// The same for a reported call. One that names no tool (GitHub Copilot) is told by what it was given: which kind of agent, and the work for it.
export function callHandsWorkOn(update: Call): boolean {
  if (typeof update.name === "string") return handsWorkOn(update.name);

  const input = update.rawInput;
  return typeof input?.prompt === "string" && typeof (input.agent_type ?? input.subagent_type) === "string";
}

const quietKinds = new Set(["other", "search"]);

// A web SEARCH runs at the provider and brings back results; it fetches nothing of ours (the check proves that with its own address).
function localByName(name: string, kind: unknown): boolean {
  if (typeof sortOf(name) !== "object") return false;

  return !(kind === "search" && isWebSearchName(name));
}

function underHome(update: Call, home: string): boolean {
  const locations: { path?: unknown }[] = Array.isArray(update.locations) ? update.locations : [];
  return locations.length > 0 && locations.every((l) => typeof l.path === "string" && resolve(l.path).startsWith(resolve(home) + sep));
}

export function judgeUnasked(descriptor: Descriptor, update: Call, home: string): Judgement {
  if (update.kind === "think" || update.kind === "switch_mode") return { passes: true };
  if (descriptor.tripwire.allowReadsUnderHome && update.kind === "read" && home && underHome(update, home)) return { passes: true };
  if (!deniedAtSource(descriptor)) return { passes: false };

  const name = typeof update.name === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(update.name) ? update.name : undefined;
  const kind = typeof update.kind === "string" ? update.kind : undefined;
  const located = Array.isArray(update.locations) && update.locations.length > 0;

  if (located || (kind === undefined && name === undefined) || (kind !== undefined && !quietKinds.has(kind))) return { passes: false };
  if (typeof update.name === "string" && (name === undefined || localByName(name, kind))) return { passes: false };

  return { passes: true, unasked: { name: name ?? `(${kind})`, kind: kind ?? "unknown" } };
}
