// bb-plugin-read-aloud — frontend entry.
//
// Two registrations:
//   messageAction           -> the speaker button in each message's action row,
//                              beside Copy message.
//   experimental_appOverlay -> a floating transport (seek / play / speed / stop)
//                              shown only while something is playing.
//
// messageAction is host-rendered chrome: `run` is a plain callback, not a
// component, so it cannot draw transport siblings of itself. Hence the split,
// and hence the module-level store below — `run` fires outside React and has to
// reach the overlay, which may mount, unmount, and remount underneath it.
import { downloadChunks } from "./download";
import { buildTiming, locate, sameCursor, segments, tableHeaders, type Boundary, type ChunkTiming, type Cursor } from "./karaoke";
import {
  ChatHighlighter,
  clearChatHighlights,
  findPressedMessage,
  highlightSupported,
  installHighlightStyle,
  trackPresses,
  type MessageTarget,
} from "./chat-highlight";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { renderMarkdown } from "./markdown";
import { markTab, threadTitle } from "./tab-marker";
import type { ReactNode } from "react";
import { useSyncExternalStore } from "react";
import {
  definePluginApp,
  useRealtime,
} from "@get-bb/plugin-sdk/app";
import { Icon } from "@/components/ui/icon";
import { COARSE_POINTER_COMPACT_ICON_BUTTON_CLASS } from "@/components/ui/coarse-pointer-sizing";
import { cn } from "@/lib/utils";

/** Routes are namespaced by plugin id; auth "local" accepts the BB app origin. */
const PLUGIN_ROUTE = "/api/v1/plugins/read-aloud/http";
const STOP_CHANNEL = "read-aloud/stop";
const SEEK_SECONDS = 10;

const PREBUFFER_SECONDS = 15;

/**
 * Playback speed lives in localStorage, not plugin settings. Plugin settings
 * are server-side, global, and read once per load — wrong for a per-client
 * preference the user toggles mid-sentence. This persists instantly and per
 * device, which is what "remember my speed" actually means here.
 */
const RATE_KEY = "bb-read-aloud.playbackRate";
/**
 * Where the spoken word is highlighted, per device: in the chat message itself,
 * in a card above the player, or nowhere. The old show/hide key is honoured.
 */
const HIGHLIGHT_KEY = "bb-read-aloud.highlight";
const LEGACY_SHOW_TEXT_KEY = "bb-read-aloud.showText";
type HighlightMode = "chat" | "card" | "off";
const HIGHLIGHT_MODES: readonly HighlightMode[] = ["chat", "card", "off"];
/** Below this share of spoken words found in the message, show the card instead. */
const MIN_CHAT_COVERAGE = 0.6;
/** Bytes per second of the service's 48 kbit/s MP3, for the no-MediaSource path. */
const MP3_BYTES_PER_SECOND = 6000;
const RATE_PRESETS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;

function loadRate(): number {
  try {
    const stored = Number(localStorage.getItem(RATE_KEY));
    // Only honor a value we actually offer, so a hand-edited key cannot
    // strand playback at 0.01x.
    if (RATE_PRESETS.some((preset) => preset === stored)) return stored;
  } catch {
    // localStorage can throw in restrictive contexts; fall through to default.
  }
  return 1;
}
function loadMode(): HighlightMode {
  try {
    const stored = localStorage.getItem(HIGHLIGHT_KEY);
    if (HIGHLIGHT_MODES.some((mode) => mode === stored)) return stored as HighlightMode;
    if (localStorage.getItem(LEGACY_SHOW_TEXT_KEY) === "0") return "off";
  } catch {
    // Fall through to the default.
  }
  return "chat";
}
function saveMode(mode: HighlightMode): void {
  try {
    localStorage.setItem(HIGHLIGHT_KEY, mode);
  } catch {
    // Best-effort, like the speed.
  }
}

function saveRate(rate: number): void {
  try {
    localStorage.setItem(RATE_KEY, String(rate));
  } catch {
    // Persisting is best-effort; playback still works this session.
  }
}

/**
 * "loading" is the initial prepare-and-connect wait; "buffering" is running out
 * of audio mid-stream because the next synth chunk has not landed yet. They
 * look the same to the user but differ in what the transport can do: there is
 * nothing to seek or pause before playback has ever started.
 */
type Status =
  | "idle"
  | "loading"
  | "buffering"
  | "playing"
  | "paused"
  | "error";

interface PlayerState {
  status: Status;
  /** Thread the audio belongs to: a new prompt there stops it, and its tab shows a speaker. */
  threadId: string | null;
  label: string;
  error: string | null;
  position: number;
  rate: number;
  /** The speakable text of each chunk, in reading order. */
  texts: string[];
  /** The message as written (markdown), for the formatted reading card. */
  source: string;
  /** Increments per read, so per-read view state resets. */
  readId: number;
  /** Where each chunk starts in the audio, in seconds; null until it is queued. */
  starts: (number | null)[];
  /** Each chunk's words placed in its text; null until its timings arrive. */
  timings: (ChunkTiming | null)[];
  /** The chunk, word and sentence being spoken. */
  cursor: Cursor | null;
  mode: HighlightMode;
  /** True while the chat message itself carries the highlight. */
  inChat: boolean;
}

const IDLE: Omit<PlayerState, "rate" | "mode"> = {
  status: "idle",
  threadId: null,
  label: "",
  error: null,
  position: 0,
  texts: [],
  source: "",
  readId: 0,
  starts: [],
  timings: [],
  cursor: null,
  inChat: false,
};

let state: PlayerState = { ...IDLE, rate: 1, mode: "chat" };

/** The message the current read came from, and the highlighter painting it. */
let readTarget: MessageTarget | null = null;
let chat: ChatHighlighter | null = null;

/** Starts or stops in-chat highlighting to match the mode and the read. */
function syncChat(): void {
  const wanted = state.mode === "chat" && readTarget !== null && state.texts.length > 0 && highlightSupported();
  if (!wanted) {
    chat?.dispose();
    chat = null;
    if (state.inChat) setState({ inChat: false });
    return;
  }
  if (chat === null && readTarget !== null) {
    chat = new ChatHighlighter(readTarget, state.texts, { skip: tableHeaders(state.source) });
    // Too little of the speech found in the message: leave it to the card.
    if (chat.coverage < MIN_CHAT_COVERAGE) { chat.dispose(); chat = null; readTarget = null; }
  }
  const inChat = chat !== null;
  if (inChat !== state.inChat) setState({ inChat });
  chat?.render(state.cursor, state.timings);
}
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
/**
 * The thread being read shows a speaker on its tab and sidebar row, so it can be
 * found after switching away. Set through the content script's
 * experimental_setThreadRowStatus, which survives route changes; feature-detected
 * because older bb clients lack it.
 */
type RowStatusSetter = (threadId: string, status: { icon: string; label: string; tone?: "default" | "running" } | null) => void;
let setRowStatus: RowStatusSetter | null = null;
let markedThread: string | null = null;
let markedKey = "";
const SPEAKER_ICON = "read-aloud.speaker";

/** Title of the thread being read, captured when the read starts, for its tab. */
let readingTitle: string | null = null;

function syncRowStatus(): void {
  const { status, threadId } = state;
  const showing = threadId !== null && status !== "idle" && status !== "error";
  const target = showing ? threadId : null;
  markTab(target === null ? null : readingTitle, status === "paused");
  if (setRowStatus === null) return;
  if (markedThread !== null && markedThread !== target) {
    setRowStatus(markedThread, null);
    markedThread = null;
    markedKey = "";
  }
  if (target === null) return;
  const paused = status === "paused";
  const key = `${target}:${paused}`;
  if (key === markedKey) return;
  setRowStatus(target, {
    icon: SPEAKER_ICON,
    label: paused ? "Read aloud paused" : "Reading aloud",
    tone: paused ? "default" : "running",
  });
  markedThread = target;
  markedKey = key;
}

function getState(): PlayerState {
  return state;
}
function emit(): void {
  for (const listener of listeners) listener();
}
function setState(patch: Partial<PlayerState>): void {
  state = { ...state, ...patch };
  emit();
  if ("status" in patch || "threadId" in patch) syncRowStatus();
}

/**
 * Guards against a stale request finishing after a stop. Without it, pressing
 * Stop during /prepare lets the response arrive and start playing anyway.
 */
let generation = 0;

/** One element for the whole app, created lazily on first use. */
let audio: HTMLAudioElement | null = null;
/** Last whole second pushed to the store, so the clock re-renders once a second. */
let lastRenderedSecond = -1;

function ensureAudio(): HTMLAudioElement {
  if (audio !== null) return audio;
  const element = new Audio();
  element.preload = "none";
  // Without this, speeding up a voice raises its pitch.
  element.preservesPitch = true;

  // The clock renders mm:ss, so anything faster than once per second is a
  // re-render that produces identical output. timeupdate alone fires ~4x a
  // second and progress fires far more often; on a phone that main-thread
  // churn competes with appendBuffer.
  const syncProgress = () => {
    const whole = Math.floor(element.currentTime);
    if (whole === lastRenderedSecond) return;
    lastRenderedSecond = whole;
    setState({ position: element.currentTime });
  };

  element.addEventListener("playing", () => {
    if (!playbackFailed) setState({ status: "playing", error: null });
    startTicker();
  });
  element.addEventListener("seeked", updateCursor);
  element.addEventListener("pause", () => {
    // Clearing src to stop also fires "pause". Only a pause on a still-loaded
    // element is a real pause; otherwise stop() already set the state.
    if (element.getAttribute("src") !== null && !element.ended && !automaticallyBuffering && !playbackFailed) {
      setState({ status: "paused" });
    }
  });
  element.addEventListener("ended", () => {
    if (downloadComplete && !playbackFailed) stop();
    else if (!playbackFailed) failPlayback(new Error("Audio ended before the full message arrived."));
  });
  // Starved mid-stream. Distinct from a user pause (paused stays false) and
  // from the initial load, so only promote an already-running playback —
  // "waiting" also fires before the first frame and right after a seek.
  const onStarved = () => {
    if (element.getAttribute("src") === null) return;
    // Only starving if the audio really has run out. "stalled" fires on long
    // MediaSource streams with plenty buffered, and a seek into audio we already
    // hold fires "waiting"; pausing for either is what stopped long reads.
    if (bufferedAhead(element) > 0.5) return;
    if (!downloadComplete && getState().status === "playing") {
      automaticallyBuffering = true;
      element.pause();
      setState({ status: "buffering" });
    }
  };
  element.addEventListener("waiting", onStarved);
  element.addEventListener("stalled", onStarved);
  element.addEventListener("timeupdate", syncProgress);
  element.addEventListener("error", () => {
    // A cleared src reports MEDIA_ELEMENT_ERROR; that is our own teardown.
    if (element.getAttribute("src") === null) return;
    failPlayback(new Error(element.error?.message ?? "Audio playback failed."));
  });
  audio = element;
  return element;
}

/** Aborts the in-flight synthesis request. */
let inFlight: AbortController | null = null;
let activeJob: string | null = null;
let downloadComplete = false;
let automaticallyBuffering = false;
let playbackFailed = false;
/** Object URL backing the MediaSource, revoked on stop. */
let objectUrl: string | null = null;

const MSE_MIME = "audio/mpeg";
function canUseMediaSource(): boolean {
  return (
    typeof MediaSource !== "undefined" && MediaSource.isTypeSupported(MSE_MIME)
  );
}

/**
 * Follows the playhead once per frame while audio plays, so the highlight moves
 * with the voice rather than with timeupdate's quarter-second steps. The store
 * only changes when the word does.
 */
let ticker: number | null = null;
function updateCursor(): void {
  const element = audio;
  if (element === null || state.texts.length === 0) return;
  const next = locate(element.currentTime, state.starts, state.timings);
  if (!sameCursor(next, state.cursor)) {
    setState({ cursor: next });
    chat?.render(next, state.timings);
  }
}
function startTicker(): void {
  if (ticker !== null) return;
  const tick = () => {
    updateCursor();
    const element = audio;
    ticker = element !== null && !element.paused && !element.ended ? requestAnimationFrame(tick) : null;
  };
  ticker = requestAnimationFrame(tick);
}
function stopTicker(): void {
  if (ticker !== null) cancelAnimationFrame(ticker);
  ticker = null;
}

/** Records where chunk `index` begins in the audio, then fetches its word timings. */
function chunkQueued(id: string, mine: number, index: number, start: number): void {
  if (mine !== generation) return;
  const starts = [...state.starts];
  starts[index] = start;
  setState({ starts });
  updateCursor();
  void (async () => {
    // Highlighting is extra: after a few failed tries the audio plays on without it.
    for (let attempt = 1; attempt <= 3 && mine === generation; attempt += 1) {
      try {
        const response = await fetch(`${PLUGIN_ROUTE}/timing?id=${encodeURIComponent(id)}&index=${index}`);
        if (response.status === 404 || response.status === 410) return;
        if (!response.ok) throw new Error(`timing ${response.status}`);
        const { boundaries } = (await response.json()) as { boundaries?: Boundary[] };
        const text = state.texts[index];
        if (mine !== generation || text === undefined || !Array.isArray(boundaries)) return;
        const timings = [...state.timings];
        timings[index] = buildTiming(text, boundaries);
        setState({ timings });
        updateCursor();
        chat?.render(state.cursor, state.timings);
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      }
    }
  })();
}

function releaseJob(id: string): void {
  void fetch(`${PLUGIN_ROUTE}/job?id=${encodeURIComponent(id)}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: "{}", keepalive: true })
    .then(response => {
      if (!response.ok) throw new Error(`Release failed (${response.status})`);
    })
    .catch((cause: unknown) => { console.warn("Could not release audio read; the server will expire it.", cause); });
}

/**
 * play() rejects with AbortError when a pause() lands before it starts, which
 * is our own starvation pause racing a resume, not a broken stream. The
 * buffering path resumes on the next append, so only real failures stop a read.
 */
function isInterruptedPlay(cause: unknown): boolean {
  return cause instanceof DOMException && cause.name === "AbortError";
}
function failUnlessInterrupted(cause: unknown): void {
  if (isInterruptedPlay(cause) && automaticallyBuffering) return;
  failPlayback(cause);
}

function failPlayback(cause: unknown): void {
  playbackFailed = true;
  if (activeJob !== null) { releaseJob(activeJob); activeJob = null; }
  automaticallyBuffering = false;
  inFlight?.abort();
  audio?.pause();
  setState({ status: "error", error: cause instanceof Error ? cause.message : String(cause) });
}

function bufferedAhead(element: HTMLAudioElement): number {
  for (let i = 0; i < element.buffered.length; i++) {
    if (element.currentTime >= element.buffered.start(i) && element.currentTime <= element.buffered.end(i)) {
      return element.buffered.end(i) - element.currentTime;
    }
  }
  return 0;
}

async function feedViaMediaSource(
  element: HTMLAudioElement, chunks: AsyncIterable<Uint8Array>, signal: AbortSignal,
  onQueued: (index: number, start: number) => void,
): Promise<void> {
  const mediaSource = new MediaSource();
  objectUrl = URL.createObjectURL(mediaSource);
  element.src = objectUrl;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      mediaSource.removeEventListener("sourceopen", opened);
      signal.removeEventListener("abort", aborted);
    };
    const opened = () => { cleanup(); resolve(); };
    const aborted = () => { cleanup(); reject(new DOMException("Read aborted", "AbortError")); };
    mediaSource.addEventListener("sourceopen", opened, { once: true });
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
  });
  const buffer = mediaSource.addSourceBuffer(MSE_MIME);
  const appended = (bytes: Uint8Array) => new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      buffer.removeEventListener("updateend", done);
      buffer.removeEventListener("error", failed);
      signal.removeEventListener("abort", aborted);
    };
    const done = () => { cleanup(); resolve(); };
    const failed = () => { cleanup(); reject(new Error("Could not decode speech audio.")); };
    const aborted = () => { cleanup(); reject(new DOMException("Read aborted", "AbortError")); };
    buffer.addEventListener("updateend", done, { once: true });
    buffer.addEventListener("error", failed, { once: true });
    signal.addEventListener("abort", aborted, { once: true });
    try { signal.throwIfAborted(); buffer.appendBuffer(bytes as Uint8Array<ArrayBuffer>); }
    catch (cause) { cleanup(); reject(cause instanceof Error ? cause : new Error(String(cause))); }
  });
  let release!: () => void;
  let rejectReady!: (cause: unknown) => void;
  let started = false;
  const ready = new Promise<void>((resolve, reject) => { release = resolve; rejectReady = reject; });
  const enough = () => bufferedAhead(element) >= PREBUFFER_SECONDS * Math.max(1, getState().rate);
  const considerPlayback = () => {
    if (signal.aborted) return;
    if (!started && (enough() || downloadComplete)) { started = true; release(); }
    if (automaticallyBuffering && (enough() || downloadComplete)) {
      automaticallyBuffering = false;
      void element.play().catch(failUnlessInterrupted);
    }
  };
  void (async () => {
    try {
      let index = 0;
      for await (const bytes of chunks) {
        signal.throwIfAborted();
        // MP3 appends in sequence mode, so a chunk starts where the buffer ended.
        const start = buffer.buffered.length > 0 ? buffer.buffered.end(buffer.buffered.length - 1) : 0;
        await appended(bytes);
        onQueued(index, start);
        index += 1;
        considerPlayback();
      }
      signal.throwIfAborted();
      mediaSource.endOfStream();
      downloadComplete = true;
      considerPlayback();
    } catch (cause) {
      rejectReady(cause);
      if (!signal.aborted) failPlayback(cause);
    }
  })();
  await ready;
}

/** Stop both playback and all synthesis belonging to this read. */
function stop(): void {
  generation += 1;
  if (activeJob !== null) {
    releaseJob(activeJob);
    activeJob = null;
  }
  lastRenderedSecond = -1;
  stopTicker();
  inFlight?.abort();
  inFlight = null;
  const element = audio;
  if (element !== null) {
    element.pause();
    element.removeAttribute("src");
    element.load();
  }
  if (objectUrl !== null) {
    URL.revokeObjectURL(objectUrl);
    objectUrl = null;
  }
  downloadComplete = false;
  automaticallyBuffering = false;
  playbackFailed = false;
  chat?.dispose();
  chat = null;
  readTarget = null;
  clearChatHighlights();
  state = { ...IDLE, rate: state.rate, mode: state.mode };
  emit();
  syncRowStatus();
}

function pause(): void {
  automaticallyBuffering = false;
  audio?.pause();
  if (!playbackFailed) setState({ status: "paused" });
}

function resume(): void {
  void audio?.play().catch(() => {
    setState({ status: "error", error: "Could not resume playback." });
  });
}

/**
 * Seeks relative to the playhead, clamped to audio actually received.
 *
 * `seekable` is the wrong ceiling: on an unbounded stream it reports
 * [0, Infinity], so a jump past the received audio does not wait for data — the
 * element resets to zero, which reads as the player wrapping to the start.
 * `buffered` is the honest edge, and because MediaSource contains only verified chunks,
 * it describes the audio available for seeking.
 *
 * Landing exactly on that edge starves playback, which surfaces as the
 * "Preparing" state until more audio lands — the right answer for "I fast
 * forwarded past what exists yet".
 */
function seekBy(delta: number): void {
  const element = audio;
  if (element === null) return;
  const bufferedEnd =
    element.buffered.length > 0
      ? element.buffered.end(element.buffered.length - 1)
      : element.currentTime;
  const target = Math.max(
    0,
    Math.min(element.currentTime + delta, bufferedEnd),
  );
  try {
    element.currentTime = target;
    setState({ position: target });
    updateCursor();
  } catch {
    // Some states reject a seek outright; leave playback untouched.
  }
}

/** Jumps to a word the user clicked, if its audio has arrived. */
function seekToWord(chunk: number, word: number): void {
  const start = state.starts[chunk];
  const timed = state.timings[chunk]?.words[word];
  if (audio === null || start === null || start === undefined || timed === undefined) return;
  // Land just inside the word: float error or MP3 frame snapping on the exact
  // start can put the playhead a hair early and light the word before it.
  seekBy(start + timed.start + 0.03 - audio.currentTime);
}

function cycleMode(): void {
  const next = HIGHLIGHT_MODES[(HIGHLIGHT_MODES.indexOf(state.mode) + 1) % HIGHLIGHT_MODES.length] ?? "chat";
  saveMode(next);
  setState({ mode: next });
  syncChat();
}

function cycleRate(): void {
  const index = RATE_PRESETS.indexOf(
    state.rate as (typeof RATE_PRESETS)[number],
  );
  const next = RATE_PRESETS[(index + 1) % RATE_PRESETS.length] ?? 1;
  if (audio !== null) audio.playbackRate = next;
  saveRate(next);
  setState({ rate: next });
}

async function speak(input: {
  threadId: string;
  text: string;
  label: string;
  target: MessageTarget | null;
}): Promise<void> {
  stop();
  readTarget = input.target;
  const mine = ++generation;
  setState({
    status: "loading",
    threadId: input.threadId,
    label: input.label,
    source: input.text,
    readId: mine,
    error: null,
    position: 0,
  });

  try {
    const response = await fetch(`${PLUGIN_ROUTE}/prepare`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: input.text }),
    });
    if (!response.ok) {
      const detail = (await response.json().catch(() => ({}))) as {
        error?: string;
      };
      throw new Error(detail.error ?? `prepare failed (${response.status})`);
    }
    const { id, chunks: count, texts } = (await response.json()) as { id: string; chunks: number; texts?: string[] };
    if (mine !== generation) {
      releaseJob(id);
      return;
    }
    activeJob = id;
    const chunkTexts = Array.isArray(texts) && texts.length === count ? texts : [];
    setState({ texts: chunkTexts, starts: chunkTexts.map(() => null), timings: chunkTexts.map(() => null), cursor: null });
    syncChat();
    const onQueued = (index: number, start: number) => { chunkQueued(id, mine, index, start); };

    const element = ensureAudio();
    const controller = new AbortController();
    inFlight = controller;

    const chunks = downloadChunks(PLUGIN_ROUTE, id, count, controller.signal);
    if (canUseMediaSource()) {
      await feedViaMediaSource(element, chunks, controller.signal, onQueued);
    } else {
      // Engines without MP3 MediaSource get a complete, seekable file.
      const parts: BlobPart[] = [];
      let bytesSoFar = 0;
      for await (const bytes of chunks) {
        onQueued(parts.length, bytesSoFar / MP3_BYTES_PER_SECOND);
        bytesSoFar += bytes.length;
        parts.push(bytes as Uint8Array<ArrayBuffer>);
      }
      controller.signal.throwIfAborted();
      objectUrl = URL.createObjectURL(new Blob(parts, { type: "audio/mpeg" }));
      element.src = objectUrl;
      downloadComplete = true;
    }
    if (mine !== generation) return; // Stopped while connecting.

    // Apply the stored preference before play(), including on a fresh element.
    element.playbackRate = state.rate;
    await element.play();
  } catch (cause) {
    if (mine !== generation) return;
    if (isInterruptedPlay(cause) && automaticallyBuffering) return;
    failPlayback(cause);
  }
}

function formatClock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(whole / 60);
  return `${minutes}:${String(whole % 60).padStart(2, "0")}`;
}

/**
 * The same mark as assets/speaker.svg, which is this plugin's manifest icon and
 * therefore the glyph BB draws on the message action button. Kept inline and in
 * sync deliberately: the pill's status icon has to read as "this is the read
 * aloud thing", not as a second play button competing with the real one.
 *
 * Both hand-drawn glyphs here carry `data-icon`, the marker bb's Icon component
 * puts on every glyph it draws. Anything that finds bb's icons by that marker
 * (the Fat Fingers plugin, a theme) then treats these the same as the Pause and
 * Stop glyphs beside them, instead of scaling two of the five and not the rest.
 */
function SpeakerGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      fill="currentColor"
      aria-hidden
      data-icon="read-aloud-speaker"
    >
      <path d="M13 4.5a1 1 0 0 0-1.7-.7L7.2 8H4a1.5 1.5 0 0 0-1.5 1.5v5A1.5 1.5 0 0 0 4 16h3.2l4.1 4.2a1 1 0 0 0 1.7-.7v-15z" />
      <path d="M16.2 8.3a1 1 0 0 1 1.4 0 5.5 5.5 0 0 1 0 7.4 1 1 0 0 1-1.4-1.4 3.5 3.5 0 0 0 0-4.6 1 1 0 0 1 0-1.4z" />
      <path d="M19.1 5.4a1 1 0 0 1 1.4 0 9.5 9.5 0 0 1 0 13.2 1 1 0 0 1-1.4-1.4 7.5 7.5 0 0 0 0-10.4 1 1 0 0 1 0-1.4z" />
    </svg>
  );
}

/**
 * Circular arrow with the jump size inside it, mirrored for forward. Sized
 * directly, like the Pause and Stop glyphs beside it, so the button centers it
 * and anything that enlarges bb's icons grows the glyph rather than a wrapper.
 */
function SeekGlyph({ forward }: { forward: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={cn(
        "size-4 max-md:pointer-coarse:size-5",
        forward && "-scale-x-100",
      )}
      fill="none"
      aria-hidden
      data-icon={forward ? "read-aloud-seek-forward" : "read-aloud-seek-back"}
    >
      <path
        d="M12 5.2a6.8 6.8 0 1 0 6.6 8.4"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
      <path
        d="M12 2.4v5.6h5"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <text
        x="11.6"
        y="16.6"
        textAnchor="middle"
        fontSize="8.5"
        fontWeight="650"
        fill="currentColor"
        stroke="none"
        // Counter-mirror so "10" stays readable on the forward button.
        transform={forward ? "translate(23.2,0) scale(-1,1)" : undefined}
      >
        10
      </text>
    </svg>
  );
}

function TransportButton({
  onClick,
  label,
  disabled,
  children,
}: {
  onClick: () => void;
  label: string;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className={cn(
        COARSE_POINTER_COMPACT_ICON_BUTTON_CLASS,
        "flex shrink-0 items-center justify-center",
        "text-muted-foreground hover:text-foreground hover:bg-muted",
        "focus-visible:ring-ring transition-colors focus-visible:ring-2 focus-visible:outline-none",
        "disabled:pointer-events-none disabled:opacity-35",
      )}
    >
      {children}
    </button>
  );
}

/** Three text lines: the glyph for showing or hiding the reading card. */
function TextGlyph({ mode }: { mode: HighlightMode }) {
  return (
    <svg viewBox="0 0 24 24" className="size-4 max-md:pointer-coarse:size-5" fill="none" aria-hidden data-icon="read-aloud-text">
      {/* In chat: lines with one marked word. Card: lines in a frame. Off: lines struck through. */}
      <path d="M4 6.5h16M4 12h16M4 17.5h10" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" opacity={mode === "off" ? 0.45 : 1} />
      {mode === "chat" && <rect x="9" y="9.5" width="7" height="5" rx="1.2" fill="currentColor" />}
      {mode === "card" && <rect x="1.5" y="3" width="21" height="18" rx="3" stroke="currentColor" strokeWidth="1.4" />}
      {mode === "off" && <path d="M4 20 20 4" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />}
    </svg>
  );
}

/*
 * Highlight colours come from bb's theme variables, so they follow light, dark
 * and custom palettes. Inline styles rather than utility classes: the host only
 * ships the utility classes it uses itself.
 */
const SENTENCE_STYLE = {
  backgroundColor: "#F1D8FB",
  color: "#000000",
  borderRadius: "3px",
  boxDecorationBreak: "clone",
  WebkitBoxDecorationBreak: "clone",
} as const;
const WORD_STYLE = {
  backgroundColor: "#D992F4",
  color: "#000000",
  borderRadius: "3px",
  boxShadow: "0 0 0 2px #D992F4",
} as const;

/**
 * One chunk of the reading card. Memoised so that only the chunk being spoken
 * re-renders as the highlight moves: the others keep -1 for both indexes.
 */
const ChunkText = memo(function ChunkText({
  index,
  text,
  timing,
  activeWord,
  activeSentence,
}: {
  index: number;
  text: string;
  timing: ChunkTiming | null;
  activeWord: number;
  activeSentence: number;
}) {
  return (
    <span data-chunk={index}>
      {segments(text, timing, activeSentence).map((run, at) => {
        const isWord = run.word !== null;
        const active = isWord && run.word === activeWord;
        return (
          <span
            key={at}
            data-active-word={active ? "" : undefined}
            onClick={isWord ? () => {
              // Dragging to select text ends in a click; that is not a jump.
              if ((window.getSelection()?.toString() ?? "") !== "") return;
              seekToWord(index, run.word ?? 0);
            } : undefined}
            style={{
              ...(run.inSentence ? SENTENCE_STYLE : null),
              ...(active ? WORD_STYLE : null),
              cursor: isWord ? "pointer" : undefined,
            }}
          >
            {run.text}
          </span>
        );
      })}{" "}
    </span>
  );
});

/**
 * The text being read, with the sentence shaded and the word lit as the voice
 * reaches them. Follows along by scrolling itself, never the page. Clicking a
 * word jumps there once its audio has arrived.
 */
function ReadingCard({ player }: { player: PlayerState }) {
  const scroller = useRef<HTMLDivElement | null>(null);
  const content = useRef<HTMLDivElement | null>(null);
  const highlighter = useRef<ChatHighlighter | null>(null);
  const { cursor } = player;
  // Formatted unless the message cannot be matched to the speech; then the
  // plain spoken text, which always matches, as before.
  const [formatted, setFormatted] = useState(() => player.source.trim() !== "" && highlightSupported());
  const blocks = useMemo(() => (formatted ? renderMarkdown(player.source) : null), [formatted, player.source]);

  useLayoutEffect(() => {
    const element = content.current;
    const box = scroller.current;
    if (!formatted || element === null || box === null) return;
    const card = new ChatHighlighter({ rowId: null, element }, player.texts, { scroller: box, skip: tableHeaders(player.source) });
    if (card.coverage < MIN_CHAT_COVERAGE) {
      card.dispose();
      setFormatted(false);
      return;
    }
    highlighter.current = card;
    card.render(getState().cursor, getState().timings);
    return () => {
      card.dispose();
      highlighter.current = null;
    };
  }, [formatted, player.texts]);

  useLayoutEffect(() => {
    highlighter.current?.render(cursor, player.timings);
  }, [cursor, player.timings]);

  useLayoutEffect(() => {
    const box = scroller.current;
    if (box === null || formatted) return;
    const target =
      box.querySelector<HTMLElement>("[data-active-word]") ??
      (cursor === null ? null : box.querySelector<HTMLElement>(`[data-chunk="${cursor.chunk}"]`));
    if (target === null) return;
    // The card is position: relative, so it is the spans' offsetParent and
    // offsetTop is already measured from the card's top.
    const top = target.offsetTop;
    const bottom = top + target.offsetHeight;
    const margin = 24;
    if (top < box.scrollTop + margin || bottom > box.scrollTop + box.clientHeight - margin) {
      box.scrollTo({ top: Math.max(0, top - box.clientHeight / 3), behavior: "smooth" });
    }
  }, [cursor, formatted]);

  /** Clicking a word in the formatted card jumps there, as in the plain one. */
  const onFormattedClick = (event: { clientX: number; clientY: number }) => {
    if ((window.getSelection()?.toString() ?? "") !== "") return;
    const card = highlighter.current;
    if (card === null) return;
    const doc = document as Document & {
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
      caretRangeFromPoint?: (x: number, y: number) => globalThis.Range | null;
    };
    const position = doc.caretPositionFromPoint?.(event.clientX, event.clientY);
    const range = position === undefined || position === null ? doc.caretRangeFromPoint?.(event.clientX, event.clientY) : null;
    const node = position?.offsetNode ?? range?.startContainer;
    const offset = position?.offset ?? range?.startOffset ?? 0;
    if (node === undefined) return;
    const hit = card.wordAt(node, offset, getState().timings);
    if (hit !== null) seekToWord(hit.chunk, hit.word);
  };

  return (
    <div
      ref={scroller}
      className="bg-popover text-popover-foreground border shadow-lg"
      style={{
        position: "relative",
        width: "min(40rem, calc(100vw - 1.5rem))",
        maxHeight: "38vh",
        overflowY: "auto",
        borderRadius: "14px",
        padding: "14px 18px",
        fontSize: "15px",
        lineHeight: formatted ? 1.6 : 1.75,
        whiteSpace: formatted ? "normal" : "pre-wrap",
        overflowWrap: "anywhere",
        textAlign: "left",
      }}
      aria-label="Text being read"
    >
      {formatted ? (
        <div ref={content} onClick={onFormattedClick} style={{ cursor: "pointer" }}>{blocks}</div>
      ) : player.texts.map((text, index) => (
        <ChunkText
          key={index}
          index={index}
          text={text}
          timing={player.timings[index] ?? null}
          activeWord={cursor?.chunk === index ? cursor.word : -1}
          activeSentence={cursor?.chunk === index ? cursor.sentence : -1}
        />
      ))}
    </div>
  );
}

/** The floating transport. Renders nothing unless audio is active. */
function ReadAloudPlayer() {
  const player = useSyncExternalStore(subscribe, getState, getState);

  // Apply the stored speed and text preference once, before anything plays.
  useEffect(() => {
    const stored = loadRate();
    if (stored !== getState().rate) setState({ rate: stored });
    const mode = loadMode();
    if (mode !== getState().mode) setState({ mode });
  }, []);

  // Playback carries on when you switch threads; the thread being read shows a
  // speaker in place of its draft dot (see syncRowStatus).

  // Auto-stop when a new prompt starts this thread running. The server
  // publishes on thread.active; we only care about the thread we are reading.
  useRealtime(STOP_CHANNEL, (payload) => {
    const signal = payload as { threadId?: unknown } | null;
    const target =
      signal !== null && typeof signal.threadId === "string"
        ? signal.threadId
        : null;
    if (target !== null && target === getState().threadId) stop();
  });

  if (player.status === "idle") return null;

  const isError = player.status === "error";
  // Nothing to seek or pause until playback has started at least once.
  const isPreparing = player.status === "loading";
  // Both waits show the spinner and the "Preparing" copy.
  const isBusy = isPreparing || player.status === "buffering";

  // The card shows when chosen, and in chat mode whenever the message could not be found.
  const showCard = !isError && player.texts.length > 0 &&
    (player.mode === "card" || (player.mode === "chat" && !player.inChat));

  return (
    <div
      className={cn(
        "pointer-events-auto fixed left-1/2 z-50 -translate-x-1/2",
        // Clear the composer on phones, and never sit under the home bar.
        "bottom-[max(1rem,env(safe-area-inset-bottom))]",
        "max-md:bottom-[calc(env(safe-area-inset-bottom)+5rem)]",
        "max-w-[calc(100vw-1.5rem)]",
      )}
      style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "8px" }}
    >
    {showCard && <ReadingCard key={player.readId} player={player} />}
    <div
      className={cn(
        "bg-popover text-popover-foreground flex items-center gap-0.5",
        "rounded-full border py-1.5 pr-1.5 pl-3 shadow-lg",
      )}
      role="status"
      aria-live="polite"
    >
      {isBusy ? (
        <Icon
          name="Loading"
          className="text-muted-foreground mr-1 size-4 shrink-0 animate-spin max-md:pointer-coarse:size-5"
          aria-hidden
        />
      ) : (
        <SpeakerGlyph
          className={cn(
            "mr-1 size-4 shrink-0 max-md:pointer-coarse:size-5",
            isError ? "text-destructive" : "text-muted-foreground",
          )}
        />
      )}

      {/* The label is the first thing to go on a narrow screen. */}
      <span
        className={cn(
          "mr-1 truncate text-xs",
          isError ? "max-w-[16rem]" : "hidden max-w-[14rem] sm:inline",
        )}
      >
        {isError
          ? (player.error ?? "Playback failed")
          : isBusy
            ? `Preparing ${player.label}…`
            : `Reading ${player.label}`}
      </span>

      {!isError && (
        <>
          {/* Keep the clock while buffering: the position is still meaningful. */}
          {!isPreparing && (
            <span className="text-muted-foreground mr-0.5 shrink-0 text-xs tabular-nums">
              {formatClock(player.position)}
            </span>
          )}

          <TransportButton
            onClick={() => { seekBy(-SEEK_SECONDS); }}
            label="Back 10 seconds"
            disabled={isPreparing}
          >
            <SeekGlyph forward={false} />
          </TransportButton>

          {player.status === "paused" ? (
            <TransportButton onClick={resume} label="Resume">
              <Icon
                name="Play"
                className="size-4 max-md:pointer-coarse:size-5"
                aria-hidden
              />
            </TransportButton>
          ) : (
            <TransportButton
              onClick={pause}
              label="Pause"
              disabled={isPreparing}
            >
              <Icon
                name="Pause"
                className="size-4 max-md:pointer-coarse:size-5"
                aria-hidden
              />
            </TransportButton>
          )}

          <TransportButton
            onClick={() => { seekBy(SEEK_SECONDS); }}
            label="Forward 10 seconds"
            disabled={isPreparing}
          >
            <SeekGlyph forward />
          </TransportButton>

          <button
            type="button"
            onClick={cycleRate}
            aria-label={`Playback speed ${player.rate}x, tap to change`}
            title="Playback speed"
            className={cn(
              "text-muted-foreground hover:text-foreground hover:bg-muted",
              "focus-visible:ring-ring shrink-0 rounded-md transition-colors",
              "focus-visible:ring-2 focus-visible:outline-none",
              "h-7 min-w-9 px-1 text-xs font-medium tabular-nums",
              "max-md:pointer-coarse:h-9 max-md:pointer-coarse:min-w-11 max-md:pointer-coarse:text-sm",
            )}
          >
            {player.rate}×
          </button>

          <TransportButton
            onClick={cycleMode}
            label={
              player.mode === "chat"
                ? "Highlighting in the chat: tap for the card"
                : player.mode === "card"
                  ? "Highlighting in a card: tap to turn off"
                  : "Highlighting off: tap to highlight in the chat"
            }
          >
            <TextGlyph mode={player.mode} />
          </TransportButton>
        </>
      )}

      <TransportButton onClick={stop} label={isError ? "Dismiss" : "Stop"}>
        <Icon
          name="Square"
          className="size-4 max-md:pointer-coarse:size-5"
          aria-hidden
        />
      </TransportButton>
    </div>
    </div>
  );
}

/** The speaker shown on the tab of the thread being read (assets/speaker.svg). */
function SpeakerIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M13 4.5a1 1 0 0 0-1.7-.7L7.2 8H4a1.5 1.5 0 0 0-1.5 1.5v5A1.5 1.5 0 0 0 4 16h3.2l4.1 4.2a1 1 0 0 0 1.7-.7v-15z" />
      <path d="M16.2 8.3a1 1 0 0 1 1.4 0 5.5 5.5 0 0 1 0 7.4 1 1 0 0 1-1.4-1.4 3.5 3.5 0 0 0 0-4.6 1 1 0 0 1 0-1.4z" />
      <path d="M19.1 5.4a1 1 0 0 1 1.4 0 9.5 9.5 0 0 1 0 13.2 1 1 0 0 1-1.4-1.4 7.5 7.5 0 0 0 0-10.4 1 1 0 0 1 0-1.4z" />
    </svg>
  );
}

export default definePluginApp((app) => {
  app.experimental_icons.register({ name: SPEAKER_ICON, component: SpeakerIcon });

  app.slots.messageAction({
    id: "read-aloud",
    title: "Read aloud",
    run: ({ threadId, message, selectedText }) => {
      // Invoked from the selection menu, read only what is highlighted.
      const selection = selectedText?.trim() ?? "";
      const text = selection !== "" ? selection : message.text;
      const label =
        selection !== ""
          ? "selection"
          : message.role === "assistant"
            ? "assistant message"
            : "your message";
      // Runs synchronously inside the click, so the pressed button is still known.
      const target = findPressedMessage();
      readingTitle = threadTitle(threadId);
      void speak({ threadId, text, label, target });
    },
  });

  // Remember which button was pressed, and add the highlight colours.
  app.contentScripts.register({
    id: "read-aloud-chat-highlight",
    mount: (context) => {
      const untrack = trackPresses();
      const unstyle = installHighlightStyle();
      setRowStatus = (context.experimental_setThreadRowStatus as RowStatusSetter | undefined) ?? null;
      markedThread = null;
      markedKey = "";
      syncRowStatus();
      return () => {
        untrack();
        unstyle();
        clearChatHighlights();
        // The host clears this generation's row statuses itself; the tab mark is ours.
        markTab(null);
        setRowStatus = null;
        markedThread = null;
        markedKey = "";
      };
    },
  });

  app.slots.experimental_appOverlay({
    id: "read-aloud-player",
    component: ReadAloudPlayer,
  });
});
