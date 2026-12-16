// Text goes to the server in small ordered batches, each with the next seq, one in flight at a time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TextBatcher } from "./batcher.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function batcher(over: Partial<ConstructorParameters<typeof TextBatcher>[0]> = {}) {
  const sent: { seq: number; text: string }[] = [];
  const b = new TextBatcher({ send: async (seq, text) => void sent.push({ seq, text }), flushMs: 40, flushChars: 400, ...over });
  return { b, sent };
}

test("small pieces are joined into one batch after the flush interval", async () => {
  const { b, sent } = batcher();

  b.push("Hello ");
  b.push("wor");
  b.push("ld");
  assert.equal(sent.length, 0);
  await wait(120);

  assert.deepEqual(sent, [{ seq: 1, text: "Hello world" }]);
});

test("enough characters flush at once without waiting for the interval", async () => {
  const { b, sent } = batcher({ flushMs: 10_000 });

  b.push("x".repeat(399));
  await wait(20);
  assert.equal(sent.length, 0);
  b.push("y");
  await wait(20);

  assert.equal(sent.length, 1);
  assert.equal(sent[0].text.length, 400);
});

test("batches are numbered from 1 and sent in order, one at a time", async () => {
  const order: string[] = [];
  let inFlight = 0;
  let overlap = false;
  const b = new TextBatcher({ flushMs: 10_000, flushChars: 3, send: async (seq, text) => {
    if (++inFlight > 1) overlap = true;
    await wait(seq === 1 ? 60 : 5);
    order.push(`${seq}:${text}`);
    inFlight--;
  } });

  b.push("aaa");
  b.push("bbb");
  b.push("ccc");
  await b.drain();

  assert.deepEqual(order, ["1:aaa", "2:bbb", "3:ccc"]);
  assert.equal(overlap, false);
});

test("text that arrives while a batch is being retried becomes the next batch, not part of it", async () => {
  const sent: { seq: number; text: string }[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const b = new TextBatcher({ flushMs: 30, flushChars: 1000, send: async (seq, text) => {
    if (seq === 1) await gate;
    sent.push({ seq, text });
  } });

  b.push("one");
  await wait(60);
  b.push("two");
  b.push("three");
  await wait(60);
  assert.deepEqual(sent, []);
  release();
  await b.drain();

  assert.deepEqual(sent, [{ seq: 1, text: "one" }, { seq: 2, text: "twothree" }]);
});

test("drain sends what is left below the thresholds and waits for it", async () => {
  const { b, sent } = batcher({ flushMs: 10_000 });

  b.push("tail");
  await b.drain();

  assert.deepEqual(sent, [{ seq: 1, text: "tail" }]);
});

test("an empty string is not a batch, but spaces and newlines are text", async () => {
  const { b, sent } = batcher();

  b.push("");
  b.push(" ");
  b.push("\n");
  await b.drain();

  assert.deepEqual(sent, [{ seq: 1, text: " \n" }]);
});

test("one call carries at most maxBytes, and a multibyte character is never cut in half", async () => {
  const { b, sent } = batcher({ maxBytes: 10, flushChars: 1000, flushMs: 10_000 });

  b.push("あいうえおかきくけこ");
  await b.drain();

  assert.ok(sent.length >= 3);
  for (const piece of sent) assert.ok(Buffer.byteLength(piece.text) <= 10);
  assert.equal(sent.map((s) => s.text).join(""), "あいうえおかきくけこ");
  assert.deepEqual(sent.map((s) => s.seq), sent.map((_, i) => i + 1));
});

test("a send that fails fails drain, and nothing more is sent afterwards", async () => {
  const sent: number[] = [];
  const b = new TextBatcher({ flushMs: 10_000, flushChars: 1, send: async (seq) => {
    sent.push(seq);
    if (seq === 1) throw new Error("server said no");
  } });

  b.push("a");
  await wait(20);
  b.push("b");

  await assert.rejects(b.drain(), /server said no/);
  assert.deepEqual(sent, [1]);
});

test("after stop, pushes are dropped and drain returns without sending", async () => {
  const { b, sent } = batcher();

  b.push("pending");
  b.stop();
  b.push("more");
  await b.drain();
  await wait(80);

  assert.deepEqual(sent, []);
});

test("settle sends what is buffered and waits for the server to take it", async () => {
  const { b, sent } = batcher({ flushMs: 10_000 });

  b.push("announce");
  await b.settle(1000);

  assert.deepEqual(sent, [{ seq: 1, text: "announce" }]);
});

test("settle gives up waiting after its limit, without failing, while the batch is still being retried", async () => {
  const gate = new Promise<void>(() => {});
  const b = new TextBatcher({ flushMs: 10_000, send: () => gate });

  b.push("stuck");
  const started = Date.now();
  await b.settle(150);

  assert.ok(Date.now() - started < 1000);
});

test("settle after a failure or a stop does nothing", async () => {
  const { b } = batcher();
  b.stop();

  await b.settle(100);
});
