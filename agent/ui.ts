// What the person sees. Plain lines a non-expert can follow; never conversation text, never a credential.

export type Out = {
  say: (text: string) => void;
  event: (text: string) => void;
  warn: (text: string) => void;
  error: (text: string) => void;
};

type Writer = { write: (text: string) => unknown };

function clock(now: () => Date): string {
  const d = now();
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

export function createOut(stdout: Writer = process.stdout, stderr: Writer = process.stderr, now: () => Date = () => new Date()): Out {
  return {
    say: (text) => void stdout.write(`${text}\n`),
    event: (text) => void stdout.write(`${clock(now)}  ${text}\n`),
    warn: (text) => void stderr.write(`Warning: ${text}\n`),
    error: (text) => void stderr.write(`Error: ${text}\n`)
  };
}

// The tools to list under "Ready" / "Not ready": only those found on this computer, then ONE line for the known ones that are not installed.
export function harnessLines(found: { displayName: string; ready: boolean; version: string | null; problem: string | null; executable: string | null }[]): { installed: typeof found; notInstalled: string } {
  return { installed: found.filter((f) => f.executable !== null), notInstalled: found.filter((f) => f.executable === null).map((f) => f.displayName).join(", ") };
}

// Tests and anything that must stay quiet.
export const silentOut: Out = { say: () => {}, event: () => {}, warn: () => {}, error: () => {} };

export function recordingOut(): Out & { lines: string[] } {
  const lines: string[] = [];
  return { lines, say: (t) => void lines.push(t), event: (t) => void lines.push(t), warn: (t) => void lines.push(`Warning: ${t}`), error: (t) => void lines.push(`Error: ${t}`) };
}

// The first eight characters of an id, enough to tell conversations apart without printing the whole thing.
export function shortId(id: string): string {
  return String(id).slice(0, 8);
}
