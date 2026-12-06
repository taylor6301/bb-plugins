// Highlights the word and sentence being spoken inside the chat message itself.
//
// Uses the CSS Custom Highlight API: ranges over the message's own text nodes,
// painted by a ::highlight() rule. Nothing is inserted into bb's DOM, so React's
// rendering of the message is never disturbed, and the highlight simply fails to
// find its text (and the reading card takes over) if bb changes its markup.
//
// bb markup relied on (seen in bb 0.51): each timeline row carries a stable
// `data-timeline-row-id`; a message's prose sits in `[data-markdown-preview]`
// inside `[data-message-column]`, beside the action row whose button was pressed.
import { alignTokens, tokenAt, tokenize, type ChunkTiming, type Cursor, type Range, type Token } from "./karaoke";

const WORD = "read-aloud-word";
const SENTENCE = "read-aloud-sentence";
const STYLE_ID = "bb-read-aloud-highlight-style";

/**
 * CSS.highlights is a maplike registry; the project's TypeScript lib omits its
 * Map methods (they live in DOM.Iterable), so it is typed as the Map it is.
 */
function registry(): Map<string, Highlight> {
  return CSS.highlights as unknown as Map<string, Highlight>;
}

export function highlightSupported(): boolean {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";
}

/** Adds the ::highlight() colours, once. Returns a remover. */
export function installHighlightStyle(): () => void {
  if (document.getElementById(STYLE_ID) !== null) return () => {};
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent =
    // Taylor's colours (2026-12-06): soft pink sentence, stronger pink word,
    // black text on both so it stays readable on a dark theme too.
    `::highlight(${SENTENCE}) { background-color: #F1D8FB; color: #000000; }\n` +
    `::highlight(${WORD}) { background-color: #D992F4; color: #000000; }`;
  document.head.appendChild(style);
  return () => { style.remove(); };
}

/**
 * The element last pressed, so a messageAction (which is not told which DOM
 * button fired it) can find its message. Safari does not focus clicked buttons,
 * so document.activeElement alone is not enough.
 */
let lastPressed: { target: Element; at: number } | null = null;
export function trackPresses(): () => void {
  const onPress = (event: Event) => {
    if (event.target instanceof Element) lastPressed = { target: event.target, at: Date.now() };
  };
  document.addEventListener("pointerdown", onPress, true);
  document.addEventListener("keydown", onPress, true);
  return () => {
    document.removeEventListener("pointerdown", onPress, true);
    document.removeEventListener("keydown", onPress, true);
  };
}

export interface MessageTarget {
  rowId: string | null;
  element: HTMLElement;
}

function previewFrom(start: Node | null): MessageTarget | null {
  const element = start instanceof Element ? start : start?.parentElement ?? null;
  const column = element?.closest("[data-message-column]");
  const preview = column?.querySelector<HTMLElement>("[data-markdown-preview]");
  if (preview === null || preview === undefined) return null;
  const row = column?.closest("[data-timeline-row-id]");
  return { rowId: row?.getAttribute("data-timeline-row-id") ?? null, element: preview };
}

/** The message whose Read aloud was just pressed, or whose text is selected. */
export function findPressedMessage(): MessageTarget | null {
  const recent = lastPressed !== null && Date.now() - lastPressed.at < 5000 ? lastPressed.target : null;
  return (
    previewFrom(recent) ??
    previewFrom(document.activeElement) ??
    previewFrom(window.getSelection()?.anchorNode ?? null)
  );
}

/** Visible text of the message, with the text node behind every character. */
interface TextIndex {
  nodes: Text[];
  starts: number[];
  lower: string;
  length: number;
}

function indexText(root: HTMLElement): TextIndex {
  const nodes: Text[] = [];
  const starts: number[] = [];
  const parts: string[] = [];
  let length = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest("button, svg, [aria-hidden='true'], script, style") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const value = node.nodeValue ?? "";
    if (value === "") continue;
    nodes.push(node);
    starts.push(length);
    parts.push(value);
    length += value.length;
  }
  return { nodes, starts, lower: parts.join("").toLowerCase(), length };
}

function pointAt(index: TextIndex, offset: number): { node: Text; offset: number } | null {
  let low = 0;
  let high = index.nodes.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((index.starts[middle] ?? 0) <= offset) { found = middle; low = middle + 1; } else high = middle - 1;
  }
  const node = index.nodes[found];
  if (node === undefined) return null;
  return { node, offset: Math.min(offset - (index.starts[found] ?? 0), node.length) };
}

/**
 * Follows one read through one message. Built once per read; re-finds the
 * message if bb re-renders or re-mounts it (the timeline is windowed).
 */
export class ChatHighlighter {
  private target: MessageTarget;
  private readonly texts: readonly string[];
  private readonly tokens: Token[][];
  private index: TextIndex | null = null;
  /** Per chunk, per token: where it falls in the message's visible text. */
  private placed: (Range | null)[][] = [];
  private lastWordVisible = true;
  /** Share of spoken words found on screen; low means the card should show. */
  coverage = 0;

  /** When set (the reading card), follow by scrolling this box, always. */
  private readonly scroller: HTMLElement | null;

  constructor(target: MessageTarget, texts: readonly string[], options: { scroller?: HTMLElement; skip?: readonly string[] } = {}) {
    this.target = target;
    this.scroller = options.scroller ?? null;
    this.texts = texts;
    this.tokens = texts.map((text) => tokenize(text, options.skip ?? []));
    this.reindex();
  }

  private reconnect(): boolean {
    if (this.target.element.isConnected) {
      // Same element, but its text re-rendered: the old text nodes are gone.
      if (this.index?.nodes.some((node) => !node.isConnected) === true) this.reindex();
      return true;
    }
    if (this.target.rowId === null) return false;
    const row = Array.from(document.querySelectorAll("[data-timeline-row-id]")).find(
      (element) => element.getAttribute("data-timeline-row-id") === this.target.rowId,
    );
    const preview = row?.querySelector<HTMLElement>("[data-markdown-preview]");
    if (preview === null || preview === undefined) return false;
    this.target = { rowId: this.target.rowId, element: preview };
    this.reindex();
    return true;
  }

  private reindex(): void {
    const index = indexText(this.target.element);
    this.index = index;
    // Align every chunk in order against one running position in the message.
    const all = this.tokens.flat();
    const ranges = alignTokens(index.lower, all);
    this.placed = [];
    let at = 0;
    for (const tokens of this.tokens) {
      this.placed.push(ranges.slice(at, at + tokens.length));
      at += tokens.length;
    }
    const found = ranges.filter((range) => range !== null).length;
    this.coverage = all.length === 0 ? 0 : found / all.length;
  }

  /** The message range for chunk characters [from, to), via the tokens there. */
  private rangeFor(chunk: number, from: number, to: number): globalThis.Range | null {
    const tokens = this.tokens[chunk];
    const placed = this.placed[chunk];
    const index = this.index;
    if (tokens === undefined || placed === undefined || index === null) return null;
    const first = tokenAt(tokens, from);
    if (first < 0) return null;
    let last = first;
    while (last + 1 < tokens.length && (tokens[last + 1]?.from ?? Infinity) < to) last += 1;
    // Use the first and last tokens that were actually found on screen.
    let start = first;
    while (start <= last && placed[start] === null) start += 1;
    let end = last;
    while (end >= start && placed[end] === null) end -= 1;
    const a = placed[start];
    const b = placed[end];
    if (a === null || a === undefined || b === null || b === undefined) return null;
    const startPoint = pointAt(index, a.from);
    const endPoint = pointAt(index, b.to);
    if (startPoint === null || endPoint === null) return null;
    const range = document.createRange();
    try {
      range.setStart(startPoint.node, startPoint.offset);
      range.setEnd(endPoint.node, endPoint.offset);
    } catch {
      return null;
    }
    return range;
  }

  /** Paints the current word and sentence; clears both when there is nothing to show. */
  render(cursor: Cursor | null, timings: readonly (ChunkTiming | null)[]): void {
    if (cursor === null || !this.reconnect()) { this.clearPaint(); return; }
    const timing = timings[cursor.chunk];
    const text = this.texts[cursor.chunk];
    if (timing === null || timing === undefined || text === undefined) { this.clearPaint(); return; }
    const sentence = timing.sentences[cursor.sentence];
    const word = timing.words[cursor.word];
    const sentenceRange = sentence === undefined ? null : this.rangeFor(cursor.chunk, sentence.from, sentence.to);
    const wordRange = word === undefined ? null : this.rangeFor(cursor.chunk, word.from, word.to);
    if (sentenceRange !== null) registry().set(SENTENCE, new Highlight(sentenceRange));
    else registry().delete(SENTENCE);
    if (wordRange !== null) registry().set(WORD, new Highlight(wordRange));
    else registry().delete(WORD);
    this.follow(wordRange ?? sentenceRange);
  }

  /**
   * Keeps the spoken word on screen, like turning a page, but only while the
   * reader is following along: once they scroll away, it stops pulling them back
   * until the word is on screen again.
   */
  private follow(range: globalThis.Range | null): void {
    if (range === null) return;
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;
    if (this.scroller !== null) {
      // The card is there to be followed: keep the word in its top third.
      const box = this.scroller.getBoundingClientRect();
      const margin = 24;
      if (rect.top < box.top + margin || rect.bottom > box.bottom - margin) {
        const top = this.scroller.scrollTop + (rect.top - box.top) - this.scroller.clientHeight / 3;
        this.scroller.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
      }
      return;
    }
    const margin = 80;
    const visible = rect.top >= margin && rect.bottom <= window.innerHeight - margin;
    if (!visible && this.lastWordVisible) {
      range.startContainer.parentElement?.scrollIntoView({ block: "center", behavior: "smooth" });
      return;
    }
    this.lastWordVisible = visible;
  }

  /** The spoken word at a point in the message (node and offset from a click), if any. */
  wordAt(node: Node, offset: number, timings: readonly (ChunkTiming | null)[]): { chunk: number; word: number } | null {
    const index = this.index;
    if (index === null || !(node instanceof Text)) return null;
    const at = index.nodes.indexOf(node);
    if (at < 0) return null;
    const position = (index.starts[at] ?? 0) + offset;
    for (let chunk = 0; chunk < this.placed.length; chunk += 1) {
      const placed = this.placed[chunk] ?? [];
      const token = placed.findIndex((range) => range !== null && position >= range.from && position <= range.to);
      if (token < 0) continue;
      const from = this.tokens[chunk]?.[token]?.from ?? -1;
      const words = timings[chunk]?.words ?? [];
      const word = words.findIndex((timed) => from >= timed.from && from < timed.to);
      return word < 0 ? null : { chunk, word };
    }
    return null;
  }

  private clearPaint(): void {
    registry().delete(WORD);
    registry().delete(SENTENCE);
  }

  dispose(): void {
    this.clearPaint();
  }
}

export function clearChatHighlights(): void {
  if (!highlightSupported()) return;
  registry().delete(WORD);
  registry().delete(SENTENCE);
}
