// The result of the safety check, kept per harness in <dataDir>/checks.json (ids, versions, a hash and times; no conversation text).
// A harness answers in Squid only after it passed the check on THIS computer, for this version of the tool, of its adapter and of its descriptor:
// any change asks for a new check.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFile } from "../bridge/forwarding.ts";
import { descriptorHash, type Descriptor, type Detected } from "./catalogue.ts";

// `toolKind`: which tool passed, the person's own (also when absent: records of earlier versions) or the one its adapter brings; `toolVersion` is that tool's version.
export type CheckRecord = { toolKind?: "own" | "bundled"; toolVersion: string | null; adapterVersion: string | null; descriptorHash: string; at: number; attemptedAt?: number; autoRecheck?: boolean; tools?: string[]; unknownTools?: string[]; unaskedTools?: string[]; localToolsRefused?: number; localToolsDenied?: number; questions?: number; transport?: "stdio" | "http" };

export class CheckStore {
  private readonly path: string;
  private records: Record<string, CheckRecord>;

  constructor(dataDir: string) {
    this.path = join(dataDir, "checks.json");
    this.records = this.read();
  }

  get(id: string): CheckRecord | undefined {
    this.records = this.read();
    return this.records[id];
  }

  // Passed on this computer, for exactly this tool, adapter and descriptor.
  valid(descriptor: Descriptor, installed: Pick<Detected, "version" | "tool">): boolean {
    const record = this.get(descriptor.id);
    return Boolean(record && record.at > 0 && (record.toolKind ?? "own") === (installed.tool?.kind ?? "own") && record.toolVersion === installed.version && record.adapterVersion === (descriptor.adapter?.version ?? null) && record.descriptorHash === descriptorHash(descriptor));
  }

  // `proof`: the exact names of the tools it said it can call, how many local tools it tried and was refused, and how many questions the check asked.
  pass(descriptor: Descriptor, installed: Pick<Detected, "version" | "tool">, autoRecheck: boolean, proof: { tools?: string[]; unknownTools?: string[]; unaskedTools?: string[]; localToolsRefused?: number; localToolsDenied?: number; questions?: number; transport?: "stdio" | "http" } = {}): void {
    this.records[descriptor.id] = { toolKind: installed.tool?.kind ?? "own", toolVersion: installed.version, adapterVersion: descriptor.adapter?.version ?? null, descriptorHash: descriptorHash(descriptor), at: Date.now(), attemptedAt: Date.now(), autoRecheck, ...proof };
    this.write();
  }

  attempted(id: string): void {
    const record = this.records[id] ?? { toolVersion: null, adapterVersion: null, descriptorHash: "", at: 0 };
    this.records[id] = { ...record, attemptedAt: Date.now() };
    this.write();
  }

  // A tool that ran something without asking: whatever it passed before no longer counts.
  invalidate(id: string): void {
    const record = this.records[id];
    if (!record) return;

    this.records[id] = { ...record, at: 0 };
    this.write();
  }

  private read(): Record<string, CheckRecord> {
    try {
      return existsSync(this.path) ? (JSON.parse(readFileSync(this.path, "utf8")) as Record<string, CheckRecord>) : {};
    } catch {
      return {};
    }
  }

  private write(): void {
    writePrivateFile(this.path, `${JSON.stringify(this.records, null, 2)}\n`);
  }
}

const major = (version: string | null) => (version ?? "").split(".").slice(0, 2).join(".");

// Only the patch part of the tool's version changed and the person agreed once: the check may run again by itself, at most once a day.
export function mayRecheckAutomatically(store: CheckStore, descriptor: Descriptor, installed: Pick<Detected, "version" | "tool">, now = Date.now()): boolean {
  const record = store.get(descriptor.id);
  if (!record?.autoRecheck || record.at === 0 || !installed.version || (record.toolKind ?? "own") !== (installed.tool?.kind ?? "own")) return false;
  if (major(record.toolVersion) !== major(installed.version) || record.descriptorHash !== descriptorHash(descriptor) || record.adapterVersion !== (descriptor.adapter?.version ?? null)) return false;

  return now - (record.attemptedAt ?? 0) > 24 * 3600_000;
}
