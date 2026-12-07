import { describe, expect, it, vi } from "vitest";
import { boundariesFromMarks, estimatedBoundaries, languageOf, markedSsml, speakingRate, synthesizeGoogle } from "./google";

describe("Google engine", () => {
  it("turns the rate setting into a speaking rate", () => {
    expect(speakingRate("+8%")).toBe(1.08);
    expect(speakingRate("-10%")).toBe(0.9);
    expect(speakingRate("")).toBe(1);
    expect(speakingRate("+900%")).toBe(4);
  });

  it("reads the language from the voice name", () => {
    expect(languageOf("en-GB-Chirp3-HD-Aoede")).toBe("en-GB");
    expect(languageOf("en-US-Neural2-D")).toBe("en-US");
    expect(languageOf("nonsense")).toBe("en-US");
  });

  it("marks every word and escapes the text", () => {
    const { ssml, words } = markedSsml("Tom & Jerry's <show>.");
    expect(words.map((word) => word.text)).toEqual(["Tom", "&", "Jerry's", "<show>."]);
    expect(ssml).toBe('<speak><mark name="0"/>Tom <mark name="1"/>&amp; <mark name="2"/>Jerry&apos;s <mark name="3"/>&lt;show&gt;.</speak>');
  });

  it("times words from mark timepoints, each lasting until the next", () => {
    const { words } = markedSsml("One two three");
    const out = boundariesFromMarks(words, [{ markName: "0", timeSeconds: 0.1 }, { markName: "2", timeSeconds: 0.9 }, { markName: "1", timeSeconds: 0.5 }], 1.4);
    expect(out.map((b) => [b.text, b.offset, Math.round(b.duration * 100) / 100])).toEqual([["One", 0.1, 0.4], ["two", 0.5, 0.4], ["three", 0.9, 0.5]]);
  });

  it("estimates timings by share of characters when there are none", () => {
    const { words } = markedSsml("ab cd");
    const out = estimatedBoundaries(words, 1);
    expect(out.map((b) => b.offset)).toEqual([0, 0.6]);
    expect(estimatedBoundaries([], 1)).toEqual([]);
  });

  it("sends a marked request and reports the words, falling back to plain text if marks are refused", async () => {
    const audio = Buffer.from([1, 2, 3, 4]).toString("base64");
    const calls: string[] = [];
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { input: { ssml?: string; text?: string } };
      calls.push(body.input.ssml !== undefined ? "ssml" : "text");
      if (body.input.ssml !== undefined) {
        return new Response(JSON.stringify({ error: { message: "This voice does not support SSML mark", status: "INVALID_ARGUMENT" } }), { status: 400 });
      }
      return new Response(JSON.stringify({ audioContent: audio }), { status: 200 });
    }) as unknown as typeof fetch;
    const seen: string[] = [];
    const bytes = await synthesizeGoogle({ apiKey: "k", voice: "en-US-Test-Voice", text: "Hi there", fetcher, onBoundary: (b) => { seen.push(b.text); }, warn: () => {} });
    expect([...bytes]).toEqual([1, 2, 3, 4]);
    expect(seen).toEqual(["Hi", "there"]);
    expect(calls).toEqual(["ssml", "text"]);
    // The refusal is remembered for that voice.
    await synthesizeGoogle({ apiKey: "k", voice: "en-US-Test-Voice", text: "Again", fetcher });
    expect(calls).toEqual(["ssml", "text", "text"]);
  });
});
