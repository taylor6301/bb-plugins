// Google Cloud Text-to-Speech as an alternative engine.
//
// Chosen on 2026-12-07 because Microsoft's free Read Aloud back door had begun
// refusing about half of all connections. Google's API is official, with a
// free allowance of a million characters a month on its Neural2 and Chirp 3 HD
// voices. Each chunk is one HTTPS request returning the whole MP3.
//
// Word timings: the API reports a timepoint for every SSML <mark>, so a mark
// goes before each word. If a voice rejects marks, the chunk is synthesized
// from plain text and the words are timed by their share of the characters
// against the MP3's length (32 kbit/s), which keeps the highlight close enough
// to follow.
import type { SpeechBoundary } from "./synth";

const ENDPOINT = "https://texttospeech.googleapis.com/v1beta1";
/** Google's MP3 output is 32 kbit/s constant bitrate. */
const MP3_BYTES_PER_SECOND = 4000;

export interface GoogleSynthesisOptions {
  apiKey: string;
  voice: string;
  /** As the Microsoft setting: "+8%", "-10%" or "". */
  rate?: string;
  text: string;
  signal?: AbortSignal;
  onBoundary?: (boundary: SpeechBoundary) => void;
  /** For tests. */
  fetcher?: typeof fetch;
  warn?: (message: string) => void;
}

/** "+8%" -> 1.08, "" -> 1, clamped to what the API accepts. */
export function speakingRate(rate: string | undefined): number {
  const match = /^\s*([+-]?\d+(?:\.\d+)?)\s*%\s*$/.exec(rate ?? "");
  if (match === null) return 1;
  const factor = 1 + Number(match[1]) / 100;
  return Math.min(4, Math.max(0.25, Math.round(factor * 100) / 100));
}

/** The language code a voice name starts with: en-GB-Chirp3-HD-Aoede -> en-GB. */
export function languageOf(voice: string): string {
  const match = /^([a-z]{2,3}-[A-Za-z0-9]{2,4})-/.exec(voice);
  return match?.[1] ?? "en-US";
}

export interface MarkedWord {
  text: string;
  from: number;
  to: number;
}

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** The words of a chunk, and SSML with a <mark name="N"/> before each. */
export function markedSsml(text: string): { ssml: string; words: MarkedWord[] } {
  const words: MarkedWord[] = [];
  let ssml = "<speak>";
  let last = 0;
  const pattern = /\S+/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    ssml += escapeXml(text.slice(last, match.index));
    ssml += `<mark name="${words.length}"/>${escapeXml(match[0])}`;
    words.push({ text: match[0], from: match.index, to: match.index + match[0].length });
    last = match.index + match[0].length;
  }
  ssml += escapeXml(text.slice(last)) + "</speak>";
  return { ssml, words };
}

/** Word boundaries from mark timepoints; a word lasts until the next starts. */
export function boundariesFromMarks(
  words: readonly MarkedWord[],
  timepoints: readonly { markName: string; timeSeconds: number }[],
  totalSeconds: number,
): SpeechBoundary[] {
  const starts = new Map<number, number>();
  for (const point of timepoints) {
    const index = Number(point.markName);
    if (Number.isInteger(index) && index >= 0 && index < words.length) starts.set(index, point.timeSeconds);
  }
  const out: SpeechBoundary[] = [];
  const timed = [...starts.entries()].sort((a, b) => a[0] - b[0]);
  for (let at = 0; at < timed.length; at += 1) {
    const [index, start] = timed[at] ?? [0, 0];
    const next = timed[at + 1]?.[1] ?? totalSeconds;
    const word = words[index];
    if (word === undefined) continue;
    out.push({ kind: "word", text: word.text, offset: start, duration: Math.max(0.05, next - start) });
  }
  return out;
}

/** Word boundaries by share of characters, for voices that give no timepoints. */
export function estimatedBoundaries(words: readonly MarkedWord[], totalSeconds: number): SpeechBoundary[] {
  const last = words[words.length - 1];
  const span = last === undefined ? 0 : last.to;
  if (span === 0 || totalSeconds <= 0) return [];
  return words.map((word, index) => {
    const start = (word.from / span) * totalSeconds;
    const next = words[index + 1];
    const end = next === undefined ? totalSeconds : (next.from / span) * totalSeconds;
    return { kind: "word", text: word.text, offset: start, duration: Math.max(0.05, end - start) };
  });
}

interface SynthesizeResponse {
  audioContent?: string;
  timepoints?: { markName: string; timeSeconds: number }[];
  error?: { message?: string; status?: string };
}

/** Voices that have rejected marks, so later chunks skip straight to plain text. */
const noMarks = new Set<string>();

async function request(
  options: GoogleSynthesisOptions,
  input: { ssml: string } | { text: string },
  timepoints: boolean,
): Promise<SynthesizeResponse> {
  const fetcher = options.fetcher ?? fetch;
  const response = await fetcher(`${ENDPOINT}/text:synthesize`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": options.apiKey },
    signal: options.signal,
    body: JSON.stringify({
      input,
      voice: { languageCode: languageOf(options.voice), name: options.voice },
      audioConfig: { audioEncoding: "MP3", speakingRate: speakingRate(options.rate) },
      ...(timepoints ? { enableTimePointing: ["SSML_MARK"] } : {}),
    }),
  });
  const body = (await response.json().catch(() => ({}))) as SynthesizeResponse;
  if (!response.ok) {
    const message = body.error?.message ?? `HTTP ${response.status}`;
    throw Object.assign(new Error(`Google Text-to-Speech: ${message}`), { status: response.status });
  }
  return body;
}

function looksLikeMarkRejection(cause: unknown): boolean {
  const status = (cause as { status?: number }).status;
  const message = String(cause instanceof Error ? cause.message : cause).toLowerCase();
  return status === 400 && (message.includes("mark") || message.includes("ssml") || message.includes("timepoint"));
}

/** One chunk as MP3 bytes, reporting each word's timing to onBoundary. */
export async function synthesizeGoogle(options: GoogleSynthesisOptions): Promise<Uint8Array> {
  const { words, ssml } = markedSsml(options.text);
  let body: SynthesizeResponse;
  let marked = !noMarks.has(options.voice);
  if (marked) {
    try {
      body = await request(options, { ssml }, true);
    } catch (cause) {
      if (!looksLikeMarkRejection(cause)) throw cause;
      noMarks.add(options.voice);
      options.warn?.(`voice ${options.voice} does not give word timings; estimating them`);
      marked = false;
      body = await request(options, { text: options.text }, false);
    }
  } else {
    body = await request(options, { text: options.text }, false);
  }
  const audio = new Uint8Array(Buffer.from(body.audioContent ?? "", "base64"));
  if (audio.length === 0) throw new Error("Google Text-to-Speech returned no audio");
  const seconds = audio.length / MP3_BYTES_PER_SECOND;
  if (options.onBoundary !== undefined) {
    const boundaries = marked && (body.timepoints?.length ?? 0) > 0
      ? boundariesFromMarks(words, body.timepoints ?? [], seconds)
      : estimatedBoundaries(words, seconds);
    for (const boundary of boundaries) options.onBoundary(boundary);
  }
  return audio;
}

export interface GoogleVoice {
  name: string;
  gender: string;
  languages: string[];
}

export async function listGoogleVoices(apiKey: string, fetcher: typeof fetch = fetch): Promise<GoogleVoice[]> {
  const response = await fetcher(`${ENDPOINT}/voices`, { headers: { "x-goog-api-key": apiKey } });
  const body = (await response.json().catch(() => ({}))) as { voices?: { name: string; ssmlGender?: string; languageCodes?: string[] }[]; error?: { message?: string } };
  if (!response.ok) throw new Error(`Google Text-to-Speech: ${body.error?.message ?? `HTTP ${response.status}`}`);
  return (body.voices ?? []).map((voice) => ({ name: voice.name, gender: (voice.ssmlGender ?? "").toLowerCase(), languages: voice.languageCodes ?? [] }));
}
