// Neural speech synthesis over Microsoft Edge's Read Aloud WebSocket API.
//
// Implemented directly rather than through a package, for two reasons found the
// hard way:
//
//   1. The Python `edge-tts` CLI works, but shelling out to it made the plugin
//      uninstallable for anyone without that virtualenv.
//   2. The npm ports are stale. `edge-tts-node@1.5.7` pins its client version
//      to Chromium 130, which the service refuses outright, while `msedge-tts`
//      ships a `preinstall: npx only-allow pnpm` hook that aborts npm installs.
//
// So the whole protocol lives here, and its only dependency is `ws` (needed
// because the browser WebSocket API cannot set the Origin/User-Agent headers
// the service requires).
//
// ---------------------------------------------------------------------------
// On client-version rot, which is the one thing here that decays:
//
// The service checks Sec-MS-GEC-Version against a MINIMUM and enforces no
// maximum. Measured directly against the endpoint (2026-09):
//
//     131.0.0.0 -> 403      135.0.0.0 -> OK      150.0.0.0 -> OK
//     132.0.0.0 -> OK       143.0.3650.75 -> OK  999.0.0.0 -> OK
//
// So the floor sits at 132 while current Edge is ~143: it ratchets upward but
// lags real releases by about a year. Because nothing rejects a *higher*
// version, a stale pin is always recoverable by escalating — which is what
// negotiation below does automatically, caching whatever works so the cost is
// paid once. That turns "bump a constant when it breaks" into "it fixes
// itself", and is why edge-tts-node's hard pin at 130 is permanently broken
// while this is not.
// ---------------------------------------------------------------------------
import { randomBytes, randomUUID } from "node:crypto";
import dns from "node:dns";
import WebSocket from "ws";
import { gecV2 } from "./gec";
import { AddressPicker, pinnedLookup } from "./endpoints";

/** Published client token shared by every Read Aloud client. */
const TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
/** A real, current Edge version — the honest first choice. */
export const DEFAULT_CLIENT_VERSION = "143.0.3650.75";
/**
 * Major-version bumps to try if the pinned value is below the floor. Generous
 * on purpose: Chrome ships ~10 majors a year, so +150 is a decade of runway,
 * and there is no upper bound to trip over.
 */
const ESCALATION_STEPS = [20, 60, 150];
const HOST = "speech.platform.bing.com";
const BASE = `${HOST}/consumer/speech/synthesize/readaloud`;

/**
 * The service's front-end addresses, resolved directly so a refused one can
 * be avoided (see endpoints.ts). Empty when resolution fails, which leaves
 * the choice to the operating system as before.
 */
const picker = new AddressPicker();
let resolved: { addresses: string[]; until: number } | null = null;
async function frontEnds(): Promise<string[]> {
  if (resolved !== null && resolved.until > Date.now()) return resolved.addresses;
  let addresses: string[] = [];
  try {
    addresses = await dns.promises.resolve4(HOST);
  } catch {
    addresses = [];
  }
  resolved = { addresses, until: Date.now() + 5 * 60_000 };
  return addresses;
}

export const DEFAULT_OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3";
/** Bytes per second of the default format, for duration math. */
export const OUTPUT_BYTES_PER_SECOND = 6000;

/** Seconds between the Windows FILETIME epoch (1601) and the Unix epoch. */
const WINDOWS_EPOCH_OFFSET_SECONDS = 11_644_473_600n;
/** FILETIME is in 100ns units, so five minutes is 3e9 of them. */
const FIVE_MINUTES_IN_TICKS = 3_000_000_000n;

let overrideVersion: string | null = null;
let learnedVersion: string | null = null;
let onVersionLearned: ((version: string) => void) | null = null;

/**
 * Supplies an explicit version, a previously learned one, and a sink to
 * remember a newly negotiated one. All optional.
 */
export function configureClientVersion(options: {
  override?: string | null;
  learned?: string | null;
  onLearned?: (version: string) => void;
}): void {
  const trimmedOverride = options.override?.trim() ?? "";
  overrideVersion = trimmedOverride === "" ? null : trimmedOverride;
  const trimmedLearned = options.learned?.trim() ?? "";
  if (trimmedLearned !== "") learnedVersion = trimmedLearned;
  if (options.onLearned !== undefined) onVersionLearned = options.onLearned;
}

/** Exported for tests. */
export function bumpMajor(version: string, by: number): string {
  const parts = version.split(".");
  const major = Number(parts[0]);
  if (!Number.isFinite(major)) return version;
  return [String(major + by), ...parts.slice(1)].join(".");
}

/**
 * Ordered candidates: an explicit override is used alone and never escalated.
 * Exported for tests.
 */
export function candidateVersions(): string[] {
  if (overrideVersion !== null) return [overrideVersion];
  const base = learnedVersion ?? DEFAULT_CLIENT_VERSION;
  return [base, ...ESCALATION_STEPS.map((step) => bumpMajor(base, step))];
}

/**
 * The Sec-MS-GEC token, from the current Windows FILETIME rounded down to a
 * five-minute boundary, concatenated with the trusted client token. Since
 * October 2026 the service only accepts the v2 form (see gec.ts); the v1 form,
 * a plain SHA-256 of the same string, now draws 403 at every client version.
 *
 * BigInt is not optional here. The tick count is ~1.3e17, well past
 * Number.MAX_SAFE_INTEGER, so computing it in floating point silently loses
 * low-order digits and hashes to a token the service rejects.
 */
function secMsGec(): string {
  const unixSeconds = BigInt(Math.floor(Date.now() / 1000));
  const ticks = (unixSeconds + WINDOWS_EPOCH_OFFSET_SECONDS) * 10_000_000n;
  const rounded = ticks - (ticks % FIVE_MINUTES_IN_TICKS);
  return gecV2(`${rounded}${TRUSTED_CLIENT_TOKEN}`);
}

/** The "2-" names the token scheme; the version after it is negotiated. */
function authQuery(version: string): string {
  return `Sec-MS-GEC=${secMsGec()}&Sec-MS-GEC-Version=2-${version}`;
}

/** Headers the service checks on the upgrade request. */
function handshakeHeaders(version: string): Record<string, string> {
  const major = version.split(".")[0] ?? "143";
  return {
    Pragma: "no-cache",
    "Cache-Control": "no-cache",
    Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
    "Accept-Encoding": "gzip, deflate, br",
    "Accept-Language": "en-US,en;q=0.9",
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" +
      ` (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36` +
      ` Edg/${major}.0.0.0`,
    "Sec-CH-UA": `" Not;A Brand";v="99", "Microsoft Edge";v="${major}", "Chromium";v="${major}"`,
    "Sec-CH-UA-Mobile": "?0",
    "Sec-CH-UA-Platform": '"Windows"',
    // A fresh random machine id per connection, as the reference client sends.
    Cookie: `muid=${randomBytes(16).toString("hex").toUpperCase()};`,
  };
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** "en-US-AndrewMultilingualNeural" -> "en-US" */
function localeOf(voice: string): string {
  const parts = voice.split("-");
  return parts.length >= 2 ? `${parts[0]}-${parts[1]}` : "en-US";
}

/** Resolves once the socket is open, rejects if the handshake is refused. */
function openSocket(version: string, address: string | null, signal?: AbortSignal): Promise<WebSocket> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const url =
      `wss://${BASE}/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}` +
      `&${authQuery(version)}&ConnectionId=${randomUUID().replace(/-/g, "")}`;
    const socket = new WebSocket(url, {
      headers: handshakeHeaders(version),
      lookup: address === null ? undefined : pinnedLookup(address),
    });
    socket.binaryType = "nodebuffer";
    const cleanup = () => {
      socket.off("open", onOpen);
      socket.off("error", onError);
      socket.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    };
    const fail = (cause: Error) => {
      cleanup();
      // ws emits an error asynchronously when a connecting socket terminates.
      socket.once("error", () => { /* expected termination error; original cause is rejected below */ });
      socket.terminate();
      reject(cause);
    };
    const onOpen = () => { cleanup(); resolve(socket); };
    const onError = (cause: Error) => { fail(cause); };
    const onClose = (code: number) => { fail(new Error(`Speech handshake closed (${code})`)); };
    const onAbort = () => { fail(new DOMException("Speech request aborted", "AbortError")); };
    socket.once("open", onOpen);
    socket.once("error", onError);
    socket.once("close", onClose);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

/**
 * Opens a socket, escalating the client version if the handshake is refused,
 * and remembers whichever version worked.
 */
async function connect(signal?: AbortSignal): Promise<{ socket: WebSocket; address: string | null }> {
  const candidates = candidateVersions();
  const address = picker.pick(await frontEnds());
  let last: Error | null = null;
  for (const version of candidates) {
    try {
      const socket = await openSocket(version, address, signal);
      if (version !== learnedVersion) {
        learnedVersion = version;
        // Only worth persisting when it differs from the shipped default.
        if (version !== DEFAULT_CLIENT_VERSION) onVersionLearned?.(version);
      }
      return { socket, address };
    } catch (cause) {
      signal?.throwIfAborted();
      last = cause instanceof Error ? cause : new Error(String(cause));
    }
  }
  if (address !== null) picker.refused(address);
  throw new Error(
    `handshake refused for client versions ${candidates.join(", ")}` +
      (last === null ? "" : ` (${last.message})`) +
      (address === null ? "" : ` via ${address}`),
  );
}

/**
 * A word or sentence the service reports as spoken, timed against the start
 * of this request's audio. The service measures in 100ns ticks; these are
 * seconds. `text` is the span of the input as written ("£2,000", "wasn't").
 */
export interface SpeechBoundary {
  kind: "word" | "sentence";
  text: string;
  offset: number;
  duration: number;
}

export interface SynthesisOptions {
  text: string;
  voice: string;
  /** Prosody rate, e.g. "+8%". Empty means the voice's natural pace. */
  rate?: string;
  signal?: AbortSignal;
  /** Asking for boundaries turns on the service's word and sentence metadata. */
  onBoundary?: (boundary: SpeechBoundary) => void;
}

const TICKS_PER_SECOND = 10_000_000;

/** Parses one `Path:audio.metadata` text frame. Unknown shapes yield nothing. */
export function parseBoundaries(frame: string): SpeechBoundary[] {
  const split = frame.indexOf("\r\n\r\n");
  if (split < 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(frame.slice(split + 4));
  } catch {
    return [];
  }
  const items = (parsed as { Metadata?: unknown } | null)?.Metadata;
  if (!Array.isArray(items)) return [];
  const boundaries: SpeechBoundary[] = [];
  for (const item of items as Array<Record<string, unknown>>) {
    const type = item["Type"];
    const kind = type === "WordBoundary" ? "word" : type === "SentenceBoundary" ? "sentence" : null;
    const data = item["Data"] as { Offset?: unknown; Duration?: unknown; text?: { Text?: unknown } } | undefined;
    if (kind === null || data === undefined) continue;
    const { Offset: offset, Duration: duration } = data;
    const text = data.text?.Text;
    if (typeof offset !== "number" || typeof duration !== "number" || typeof text !== "string") continue;
    boundaries.push({ kind, text, offset: offset / TICKS_PER_SECOND, duration: duration / TICKS_PER_SECOND });
  }
  return boundaries;
}

/**
 * Yields MP3 bytes as the service produces them.
 *
 * One socket per call. The service streams a request's audio incrementally, so
 * the first bytes arrive well before synthesis finishes.
 */
export async function* synthesize(
  options: SynthesisOptions,
): AsyncGenerator<Uint8Array> {
  const { text, voice, rate = "", signal, onBoundary } = options;
  const metadata = onBoundary === undefined ? "false" : "true";
  if (text.trim() === "") return;

  const { socket, address } = await connect(signal);
  if (signal?.aborted === true) {
    socket.close();
    signal.throwIfAborted();
  }

  // Bridge push-based socket events into pull-based iteration.
  const queue: Uint8Array[] = [];
  const done = { current: false };
  let completed = false;
  let audioBytes = 0;
  const failure: { current: Error | null } = { current: null };
  let wake: (() => void) | null = null;
  const notify = () => {
    wake?.();
    wake = null;
  };

  const abort = () => {
    failure.current = new Error("aborted");
    done.current = true;
    try {
      socket.close();
    } catch {
      // Already closing.
    }
    notify();
  };
  signal?.addEventListener("abort", abort, { once: true });

  socket.on("message", (data: Buffer, isBinary: boolean) => {
    if (isBinary) {
      // Frame layout: uint16be header length, headers, then the payload.
      if (data.length < 2) return;
      const headerLength = data.readUInt16BE(0);
      const headers = data.subarray(2, 2 + headerLength).toString("utf8");
      if (headers.includes("Path:audio")) {
        const audio = data.subarray(2 + headerLength);
        if (audio.length > 0) {
          audioBytes += audio.length;
          queue.push(new Uint8Array(audio));
        }
        notify();
      }
      return;
    }
    // Text frames carry turn.start / response / audio.metadata / turn.end.
    const frame = data.toString("utf8");
    if (onBoundary !== undefined && frame.includes("Path:audio.metadata")) {
      for (const boundary of parseBoundaries(frame)) onBoundary(boundary);
      return;
    }
    if (frame.includes("Path:turn.end")) {
      completed = true;
      done.current = true;
      try {
        socket.close();
      } catch {
        // Already closing.
      }
      notify();
    }
  });

  socket.on("error", (cause: Error) => {
    failure.current = cause;
    done.current = true;
    notify();
  });
  socket.on("close", (code: number, reason: Buffer) => {
    if (!completed && failure.current === null) {
      failure.current = new Error(
        `Speech connection closed (${code}: ${reason.toString()}) before turn.end` + (address === null ? "" : ` via ${address}`),
      );
    }
    done.current = true;
    notify();
  });

  const timestamp = new Date().toString();
  socket.send(
    `X-Timestamp:${timestamp}\r\n` +
      "Content-Type:application/json; charset=utf-8\r\n" +
      "Path:speech.config\r\n\r\n" +
      JSON.stringify({
        context: {
          synthesis: {
            audio: {
              metadataoptions: {
                sentenceBoundaryEnabled: metadata,
                wordBoundaryEnabled: metadata,
              },
              outputFormat: DEFAULT_OUTPUT_FORMAT,
            },
          },
        },
      }),
  );

  const prosody =
    rate.trim() === ""
      ? escapeXml(text)
      : `<prosody rate='${escapeXml(rate.trim())}'>${escapeXml(text)}</prosody>`;
  socket.send(
    `X-RequestId:${randomUUID().replace(/-/g, "")}\r\n` +
      "Content-Type:application/ssml+xml\r\n" +
      `X-Timestamp:${timestamp}Z\r\n` +
      "Path:ssml\r\n\r\n" +
      `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${localeOf(voice)}'>` +
      `<voice name='${escapeXml(voice)}'>${prosody}</voice></speak>`,
  );

  try {
    for (;;) {
      while (queue.length > 0) {
        const chunk = queue.shift();
        if (chunk !== undefined) yield chunk;
      }
      if (done.current) break;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
    // Drain anything that landed alongside the close.
    while (queue.length > 0) {
      const chunk = queue.shift();
      if (chunk !== undefined) yield chunk;
    }
    if (failure.current !== null) {
      // A refusal (closed before any audio, not our own abort) marks the
      // address so the retry goes elsewhere.
      if (address !== null && audioBytes === 0 && signal?.aborted !== true) picker.refused(address);
      throw failure.current;
    }
    if (audioBytes === 0) throw new Error("Speech completed with no audio");
    if (address !== null) picker.worked(address);
  } finally {
    signal?.removeEventListener("abort", abort);
    try {
      socket.close();
    } catch {
      // Already closed.
    }
  }
}

export interface VoiceSummary {
  shortName: string;
  gender: string;
  locale: string;
  personalities: string;
}

/**
 * Coerces one untrusted JSON value to a string, without the
 * "[object Object]" that String() produces for a non-primitive.
 */
export function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return "";
}

/**
 * The wire shape of one entry in the voice catalog. Declared rather than read
 * off a Record<string, unknown>, both to document what the service returns and
 * because property access on an index signature is not allowed under
 * noPropertyAccessFromIndexSignature. Fields stay `unknown`: this is untrusted
 * JSON, so every one is coerced at the point of use.
 */
interface RawVoice {
  ShortName?: unknown;
  Gender?: unknown;
  Locale?: unknown;
  VoiceTag?: { VoicePersonalities?: unknown } | undefined;
}

/** The voice catalog, for `bb read-aloud voices`. Escalates like connect(). */
export async function listVoices(): Promise<VoiceSummary[]> {
  const candidates = candidateVersions();
  let lastStatus = 0;
  for (const version of candidates) {
    const response = await fetch(
      `https://${BASE}/voices/list?trustedclienttoken=${TRUSTED_CLIENT_TOKEN}&${authQuery(version)}`,
      { headers: handshakeHeaders(version) },
    );
    if (!response.ok) {
      lastStatus = response.status;
      continue;
    }
    if (version !== learnedVersion) {
      learnedVersion = version;
      if (version !== DEFAULT_CLIENT_VERSION) onVersionLearned?.(version);
    }
    const raw = (await response.json()) as unknown;
    if (!Array.isArray(raw)) throw new Error("unexpected voice list shape");
    return (raw as RawVoice[]).map((item) => ({
      shortName: asText(item.ShortName),
      gender: asText(item.Gender),
      locale: asText(item.Locale),
      personalities: Array.isArray(item.VoiceTag?.VoicePersonalities)
        ? item.VoiceTag.VoicePersonalities.map(asText).join(", ")
        : "",
    }));
  }
  throw new Error(`voice list failed (${lastStatus})`);
}

/** The version currently in use, for diagnostics. */
export function activeClientVersion(): string {
  return overrideVersion ?? learnedVersion ?? DEFAULT_CLIENT_VERSION;
}
