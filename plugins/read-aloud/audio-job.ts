import { setTimeout as delay } from "node:timers/promises";
import type { SpeechBoundary } from "./synth";

/** A read retains verified chunks so a failed HTTP download is safe to repeat. */
export type SynthesizeChunk = (
  text: string,
  signal: AbortSignal,
  onBoundary: (boundary: SpeechBoundary) => void,
) => AsyncIterable<Uint8Array>;

/** One verified chunk: its audio, and the words and sentences timed within it. */
interface ChunkResult {
  audio: Uint8Array;
  boundaries: SpeechBoundary[];
}

/**
 * Refusals (close code 1006 before any audio) come from one of the service's
 * front-end addresses at a time; synth.ts moves to another after each one, so
 * a retry is likely to succeed. Retries still back off in case the service as
 * a whole is struggling, and only two chunks are fetched at once, the next to
 * be played first, so buffered audio keeps playing meanwhile.
 */
export const MAX_ATTEMPTS = 6;
const MAX_CONNECTIONS = 2;
/** Wait before attempt n (n >= 2): 1, 2, 4, 8, 8 seconds, plus up to 30% jitter. */
export function retryDelay(attempt: number, random: () => number = Math.random): number {
  const base = 1000 * Math.min(8, 2 ** (attempt - 2));
  return Math.round(base * (1 + 0.3 * random()));
}

/** Server-wide limit on simultaneous speech connections; lowest chunk index goes first. */
let active = 0;
const waiting: { index: number; wake: () => void }[] = [];
async function acquire(index: number, signal: AbortSignal): Promise<() => void> {
  while (active >= MAX_CONNECTIONS) {
    signal.throwIfAborted();
    await new Promise<void>((resolve) => {
      const entry = { index, wake: () => {} };
      entry.wake = () => {
        signal.removeEventListener("abort", entry.wake);
        const at = waiting.indexOf(entry);
        if (at >= 0) waiting.splice(at, 1);
        resolve();
      };
      waiting.push(entry);
      signal.addEventListener("abort", entry.wake, { once: true });
    });
  }
  signal.throwIfAborted();
  active += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    active -= 1;
    let next: (typeof waiting)[number] | undefined;
    for (const entry of waiting) if (next === undefined || entry.index < next.index) next = entry;
    next?.wake();
  };
}

export class AudioJob {
  readonly createdAt = Date.now();
  lastUsedAt = this.createdAt;
  readonly controller = new AbortController();
  private readonly audio = new Map<number, Promise<ChunkResult>>();

  readonly texts: readonly string[];
  private readonly synthesize: SynthesizeChunk;
  private readonly warn: (message: string) => void;

  /** Milliseconds to wait before a retry; replaceable for tests. */
  private readonly wait: (attempt: number) => number;

  constructor(texts: readonly string[], synthesize: SynthesizeChunk, warn: (message: string) => void, wait: (attempt: number) => number = retryDelay) {
    this.texts = texts;
    this.wait = wait;
    this.synthesize = synthesize;
    this.warn = warn;
  }

  async chunk(index: number): Promise<Uint8Array> {
    return (await this.result(index)).audio;
  }

  /** Word and sentence timings for a chunk, relative to the chunk's own start. */
  async boundaries(index: number): Promise<SpeechBoundary[]> {
    return (await this.result(index)).boundaries;
  }

  private result(index: number): Promise<ChunkResult> {
    if (!Number.isInteger(index) || index < 0 || index >= this.texts.length) {
      return Promise.reject(new Error("Invalid audio chunk index"));
    }
    this.lastUsedAt = Date.now();
    this.controller.signal.throwIfAborted();
    let pending = this.audio.get(index);
    if (pending === undefined) {
      pending = this.generate(index);
      this.audio.set(index, pending);
    }
    return pending;
  }

  private async generate(index: number): Promise<ChunkResult> {
    const signal = this.controller.signal;
    const text = this.texts[index];
    if (text === undefined) throw new Error("Invalid audio chunk index");
    let last: unknown;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      signal.throwIfAborted();
      if (attempt > 1) await delay(this.wait(attempt), undefined, { signal });
      let receivedBytes = 0;
      // Per attempt, so a retried chunk never carries a failed attempt's words.
      const boundaries: SpeechBoundary[] = [];
      const release = await acquire(index, signal);
      try {
        // The read may have been stopped while waiting for a free connection.
        signal.throwIfAborted();
        const parts: Uint8Array[] = [];
        let size = 0;
        for await (const bytes of this.synthesize(text, signal, (boundary) => { boundaries.push(boundary); })) {
          signal.throwIfAborted();
          parts.push(bytes);
          size += bytes.length;
          receivedBytes += bytes.length;
        }
        signal.throwIfAborted();
        if (size === 0) throw new Error("No audio received");
        const audio = new Uint8Array(size);
        let offset = 0;
        for (const part of parts) { audio.set(part, offset); offset += part.length; }
        boundaries.sort((a, b) => a.offset - b.offset);
        return { audio, boundaries };
      } catch (cause) {
        signal.throwIfAborted();
        last = cause;
        this.warn(`chunk ${index + 1}/${this.texts.length} attempt ${attempt}/${MAX_ATTEMPTS} failed after ${receivedBytes} bytes: ${String(cause)}`);
      } finally {
        release();
      }
    }
    // The text goes in the log, not the error: it tells a content-dependent refusal from a flaky service.
    this.warn(`chunk ${index + 1} gave up; its text begins: ${JSON.stringify(text.slice(0, 80))}`);
    throw new Error(`Audio chunk ${index + 1} failed after ${MAX_ATTEMPTS} attempts: ${String(last)}`);
  }

  dispose(): void {
    this.controller.abort();
    this.audio.clear();
  }
}
