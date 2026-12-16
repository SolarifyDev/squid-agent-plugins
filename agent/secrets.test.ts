// Where the runner token is kept: the OS keychain when there is one, otherwise a private file. A secret never goes on a command line.
import { test } from "node:test";
import assert from "node:assert/strict";
import { statSync, readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createTokenStore, type Exec } from "./secrets.ts";
import { tempDir } from "./testing/harness-fixture.ts";

const token = "sqr_THIS_IS_A_SECRET_TOKEN_0123456789";
const account = "https://squid.example.com";
const posix = process.platform !== "win32";

type Call = { command: string; args: string[]; stdin: string | undefined };

// A keychain tool that remembers what it was given, the way the real ones do.
function fakeKeychain(platform: NodeJS.Platform, behaviour: { fail?: boolean } = {}) {
  const calls: Call[] = [];
  const kept = new Map<string, string>();

  const exec: Exec = async (command, args, stdin) => {
    calls.push({ command, args, stdin });
    if (behaviour.fail) return { code: 1, stdout: "", stderr: "tool failed" };

    if (platform === "darwin" && args[0] === "-i") {
      const match = /add-generic-password -a "([^"]*)" -s "([^"]*)" -w "((?:[^"\\]|\\.)*)"/.exec(stdin ?? "");
      if (match) kept.set(`${match[2]}|${match[1]}`, match[3].replace(/\\(.)/g, "$1"));
      return { code: 0, stdout: "", stderr: "" };
    }

    if (platform === "darwin" && args[0] === "find-generic-password") return kept.has(`${args[args.indexOf("-s") + 1]}|${args[args.indexOf("-a") + 1]}`) ? { code: 0, stdout: `${kept.get(`${args[args.indexOf("-s") + 1]}|${args[args.indexOf("-a") + 1]}`)}\n`, stderr: "" } : { code: 44, stdout: "", stderr: "not found" };
    if (platform === "darwin" && args[0] === "delete-generic-password") return { code: kept.delete(`${args[args.indexOf("-s") + 1]}|${args[args.indexOf("-a") + 1]}`) ? 0 : 44, stdout: "", stderr: "" };

    if (platform === "linux" && args[0] === "store") return void kept.set(args.slice(-3).join("|"), (stdin ?? "").replace(/\n$/, "")), { code: 0, stdout: "", stderr: "" };
    if (platform === "linux" && args[0] === "lookup") return kept.has(args.slice(-3).join("|")) ? { code: 0, stdout: kept.get(args.slice(-3).join("|")) as string, stderr: "" } : { code: 1, stdout: "", stderr: "" };
    if (platform === "linux" && args[0] === "clear") return { code: kept.delete(args.slice(-3).join("|")) ? 0 : 1, stdout: "", stderr: "" };

    return { code: 1, stdout: "", stderr: "unexpected" };
  };

  return { exec, calls, kept };
}

function noSecretOnCommandLine(calls: Call[]): void {
  for (const call of calls) assert.equal(JSON.stringify([call.command, call.args]).includes(token), false, `${call.command} ${call.args[0]} carried the token on its command line`);
}

test("macOS: the token reaches `security` on stdin and is read back", async () => {
  const { exec, calls } = fakeKeychain("darwin");
  const store = createTokenStore({ dataDir: tempDir(), platform: "darwin", exec });

  const where = await store.save(account, token);

  assert.equal(where.kind, "keychain");
  assert.equal((await store.load(account))?.token, token);
  assert.ok(calls.some((c) => c.stdin?.includes(token)));
  noSecretOnCommandLine(calls);
});

test("macOS: a token with quotes or backslashes survives the round trip", async () => {
  const { exec, calls } = fakeKeychain("darwin");
  const store = createTokenStore({ dataDir: tempDir(), platform: "darwin", exec });
  const odd = 'sqr_a"b\\c d';

  await store.save(account, odd);

  assert.equal((await store.load(account))?.token, odd);
  noSecretOnCommandLine(calls);
});

test("Linux: the token reaches secret-tool on stdin and is read back", async () => {
  const { exec, calls } = fakeKeychain("linux");
  const store = createTokenStore({ dataDir: tempDir(), platform: "linux", exec });

  assert.equal((await store.save(account, token)).kind, "keychain");
  assert.equal((await store.load(account))?.token, token);
  noSecretOnCommandLine(calls);
});

test("Windows: the script is passed encoded, the token on stdin, never in an argument", async () => {
  const calls: Call[] = [];
  const exec: Exec = async (command, args, stdin) => {
    calls.push({ command, args, stdin });
    return { code: 0, stdout: args.length ? `${token}\n` : "", stderr: "" };
  };
  const store = createTokenStore({ dataDir: tempDir(), platform: "win32", exec });

  const where = await store.save(account, token);

  assert.equal(where.kind, "keychain");
  assert.match(calls[0].command, /powershell/i);
  assert.ok(calls[0].args.includes("-EncodedCommand"));
  assert.ok(calls[0].stdin?.includes(token));
  noSecretOnCommandLine(calls);
});

test("with no keychain tool the token goes to a private file, and the answer says so", async () => {
  const dir = tempDir();
  const { exec, calls } = fakeKeychain("linux", { fail: true });
  const store = createTokenStore({ dataDir: dir, platform: "linux", exec });

  const where = await store.save(account, token);

  assert.equal(where.kind, "file");
  assert.match(where.note ?? "", /file/i);
  assert.equal(JSON.parse(readFileSync(join(dir, "credentials.json"), "utf8"))[account], token);
  if (posix) assert.equal(statSync(join(dir, "credentials.json")).mode & 0o777, 0o600);
  assert.equal((await store.load(account))?.token, token);
  noSecretOnCommandLine(calls);
});

test("a tool that cannot even be started falls back to the file", async () => {
  const dir = tempDir();
  const exec: Exec = async () => { throw new Error("spawn secret-tool ENOENT") };

  const where = await createTokenStore({ dataDir: dir, platform: "linux", exec }).save(account, token);

  assert.equal(where.kind, "file");
});

test("a keychain that says yes but does not keep the token is not trusted", async () => {
  const dir = tempDir();
  const exec: Exec = async () => ({ code: 0, stdout: "", stderr: "" });

  const where = await createTokenStore({ dataDir: dir, platform: "darwin", exec }).save(account, token);

  assert.equal(where.kind, "file");
});

test("a credentials file other users can read is refused", { skip: !posix }, async () => {
  const dir = tempDir();
  const path = join(dir, "credentials.json");
  writeFileSync(path, JSON.stringify({ [account]: token }));
  chmodSync(path, 0o644);

  await assert.rejects(createTokenStore({ dataDir: dir, platform: "freebsd" as NodeJS.Platform, exec: async () => ({ code: 1, stdout: "", stderr: "" }) }).load(account), /readable by other users/);
});

test("remove deletes the token everywhere", async () => {
  const dir = tempDir();
  const { exec } = fakeKeychain("linux");
  const store = createTokenStore({ dataDir: dir, platform: "linux", exec });
  await store.save(account, token);
  writeFileSync(join(dir, "credentials.json"), JSON.stringify({ [account]: token, other: "keep" }), { mode: 0o600 });

  await store.remove(account);

  assert.equal(await store.load(account), undefined);
  assert.equal(JSON.parse(readFileSync(join(dir, "credentials.json"), "utf8")).other, "keep");
});

test("loading with nothing stored gives undefined, and creates no file", async () => {
  const dir = tempDir();
  const store = createTokenStore({ dataDir: dir, platform: "linux", exec: async () => ({ code: 1, stdout: "", stderr: "" }) });

  assert.equal(await store.load(account), undefined);
  assert.equal(existsSync(join(dir, "credentials.json")), false);
});
