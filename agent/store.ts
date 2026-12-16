// Which harness session belongs to which conversation, kept in <data>/sessions.json (ids and times only, mode 600),
// so that after a restart the runner can ask the harness to load the session instead of replaying the conversation.

import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFile } from "../bridge/forwarding.ts";
import { assertGuid } from "./workdir.ts";

export type StoredSession = { harness: string; sessionId: string };
type Entry = StoredSession & { at: number };

const maxAgeMs = 30 * 86_400_000;

function wellFormed(id: string, entry: any): entry is Entry {
  try {
    assertGuid("conversationId", id);
  } catch {
    return false;
  }

  return typeof entry?.harness === "string" && typeof entry?.sessionId === "string" && typeof entry?.at === "number";
}

export class SessionStore {
  private readonly path: string;
  private entries: Record<string, Entry>;

  constructor(dataDir: string) {
    this.path = join(dataDir, "sessions.json");
    this.entries = this.read();
  }

  get(conversationId: string): StoredSession | undefined {
    const entry = this.entries[conversationId.toLowerCase()];
    return entry ? { harness: entry.harness, sessionId: entry.sessionId } : undefined;
  }

  // Whether any remembered conversation belongs to this harness: it was answering in Squid on this computer.
  usedBy(harness: string): boolean {
    return Object.values(this.entries).some((entry) => entry.harness === harness);
  }

  set(conversationId: string, session: StoredSession): void {
    this.entries[conversationId.toLowerCase()] = { ...session, at: Date.now() };
    this.write();
  }

  delete(conversationId: string): void {
    delete this.entries[conversationId.toLowerCase()];
    this.write();
  }

  private read(): Record<string, Entry> {
    if (!existsSync(this.path)) return {};

    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as Record<string, unknown>;
      const fresh = Object.entries(raw).filter(([id, entry]) => wellFormed(id, entry) && Date.now() - (entry as Entry).at < maxAgeMs);
      return Object.fromEntries(fresh) as Record<string, Entry>;
    } catch {
      return {};
    }
  }

  private write(): void {
    const temporary = `${this.path}.${process.pid}.tmp`;
    writePrivateFile(temporary, `${JSON.stringify(this.entries, null, 2)}\n`);
    renameSync(temporary, this.path);
  }
}
