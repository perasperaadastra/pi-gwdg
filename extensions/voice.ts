/**
 * GWDG Voice AI (KISSKI) — speech-to-text, translation and subtitles.
 *
 * Adds one tool (`gwdg_transcribe`), one command (`/gwdg-transcribe`) and a
 * status line for `/gwdg-status`. Everything else in this repo is about the
 * chat provider; this file only talks to the audio endpoint.
 *
 * Endpoint
 * --------
 * `POST https://saia.gwdg.de/v1/audio/{transcriptions|translations}`, bearer
 * auth with the same API key the chat provider uses, multipart body. The
 * response is the result — there is no job id and no polling endpoint, so the
 * upload request is held open for the whole GPU job.
 *
 * Measured against the live service (2026-12-07):
 *   - supported models are `whisper-large-v2` and `whisper-large-v3` (the SAIA
 *     docs list exactly those two; Qwen3-ASR and Cohere exist in the web UI
 *     only). An **unknown model name is accepted with 200** — `model=nope`
 *     returned a Whisper transcript — so a typo silently runs whatever the
 *     server defaults to. Hence the whitelist below.
 *   - a cold model load took 37 s for a 1 s file, warm requests ~1.5 s. The
 *     idle timeout below is therefore a real constraint, not a theoretical one.
 *   - `diarize=true` labels speakers inline: `SPEAKER_00: text` in `text`, and
 *     `[SPEAKER_00] text` in `srt` (verified for both). No local re-rendering.
 *   - a valid-but-unsupported `language` code (e.g. `xx`) answers **500
 *     Internal Server Error**, not 400, so the code is shape-checked here.
 *   - on 429 the body is `{"detail":"Rate limit exceeded: user 10s request
 *     limit reached (10 of 10). Retry after 9 seconds."}` with `retry-after`,
 *     `x-should-retry` and the full `x-ratelimit-*` header set — the same
 *     scheme the chat API uses, but its own counters (10/10 s, 900/h,
 *     21600/day). Those windows are *not* fed into the provider's rate-limit
 *     state: different host, different quota, and mixing them would corrupt
 *     the footer's 10 s/sliding-window prediction.
 *
 * Why the request needs its own dispatcher
 * ----------------------------------------
 * pi installs npm-undici's fetch globally with `headersTimeout` =
 * `bodyTimeout` = `httpIdleTimeoutMs` (see pi's `core/http-dispatcher.js`).
 * That timer starts after the upload is on the wire and fires when the server
 * stays silent — exactly what a queued job does. Measured on this machine with
 * `httpIdleTimeoutMs: 60000`: a plain fetch died at 60469 ms
 * (`Headers Timeout Error`) while a fetch carrying an own
 * `EnvHttpProxyAgent({ headersTimeout: 0, bodyTimeout: 0 })` returned at
 * 90015 ms. undici 8 rejects `requestTimeout` outright, so those two options
 * are the whole story.
 *
 * The own dispatcher has to come from *pi's* undici copy: `import("undici")`
 * from an extension fails (no node_modules upward from the checkout), but
 * `createRequire(process.argv[1]).resolve("undici")` finds it and hands back
 * the same module instance whose fetch is the global one. Any failure in that
 * chain degrades to plain fetch — the tool still works, it just inherits the
 * idle ceiling, and `/gwdg-status` says so.
 */

import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  formatSize,
  truncateHead,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { createRequire } from "node:module";
import { openAsBlob, statSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { debug } from "./debug.js";
import { splitCommandArgs } from "./args.js";
import { getVoiceDefaultFormat, getVoiceDefaultModel, getVoiceOutDir, refreshConfig } from "./config.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_BASE_URL = "https://saia.gwdg.de/v1";
const ENV_URL = "GWDG_VOICE_URL";
const ENV_KEY = "GWDG_VOICE_API_KEY";

/** Models the SAIA API documents. Anything else may be silently ignored. */
export const VOICE_MODELS = ["whisper-large-v2", "whisper-large-v3"] as const;
type VoiceModel = (typeof VOICE_MODELS)[number];
const DEFAULT_MODEL: VoiceModel = "whisper-large-v2";

/** The web UI and API both cap an upload at 2 GB. */
const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
/** Rounds after a 429, each waiting on the server's own `retry-after`. */
const MAX_429_ROUNDS = 3;
const DEFAULT_429_WAIT_SEC = 10;
/** Never sleep longer than one window on a bogus hint. */
const MAX_429_WAIT_SEC = 60;

const MIME_BY_EXTENSION: Record<string, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  opus: "audio/opus",
  flac: "audio/flac",
  aac: "audio/aac",
  mp4: "video/mp4",
  mkv: "video/x-matroska",
  mov: "video/quicktime",
  webm: "video/webm",
};

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

function voiceBaseUrl(): string {
  const configured = process.env[ENV_URL]?.trim();
  const base = configured && configured.length > 0 ? configured : DEFAULT_BASE_URL;
  return base.replace(/\/+$/, "");
}

/** Its own key variable first, so Voice AI can be pointed elsewhere. */
function voiceApiKey(): string | undefined {
  const key = process.env[ENV_KEY]?.trim() || process.env.GWDG_API_KEY?.trim();
  return key && key.length > 0 ? key : undefined;
}

// ---------------------------------------------------------------------------
// undici dispatcher (long jobs only)
// ---------------------------------------------------------------------------

interface Dispatcher {
  close?(): Promise<void>;
}

let dispatcherPromise: Promise<Dispatcher | null> | null = null;
let dispatcherState: DispatcherState = "pending";

export type DispatcherState = "pending" | "ok" | "unavailable";

/**
 * Locate pi's own undici. The extension's `import()` cannot see it (there is no
 * node_modules above the checkout), but pi's entry module can — and that copy
 * is the one whose `fetch` pi installed globally, so dispatchers built from it
 * are accepted by `globalThis.fetch`.
 */
function resolveUndiciEntry(): string {
  const attempts: string[] = [];
  for (const anchor of [import.meta.url, process.argv[1]]) {
    if (!anchor) continue;
    try {
      return createRequire(anchor).resolve("undici");
    } catch (err) {
      attempts.push(`${anchor}: ${errorMessage(err)}`);
    }
  }
  throw new Error(`undici is not resolvable (${attempts.join("; ")})`);
}

async function createDispatcher(): Promise<Dispatcher | null> {
  try {
    const entry = resolveUndiciEntry();
    const loaded = (await import(pathToFileURL(entry).href)) as Record<string, unknown>;
    const undici = (loaded.default as Record<string, unknown> | undefined)?.EnvHttpProxyAgent
      ? (loaded.default as Record<string, unknown>)
      : loaded;
    const Agent = undici.EnvHttpProxyAgent as (new (options: Record<string, unknown>) => Dispatcher) | undefined;
    if (typeof Agent !== "function") throw new Error("undici has no EnvHttpProxyAgent export");
    // Only the *dispatcher* comes from this copy. Body and fetch stay global: pi's
    // `undici.install()` also replaced `globalThis.FormData`, and mixing the two
    // classes (node's FormData with undici's fetch) sends a body the server reads
    // as empty — measured as `422 {"detail":[{"type":"missing","loc":["body","file"]}]}`.
    // Mirrors pi's own dispatcher (`core/http-dispatcher.js`) minus its idle
    // timeouts: no headersTimeout/bodyTimeout means a queued job may stay silent
    // for as long as it needs, and only our AbortSignal ends the request.
    const agent = new Agent({
      headersTimeout: 0,
      bodyTimeout: 0,
      allowH2: false,
      proxyTunnel: true,
      connect: { autoSelectFamilyAttemptTimeout: 2000 },
    });
    debug("voice: own undici dispatcher ready (%s)", entry);
    return agent;
  } catch (err) {
    debug("voice: no own dispatcher, long jobs hit the idle timeout (%s)", errorMessage(err));
    return null;
  }
}

/**
 * Resolve the dispatcher once, early (session start), so that `/gwdg-status`
 * can report the real state instead of "unknown" until the first upload.
 */
export async function prepareVoiceDispatcher(): Promise<void> {
  dispatcherPromise ??= createDispatcher();
  const dispatcher = await dispatcherPromise;
  if (dispatcherState === "pending") dispatcherState = dispatcher ? "ok" : "unavailable";
}

/**
 * Whether long jobs get their own dispatcher. Plain module state is correct now
 * that `index.ts` calls this extension's factory (one module graph per process);
 * it only described `/gwdg-status` when voice.ts was a separate entry.
 */
export function voiceDispatcherState(): DispatcherState {
  return dispatcherState;
}

/** Drop the pooled sockets on shutdown; `/reload` builds a new module anyway. */
export function closeVoiceDispatcher(): void {
  const pending = dispatcherPromise;
  dispatcherPromise = null;
  dispatcherState = "pending";
  void pending
    ?.then((dispatcher) => dispatcher?.close?.())
    .catch((err: unknown) => debug("voice: dispatcher close failed (%s)", errorMessage(err)));
}

async function voiceFetch(url: string, init: RequestInit): Promise<Response> {
  await prepareVoiceDispatcher();
  const dispatcher = dispatcherPromise ? await dispatcherPromise : null;
  if (!dispatcher) return fetch(url, init);
  try {
    return await fetch(url, { ...init, dispatcher } as RequestInit);
  } catch (err) {
    // A dispatcher this fetch does not understand shows up as a TypeError; fall
    // back to plain fetch rather than failing the transcription over it.
    if (!/dispatcher/i.test(errorMessage(err))) throw err;
    debug("voice: fetch rejected the dispatcher, falling back (%s)", errorMessage(err));
    dispatcherState = "unavailable";
    dispatcherPromise = null;
    return fetch(url, init);
  }
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type VoiceTask = "transcribe" | "translate";
export type VoiceFormat = "text" | "srt" | "vtt" | "json";

export interface VoiceRequest {
  path: string;
  model?: string;
  task?: VoiceTask;
  language?: string;
  diarize?: boolean;
  format?: VoiceFormat;
  /** Vocabulary hints — names and domain terms the model should spell correctly. */
  terms?: string;
  /** Write the full result here instead of a temp file. */
  out?: string;
}

export interface VoiceSummary {
  file: string;
  out?: string;
  model: string;
  task: VoiceTask;
  format: VoiceFormat;
  language?: string;
  diarize: boolean;
  chars: number;
  segments?: number;
  durationSec?: number;
  bytes: number;
  elapsedSec: number;
  attempts: number;
  truncated: boolean;
}

export interface VoiceResult {
  /** Model-facing text: the transcript, truncated head-first like the bash tool. */
  content: string;
  summary: VoiceSummary;
}

interface TranscribeOptions {
  cwd: string;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}

// ---------------------------------------------------------------------------
// Format helpers
// ---------------------------------------------------------------------------

/** `json` asks the endpoint for the structured form that carries segments. */
function responseFormat(format: VoiceFormat): string {
  return format === "json" ? "verbose_json" : format;
}

function fileExtension(format: VoiceFormat): string {
  return format === "text" ? "txt" : format;
}

function normalizeModel(model: string | undefined): VoiceModel {
  if (!model) return DEFAULT_MODEL;
  const match = VOICE_MODELS.find((candidate) => candidate === model.trim());
  if (!match) {
    throw new Error(
      `Unsupported model "${model}". GWDG Voice AI accepts ${VOICE_MODELS.join(" and ")} ` +
        `(unknown names are silently accepted by the API and would run the default model instead).`,
    );
  }
  return match;
}

function normalizeTask(task: string | undefined): VoiceTask {
  return task === "translate" ? "translate" : "transcribe";
}

function normalizeFormat(format: string | undefined): VoiceFormat {
  if (format === "srt" || format === "vtt" || format === "json") return format;
  return "text";
}

/** `~/x` as written in the config file; everything else is resolved by the caller. */
function expandHome(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

function normalizeLanguage(language: string | undefined): string | undefined {
  const trimmed = language?.trim().toLowerCase();
  if (!trimmed) return undefined;
  // The endpoint answers 500 Internal Server Error for a code it does not
  // support (verified with `xx`), so reject anything that is not a code shape.
  if (!/^[a-z]{2,3}$/.test(trimmed)) {
    throw new Error(`Unsupported language code "${language}". Use an ISO 639-1 code such as "de", "en", "fr".`);
  }
  return trimmed;
}

/** Strip the `@` some models put in front of paths, then resolve against cwd. */
function resolveInputPath(path: string, cwd: string): string {
  const cleaned = path.startsWith("@") ? path.slice(1) : path;
  return resolve(cwd, cleaned);
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function safeText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

/** `retry-after` first (measured truthful at 9 s), then the body's own hint. */
function retryDelaySeconds(response: Response, detail: string): number {
  const header = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
  const fromBody = /retry after (\d+)\s*second/i.exec(detail);
  const hint = Number.isFinite(header) ? header : fromBody ? Number.parseInt(fromBody[1], 10) : DEFAULT_429_WAIT_SEC;
  return Math.min(Math.max(hint + 1, 1), MAX_429_WAIT_SEC);
}

function abortableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolveDelay, rejectDelay) => {
    if (signal?.aborted) {
      rejectDelay(new Error("Cancelled"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      rejectDelay(new Error("Cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveDelay();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function describeHttpError(status: number, detail: string): string {
  const body = detail.trim();
  if (status === 401 || status === 403) {
    return `GWDG Voice AI rejected the API key (${status}). Set ${ENV_KEY} or GWDG_API_KEY.`;
  }
  if (status === 413) {
    return "GWDG Voice AI rejected the upload as too large (413). The limit is 2 GB per file.";
  }
  if (status === 429) {
    return `GWDG Voice AI is still rate limited after ${MAX_429_ROUNDS} retries${body ? `: ${body}` : "."}`;
  }
  if (status >= 500 && body.length === 0) {
    return (
      `GWDG Voice AI returned ${status} with an empty body. Measured causes: an unsupported ` +
      `language code, or a damaged/truncated upload — re-export the file and try again.`
    );
  }
  return `GWDG Voice AI returned HTTP ${status}${body ? `: ${body}` : ""}`;
}

// ---------------------------------------------------------------------------
// The transcription itself
// ---------------------------------------------------------------------------

async function buildForm(
  request: VoiceRequest,
  filePath: string,
  model: VoiceModel,
  format: VoiceFormat,
  task: VoiceTask,
): Promise<FormData> {
  const extension = extname(filePath).slice(1).toLowerCase();
  const mimeType = MIME_BY_EXTENSION[extension];
  // openAsBlob streams from disk: a 2 GB upload never sits in the heap.
  const blob = await openAsBlob(filePath, mimeType ? { type: mimeType } : undefined);
  const form = new FormData();
  form.append("file", blob, basename(filePath));
  form.append("model", model);
  form.append("response_format", responseFormat(format));
  form.append("diarize", request.diarize ? "true" : "false");
  if (request.language) form.append("language", request.language);
  if (request.terms?.trim()) form.append("prompt", request.terms.trim());
  debug("voice: %s %s (%s, %s)", task, filePath, model, responseFormat(format));
  return form;
}

function checkInputFile(filePath: string): number {
  let stats: { size: number; isFile(): boolean };
  try {
    stats = statSync(filePath);
  } catch {
    throw new Error(`File not found: ${filePath}`);
  }
  if (!stats.isFile()) throw new Error(`Not a regular file: ${filePath}`);
  if (stats.size === 0) throw new Error(`File is empty: ${filePath}`);
  if (stats.size > MAX_FILE_BYTES) {
    throw new Error(
      `File is ${formatSize(stats.size)}; GWDG Voice AI accepts at most 2 GB per upload. ` +
        `Convert it first, e.g. ffmpeg -i "${filePath}" -vn -acodec flac out.flac`,
    );
  }
  return stats.size;
}

async function postTranscription(
  request: VoiceRequest,
  filePath: string,
  model: VoiceModel,
  task: VoiceTask,
  format: VoiceFormat,
  options: TranscribeOptions,
): Promise<{ response: Response; detail: string; attempts: number }> {
  const apiKey = voiceApiKey();
  if (!apiKey) {
    throw new Error(`No API key: set ${ENV_KEY} or GWDG_API_KEY to a GWDG/SAIA key.`);
  }
  const endpoint = `${voiceBaseUrl()}/audio/${task === "translate" ? "translations" : "transcriptions"}`;
  let attempts = 0;
  for (let round = 0; round <= MAX_429_ROUNDS; round++) {
    if (options.signal?.aborted) throw new Error("Cancelled");
    attempts++;
    const response = await voiceFetch(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}` },
      body: await buildForm(request, filePath, model, format, task),
      signal: options.signal,
    });
    if (response.status !== 429) return { response, detail: "", attempts };
    const detail = await safeText(response);
    if (round === MAX_429_ROUNDS) {
      return { response, detail, attempts };
    }
    const waitSec = retryDelaySeconds(response, detail);
    options.onProgress?.(`GWDG Voice AI is rate limited — retrying in ${waitSec}s (attempt ${attempts + 1})`);
    await abortableDelay(waitSec * 1000, options.signal);
  }
  throw new Error("GWDG Voice AI rate limit retries exhausted");
}

function transcriptName(filePath: string, format: VoiceFormat): string {
  return `${basename(filePath, extname(filePath))}.transcript.${fileExtension(format)}`;
}

/**
 * Write the full result somewhere and describe where. Without `out` this is the
 * configured output directory, or else a temp file — the bash tool's convention
 * for output too long for the context.
 */
async function writeResult(
  request: VoiceRequest,
  raw: string,
  filePath: string,
  format: VoiceFormat,
  cwd: string,
  outDir: string,
): Promise<string> {
  const write = async (target: string): Promise<string> => {
    try {
      await writeFile(target, raw, "utf8");
    } catch (err) {
      throw new Error(`Could not write the transcript to ${target}: ${errorMessage(err)}`);
    }
    return target;
  };
  if (request.out) return write(resolve(cwd, request.out.startsWith("@") ? request.out.slice(1) : request.out));
  if (outDir) {
    const directory = resolve(cwd, expandHome(outDir));
    try {
      await mkdir(directory, { recursive: true });
    } catch (err) {
      throw new Error(`Could not create ${directory}: ${errorMessage(err)}`);
    }
    return write(join(directory, transcriptName(filePath, format)));
  }
  const directory = await mkdtemp(join(tmpdir(), "pi-gwdg-voice-"));
  return write(join(directory, transcriptName(filePath, format)));
}

/**
 * Transcribe, translate or subtitle one local file.
 *
 * Throws on every failure path (missing key, bad file, HTTP error, cancelled
 * upload); callers turn that into a tool error or a notification.
 */
export async function transcribe(request: VoiceRequest, options: TranscribeOptions): Promise<VoiceResult> {
  const started = Date.now();
  const filePath = resolveInputPath(request.path, options.cwd);
  const bytes = checkInputFile(filePath);
  // The shared config singleton: `refreshConfig` is TTL-guarded, so this is a
  // no-op inside 10 s and cheap when the provider never ran in this session.
  const config = refreshConfig(options.cwd);
  const model = normalizeModel(request.model ?? config.voiceDefaultModel);
  const task = normalizeTask(request.task);
  const format = normalizeFormat(request.format ?? config.voiceDefaultFormat);
  const language = normalizeLanguage(request.language);
  const outDir = config.voiceOutDir ?? "";

  options.onProgress?.(`Uploading ${basename(filePath)} (${formatSize(bytes)}) to GWDG Voice AI…`);
  const { response, detail, attempts } = await postTranscription(
    { ...request, language },
    filePath,
    model,
    task,
    format,
    options,
  );

  if (!response.ok) {
    throw new Error(describeHttpError(response.status, detail || (await safeText(response))));
  }

  // Read once, as text: the JSON form has to reach the file byte-identical, and
  // the other formats are text anyway.
  const raw = await response.text();
  let text = raw;
  let segments: number | undefined;
  let durationSec: number | undefined;
  if (format === "json") {
    try {
      const payload = JSON.parse(raw) as { text?: unknown; segments?: unknown; duration?: unknown };
      if (typeof payload.text === "string" && payload.text.length > 0) text = payload.text;
      if (Array.isArray(payload.segments)) segments = payload.segments.length;
      if (typeof payload.duration === "number") durationSec = payload.duration;
    } catch {
      throw new Error(`GWDG Voice AI returned a body that is not JSON: ${raw.slice(0, 200)}`);
    }
  }

  const truncation = truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
  const wantsFile = Boolean(request.out) || Boolean(outDir) || format !== "text" || truncation.truncated;
  const written = wantsFile ? await writeResult(request, raw, filePath, format, options.cwd, outDir) : undefined;

  let content = truncation.content;
  if (text.trim().length === 0) {
    // Silence is a normal answer; returning an empty result reads as a bug.
    content =
      "[GWDG Voice AI returned no text: the file may contain no speech, only music or noise, " +
      "or `language` names a language the recording is not in.]";
  } else if (truncation.truncated) {
    content +=
      `\n\n[Transcript truncated: ${truncation.outputLines} of ${truncation.totalLines} lines` +
      ` (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).` +
      ` Full output saved to: ${written}]`;
  } else if (format === "json" && written) {
    content += `\n\n[JSON with segments and timings saved to: ${written}]`;
  }

  const summary: VoiceSummary = {
    file: filePath,
    out: written,
    model,
    task,
    format,
    language,
    diarize: Boolean(request.diarize),
    chars: text.length,
    segments,
    durationSec,
    bytes,
    elapsedSec: Math.round((Date.now() - started) / 100) / 10,
    attempts,
    truncated: truncation.truncated,
  };
  debug(
    "voice: done in %ss (%d chars, %d attempts, %s)",
    summary.elapsedSec,
    summary.chars,
    summary.attempts,
    written ?? "no file",
  );
  return { content, summary };
}

// ---------------------------------------------------------------------------
// Tool + command
// ---------------------------------------------------------------------------

const TOOL_NAME = "gwdg_transcribe";

const transcribeParameters = Type.Object({
  path: Type.String({
    description:
      "Local audio or video file: mp3, wav, m4a, ogg, opus, flac, aac, or mp4/mkv/mov/webm. Max 2 GB. A leading @ is stripped.",
  }),
  model: Type.Optional(StringEnum(VOICE_MODELS)),
  task: Type.Optional(StringEnum(["transcribe", "translate"] as const)),
  language: Type.Optional(Type.String({ description: 'Spoken language as ISO 639-1 (e.g. "de", "en"). Omit rather than guess.' })),
  diarize: Type.Optional(Type.Boolean({ description: "Label speakers (SPEAKER_00, …). Costs GPU time; off for one speaker." })),
  format: Type.Optional(StringEnum(["text", "srt", "vtt", "json"] as const)),
  terms: Type.Optional(
    Type.String({ description: "Vocabulary hints: names, places and jargon the recogniser should spell correctly." }),
  ),
  out: Type.Optional(Type.String({ description: "Write the full result here instead of a temp file." })),
});

interface VoiceToolProgress {
  kind: "progress";
  message: string;
}

interface VoiceToolDone {
  kind: "done";
  summary: VoiceSummary;
}

type VoiceToolDetails = VoiceToolProgress | VoiceToolDone;

function parseCommandArgs(args: string): { path?: string; request: Omit<VoiceRequest, "path"> } {
  const request: Omit<VoiceRequest, "path"> = {};
  let path: string | undefined;
  for (const token of splitCommandArgs(args.trim())) {
    const [flag, inline] = token.startsWith("--") ? token.split("=", 2) : [token, undefined];
    const value = () => {
      if (!inline) throw new Error(`${flag} needs a value: ${flag}=<value>`);
      return inline;
    };
    switch (flag) {
      case "--srt":
        request.format = "srt";
        break;
      case "--vtt":
        request.format = "vtt";
        break;
      case "--json":
        request.format = "json";
        break;
      case "--diarize":
        request.diarize = true;
        break;
      case "--translate":
        request.task = "translate";
        break;
      case "--lang":
      case "--language":
        request.language = value();
        break;
      case "--model":
        request.model = value();
        break;
      case "--out":
        request.out = value();
        break;
      case "--terms":
        request.terms = value();
        break;
      default:
        if (token.startsWith("--")) throw new Error(`Unknown option ${token}`);
        if (!path) path = token;
        else throw new Error(`Only one file per run; got "${path}" and "${token}"`);
    }
  }
  return { path, request };
}

const COMMAND_HELP =
  "Usage: /gwdg-transcribe <file> [--srt|--vtt|--json|--diarize|--translate] " +
  "[--lang=de] [--model=whisper-large-v3] [--out=<path>] [--terms=\"Name, Term\"]";

/** Longest transcript the command prints inline; beyond it, point at `--out`. */
const COMMAND_TEXT_LIMIT = 4000;

/**
 * The transcript as a human asked to read it. `text` is the format whose whole
 * point is the words, so the command prints them; subtitle and JSON formats are
 * file artifacts and stay summary-only.
 */
function commandTranscript(content: string): string {
  const text = content.trim();
  if (text.length <= COMMAND_TEXT_LIMIT) return text;
  return (
    `${text.slice(0, COMMAND_TEXT_LIMIT)}\n` +
    `…[${text.length} chars, truncated; pass --out=<file> to keep the whole transcript]`
  );
}

export default async function (pi: ExtensionAPI): Promise<void> {
  const globals = globalThis as unknown as { __gwdgVoiceActive?: boolean };
  // Same guard as the provider: `pi -e <path>` loads this in addition to an
  // installed copy, and two registrations would double every tool call.
  if (globals.__gwdgVoiceActive) return;
  globals.__gwdgVoiceActive = true;

  pi.registerTool({
    name: TOOL_NAME,
    label: "GWDG Voice AI",
    // Opt-in like the image and embedding tools: the snippet and guidelines stay
    // out of sessions that never transcribe. `/gwdg-transcribe` is unaffected —
    // commands are not subject to tool activation.
    defaultActive: false,
    description:
      `Transcribe, translate to English, or subtitle a local audio/video file with GWDG Voice AI (Whisper). ` +
      `Uploads the file to https://saia.gwdg.de (free for Academic Cloud users, processed in Göttingen) and ` +
      `returns the text. Accepts ${VOICE_MODELS.join(", ")}. Response formats: text, srt, vtt, json ` +
      `(json = segments with timings and speakers). Output is truncated to ${DEFAULT_MAX_LINES} lines or ` +
      `${formatSize(DEFAULT_MAX_BYTES)} (whichever is hit first); the full result then goes to a temp file ` +
      `whose path is returned, and \`out\` writes it somewhere durable instead. Jobs are queued on a GPU ` +
      `cluster: expect tens of seconds, more at peak hours.`,
    promptSnippet: "Transcribe or translate a local audio/video file with GWDG Voice AI (Whisper)",
    promptGuidelines: [
      "Use gwdg_transcribe when the user points at a local audio or video recording and wants a transcript, an English translation, or subtitles — it uploads the file to GWDG Voice AI instead of requiring a local whisper install.",
      "gwdg_transcribe returns only the first 2000 lines / 50KB of a long transcript; when the whole text matters, read the temp file path it reports.",
    ],
    parameters: transcribeParameters,
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const progress = (message: string) =>
        onUpdate?.({
          content: [{ type: "text", text: message }],
          details: { kind: "progress", message } satisfies VoiceToolProgress,
        });
      const result = await transcribe(params as VoiceRequest, {
        cwd: ctx.cwd,
        signal,
        onProgress: progress,
      });
      return {
        content: [{ type: "text", text: result.content }],
        details: { kind: "done", summary: result.summary } satisfies VoiceToolDone,
      };
    },
  });

  pi.registerCommand("gwdg-transcribe", {
    description: "Transcribe or subtitle a local audio/video file with GWDG Voice AI",
    handler: async (args: string | undefined, ctx) => {
      let parsed: ReturnType<typeof parseCommandArgs>;
      try {
        parsed = parseCommandArgs(args ?? "");
      } catch (err) {
        ctx.ui.notify(`${errorMessage(err)}\n${COMMAND_HELP}`, "warning");
        return;
      }
      if (!parsed.path) {
        ctx.ui.notify(COMMAND_HELP, "warning");
        return;
      }
      try {
        const result = await transcribe({ ...parsed.request, path: parsed.path }, { cwd: ctx.cwd });
        const summary = result.summary;
        const lines = [
          `GWDG Voice AI — ${basename(summary.file)}`,
          `├─ ${summary.model} · ${summary.task} → ${summary.format}${summary.diarize ? " · speakers" : ""}` +
            `${summary.language ? ` · ${summary.language}` : ""}`,
          `├─ ${summary.chars} chars${summary.segments !== undefined ? `, ${summary.segments} segments` : ""}` +
            `${summary.durationSec !== undefined ? `, ${summary.durationSec}s audio` : ""}`,
          `├─ ${formatSize(summary.bytes)} uploaded in ${summary.elapsedSec}s (${summary.attempts} attempt${summary.attempts === 1 ? "" : "s"})`,
          `└─ ${summary.out ? `Written: ${summary.out}` : "Kept in the session (nothing written)"}`,
        ];
        const body = summary.format === "text" ? commandTranscript(result.content) : "";
        ctx.ui.notify(body ? `${lines.join("\n")}\n\n${body}` : lines.join("\n"), "info");
      } catch (err) {
        ctx.ui.notify(`Transcription failed: ${errorMessage(err)}`, "error");
      }
    },
  });

  pi.on("session_start", async () => {
    await prepareVoiceDispatcher();
  });

  pi.on("session_shutdown", () => {
    closeVoiceDispatcher();
    globals.__gwdgVoiceActive = false;
  });
}

/** One line for `/gwdg-status`; no network call, the audio quota costs a request. */
export function voiceStatusLine(): string {
  // Refreshed here so the line shows the file's values even if nothing else in
  // this session has triggered a config read yet (TTL-guarded).
  refreshConfig(process.cwd());
  const key = voiceApiKey() ? "✅ configured" : "❌ not set";
  const state = voiceDispatcherState();
  const longJobs =
    state === "ok"
      ? "long jobs: own dispatcher"
      : state === "unavailable"
        ? "long jobs: ⚠ plain fetch (idle timeout applies)"
        : "long jobs: untested";
  const outDir = getVoiceOutDir();
  return (
    `Voice AI: ${voiceBaseUrl()} · key ${key} (${ENV_KEY} or GWDG_API_KEY) · ` +
    `${getVoiceDefaultModel()} → ${getVoiceDefaultFormat()} · out ${outDir || "temp"} · ${longJobs}`
  );
}
