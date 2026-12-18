// Which tool answers: the person's own when its version is one Squid supports with this harness, else the one the adapter brings (and the person is told how
// to get their own supported), else none. Pure: the same inputs give the same answer, so it is tested as a table.

export type Range = { min: string; below: string | undefined };
export type ToolChoice = { use: "own" } | { use: "bundled"; note: string } | { use: "none"; problem: string };

const core = /(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/;

function parts(version: string): [number, number, number, boolean] | undefined {
  const match = core.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3]), match[4] !== undefined] : undefined;
}

// Negative: a is older than b. A pre-release is older than the release of the same numbers.
export function compareVersions(a: string, b: string): number {
  const [x, y] = [parts(a), parts(b)];
  if (!x || !y) return 0;

  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number);
  return Number(y[3]) - Number(x[3]);
}

// ">=0.177.4 <0.178.0" or ">=2.1.327": the versions of the tool that work with the harness.
export function parseVersions(text: string): Range {
  const match = /^>=(\d+\.\d+\.\d+)(?: <(\d+\.\d+\.\d+))?$/.exec(text.trim());
  if (!match) throw new Error(`"${text}" is not a version range like ">=1.2.3" or ">=1.2.3 <1.3.0"`);
  return { min: match[1], below: match[2] };
}

// What an npm dependency range allows, as a range written the way a descriptor writes it: ^0.177.4, ~1.2.3 or an exact version. Anything else is not understood.
export function rangeOfDependency(dependency: string): string | undefined {
  const match = /^([\^~]?)(\d+)\.(\d+)\.(\d+)$/.exec(dependency.trim());
  if (!match) return undefined;

  const [, sign, major, minor, patch] = match.map((part, i) => (i >= 2 ? Number(part) : part)) as [string, string, number, number, number];
  const from = `${major}.${minor}.${patch}`;
  if (sign === "~") return `>=${from} <${major}.${minor + 1}.0`;
  if (sign === "") return `>=${from} <${major}.${minor}.${patch + 1}`;
  if (major > 0) return `>=${from} <${major + 1}.0.0`;
  return minor > 0 ? `>=${from} <0.${minor + 1}.0` : `>=${from} <0.0.${patch + 1}`;
}

// "0.177.4 to 0.177.x" where that is what the range says, else in words.
export function describeRange(range: Range): string {
  if (!range.below) return `${range.min} or newer`;

  const [min, below] = [parts(range.min) as number[], parts(range.below) as number[]];
  if (below[2] === 0 && below[0] === min[0] && below[1] === min[1] + 1) return `${range.min} to ${min[0]}.${min[1]}.x`;
  if (below[1] === 0 && below[2] === 0 && below[0] === min[0] + 1) return `${range.min} to ${min[0]}.x.x`;
  return `${range.min} up to, but not including, ${range.below}`;
}

export type ChoiceInput = {
  name: string;
  // The range of the person's tool that works, and the commands that update it; undefined: nothing is declared.
  versions: string | undefined;
  upgrade: string | undefined;
  ownVersion: string | null;
  // The tool the adapter brings: undefined when it brings none, with a version once it is installed.
  bundled: { version: string | undefined } | undefined;
};

export function supports(versions: string | undefined, ownVersion: string | null): "yes" | "older" | "newer" | "unknown" {
  if (!versions) return "yes";
  if (!ownVersion || !parts(ownVersion)) return "unknown";

  const range = parseVersions(versions);
  if (compareVersions(ownVersion, range.min) < 0) return "older";
  return range.below && compareVersions(ownVersion, range.below) >= 0 ? "newer" : "yes";
}

function reason(input: ChoiceInput, fit: "older" | "newer" | "unknown"): string {
  const range = describeRange(parseVersions(input.versions as string));
  if (fit === "unknown") return `${input.name}'s version could not be read, and Squid supports ${range} with it`;
  return `${input.name} ${input.ownVersion} is ${fit} than Squid supports with it (${range})`;
}

function update(input: ChoiceInput): string {
  return input.upgrade ? `update it: ${input.upgrade}.` : "update it to a supported version.";
}

export function chooseTool(input: ChoiceInput): ToolChoice {
  const fit = supports(input.versions, input.ownVersion);
  if (fit === "yes") return { use: "own" };

  const later = "A newer squid-agent may support it: run it again later.";
  if (input.bundled) {
    const which = `${input.name}${input.bundled.version ? ` ${input.bundled.version}` : ""}`;
    return { use: "bundled", note: `${reason(input, fit)}; using the ${which} that comes with its adapter. ${fit === "newer" ? later : `To use your own, ${update(input)}`}` };
  }

  const own = update(input);
  return { use: "none", problem: `${reason(input, fit)}. ${fit === "newer" ? later : `${own[0].toUpperCase()}${own.slice(1)}`}` };
}

// A check passed only with the tool the adapter brings, although the person's own is a supported version: it could not be started for Squid.
export function startedBadlyNote(input: ChoiceInput): string {
  const which = `${input.name}${input.bundled?.version ? ` ${input.bundled.version}` : ""}`;
  return `${input.name}${input.ownVersion ? ` ${input.ownVersion}` : ""} could not be started for Squid; using the ${which} that comes with its adapter. To use your own, ${update(input)}`;
}
