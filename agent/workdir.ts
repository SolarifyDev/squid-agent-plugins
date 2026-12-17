// Rule 6: a conversation's working directory is a fresh, empty, private folder under the runner's own data directory.
// The harness starts there, never in the person's own folders. Ids come from the server, so they are checked before they become part of a path.

import { mkdirSync, rmSync, lstatSync } from "node:fs";
import { join } from "node:path";

const guidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Returns the id in its canonical (lower-case) form.
export function assertGuid(what: string, value: unknown): string {
  if (typeof value !== "string" || !guidPattern.test(value)) throw new Error(`${what} is not a valid id`);
  return value.toLowerCase();
}

// The harness's own settings directory: one per harness under the runner's data folder, private, kept between runs
// (session/load needs what is in it, and so does its sign-in) and removed by `disconnect`.
export function harnessHomeOf(dataDir: string, harnessId: string): string {
  const home = join(dataDir, "harness", harnessId);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return home;
}

export function workRoot(dataDir: string): string {
  return join(dataDir, "work");
}

export function workdirPath(dataDir: string, conversationId: string): string {
  return join(workRoot(dataDir), assertGuid("conversationId", conversationId));
}

function removeIfPresent(path: string, maxRetries = 10): void {
  try {
    lstatSync(path);
  } catch {
    return;
  }

  // rmSync never follows a symlink it is asked to remove; it removes the link itself.
  rmSync(path, { recursive: true, force: true, maxRetries, retryDelay: 100 });
}

export function createWorkdir(dataDir: string, conversationId: string): string {
  const path = workdirPath(dataDir, conversationId);

  removeIfPresent(path);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  return path;
}

// Tidying up after a session that is over: on Windows a process that is still ending keeps its folder busy, and that must not fail the check or the conversation's
// next question. What stays behind is swept at the next start, and createWorkdir never hands out a folder with old contents.
export function removeWorkdir(dataDir: string, conversationId: string): void {
  const path = workdirPath(dataDir, conversationId);

  try {
    removeIfPresent(path, 3);
  } catch {
    // Left for the sweep.
  }
}

export function sweepWorkdirs(dataDir: string): void {
  rmSync(workRoot(dataDir), { recursive: true, force: true });
  mkdirSync(workRoot(dataDir), { recursive: true, mode: 0o700 });
}
