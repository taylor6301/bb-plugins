import { describe, expect, it } from "vitest";
import { alignWords, buildTiming, locate, segments, sentenceRanges, type Boundary } from "./karaoke";
import { parseBoundaries } from "./synth";

const word = (text: string, offset: number, duration = 0.2): Boundary => ({ kind: "word", text, offset, duration });

describe("word highlighting", () => {
  it("parses the service's metadata frames into seconds", () => {
    const frame = "X-RequestId:abc\r\nContent-Type:application/json; charset=utf-8\r\nPath:audio.metadata\r\n\r\n" +
      JSON.stringify({ Metadata: [
        { Type: "WordBoundary", Data: { Offset: 1041660, Duration: 2893330, text: { Text: "Hello", Length: 5, BoundaryType: "WordBoundary" } } },
        { Type: "SessionEnd", Data: { Offset: 0 } },
      ] });
    expect(parseBoundaries(frame)).toEqual([{ kind: "word", text: "Hello", offset: 0.104166, duration: 0.289333 }]);
    expect(parseBoundaries("Path:audio.metadata\r\n\r\nnot json")).toEqual([]);
  });

  it("places repeated words on the right occurrence, as written", () => {
    const text = "The invoice was £2,000, wasn't it? The end.";
    const words = alignWords(text, [word("The", 0), word("invoice", 0.3), word("was", 0.8), word("£2,000", 1), word("wasn't", 2), word("it", 2.4), word("The", 3), word("end", 3.2)]);
    expect(words.map((placed) => text.slice(placed.from, placed.to))).toEqual(["The", "invoice", "was", "£2,000", "wasn't", "it", "The", "end"]);
    expect(words[6]?.from).toBe(35);
  });

  it("skips a word it cannot find without losing the rest", () => {
    const text = "Read the table now.";
    const words = alignWords(text, [word("Read", 0), word("twelve", 0.3), word("the", 0.6), word("table", 0.8)]);
    expect(words.map((placed) => text.slice(placed.from, placed.to))).toEqual(["Read", "the", "table"]);
  });

  it("splits sentences where the server splits chunks", () => {
    const text = "Hello Taylor. Version 0.1.6 works! Does it? Yes";
    expect(sentenceRanges(text).map((range) => text.slice(range.from, range.to))).toEqual(["Hello Taylor.", "Version 0.1.6 works!", "Does it?", "Yes"]);
  });

  it("finds the chunk, word and sentence being spoken", () => {
    const first = "One two. Three.";
    const second = "Four five.";
    const timings = [
      buildTiming(first, [word("One", 0.1), word("two", 0.5), word("Three", 1.2)]),
      buildTiming(second, [word("Four", 0.1), word("five", 0.4)]),
    ];
    const starts = [0, 2];
    expect(locate(0.05, starts, timings)).toEqual({ chunk: 0, word: -1, sentence: 0 });
    expect(locate(0.6, starts, timings)).toEqual({ chunk: 0, word: 1, sentence: 0 });
    expect(locate(1.5, starts, timings)).toEqual({ chunk: 0, word: 2, sentence: 1 });
    expect(locate(2.45, starts, timings)).toEqual({ chunk: 1, word: 1, sentence: 0 });
    // A chunk whose start is not known yet is never entered.
    expect(locate(5, [0, null], timings)).toEqual({ chunk: 0, word: 2, sentence: 1 });
    expect(locate(1, [], [])).toBeNull();
  });

  it("cuts text into word spans with the active sentence shaded", () => {
    const text = "Hi there. Bye now.";
    const timing = buildTiming(text, [word("Hi", 0), word("there", 0.2), word("Bye", 1), word("now", 1.2)]);
    const runs = segments(text, timing, 1);
    expect(runs.map((run) => run.text).join("")).toBe(text);
    expect(runs.filter((run) => run.inSentence).map((run) => run.text).join("")).toBe("Bye now.");
    expect(runs.find((run) => run.text === "Bye")?.word).toBe(2);
    expect(segments(text, null, -1)).toEqual([{ text, word: null, inSentence: false }]);
  });
});
