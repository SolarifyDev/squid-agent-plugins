// Collects the harness's text into small batches (about every 300 ms or 400 characters) and hands each to `send` with the next seq.
// One batch is in flight at a time, so the server sees them in order; `send` is expected to retry until the batch is accepted,
// so a repeated seq after an uncertain failure is the server's to ignore. Text that arrives meanwhile becomes the next batch.

export type BatcherOptions = {
  send: (seq: number, text: string) => Promise<void>;
  flushMs?: number;
  flushChars?: number;
  maxBytes?: number;
};

const defaultFlushMs = 300;
const defaultFlushChars = 400;
const defaultMaxBytes = 60_000;

export class TextBatcher {
  private readonly send: BatcherOptions["send"];
  private readonly flushMs: number;
  private readonly flushChars: number;
  private readonly maxBytes: number;
  private buffer = "";
  private timer: NodeJS.Timeout | undefined;
  private seq = 0;
  private chain: Promise<void> = Promise.resolve();
  private failure: Error | undefined;
  private stopped = false;

  constructor(options: BatcherOptions) {
    this.send = options.send;
    this.flushMs = options.flushMs ?? defaultFlushMs;
    this.flushChars = options.flushChars ?? defaultFlushChars;
    this.maxBytes = options.maxBytes ?? defaultMaxBytes;
  }

  push(text: string): void {
    if (this.stopped || this.failure || text === "") return;

    this.buffer += text;
    if (this.buffer.length >= this.flushChars) return this.flush();

    this.timer ??= setTimeout(() => this.flush(), this.flushMs);
  }

  // Sends everything still buffered, then resolves; rejects with the failure of any batch that could not be sent.
  async drain(): Promise<void> {
    this.flush();
    await this.chain;
    if (this.failure) throw this.failure;
  }

  // Sends what is buffered and waits until the server has taken it, but never longer than `ms` and never failing:
  // used before a tool call is allowed, so the words announcing the tool reach Squid before the tool's own events.
  async settle(ms: number): Promise<void> {
    if (this.stopped || this.failure) return;

    this.flush();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.chain, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
  }

  // Drops what is not sent yet and sends nothing more.
  stop(): void {
    this.stopped = true;
    this.buffer = "";
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;

    while (this.buffer !== "") {
      const text = this.take();
      const seq = ++this.seq;
      this.chain = this.chain.then(() => this.deliver(seq, text));
    }
  }

  private async deliver(seq: number, text: string): Promise<void> {
    if (this.stopped || this.failure) return;

    try {
      await this.send(seq, text);
    } catch (error) {
      this.failure = error as Error;
    }
  }

  // The longest start of the buffer that fits in maxBytes without splitting a character.
  private take(): string {
    if (Buffer.byteLength(this.buffer) <= this.maxBytes) return this.all();

    let end = 0;
    let bytes = 0;

    for (const char of this.buffer) {
      bytes += Buffer.byteLength(char);
      if (bytes > this.maxBytes) break;
      end += char.length;
    }

    const text = this.buffer.slice(0, end);
    this.buffer = this.buffer.slice(end);
    return text;
  }

  private all(): string {
    const text = this.buffer;
    this.buffer = "";
    return text;
  }
}
