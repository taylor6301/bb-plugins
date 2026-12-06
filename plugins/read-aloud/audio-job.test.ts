import { describe, expect, it, vi } from "vitest";
import { AudioJob, MAX_ATTEMPTS, retryDelay } from "./audio-job";

describe("verified audio chunks", () => {
  it("discards an interrupted attempt and serves only the complete retry, including on a repeated download", async () => {
    let attempts = 0;
    const synth = vi.fn(async function* () {
      attempts++;
      yield new Uint8Array([attempts]);
      if (attempts === 1) throw new Error("connection lost before turn.end");
      yield new Uint8Array([9]);
    });
    const job = new AudioJob(["All the words."], synth, vi.fn());
    const [first, duplicate] = await Promise.all([job.chunk(0), job.chunk(0)]);
    expect([...first]).toEqual([2, 9]);
    expect(duplicate).toBe(first);
    expect(await job.chunk(0)).toBe(first);
    expect(synth).toHaveBeenCalledTimes(2);
  });
  it("keeps only the successful attempt's word timings", async () => {
    let attempts = 0;
    const job = new AudioJob(["Hello there."], async function* (_text, _signal, onBoundary) {
      attempts++;
      onBoundary({ kind: "word", text: attempts === 1 ? "stale" : "Hello", offset: 0.1, duration: 0.2 });
      yield new Uint8Array([attempts]);
      if (attempts === 1) throw new Error("connection lost before turn.end");
      onBoundary({ kind: "word", text: "there", offset: 0.4, duration: 0.2 });
    }, vi.fn());
    expect((await job.boundaries(0)).map((boundary) => boundary.text)).toEqual(["Hello", "there"]);
    expect([...(await job.chunk(0))]).toEqual([2]);
  });
  it("reports exhausted retries without returning partial audio", async () => {
    const synth = vi.fn(async function* () { yield new Uint8Array([1]); throw new Error("lost"); });
    const job = new AudioJob(["Words"], synth, vi.fn(), () => 0);
    await expect(job.chunk(0)).rejects.toThrow(/chunk 1.*6 attempts.*lost/i);
    expect(synth).toHaveBeenCalledTimes(MAX_ATTEMPTS);
  });
  it("backs off patiently between retries: 1, 2, 4, 8, 8 seconds plus jitter", () => {
    expect([2, 3, 4, 5, 6].map((attempt) => retryDelay(attempt, () => 0))).toEqual([1000, 2000, 4000, 8000, 8000]);
    expect(retryDelay(2, () => 1)).toBe(1300);
  });
  it("fetches at most two chunks at once, the earliest waiting chunk first", async () => {
    let open = 0;
    let peak = 0;
    const order: string[] = [];
    const job = new AudioJob(["One", "Two", "Three", "Four"], async function* (text) {
      open++;
      peak = Math.max(peak, open);
      order.push(text);
      await new Promise((resolve) => setTimeout(resolve, 10));
      open--;
      yield new Uint8Array([1]);
    }, vi.fn());
    // Asked for out of order, as the timing and audio routes can be.
    await Promise.all([0, 3, 2, 1].map((index) => job.chunk(index)));
    expect(peak).toBe(2);
    // The first two start at once; the waiting ones then go in reading order.
    expect(order.slice(2)).toEqual(["Two", "Three"]);
  });
  it("aborts pending synthesis when the read is released", async () => {
    const job = new AudioJob(["Words"], async function* (_text, signal) {
      await new Promise<void>((_resolve, reject) => { signal.addEventListener("abort", () => { reject(new DOMException("Read aborted", "AbortError")); }, { once: true }); });
      yield new Uint8Array([1]);
    }, vi.fn());
    const pending = job.chunk(0);
    job.dispose();
    await expect(pending).rejects.toThrow(/abort/i);
  });
  it("cancels a retry backoff without starting another speech request", async () => {
    const synth = vi.fn(async function* () { yield new Uint8Array([1]); throw new Error("lost"); });
    const warn = vi.fn();
    const job = new AudioJob(["Words"], synth, warn);
    const pending = job.chunk(0);
    await vi.waitFor(() => { expect(warn).toHaveBeenCalledTimes(1); });
    job.dispose();
    await expect(pending).rejects.toThrow(/abort/i);
    expect(synth).toHaveBeenCalledTimes(1);
  });

});
