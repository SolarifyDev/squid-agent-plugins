// Which tool answers: a table of versions against the supported range, with and without a bundled tool; and the range arithmetic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseTool, compareVersions, describeRange, parseVersions, rangeOfDependency, supports, type ChoiceInput } from "./toolchoice.ts";

const base: ChoiceInput = { name: "Codex", versions: ">=0.177.4 <0.178.0", upgrade: "npm install -g @openai/codex@latest", ownVersion: "0.177.4", bundled: { version: "0.177.4" } };
const choose = (over: Partial<ChoiceInput>) => chooseTool({ ...base, ...over });

test("a version inside the range is the person's own, with or without a bundled tool", () => {
  for (const ownVersion of ["0.177.4", "0.177.9", "0.177.100"]) for (const bundled of [base.bundled, undefined]) assert.deepEqual(choose({ ownVersion, bundled }), { use: "own" }, ownVersion);
});

test("no range declared: the person's own, whatever its version", () => {
  for (const ownVersion of ["0.1.0", "99.0.0", null]) assert.deepEqual(choose({ versions: undefined, ownVersion }), { use: "own" });
});

test("older, newer or unknown, with a bundled tool: the bundled one, with a short note that says how to use their own", () => {
  assert.deepEqual(choose({ ownVersion: "0.142.2" }), { use: "bundled", note: "Codex 0.142.2 is older than Squid supports with it (0.177.4 to 0.177.x); using the Codex 0.177.4 that comes with its adapter. To use your own, update it: npm install -g @openai/codex@latest." });
  assert.deepEqual(choose({ ownVersion: "0.178.0" }), { use: "bundled", note: "Codex 0.178.0 is newer than Squid supports with it (0.177.4 to 0.177.x); using the Codex 0.177.4 that comes with its adapter. A newer squid-agent may support it: run it again later." });
  assert.deepEqual(choose({ ownVersion: null }), { use: "bundled", note: "Codex's version could not be read, and Squid supports 0.177.4 to 0.177.x with it; using the Codex 0.177.4 that comes with its adapter. To use your own, update it: npm install -g @openai/codex@latest." });
  assert.deepEqual(choose({ ownVersion: "0.142.2", upgrade: undefined, bundled: { version: undefined } }), { use: "bundled", note: "Codex 0.142.2 is older than Squid supports with it (0.177.4 to 0.177.x); using the Codex that comes with its adapter. To use your own, update it to a supported version." });
});

test("older, newer or unknown, with nothing bundled: not ready, and the problem says the version, what is supported and what to do", () => {
  assert.deepEqual(choose({ ownVersion: "0.142.2", bundled: undefined }), { use: "none", problem: "Codex 0.142.2 is older than Squid supports with it (0.177.4 to 0.177.x). Update it: npm install -g @openai/codex@latest." });
  assert.deepEqual(choose({ ownVersion: "0.200.0", bundled: undefined }), { use: "none", problem: "Codex 0.200.0 is newer than Squid supports with it (0.177.4 to 0.177.x). A newer squid-agent may support it: run it again later." });
  assert.deepEqual(choose({ ownVersion: null, bundled: undefined, upgrade: undefined }), { use: "none", problem: "Codex's version could not be read, and Squid supports 0.177.4 to 0.177.x with it. Update it to a supported version." });
  assert.deepEqual(choose({ versions: ">=2.1.327", ownVersion: "2.0.0", bundled: undefined, name: "Claude Code", upgrade: "claude update" }), { use: "none", problem: "Claude Code 2.0.0 is older than Squid supports with it (2.1.327 or newer). Update it: claude update." });
});

test("the edges of a range: the lower bound is in, the upper bound is out, a pre-release is below its release", () => {
  assert.equal(supports(">=1.2.3 <1.3.0", "1.2.3"), "yes");
  assert.equal(supports(">=1.2.3 <1.3.0", "1.2.2"), "older");
  assert.equal(supports(">=1.2.3 <1.3.0", "1.3.0"), "newer");
  assert.equal(supports(">=1.2.3 <1.3.0", "1.3.0-beta.1"), "yes");
  assert.equal(supports(">=1.2.3", "1.2.3-rc.1"), "older");
  assert.equal(supports(">=1.2.3", "garbage"), "unknown");
  assert.ok(compareVersions("0.9.0", "0.10.0") < 0 && compareVersions("2.0.0", "1.99.99") > 0);
});

test("a dependency range becomes the range a descriptor states", () => {
  assert.equal(rangeOfDependency("^0.177.4"), ">=0.177.4 <0.178.0");
  assert.equal(rangeOfDependency("^1.2.3"), ">=1.2.3 <2.0.0");
  assert.equal(rangeOfDependency("^0.0.3"), ">=0.0.3 <0.0.4");
  assert.equal(rangeOfDependency("~1.2.3"), ">=1.2.3 <1.3.0");
  assert.equal(rangeOfDependency("1.2.3"), ">=1.2.3 <1.2.4");
  for (const odd of [">=1.0.0", "*", "latest", "1.x", "^1.2.3 || ^2.0.0"]) assert.equal(rangeOfDependency(odd), undefined, odd);
});

test("ranges are described in plain words", () => {
  assert.equal(describeRange(parseVersions(">=0.177.4 <0.178.0")), "0.177.4 to 0.177.x");
  assert.equal(describeRange(parseVersions(">=1.2.3 <2.0.0")), "1.2.3 to 1.x.x");
  assert.equal(describeRange(parseVersions(">=2.1.327")), "2.1.327 or newer");
  assert.equal(describeRange(parseVersions(">=1.2.3 <1.5.0")), "1.2.3 up to, but not including, 1.5.0");
});
