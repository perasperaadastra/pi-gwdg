/**
 * GWDG media and vector services — image generation/editing as pi image models,
 * embeddings as a tool.
 *
 * Image models
 * ------------
 * Two, because the API has two unrelated backends (measured 2026-12-07):
 *
 * | id                | endpoint            | body                  | input       |
 * |-------------------|---------------------|-----------------------|-------------|
 * | `flux`            | /images/generations | JSON, b64_json        | text        |
 * | `image-edit-2511` | /images/edits       | multipart, raw PNG    | text+image  |
 *
 * `flux` answers in 2 s with `{created, data:[{b64_json, url, revised_prompt}]}`
 * and honours `size` exactly (512×512 in, 512×512 PNG out). The edit backend
 * needs the `inference-service: image-edit-2511` header, answers with a bare
 * `image/png` (not JSON) after 11–15 s, and **chooses the output size itself**
 * from the input's aspect ratio (640×480 JPEG in, 1184×896 PNG out), so
 * `aspectRatio`/`size` cannot be honoured there — the tool says so instead of
 * pretending.
 *
 * Size limits (measured): `width ≤ 1920`, `height ≤ 1080`, and the backend then
 * **floors both sides to a multiple of 16** — a 1920x1080 request comes back as
 * 1920x1072, 608x1080 as 608x1072, 1024x1024 unchanged. So the effective
 * maximum height is 1072 and `resolveImageSize` emits 16-multiples itself, so
 * that what it asks for is what arrives. A portrait request above 1080 in
 * height is rejected outright — `1080x1920` answers
 * `422 Height must be between 1 and 1080` — so 9:16 renders as e.g. 608x1072.
 * `resolveImageSize` applies those caps and reports every clamp it made.
 *
 * Both endpoints live on `chat-ai.academiccloud.de`, the same host and the same
 * quota as the chat API (the 200s carry the usual `x-ratelimit-*`), which means
 * the provider's global `fetch` wrapper already handles their 429s: no separate
 * retry logic here.
 *
 * pi's model registry is the single implementation: codemode scripts reach it
 * via `models.generateImages()`, and the `gwdg_image` tool below calls
 * `ctx.modelRegistry.generateImages()` — same handler, no second client.
 *
 * Embeddings
 * ----------
 * pi has no embedding model type, so this is tool-only: one batched
 * `POST /v1/embeddings` (4096 dimensions from `e5-mistral-7b-instruct`, L2
 * normalised, 0.17 s measured). 4096 floats are ~20 KB of JSON per text, so the
 * vectors always go to a file and the result carries only a cosine matrix (or
 * the strongest pairs for large inputs). An unknown model answers `404 Unknown
 * model/service` — the endpoint is loud here, unlike the audio one, so the id
 * is passed through unvalidated.
 */

import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
// Type-only: erased at runtime, so the extension-time `pi-ai` view (which only
// provides `StringEnum` and the TypeBox re-exports) never has to resolve them.
import type { AssistantImages, ImageApi, ImageModel, ImagesContext, ImagesOptions, ImagesOutputContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { debug } from "./debug.js";
import { getImageDefaultAspectRatio, getImageDefaultSize, refreshConfig } from "./config.js";
import { splitCommandArgs } from "./args.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const MEDIA_IMAGE_API = "media-images";
export const PROVIDER = "gwdg";
export const FLUX_MODEL_ID = "flux";
export const EDIT_MODEL_ID = "image-edit-2511";
export const EMBED_MODEL_ID = "e5-mistral-7b-instruct";

/** JSON request/response backend (text → image). */
const GENERATIONS_PATH = "/images/generations";
/** Multipart backend (image + prompt → image), selected by this header. */
const EDITS_PATH = "/images/edits";
const EDIT_SERVICE_HEADER = "inference-service";

const MAX_WIDTH = 1920;
/** The documented cap is 1080, but output is floored to a multiple of 16. */
const MAX_HEIGHT = 1072;
/** Every side is a multiple of 16: the backend floors anything else. */
const SIZE_MULTIPLE = 16;

/** Pixel budget per pi size label; the API caps the result at 1920×1080. */
const SIZE_LABELS: Record<string, number> = { "1K": 1024, "2K": 1920, "4K": 1920 };

const EMBED_MAX_TEXTS = 32;
/** Above this the inline matrix stops being readable; show the strongest pairs. */
const MATRIX_MAX_TEXTS = 20;
const TOP_PAIRS = 5;

/** A generated image that lands in a tool result is capped by the same budget as text. */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

type TextBlockOut = { type: "text"; text: string };
type ImageBlockOut = { type: "image"; data: string; mimeType: string };
type BlockOut = TextBlockOut | ImageBlockOut;

// ---------------------------------------------------------------------------
// Image models
// ---------------------------------------------------------------------------

/** The two GWDG image backends, ready for `pi.registerProvider`. */
export function imageModels(baseUrl: string): ProviderModelConfig[] {
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  return [
    {
      type: "image",
      api: MEDIA_IMAGE_API,
      id: FLUX_MODEL_ID,
      name: "Flux.1-schnell (text to image)",
      baseUrl,
      input: ["text"],
      output: ["image"],
      cost,
    },
    {
      type: "image",
      api: MEDIA_IMAGE_API,
      id: EDIT_MODEL_ID,
      name: "Qwen-Image-Edit 2511 (image to image)",
      baseUrl,
      input: ["text", "image"],
      output: ["image"],
      cost,
    },
  ];
}

// ---------------------------------------------------------------------------
// Size mapping
// ---------------------------------------------------------------------------

function roundToSide(value: number): number {
  return Math.max(SIZE_MULTIPLE, Math.round(value / SIZE_MULTIPLE) * SIZE_MULTIPLE);
}

/**
 * Translate pi's provider-neutral `aspectRatio` + `size` into the WxH string the
 * API wants, within `width ≤ 1920` and `height ≤ 1072`, in multiples of 16.
 *
 * Returns the size plus one note per clamp, so a caller is told when 4K became
 * 1920x1072 instead of silently getting less than it asked for.
 */
export function resolveImageSize(request: { aspectRatio?: string; size?: string }): { size: string; notes: string[] } {
  const notes: string[] = [];
  const match = request.aspectRatio ? /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(request.aspectRatio.trim()) : null;
  let ratio = match ? { w: Number(match[1]), h: Number(match[2]) } : null;
  if (request.aspectRatio && !ratio) {
    notes.push(`ignored aspectRatio "${request.aspectRatio}" (expected e.g. "16:9")`);
  }
  if (ratio && (ratio.w <= 0 || ratio.h <= 0)) {
    notes.push(`ignored aspectRatio "${request.aspectRatio}" (zero side)`);
    ratio = null;
  }

  const label = request.size ?? "1K";
  let longSide = SIZE_LABELS[label];
  if (longSide === undefined) {
    notes.push(`ignored size "${label}" (expected 1K, 2K or 4K)`);
    longSide = SIZE_LABELS["1K"];
  } else if (label === "4K") {
    notes.push("size 4K clamped: the API caps images at 1920x1080");
  }

  if (!ratio) {
    // No aspect ratio: the API's own default shape, scaled to the size label.
    const side = roundToSide(Math.min(longSide, MAX_WIDTH, MAX_HEIGHT));
    return { size: `${side}x${side}`, notes };
  }

  let width: number;
  let height: number;
  if (ratio.w >= ratio.h) {
    // Landscape or square: the long side follows the label, the height is capped.
    width = Math.min(longSide, MAX_WIDTH);
    height = roundToSide((width * ratio.h) / ratio.w);
    if (height > MAX_HEIGHT) {
      height = MAX_HEIGHT;
      width = Math.min(MAX_WIDTH, roundToSide((height * ratio.w) / ratio.h));
    }
  } else {
    // Portrait: the height is the constrained side (1080), never the width.
    height = Math.min(longSide, MAX_HEIGHT);
    width = Math.min(MAX_WIDTH, roundToSide((height * ratio.w) / ratio.h));
  }
  width = Math.max(SIZE_MULTIPLE, Math.min(MAX_WIDTH, roundToSide(width)));
  height = Math.max(SIZE_MULTIPLE, Math.min(MAX_HEIGHT, roundToSide(height)));
  if (notes.length === 0 && request.size === "2K" && width < MAX_WIDTH && height < MAX_HEIGHT) {
    notes.push("long side clamped by the API's 1920x1080 cap");
  }
  return { size: `${width}x${height}`, notes };
}

// ---------------------------------------------------------------------------
// Image generation
// ---------------------------------------------------------------------------

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Reasons every provider owes codemode instead of throwing. */
function failed(modelId: string, message: string): AssistantImages {
  return {
    api: MEDIA_IMAGE_API,
    provider: PROVIDER,
    model: modelId,
    output: [],
    stopReason: "error",
    errorMessage: message,
    timestamp: Date.now(),
  };
}

function ok(modelId: string, output: ImagesOutputContent[], note?: string): AssistantImages {
  return {
    api: MEDIA_IMAGE_API,
    provider: PROVIDER,
    model: modelId,
    output: note ? [{ type: "text", text: note }, ...output] : output,
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

/** Optional knobs the API documents, carried through `options.metadata`. */
function metadataNumber(metadata: Record<string, unknown> | undefined, key: string, min: number, max: number): number | undefined {
  const raw = metadata?.[key];
  const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(value) || value < min || value > max) return undefined;
  return Math.floor(value);
}

function apiKey(): string | undefined {
  const key = process.env.GWDG_API_KEY?.trim();
  return key && key.length > 0 ? key : undefined;
}

async function errorText(response: Response): Promise<string> {
  const body = await response.text().catch(() => "");
  if (!body) return `HTTP ${response.status}`;
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string }; detail?: unknown };
    if (parsed.detail !== undefined && typeof parsed.detail !== "string") {
      return `HTTP ${response.status}: ${JSON.stringify(parsed.detail).slice(0, 300)}`;
    }
    const message = parsed.error?.message ?? (typeof parsed.detail === "string" ? parsed.detail : undefined);
    return message ? `HTTP ${response.status}: ${message}` : `HTTP ${response.status}: ${body.slice(0, 300)}`;
  } catch {
    return `HTTP ${response.status}: ${body.slice(0, 300)}`;
  }
}

/** The configured fallbacks for a call that names neither ratio nor size. */
export function imageDefaults(): { aspectRatio: string; size: string } {
  return { aspectRatio: getImageDefaultAspectRatio(), size: getImageDefaultSize() };
}

/** Text → image through `POST /images/generations`. */
async function generateFromPrompt(
  modelId: string,
  prompt: string,
  baseUrl: string,
  key: string,
  options: ImagesOptions | undefined,
  defaults: { aspectRatio: string; size: string },
): Promise<AssistantImages> {
  const { size, notes } = resolveImageSize({
    // The caller's own options win; the configured defaults only fill the gaps.
    aspectRatio: options?.aspectRatio ?? defaults.aspectRatio,
    size: options?.size ?? defaults.size,
  });
  const metadata = options?.metadata as Record<string, unknown> | undefined;
  const payload: Record<string, unknown> = {
    prompt,
    model: modelId,
    size,
    n: 1,
    response_format: "b64_json",
  };
  if (metadata?.quality === "standard" || metadata?.quality === "hd") payload.quality = metadata.quality;
  const steps = metadataNumber(metadata, "num_inference_steps", 1, 30);
  if (steps !== undefined) payload.num_inference_steps = steps;
  const seed = metadataNumber(metadata, "seed", 0, 4294967295);
  if (seed !== undefined) payload.seed = seed;

  const response = await fetch(`${baseUrl}${GENERATIONS_PATH}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: options?.signal,
  });
  if (!response.ok) return failed(modelId, await errorText(response));

  const body = (await response.json()) as { data?: { b64_json?: unknown }[] };
  const output: ImageBlockOut[] = [];
  for (const item of body.data ?? []) {
    if (typeof item.b64_json === "string" && item.b64_json.length > 0) {
      output.push({ type: "image", data: item.b64_json, mimeType: "image/png" });
    }
  }
  if (output.length === 0) return failed(modelId, "GWDG returned no image data (expected data[].b64_json).");
  debug("media: %s generated %d image(s) at %s", modelId, output.length, size);
  return ok(modelId, output, notes.length > 0 ? `Note: ${notes.join("; ")}. Rendered ${size}.` : undefined);
}

/** Image + prompt → image through `POST /images/edits`. */
async function editImage(
  modelId: string,
  prompt: string,
  images: { data: string; mimeType: string }[],
  baseUrl: string,
  key: string,
  options: ImagesOptions | undefined,
): Promise<AssistantImages> {
  const metadata = options?.metadata as Record<string, unknown> | undefined;
  const form = new FormData();
  form.append("prompt", prompt);
  for (const [index, image] of images.entries()) {
    const extension = image.mimeType === "image/jpeg" ? "jpg" : "png";
    const bytes = Buffer.from(image.data, "base64");
    form.append("image", new Blob([bytes], { type: image.mimeType }), `input-${index}.${extension}`);
  }
  const steps = metadataNumber(metadata, "num_inference_steps", 1, 30);
  if (steps !== undefined) form.append("num_inference_steps", String(steps));
  const seed = metadataNumber(metadata, "seed", 0, 4294967295);
  if (seed !== undefined) form.append("seed", String(seed));
  const cfg = metadata?.true_cfg_scale;
  const cfgValue = typeof cfg === "number" ? cfg : typeof cfg === "string" ? Number(cfg) : NaN;
  if (Number.isFinite(cfgValue) && cfgValue >= 1 && cfgValue <= 10) form.append("true_cfg_scale", String(cfgValue));
  if (typeof metadata?.negative_prompt === "string") form.append("negative_prompt", metadata.negative_prompt.slice(0, 4000));

  const response = await fetch(`${baseUrl}${EDITS_PATH}`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, [EDIT_SERVICE_HEADER]: modelId },
    body: form,
    signal: options?.signal,
  });
  if (!response.ok) return failed(modelId, await errorText(response));

  const mimeType = response.headers.get("content-type")?.split(";")[0]?.trim() || "image/png";
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0) return failed(modelId, "GWDG returned an empty image.");
  debug("media: %s edited %d image(s) -> %d bytes", modelId, images.length, bytes.length);

  const notes: string[] = [];
  if (options?.aspectRatio || options?.size) {
    notes.push("the edit backend keeps the input's aspect ratio, so aspectRatio/size are ignored");
  }
  notes.push(`output is ${mimeType}, sized by the backend`);
  return ok(modelId, [{ type: "image", data: bytes.toString("base64"), mimeType }], `Note: ${notes.join("; ")}.`);
}

/**
 * The `media-images` implementation handed to `pi.registerProvider`.
 *
 * Errors come back as `stopReason: "error"` rather than throws: codemode reads
 * `stopReason`/`errorMessage`, and a throw there would surface as a script crash
 * instead of a reported provider failure.
 */
export function createGenerateImages(defaultBaseUrl: string, getDefaults: () => { aspectRatio: string; size: string } = imageDefaults) {
  return async function generateImages(
    model: ImageModel<ImageApi>,
    context: ImagesContext,
    options?: ImagesOptions,
  ): Promise<AssistantImages> {
    try {
      const prompt = context.input
        .filter((block): block is TextBlockOut => block.type === "text")
        .map((block) => block.text)
        .join("\n")
        .trim();
      const images = context.input
        .filter((block): block is ImageBlockOut => block.type === "image")
        .filter((block) => block.data.length > 0)
        .map((block) => ({ data: block.data, mimeType: block.mimeType }));

      if (!prompt) return failed(model.id, "GWDG image models need a text prompt.");
      const key = apiKey();
      if (!key) return failed(model.id, "GWDG_API_KEY is not set.");
      const baseUrl = (model.baseUrl || defaultBaseUrl).replace(/\/+$/, "");

      if (model.id === EDIT_MODEL_ID) {
        if (images.length === 0) {
          return failed(model.id, `${EDIT_MODEL_ID} edits an image: pass one via generateImages(input: [..., { type: "image", ... }]).`);
        }
        return await editImage(model.id, prompt, images, baseUrl, key, options);
      }
      if (images.length > 0) {
        return failed(model.id, `${FLUX_MODEL_ID} generates from a prompt only; use the ${EDIT_MODEL_ID} model to edit an image.`);
      }
      return await generateFromPrompt(model.id, prompt, baseUrl, key, options, getDefaults());
    } catch (err) {
      if ((err as { name?: string })?.name === "AbortError") return failed(model.id, "Cancelled");
      return failed(model.id, errorMessage(err));
    }
  };
}

// ---------------------------------------------------------------------------
// Embeddings
// ---------------------------------------------------------------------------

export interface EmbeddingResult {
  model: string;
  dimensions: number;
  texts: string[];
  vectors: number[][];
  out: string;
  promptTokens?: number;
}

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Full symmetric matrix, rounded — the shape the tool prints for small inputs. */
export function similarityMatrix(vectors: number[][]): number[][] {
  return vectors.map((row, i) => vectors.map((_, j) => (i === j ? 1 : Math.round(cosine(row, vectors[j]) * 1000) / 1000)));
}

/** Strongest non-trivial pairs, for inputs too large to print a matrix. */
export function topPairs(vectors: number[][], count: number): { a: number; b: number; score: number }[] {
  const pairs: { a: number; b: number; score: number }[] = [];
  for (let i = 0; i < vectors.length; i++) {
    for (let j = i + 1; j < vectors.length; j++) {
      pairs.push({ a: i, b: j, score: Math.round(cosine(vectors[i], vectors[j]) * 1000) / 1000 });
    }
  }
  return pairs.sort((left, right) => right.score - left.score).slice(0, count);
}

function expandHome(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

/**
 * Embed 1..N texts with one batched request and persist the vectors.
 *
 * The vectors file is the durable artifact; the caller formats whatever it wants
 * to show. Throws on transport/HTTP failures (the tool turns that into an error).
 */
export async function embedTexts(
  texts: string[],
  options: { cwd: string; baseUrl: string; model?: string; out?: string; signal?: AbortSignal },
): Promise<EmbeddingResult> {
  if (texts.length === 0) throw new Error("Nothing to embed: pass at least one text.");
  if (texts.length > EMBED_MAX_TEXTS) {
    throw new Error(`Too many texts (${texts.length}); embed at most ${EMBED_MAX_TEXTS} per call.`);
  }
  const key = apiKey();
  if (!key) throw new Error("GWDG_API_KEY is not set.");
  const model = options.model?.trim() || EMBED_MODEL_ID;

  const response = await fetch(`${options.baseUrl.replace(/\/+$/, "")}/embeddings`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ model, input: texts, encoding_format: "float" }),
    signal: options.signal,
  });
  if (!response.ok) throw new Error(`GWDG embeddings failed: ${await errorText(response)}`);

  const body = (await response.json()) as {
    data?: { embedding?: unknown }[];
    usage?: { prompt_tokens?: number };
  };
  const rows = body.data ?? [];
  if (rows.length !== texts.length) {
    throw new Error(`GWDG returned ${rows.length} embeddings for ${texts.length} texts.`);
  }
  const vectors = rows.map((row, position) => {
    if (!Array.isArray(row.embedding) || row.embedding.length === 0) {
      throw new Error(`Embedding ${position} is missing or empty.`);
    }
    return row.embedding as number[];
  });
  const dimensions = vectors[0].length;

  const target = options.out
    ? resolve(options.cwd, expandHome(options.out.startsWith("@") ? options.out.slice(1) : options.out))
    : join(await mkdtemp(join(tmpdir(), "pi-gwdg-embed-")), "embeddings.json");
  const payload = { model, dimensions, count: vectors.length, texts, vectors };
  try {
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify(payload), "utf8");
  } catch (err) {
    throw new Error(`Could not write the vectors to ${target}: ${errorMessage(err)}`);
  }
  debug("media: embedded %d texts (%d dims) -> %s", vectors.length, dimensions, target);
  return { model, dimensions, texts, vectors, out: target, promptTokens: body.usage?.prompt_tokens };
}

function preview(text: string): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > 60 ? `${single.slice(0, 57)}…` : single;
}

/** Header + matrix, shared by the tool and `/gwdg-embed`. */
function embedReport(result: EmbeddingResult): string {
  const header =
    `GWDG embeddings — ${result.model}, ${result.dimensions} dims, ${result.vectors.length} text(s)` +
    `${result.promptTokens !== undefined ? `, ${result.promptTokens} tokens` : ""}\n` +
    `Vectors: ${result.out}`;
  return `${header}\n\n${formatSimilarity(result.texts, result.vectors)}`;
}

/** The text the model reads: a matrix for small inputs, the strongest pairs otherwise. */
export function formatSimilarity(texts: string[], vectors: number[][]): string {
  if (vectors.length === 1) return "Single text: there is no pair to compare.";
  const lines: string[] = [];
  // Seven per cell (five characters of score plus two of gap): narrower and the
  // numbers touch, which a live run showed as "1.0000.6460.578".
  const cell = 7;
  if (vectors.length <= MATRIX_MAX_TEXTS) {
    const matrix = similarityMatrix(vectors);
    lines.push("Cosine similarity (1.000 = identical):");
    lines.push(`${"#".padStart(3)} ${matrix.map((_, j) => String(j).padStart(cell - 1)).join("")}`);
    for (let i = 0; i < matrix.length; i++) {
      lines.push(`${String(i).padStart(3)} ${matrix[i].map((value) => value.toFixed(3).padStart(cell - 1)).join("")}`);
    }
  } else {
    const total = (vectors.length * (vectors.length - 1)) / 2;
    lines.push(`Cosine similarity, strongest ${TOP_PAIRS} of ${total} pairs:`);
    for (const pair of topPairs(vectors, TOP_PAIRS)) {
      lines.push(`  ${pair.a} ↔ ${pair.b}  ${pair.score.toFixed(3)}`);
    }
  }
  lines.push("");
  for (let i = 0; i < texts.length; i++) lines.push(`${i} = ${preview(texts[i])}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/** Ratios the tool offers, and the /gwdg-settings list. */
export const ASPECT_RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"] as const;
/** Size labels the tool offers, and the /gwdg-settings list. */
export const IMAGE_SIZES = ["1K", "2K", "4K"] as const;

const imageParameters = Type.Object({
  prompt: Type.String({
    description: "What to draw, or what to change about `image`. 1–1500 characters to generate, up to 4000 to edit.",
  }),
  image: Type.Optional(Type.String({ description: "Local PNG/JPEG to edit. Omit to generate a new image from the prompt." })),
  aspectRatio: Type.Optional(StringEnum(ASPECT_RATIOS)),
  size: Type.Optional(StringEnum(IMAGE_SIZES)),
  seed: Type.Optional(Type.Number({ description: "Same prompt, seed and settings give the same image (0–4294967295)." })),
  out: Type.Optional(Type.String({ description: "Where to write the PNG. Default: a temp file." })),
});

interface ImageDetails {
  kind: "image";
  model: string;
  files: { path: string; width?: number; height?: number; bytes: number }[];
  notes: string;
}

const embedParameters = Type.Object({
  texts: Type.Array(Type.String(), {
    minItems: 1,
    maxItems: EMBED_MAX_TEXTS,
    description: `Texts to embed (1–${EMBED_MAX_TEXTS}) in one request.`,
  }),
  model: Type.Optional(Type.String({ description: `Embedding model (default ${EMBED_MODEL_ID}).` })),
  out: Type.Optional(Type.String({ description: "Where to write the vectors JSON. Default: a temp file." })),
});

interface EmbedDetails {
  kind: "embed";
  model: string;
  dimensions: number;
  count: number;
  out: string;
  promptTokens?: number;
}

const MIME_BY_EXTENSION: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg" };

function imageExtension(mimeType: string): string {
  return mimeType === "image/jpeg" ? "jpg" : "png";
}

/** Write generated images next to `out`, or into a fresh temp directory. */
async function writeImages(images: ImageBlockOut[], requestedOut: string | undefined, cwd: string, prompt: string): Promise<string[]> {
  const written: string[] = [];
  const directory = requestedOut
    ? dirname(resolve(cwd, requestedOut.startsWith("@") ? requestedOut.slice(1) : requestedOut))
    : await mkdtemp(join(tmpdir(), "pi-gwdg-image-"));
  await mkdir(directory, { recursive: true });
  const base = requestedOut
    ? basename(requestedOut).replace(/\.[^.]+$/, "")
    : prompt.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "image";
  for (const [index, image] of images.entries()) {
    const suffix = images.length === 1 ? "" : `-${index + 1}`;
    const path = join(directory, `${base}${suffix}.${imageExtension(image.mimeType)}`);
    await writeFile(path, Buffer.from(image.data, "base64"));
    written.push(path);
  }
  return written;
}

/** PNG dimensions from the IHDR chunk, so the tool reports what actually arrived. */
export function pngSize(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** Reject an image too large to hand back into the transcript. */
function checkImageSize(path: string): void {
  const size = statSync(path).size;
  if (size > MAX_IMAGE_BYTES) {
    throw new Error(`${basename(path)} is ${size} bytes; the limit for an attached image is ${MAX_IMAGE_BYTES}.`);
  }
}

interface ImageRunRequest {
  prompt: string;
  image?: string;
  aspectRatio?: string;
  size?: string;
  seed?: number;
  out?: string;
  signal?: AbortSignal;
}

interface ImageRun {
  modelId: string;
  images: ImageBlockOut[];
  files: { path: string; width?: number; height?: number; bytes: number }[];
  notes: string;
}

/**
 * The one path both entry points use: pick the backend, read the input image,
 * call the registry, write the PNGs, read the real dimensions back.
 *
 * Throws on every failure (codemode users go through the provider handler
 * instead, which returns error results).
 */
async function runImageGeneration(
  request: ImageRunRequest,
  ctx: { cwd: string; modelRegistry: { getModelOfType: (type: string, provider: string, id: string) => unknown; generateImages: (model: unknown, context: unknown, options: unknown) => Promise<AssistantImages> } },
): Promise<ImageRun> {
  const modelId = request.image ? EDIT_MODEL_ID : FLUX_MODEL_ID;
  const model = ctx.modelRegistry.getModelOfType("image", PROVIDER, modelId);
  if (!model) {
    throw new Error(`Image model "${modelId}" is not registered — reload pi so ${PROVIDER} registers its image models.`);
  }

  const input: (TextBlockOut | ImageBlockOut)[] = [{ type: "text", text: request.prompt }];
  if (request.image) {
    const path = resolve(ctx.cwd, request.image.startsWith("@") ? request.image.slice(1) : request.image);
    const extension = extname(path).slice(1).toLowerCase();
    const mimeType = MIME_BY_EXTENSION[extension];
    if (!mimeType) throw new Error(`Unsupported image type ".${extension}": pass a PNG or JPEG.`);
    let bytes: Buffer;
    try {
      checkImageSize(path);
      bytes = await readFile(path);
    } catch (err) {
      throw new Error(`Could not read ${path}: ${errorMessage(err)}`);
    }
    input.push({ type: "image", data: bytes.toString("base64"), mimeType });
  }

  const metadata: Record<string, unknown> = {};
  if (request.seed !== undefined) metadata.seed = request.seed;
  // Name the configured fallbacks explicitly rather than relying on the
  // provider's own default, so the tool and codemode resolve them the same.
  const config = refreshConfig(ctx.cwd);
  const result = await ctx.modelRegistry.generateImages(model, { input }, {
    aspectRatio: request.aspectRatio ?? config.imageDefaultAspectRatio,
    size: request.size ?? config.imageDefaultSize,
    metadata,
    signal: request.signal,
  });
  if (result.stopReason !== "stop") {
    throw new Error(result.errorMessage ?? `GWDG Image AI returned ${result.stopReason}.`);
  }

  const images = result.output.filter((block): block is ImageBlockOut => block.type === "image");
  const notes = result.output.filter((block): block is TextBlockOut => block.type === "text").map((block) => block.text);
  if (images.length === 0) throw new Error("GWDG Image AI returned no image.");

  const paths = await writeImages(images, request.out, ctx.cwd, request.prompt);
  const files = paths.map((path, index) => {
    const bytes = Buffer.from(images[index].data, "base64");
    const size = pngSize(bytes);
    checkImageSize(path);
    return { path, width: size?.width, height: size?.height, bytes: bytes.length };
  });
  return { modelId, images, files, notes: notes.join(" ") };
}

function describeFiles(run: ImageRun): string {
  return run.files.map((entry) => `${entry.path}${entry.width ? ` (${entry.width}x${entry.height})` : ""}`).join(", ");
}

const IMAGE_COMMAND_HELP =
  "Usage: /gwdg-image <prompt> [--ratio=16:9] [--size=1K|2K|4K] [--image=<local png/jpg>] " +
  "[--seed=42] [--out=<path>] — quote the prompt if it contains --words.";

function parseImageCommand(args: string): ImageRunRequest {
  const words: string[] = [];
  const request: Omit<ImageRunRequest, "prompt"> = {};
  for (const token of splitCommandArgs(args.trim())) {
    if (!token.startsWith("--")) {
      words.push(token);
      continue;
    }
    const [flag, inline] = token.split("=", 2);
    const value = (): string => {
      if (inline === undefined) throw new Error(`${flag} needs a value: ${flag}=<value>`);
      return inline;
    };
    switch (flag) {
      case "--ratio":
        request.aspectRatio = value();
        break;
      case "--size":
        request.size = value().toUpperCase();
        break;
      case "--image":
        request.image = value();
        break;
      case "--out":
        request.out = value();
        break;
      case "--seed": {
        const raw = value();
        const seed = Number(raw);
        if (!Number.isInteger(seed) || seed < 0 || seed > 4294967295) {
          throw new Error(`--seed expects a whole number 0–4294967295, got "${raw}"`);
        }
        request.seed = seed;
        break;
      }
      default:
        throw new Error(`Unknown option ${flag}`);
    }
  }
  if (words.length === 0) throw new Error("Missing prompt");
  return { ...request, prompt: words.join(" ") };
}

const EMBED_COMMAND_HELP =
  "Usage: /gwdg-embed <text> [<text> …] [--model=<id>] [--out=<path>] — one text per argument, " +
  'quote texts that contain spaces: /gwdg-embed "the food was delicious" "the waiter was rude"';

function parseEmbedCommand(args: string): { texts: string[]; model?: string; out?: string } {
  const texts: string[] = [];
  const request: { model?: string; out?: string } = {};
  for (const token of splitCommandArgs(args.trim())) {
    if (!token.startsWith("--")) {
      texts.push(token);
      continue;
    }
    const [flag, inline] = token.split("=", 2);
    const value = (): string => {
      if (inline === undefined) throw new Error(`${flag} needs a value: ${flag}=<value>`);
      return inline;
    };
    switch (flag) {
      case "--model":
        request.model = value();
        break;
      case "--out":
        request.out = value();
        break;
      default:
        throw new Error(`Unknown option ${flag}`);
    }
  }
  if (texts.length === 0) throw new Error("Missing text");
  return { ...request, texts };
}

export default async function (pi: ExtensionAPI): Promise<void> {
  const globals = globalThis as unknown as { __gwdgMediaActive?: boolean };
  if (globals.__gwdgMediaActive) return;
  globals.__gwdgMediaActive = true;

  pi.registerTool({
    name: "gwdg_image",
    label: "GWDG Image AI",
    description:
      "Generate an image from a prompt (Flux.1-schnell) or edit a local PNG/JPEG with a prompt " +
      "(Qwen-Image-Edit 2511) through GWDG Image AI. Writes the PNG to `out` or a temp file, returns the " +
      "path and shows you the image. Sizes: 1K/2K/4K with an aspect ratio, capped by the API at 1920x1080 " +
      "(portrait is limited to 1080 px height); the edit backend keeps the input's aspect ratio. Free for " +
      "Academic Cloud users.",
    promptSnippet: "Generate or edit an image with GWDG Image AI (Flux / Qwen-Image-Edit)",
    promptGuidelines: [
      "Use gwdg_image when the user asks you to draw, generate or render a picture, or to change an existing local image; it writes a PNG and shows it to you.",
      "gwdg_image edits only when `image` is given — never pass an image path to it expecting flux to use it as a reference.",
    ],
    // Opt-in like the other GWDG tools; `/gwdg-image` needs no activation.
    defaultActive: false,
    parameters: imageParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      // `Type.Optional(StringEnum(...))` degrades to `unknown` here: pi-schema's
      // `Schema` is not typebox's `TSchema`, so the static type is lost. Narrow
      // instead of casting — the values come from the model, so a non-string is
      // worth dropping rather than trusting.
      const request: ImageRunRequest = {
        prompt: params.prompt,
        image: params.image,
        aspectRatio: typeof params.aspectRatio === "string" ? params.aspectRatio : undefined,
        size: typeof params.size === "string" ? params.size : undefined,
        seed: params.seed,
        out: params.out,
        signal,
      };
      const run = await runImageGeneration(
        request,
        ctx as unknown as Parameters<typeof runImageGeneration>[1],
      );
      const details: ImageDetails = { kind: "image", model: run.modelId, files: run.files, notes: run.notes };
      const content: BlockOut[] = [
        {
          type: "text",
          text:
            `${params.image ? "Edited" : "Generated"} with ${run.modelId}. Saved to: ${describeFiles(run)}` +
            `${run.notes ? `\n${run.notes}` : ""}`,
        },
        ...run.images,
      ];
      return { content, details };
    },
  });

  pi.registerCommand("gwdg-image", {
    description: "Generate or edit an image with GWDG Image AI (runs without a model turn)",
    handler: async (args: string | undefined, ctx) => {
      let request: ImageRunRequest;
      try {
        request = parseImageCommand(args ?? "");
      } catch (err) {
        ctx.ui.notify(`${errorMessage(err)}\n${IMAGE_COMMAND_HELP}`, "warning");
        return;
      }
      try {
        const run = await runImageGeneration(request, ctx as unknown as Parameters<typeof runImageGeneration>[1]);
        const total = run.files.reduce((sum, entry) => sum + entry.bytes, 0);
        const lines = [
          `GWDG Image AI — ${run.modelId}`,
          `├─ ${describeFiles(run)}`,
          ...(run.notes ? [`├─ ${run.notes}`] : []),
          `└─ ${run.files.length} image(s), ${Math.round(total / 1024)} KB`,
        ];
        ctx.ui.notify(lines.join("\n"), "info");
      } catch (err) {
        ctx.ui.notify(`Image generation failed: ${errorMessage(err)}`, "error");
      }
    },
  });

  pi.registerTool({
    name: "gwdg_embed",
    label: "GWDG Embeddings",
    // Opt-in, like every GWDG tool: the snippet and guidelines stay out of
    // sessions that never embed. Enable with `--tools gwdg_embed`, a
    // `defaultTools` entry, or `pi.setActiveTools()`.
    defaultActive: false,
    description:
      `Embed 1–${EMBED_MAX_TEXTS} texts with GWDG embeddings (${EMBED_MODEL_ID}, 4096 dimensions) and ` +
      "compare them. The vectors are written to a JSON file (they are far too large for the context); the " +
      "result carries a cosine similarity matrix, or the strongest pairs when there are many texts. Use it " +
      "to find semantic duplicates, cluster texts, or to persist vectors for a later comparison.",
    promptSnippet: "Embed texts with GWDG embeddings and see how similar they are",
    promptGuidelines: [
      "Use gwdg_embed when the user asks which texts are similar, wants semantic duplicates or clusters, or asks for embeddings; it returns a cosine matrix and the path to the vectors.",
    ],
    parameters: embedParameters,
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const config = refreshConfig(ctx.cwd);
      const result = await embedTexts(params.texts, {
        cwd: ctx.cwd,
        baseUrl: config.baseUrl,
        model: params.model,
        out: params.out,
        signal,
      });
      const details: EmbedDetails = {
        kind: "embed",
        model: result.model,
        dimensions: result.dimensions,
        count: result.vectors.length,
        out: result.out,
        promptTokens: result.promptTokens,
      };
      return { content: [{ type: "text", text: embedReport(result) }], details };
    },
  });

  pi.registerCommand("gwdg-embed", {
    description: "Embed texts with GWDG embeddings and see how similar they are (one text per argument)",
    handler: async (args: string | undefined, ctx) => {
      let parsed: ReturnType<typeof parseEmbedCommand>;
      try {
        parsed = parseEmbedCommand(args ?? "");
      } catch (err) {
        ctx.ui.notify(`${errorMessage(err)}\n${EMBED_COMMAND_HELP}`, "warning");
        return;
      }
      try {
        const config = refreshConfig(ctx.cwd);
        const result = await embedTexts(parsed.texts, {
          cwd: ctx.cwd,
          baseUrl: config.baseUrl,
          model: parsed.model,
          out: parsed.out,
        });
        ctx.ui.notify(embedReport(result), "info");
      } catch (err) {
        ctx.ui.notify(`Embedding failed: ${errorMessage(err)}`, "error");
      }
    },
  });

  pi.on("session_shutdown", () => {
    globals.__gwdgMediaActive = false;
  });
}
