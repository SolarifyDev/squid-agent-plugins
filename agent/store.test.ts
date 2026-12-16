// The runner remembers which harness session belongs to which conversation, so a restart can load it again.
import { test } from "node:test";
import assert from "node:assert/strict";
import { statSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionStore } from "./store.ts";
import { tempDir } from "./testing/harness-fixture.ts";

const id = "6d3b12c0-3864-4209-a0a4-465e41e972e4";

test("what is set is there after a reload from disk", () => {
  const dir = tempDir();
  new SessionStore(dir).set(id, { harness: "antigravity", sessionId: "s-1" });

  assert.deepEqual(new SessionStore(dir).get(id)?.sessionId, "s-1");
  assert.equal(new SessionStore(dir).get(id)?.harness, "antigravity");
});

test("the file is private", { skip: process.platform === "win32" }, () => {
  const dir = tempDir();
  new SessionStore(dir).set(id, { harness: "h", sessionId: "s" });

  assert.equal(statSync(join(dir, "sessions.json")).mode & 0o777, 0o600);
});

test("delete forgets a conversation", () => {
  const dir = tempDir();
  const store = new SessionStore(dir);
  store.set(id, { harness: "h", sessionId: "s" });

  store.delete(id);

  assert.equal(new SessionStore(dir).get(id), undefined);
});

test("a missing, empty or corrupt file is an empty store", () => {
  const dir = tempDir();
  assert.equal(new SessionStore(dir).get(id), undefined);

  writeFileSync(join(dir, "sessions.json"), "");
  assert.equal(new SessionStore(dir).get(id), undefined);

  writeFileSync(join(dir, "sessions.json"), "{not json");
  assert.equal(new SessionStore(dir).get(id), undefined);
});

test("entries older than 30 days are dropped when the store is loaded", () => {
  const dir = tempDir();
  writeFileSync(join(dir, "sessions.json"), JSON.stringify({ [id]: { harness: "h", sessionId: "old", at: Date.now() - 31 * 86_400_000 } }));

  assert.equal(new SessionStore(dir).get(id), undefined);
});

test("only well-formed entries with valid ids are read", () => {
  const dir = tempDir();
  writeFileSync(join(dir, "sessions.json"), JSON.stringify({ "../evil": { harness: "h", sessionId: "s", at: Date.now() }, [id]: { harness: 5, sessionId: "s", at: Date.now() } }));

  assert.equal(new SessionStore(dir).get(id), undefined);
  assert.equal(new SessionStore(dir).get("../evil"), undefined);
});

test("the stored file never holds anything but ids and times", () => {
  const dir = tempDir();
  new SessionStore(dir).set(id, { harness: "h", sessionId: "s" });

  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, "sessions.json"), "utf8"))[id]).sort(), ["at", "harness", "sessionId"]);
});
