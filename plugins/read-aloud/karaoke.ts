// Word and sentence highlighting for the reading card.
//
// The service reports each spoken word as its text and its time from the start
// of the chunk's audio, but not where the word sits in the text. This places
// each word in the chunk text by searching forward from the previous one, so a
// repeated word ("the ... the") lands on the right occurrence. Sentences come
// from the text itself, split the same way the server chunks it, so a sentence
// never depends on the service's own sentence events arriving in order.

/** What the server's /timing route returns, per word or sentence. */
export interface Boundary {
  kind: "word" | "sentence";
  text: string;
  /** Seconds from the start of this chunk's audio. */
  offset: number;
  duration: number;
}

/** A character range in a chunk's text: [from, to). */
export interface Range {
  from: number;
  to: number;
}

/** A word placed in the text, with when it is spoken (chunk-relative seconds). */
export interface TimedWord extends Range {
  start: number;
  end: number;
}

export interface ChunkTiming {
  words: TimedWord[];
  sentences: Range[];
}

/** How far ahead to look for the next word before deciding it is missing. */
const SEARCH_WINDOW = 80;

/** Sentence ranges, split where the server splits chunks: after . ! ? and space. */
export function sentenceRanges(text: string): Range[] {
  const ranges: Range[] = [];
  const push = (from: number, to: number) => {
    const raw = text.slice(from, to);
    const start = from + (raw.length - raw.trimStart().length);
    const end = from + raw.trimEnd().length;
    if (end > start) ranges.push({ from: start, to: end });
  };
  const separator = /(?<=[.!?])\s+/g;
  let previous = 0;
  let match: RegExpExecArray | null;
  while ((match = separator.exec(text)) !== null) {
    push(previous, match.index);
    previous = match.index + match[0].length;
  }
  push(previous, text.length);
  return ranges;
}

function findNear(text: string, needle: string, from: number): number {
  const exact = text.indexOf(needle, from);
  if (exact >= 0 && exact - from <= SEARCH_WINDOW) return exact;
  const loose = text.toLowerCase().indexOf(needle.toLowerCase(), from);
  if (loose >= 0 && loose - from <= SEARCH_WINDOW) return loose;
  return -1;
}

/** Places the service's words in the chunk text. Unplaceable words are dropped. */
export function alignWords(text: string, boundaries: readonly Boundary[]): TimedWord[] {
  const words: TimedWord[] = [];
  let cursor = 0;
  const spoken = boundaries
    .filter((boundary) => boundary.kind === "word" && boundary.text.trim() !== "")
    .sort((a, b) => a.offset - b.offset);
  for (const word of spoken) {
    const needle = word.text.trim();
    const at = findNear(text, needle, cursor);
    if (at < 0) continue;
    words.push({ from: at, to: at + needle.length, start: word.offset, end: word.offset + word.duration });
    cursor = at + needle.length;
  }
  return words;
}

export function buildTiming(text: string, boundaries: readonly Boundary[]): ChunkTiming {
  return { words: alignWords(text, boundaries), sentences: sentenceRanges(text) };
}

/** Index of the last word whose start is at or before `seconds`, or -1. */
export function wordAt(words: readonly TimedWord[], seconds: number): number {
  let low = 0;
  let high = words.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const word = words[middle];
    if (word !== undefined && word.start <= seconds) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

/** Index of the sentence containing character `at`, or -1. */
export function sentenceAt(sentences: readonly Range[], at: number): number {
  return sentences.findIndex((sentence) => at >= sentence.from && at < sentence.to);
}

export interface Cursor {
  chunk: number;
  /** -1 before the first word of the chunk is spoken. */
  word: number;
  /** -1 when no sentence applies yet. */
  sentence: number;
}

/**
 * Where playback is: the last chunk that has started, the last word in it that
 * has started, and the sentence holding that word. A word stays lit through the
 * pause after it, as a reader's eye would rest there.
 */
export function locate(
  seconds: number,
  starts: readonly (number | null)[],
  timings: readonly (ChunkTiming | null)[],
): Cursor | null {
  let chunk = -1;
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index];
    if (start === null || start === undefined) break;
    if (start <= seconds) chunk = index;
    else break;
  }
  if (chunk < 0) return null;
  const timing = timings[chunk];
  const start = starts[chunk] ?? 0;
  if (timing === null || timing === undefined) return { chunk, word: -1, sentence: -1 };
  const word = wordAt(timing.words, seconds - start);
  const anchor = word >= 0 ? (timing.words[word]?.from ?? 0) : 0;
  const sentence = timing.sentences.length > 0 ? Math.max(0, sentenceAt(timing.sentences, anchor)) : -1;
  return { chunk, word, sentence };
}

export function sameCursor(a: Cursor | null, b: Cursor | null): boolean {
  if (a === null || b === null) return a === b;
  return a.chunk === b.chunk && a.word === b.word && a.sentence === b.sentence;
}

/** A run of a chunk's text, for rendering. `word` is the word's index, if any. */
export interface Segment {
  text: string;
  word: number | null;
  inSentence: boolean;
}

/**
 * Cuts a chunk's text into runs so each word can be its own clickable span and
 * the active sentence can be shaded. `activeSentence` is -1 for no shading.
 */
export function segments(text: string, timing: ChunkTiming | null, activeSentence: number): Segment[] {
  if (timing === null) return [{ text, word: null, inSentence: false }];
  const sentence = activeSentence >= 0 ? timing.sentences[activeSentence] : undefined;
  // Cut points: every word edge and the active sentence's edges.
  const cuts = new Set<number>([0, text.length]);
  for (const word of timing.words) { cuts.add(word.from); cuts.add(word.to); }
  if (sentence !== undefined) { cuts.add(sentence.from); cuts.add(sentence.to); }
  const points = [...cuts].filter((point) => point >= 0 && point <= text.length).sort((a, b) => a - b);
  const byStart = new Map(timing.words.map((word, index) => [word.from, index]));
  const result: Segment[] = [];
  for (let index = 0; index < points.length - 1; index += 1) {
    const from = points[index] ?? 0;
    const to = points[index + 1] ?? from;
    if (to <= from) continue;
    const wordIndex = byStart.get(from);
    const word = wordIndex === undefined ? null : wordIndex;
    const inSentence = sentence !== undefined && from >= sentence.from && to <= sentence.to;
    result.push({ text: text.slice(from, to), word, inSentence });
  }
  return result;
}
