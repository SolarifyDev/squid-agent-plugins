// The private channel that hands a run's token to the stdio proxy without putting it in the proxy's arguments or environment.
import { test } from "node:test";
import assert from "node:assert/strict";
import { connect, type Socket } from "node:net";
import { statSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { TokenChannel, type Credentials } from "./channel.ts";

const posix = process.platform !== "win32";
const credentials: Credentials = { runToken: "sqt_abc", mcpUrl: "http://127.0.0.1:1/mcp", spaceId: 1 };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Client = { socket: Socket; lines: AsyncIterator<string>; next: () => Promise<any>; closed: Promise<void> };

function client(address: string): Client {
  const socket = connect(address);
  const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  const closed = new Promise<void>((resolve) => socket.on("close", () => resolve()));
  socket.on("error", () => {});

  return { socket, lines, closed, next: async () => { const l = await lines.next(); return l.done ? undefined : JSON.parse(l.value); } };
}

async function started(t: any) {
  const channel = await TokenChannel.start();
  t.after(() => channel.close());
  return channel;
}

test("the proxy says hello with its nonce and receives the current credentials", async (t) => {
  const channel = await started(t);
  const link = channel.register();
  link.setCredentials(credentials);

  const c = client(channel.address);
  c.socket.write(`${JSON.stringify({ hello: link.nonce })}\n`);

  assert.deepEqual(await c.next(), { ok: true });
  assert.deepEqual(await c.next(), { credentials });
});

test("credentials that change later are pushed, and null takes them back", async (t) => {
  const channel = await started(t);
  const link = channel.register();
  const c = client(channel.address);
  c.socket.write(`${JSON.stringify({ hello: link.nonce })}\n`);
  await c.next();
  assert.deepEqual(await c.next(), { credentials: null });

  link.setCredentials(credentials);
  assert.deepEqual(await c.next(), { credentials });
  link.setCredentials(null);
  assert.deepEqual(await c.next(), { credentials: null });
});

test("a wrong nonce gets nothing and is disconnected", async (t) => {
  const channel = await started(t);
  const link = channel.register();
  link.setCredentials(credentials);

  const c = client(channel.address);
  c.socket.write(`${JSON.stringify({ hello: "not-the-nonce" })}\n`);

  assert.equal(await c.next(), undefined);
  await c.closed;
});

test("a nonce works for one live connection at a time", async (t) => {
  const channel = await started(t);
  const link = channel.register();
  link.setCredentials(credentials);

  const first = client(channel.address);
  first.socket.write(`${JSON.stringify({ hello: link.nonce })}\n`);
  await first.next();

  const second = client(channel.address);
  second.socket.write(`${JSON.stringify({ hello: link.nonce })}\n`);
  assert.equal(await second.next(), undefined);

  first.socket.destroy();
  await first.closed;
  await wait(30);
  const third = client(channel.address);
  third.socket.write(`${JSON.stringify({ hello: link.nonce })}\n`);
  assert.deepEqual(await third.next(), { ok: true });
});

test("a link that was closed no longer accepts its nonce", async (t) => {
  const channel = await started(t);
  const link = channel.register();
  link.close();

  const c = client(channel.address);
  c.socket.write(`${JSON.stringify({ hello: link.nonce })}\n`);

  assert.equal(await c.next(), undefined);
});

test("closing a link disconnects its proxy", async (t) => {
  const channel = await started(t);
  const link = channel.register();
  const c = client(channel.address);
  c.socket.write(`${JSON.stringify({ hello: link.nonce })}\n`);
  await c.next();

  link.close();

  await c.closed;
});

test("every link has its own nonce, long and unguessable, and credentials never cross between links", async (t) => {
  const channel = await started(t);
  const a = channel.register();
  const b = channel.register();
  a.setCredentials(credentials);

  assert.notEqual(a.nonce, b.nonce);
  assert.ok(a.nonce.length >= 32);

  const c = client(channel.address);
  c.socket.write(`${JSON.stringify({ hello: b.nonce })}\n`);
  await c.next();
  assert.deepEqual(await c.next(), { credentials: null });
});

test("garbage on the channel is ignored and the connection dropped", async (t) => {
  const channel = await started(t);
  const c = client(channel.address);

  c.socket.write("this is not json\n");

  assert.equal(await c.next(), undefined);
});

test("the socket lives in a private folder that closing removes", { skip: !posix }, async () => {
  const channel = await TokenChannel.start();
  const dir = dirname(channel.address);

  assert.equal(statSync(dir).mode & 0o777, 0o700);
  channel.close();
  await wait(20);

  assert.equal(existsSync(dir), false);
});

test("a Windows pipe address is used on Windows", { skip: posix }, async (t) => {
  const channel = await started(t);

  assert.match(channel.address, /^\\\\\.\\pipe\\/);
});
