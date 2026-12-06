import { describe, expect, it } from "vitest";
import { alignTokens, alignWords, buildTiming, locate, segments, sentenceRanges, tableHeaders, tokenAt, tokenize, type Boundary } from "./karaoke";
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

describe("in-chat placement", () => {
  it("strips hugging punctuation but keeps money and contractions", () => {
    expect(tokenize("Hello, (world)! It's £2,000.").map((token) => token.text)).toEqual(["Hello", "world", "It's", "£2,000"]);
  });

  it("places spoken words in formatted text, resyncing after a skipped code block", () => {
    const visible = "Run this:\nconst x = run(this) + run(this);\nThen run this again, and done.".toLowerCase();
    const spoken = tokenize("Run this. (typescript code block, 1 line) Then run this again, and done.");
    const placed = alignTokens(visible, spoken);
    const words = placed.map((range) => (range === null ? null : visible.slice(range.from, range.to)));
    expect(words.slice(0, 2)).toEqual(["run", "this"]);
    expect(words.slice(-6)).toEqual(["then", "run", "this", "again", "and", "done"]);
    // "Then run this" lands after the code, not inside it.
    expect(placed.at(-6)?.from).toBe(visible.indexOf("then run"));
  });

  it("finds the token at a character, or the next one", () => {
    const tokens = tokenize("One two  three");
    expect(tokenAt(tokens, 0)).toBe(0);
    expect(tokenAt(tokens, 5)).toBe(1);
    expect(tokenAt(tokens, 7)).toBe(2);
    expect(tokenAt(tokens, 99)).toBe(-1);
  });

  it("leaves out spoken table column names, taken from the message's tables", () => {
    const markdown = "| | **Read Aloud** (76) | `Open TTS` |\n|---|---|---|\n| Works | Yes | No |";
    const headers = tableHeaders(markdown);
    expect(headers).toEqual(["Read Aloud (76)", "Open TTS"]);
    expect(tokenize("Works. Read Aloud (76): Yes. Open TTS: No.", headers).map((token) => token.text)).toEqual(["Works", "Yes", "No"]);
  });

  it("leaves out the words the reader adds for code and tables", () => {
    expect(tokenize("See (python code block, 3 lines) and Table, 2 rows. Name: Ava.").map((token) => token.text)).toEqual(["See", "and", "Name", "Ava"]);
  });
});
