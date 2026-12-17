// Rule 6: every conversation gets a fresh, empty, private folder under the runner's own data directory, and an id never becomes a path by accident.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readdirSync, statSync, existsSync, writeFileSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertGuid, createWorkdir, removeWorkdir, sweepWorkdirs, workdirPath } from "./workdir.ts";

const id = "6d3b12c0-3864-4209-a0a4-465e41e972e4";
const posix = process.platform !== "win32";
const home = () => mkdtempSync(join(tmpdir(), "sqa-"));

test("a workdir is created empty and private under <data>/work", () => {
  const data = home();
  const dir = createWorkdir(data, id);

  assert.equal(dir, join(data, "work", id));
  assert.deepEqual(readdirSync(dir), []);
  if (posix) assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test("creating a workdir again gives a fresh empty folder, never the old contents", () => {
  const data = home();
  const dir = createWorkdir(data, id);
  writeFileSync(join(dir, "left-behind.txt"), "x");

  assert.deepEqual(readdirSync(createWorkdir(data, id)), []);
});

test("removeWorkdir deletes the folder and tolerates one that is already gone", () => {
  const data = home();
  const dir = createWorkdir(data, id);

  removeWorkdir(data, id);
  removeWorkdir(data, id);

  assert.equal(existsSync(dir), false);
});

test("a folder that a process still uses does not make removeWorkdir fail, and is swept later", async (t) => {
  const data = home();
  const dir = createWorkdir(data, id);
  const holder = spawn(process.execPath, ["-e", "process.stdout.write('up'); setInterval(() => {}, 1000)"], { cwd: dir, stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => (posix && chmodSync(join(data, "work"), 0o700), holder.kill("SIGKILL")));
  await once(holder.stdout, "data");
  // Elsewhere a folder in use can be removed, so there it is made impossible in another way.
  if (posix) chmodSync(join(data, "work"), 0o500);

  assert.doesNotThrow(() => removeWorkdir(data, id));

  if (posix) chmodSync(join(data, "work"), 0o700);
  holder.kill("SIGKILL");
  await once(holder, "exit");
  sweepWorkdirs(data);
  assert.deepEqual(readdirSync(join(data, "work")), []);
});

test("sweepWorkdirs removes everything a crashed runner left behind", () => {
  const data = home();
  createWorkdir(data, id);
  createWorkdir(data, "11111111-1111-4111-8111-111111111111");

  sweepWorkdirs(data);

  assert.deepEqual(readdirSync(join(data, "work")), []);
});

for (const bad of ["../etc", "..", ".", "", "a/b", "a\\b", "6d3b12c0-3864-4209-a0a4-465e41e972e4/../x", "6d3b12c0-3864-4209-a0a4-465e41e972eZ", "C:\\x", "/etc/passwd", "x".repeat(300)]) {
  test(`an id that is not a GUID is refused before it touches a path: ${JSON.stringify(bad).slice(0, 40)}`, () => {
    const data = home();

    assert.throws(() => assertGuid("conversationId", bad), /not a valid/);
    assert.throws(() => workdirPath(data, bad), /not a valid/);
    assert.throws(() => createWorkdir(data, bad), /not a valid/);
    assert.equal(existsSync(join(data, "work")), false);
  });
}

test("ids that are not strings are refused", () => {
  assert.throws(() => assertGuid("conversationId", 5 as never), /not a valid/);
  assert.throws(() => assertGuid("conversationId", undefined as never), /not a valid/);
});

test("an upper-case GUID maps to the same folder as its lower-case form", () => {
  assert.equal(workdirPath("/d", id.toUpperCase()), workdirPath("/d", id));
});

test("a symlink planted in place of the folder is not followed when it is removed", { skip: !posix }, () => {
  const data = home();
  const outside = home();
  writeFileSync(join(outside, "keep.txt"), "x");
  mkdirSync(join(data, "work"), { recursive: true });
  symlinkSync(outside, join(data, "work", id));

  createWorkdir(data, id);

  assert.equal(existsSync(join(outside, "keep.txt")), true);
  rmSync(data, { recursive: true, force: true });
});
