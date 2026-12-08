/**
 * Media tests — image models, the size mapping, and embeddings.
 *
 * Compiled output against a scripted `globalThis.fetch`, like the other two
 * suites: no network, no pi process. The PNG bytes are arbitrary strings; only
 * their base64 round-trip matters here.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getImageDefaultAspectRatio, getImageDefaultSize, refreshConfig, setSetting } from "../dist/config.js";
import {
  createGenerateImages,
  imageDefaults,
  embedTexts,
  formatSimilarity,
  imageModels,
  resolveImageSize,
  similarityMatrix,
  topPairs,
} from "../dist/media.js";

process.env.GWDG_API_KEY = "test-key";
// The image defaults read `${PI_CODING_AGENT_DIR}/extensions/gwdg.json`; pin it
// to an empty temp dir so a real global config cannot change these results.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-gwdg-test-agent-"));
delete process.env.PI_GWDG_IMAGE_SIZE;
delete process.env.PI_GWDG_IMAGE_ASPECT_RATIO;

// ---------------------------------------------------------------------------
// Scripted transport
// ---------------------------------------------------------------------------

let calls = [];
let respond = () => new Response("{}", { status: 200 });

globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), init });
  return respond(String(url), init);
};

function reset(responder) {
  calls = [];
  respond = responder;
}

const b64 = (text) => Buffer.from(text).toString("base64");
const model = (id, input = ["text"]) => ({
  id,
  name: id,
  api: "media-images",
  provider: "gwdg",
  baseUrl: "https://media.test/v1",
  input,
  output: ["image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});
const generate = createGenerateImages("https://media.test/v1");

// ---------------------------------------------------------------------------
// Image models
// ---------------------------------------------------------------------------

test("the two image models declare what each backend can actually do", () => {
  const models = imageModels("https://chat-ai.test/v1");
  assert.equal(models.length, 2);
  assert.deepEqual(models.map((m) => m.id), ["flux", "image-edit-2511"]);
  for (const entry of models) {
    assert.equal(entry.type, "image");
    assert.equal(entry.api, "media-images");
    assert.deepEqual(entry.output, ["image"]);
    assert.equal(entry.baseUrl, "https://chat-ai.test/v1");
  }
  assert.deepEqual(models[0].input, ["text"]);
  assert.deepEqual(models[1].input, ["text", "image"]);
});

// ---------------------------------------------------------------------------
// Size mapping
// ---------------------------------------------------------------------------

test("size mapping honours the API caps and reports every clamp", () => {
  const cases = [
    [{}, "1024x1024"],
    [{ size: "2K" }, "1072x1072"],
    // 16:9 at the 1072 height cap: an aspect-true 1904, not a stretched 1920.
    [{ aspectRatio: "16:9", size: "2K" }, "1904x1072"],
    [{ aspectRatio: "9:16", size: "2K" }, "608x1072"],
    [{ aspectRatio: "1:1", size: "2K" }, "1072x1072"],
    [{ aspectRatio: "4:3", size: "1K" }, "1024x768"],
    [{ aspectRatio: "3:2" }, "1024x688"],
    [{ aspectRatio: "21:9", size: "2K" }, "1920x816"],
  ];
  for (const [request, expected] of cases) {
    assert.equal(resolveImageSize(request).size, expected, JSON.stringify(request));
  }
});

test("clamps are named, and bad input is ignored rather than guessed", () => {
  assert.match(resolveImageSize({ size: "4K" }).notes.join(" "), /4K clamped/);
  assert.match(resolveImageSize({ aspectRatio: "bogus" }).notes.join(" "), /ignored aspectRatio "bogus"/);
  assert.match(resolveImageSize({ size: "3K" }).notes.join(" "), /ignored size "3K"/);
  assert.equal(resolveImageSize({ aspectRatio: "16:9", size: "2K" }).notes.length, 0);
  // Every size string the API gets must be multiples of 8 within its caps.
  for (const ratio of ["1:1", "16:9", "9:16", "4:3", "3:4", "21:9"]) {
    for (const size of ["1K", "2K", "4K"]) {
      const [width, height] = resolveImageSize({ aspectRatio: ratio, size }).size.split("x").map(Number);
      assert.equal(width % 16, 0, `${ratio} ${size} width ${width}`);
      assert.equal(height % 16, 0, `${ratio} ${size} height ${height}`);
      // The backend floors non-16-multiples, so asking for more gains nothing.
      assert.ok(width <= 1920 && height <= 1072, `${ratio} ${size} -> ${width}x${height}`);
    }
  }
});

// ---------------------------------------------------------------------------
// Generation through the provider handler
// ---------------------------------------------------------------------------

test("flux posts the documented JSON and returns an image block", async () => {
  reset(() => new Response(JSON.stringify({ created: 1, data: [{ b64_json: b64("PNGDATA") }] }), { status: 200 }));

  const result = await generate(model("flux"), { input: [{ type: "text", text: "a red fox" }] }, { aspectRatio: "16:9", size: "2K" });

  assert.equal(result.stopReason, "stop");
  assert.equal(result.provider, "gwdg");
  assert.equal(result.api, "media-images");
  assert.equal(calls[0].url, "https://media.test/v1/images/generations");
  const payload = JSON.parse(calls[0].init.body);
  assert.equal(payload.prompt, "a red fox");
  assert.equal(payload.model, "flux");
  assert.equal(payload.size, "1904x1072");
  assert.equal(payload.n, 1);
  assert.equal(payload.response_format, "b64_json");
  const image = result.output.find((block) => block.type === "image");
  assert.equal(image.data, b64("PNGDATA"));
  assert.equal(image.mimeType, "image/png");
});

test("documented knobs travel through metadata, invalid ones are dropped", async () => {
  reset(() => new Response(JSON.stringify({ data: [{ b64_json: b64("X") }] }), { status: 200 }));

  await generate(model("flux"), { input: [{ type: "text", text: "p" }] }, {
    metadata: { seed: "42", num_inference_steps: 7, quality: "hd" },
  });
  let payload = JSON.parse(calls[0].init.body);
  assert.equal(payload.seed, 42);
  assert.equal(payload.num_inference_steps, 7);
  assert.equal(payload.quality, "hd");

  reset(() => new Response(JSON.stringify({ data: [{ b64_json: b64("X") }] }), { status: 200 }));
  await generate(model("flux"), { input: [{ type: "text", text: "p" }] }, {
    metadata: { seed: -1, num_inference_steps: 99, quality: "ultra" },
  });
  payload = JSON.parse(calls[0].init.body);
  assert.equal(payload.seed, undefined);
  assert.equal(payload.num_inference_steps, undefined);
  assert.equal(payload.quality, undefined);
});

test("flux refuses an input image instead of silently ignoring it", async () => {
  reset(() => new Response("{}", { status: 200 }));

  const result = await generate(model("flux"), {
    input: [{ type: "text", text: "p" }, { type: "image", data: b64("IN"), mimeType: "image/png" }],
  });

  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage, /image-edit-2511/);
  assert.equal(calls.length, 0);
});

test("the edit model needs an image, and sends multipart with the service header", async () => {
  reset(() => new Response("{}", { status: 200 }));
  const missing = await generate(model("image-edit-2511", ["text", "image"]), { input: [{ type: "text", text: "p" }] });
  assert.equal(missing.stopReason, "error");
  assert.match(missing.errorMessage, /edits an image/);
  assert.equal(calls.length, 0);

  reset(() => new Response(Buffer.from("PNGOUT"), { status: 200, headers: { "content-type": "image/png" } }));
  const result = await generate(model("image-edit-2511", ["text", "image"]), {
    input: [
      { type: "text", text: "make the sky purple" },
      { type: "image", data: b64("PNGIN"), mimeType: "image/png" },
    ],
  }, { metadata: { seed: 7, true_cfg_scale: 4.5, negative_prompt: "blurry" } });

  assert.equal(result.stopReason, "stop");
  assert.equal(calls[0].url, "https://media.test/v1/images/edits");
  assert.equal(calls[0].init.headers["inference-service"], "image-edit-2511");
  const form = calls[0].init.body;
  assert.ok(form instanceof FormData);
  assert.equal(form.get("prompt"), "make the sky purple");
  assert.equal(form.get("seed"), "7");
  assert.equal(form.get("true_cfg_scale"), "4.5");
  assert.equal(form.get("negative_prompt"), "blurry");
  assert.equal(form.get("image").name, "input-0.png");
  const image = result.output.find((block) => block.type === "image");
  assert.equal(Buffer.from(image.data, "base64").toString(), "PNGOUT");
  assert.equal(image.mimeType, "image/png");
});

test("an edit ignores aspectRatio/size and says so", async () => {
  reset(() => new Response(Buffer.from("PNG"), { status: 200, headers: { "content-type": "image/png" } }));
  const result = await generate(model("image-edit-2511", ["text", "image"]), {
    input: [{ type: "text", text: "p" }, { type: "image", data: b64("IN"), mimeType: "image/jpeg" }],
  }, { aspectRatio: "16:9" });

  assert.match(result.output.find((block) => block.type === "text").text, /aspect ratio/);
  assert.equal(calls[0].init.body.get("image").name, "input-0.jpg", "JPEG input keeps its extension");
});

test("provider failures come back as error results, never throws", async () => {
  reset(() => new Response(JSON.stringify({ error: { message: "Unknown model/service" } }), { status: 404 }));
  let result = await generate(model("flux"), { input: [{ type: "text", text: "p" }] });
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage, /404: Unknown model\/service/);

  reset(() => new Response(JSON.stringify({ detail: [{ msg: "Height must be between 1 and 1080" }] }), { status: 422 }));
  result = await generate(model("flux"), { input: [{ type: "text", text: "p" }] });
  assert.match(result.errorMessage, /Height must be between 1 and 1080/);

  reset(() => new Response("{}", { status: 200 }));
  result = await generate(model("flux"), { input: [] });
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage, /text prompt/);
});

test("a missing key is reported before any request", async () => {
  reset(() => new Response("{}", { status: 200 }));
  const saved = process.env.GWDG_API_KEY;
  delete process.env.GWDG_API_KEY;
  try {
    const result = await generate(model("flux"), { input: [{ type: "text", text: "p" }] });
    assert.equal(result.stopReason, "error");
    assert.match(result.errorMessage, /GWDG_API_KEY/);
  } finally {
    process.env.GWDG_API_KEY = saved;
  }
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------------------
// Embeddings
// ---------------------------------------------------------------------------

const vectors = [
  [1, 0, 0],
  [0.8, 0.6, 0],
  [0, 0, 1],
];

function embeddingResponse(list) {
  return new Response(
    JSON.stringify({
      object: "list",
      model: "e5-mistral-7b-instruct",
      data: list.map((embedding, index) => ({ object: "embedding", index, embedding })),
      usage: { prompt_tokens: 11, total_tokens: 11 },
    }),
    { status: 200 },
  );
}

test("embeddings are batched into one request and persisted with their texts", async () => {
  reset(() => embeddingResponse(vectors));
  const cwd = mkdtempSync(join(tmpdir(), "media-embed-"));
  const out = join(cwd, "vectors.json");

  const result = await embedTexts(["a", "b", "c"], { cwd, baseUrl: "https://media.test/v1", out });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://media.test/v1/embeddings");
  const payload = JSON.parse(calls[0].init.body);
  assert.deepEqual(payload.input, ["a", "b", "c"]);
  assert.equal(payload.model, "e5-mistral-7b-instruct");
  assert.equal(payload.encoding_format, "float");

  assert.equal(result.dimensions, 3);
  assert.equal(result.out, out);
  assert.equal(result.promptTokens, 11);
  const stored = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(stored.vectors, vectors);
  assert.deepEqual(stored.texts, ["a", "b", "c"]);
  assert.equal(stored.dimensions, 3);
});

test("without `out` the vectors land in a temp file", async () => {
  reset(() => embeddingResponse([[1, 2]]));
  const result = await embedTexts(["only"], { cwd: process.cwd(), baseUrl: "https://media.test/v1" });
  assert.match(result.out, /pi-gwdg-embed-.*\.json|embeddings\.json$/);
  assert.equal(JSON.parse(readFileSync(result.out, "utf8")).count, 1);
});

test("a short or failed answer is an error, not a silent partial result", async () => {
  reset(() => embeddingResponse([[1, 0]]));
  await assert.rejects(() => embedTexts(["a", "b"], { cwd: process.cwd(), baseUrl: "https://media.test/v1" }), /1 embeddings for 2 texts/);

  reset(() => new Response(JSON.stringify({ error: { message: "Unknown model/service" } }), { status: 404 }));
  await assert.rejects(
    () => embedTexts(["a"], { cwd: process.cwd(), baseUrl: "https://media.test/v1", model: "nope" }),
    /404: Unknown model\/service/,
  );

  reset(() => new Response("{}", { status: 200 }));
  await assert.rejects(
    () => embedTexts([], { cwd: process.cwd(), baseUrl: "https://media.test/v1" }),
    /at least one text/,
  );
  await assert.rejects(
    () => embedTexts(new Array(33).fill("x"), { cwd: process.cwd(), baseUrl: "https://media.test/v1" }),
    /at most 32 per call/,
  );
});

test("cosine similarity is normalised, symmetric and self-consistent", () => {
  const matrix = similarityMatrix(vectors);
  assert.equal(matrix[0][0], 1);
  assert.equal(matrix[1][1], 1);
  assert.equal(matrix[0][1], matrix[1][0]);
  assert.equal(matrix[0][1], 0.8, "normalised dot product");
  assert.equal(matrix[0][2], 0, "orthogonal vectors");
  assert.equal(matrix[1][2], 0);
});

test("top pairs are ranked, and a single text has nothing to compare", () => {
  const pairs = topPairs(vectors, 2);
  assert.deepEqual(pairs[0], { a: 0, b: 1, score: 0.8 });
  assert.equal(pairs.length, 2);
  assert.equal(formatSimilarity(["only one"], [[1, 0]]), "Single text: there is no pair to compare.");
});

test("matrix cells are separated, never run together", () => {
  // A live run printed "1.0000.6460.578" before the cell width was fixed: two
  // scores touching is the bug, whatever the exact column padding is.
  const printed = formatSimilarity(["a", "b", "c"], [[1, 0], [0.8, 0.6], [0, 1]]);
  assert.doesNotMatch(printed, /\.\d{3}\d/, "no two scores may touch");
  assert.match(printed, /0\.800/);
  assert.match(printed, /0\.600/);
});

test("the printed form is a matrix for small inputs and pairs for large ones", () => {
  const small = formatSimilarity(["first text", "second text"], [[1, 0], [0, 1]]);
  assert.match(small, /Cosine similarity \(1\.000 = identical\)/);
  assert.match(small, /0 = first text/);
  assert.match(small, /1 = second text/);

  const many = formatSimilarity(
    new Array(21).fill("t"),
    new Array(21).fill(0).map((_, i) => [i === 0 ? 1 : 0, i === 1 ? 1 : 0]),
  );
  assert.match(many, /strongest 5 of 210 pairs/);
  assert.doesNotMatch(many, /Cosine similarity \(1\.000/);
});

// ---------------------------------------------------------------------------
// Configured image defaults
// ---------------------------------------------------------------------------

test("configured image defaults fill the gaps, explicit options still win", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "media-defaults-"));
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(
    join(cwd, ".pi", "gwdg.json"),
    JSON.stringify({ imageDefaultSize: "2K", imageDefaultAspectRatio: "16:9" }),
  );
  refreshConfig(cwd, true);

  const withDefaults = createGenerateImages("https://media.test/v1", imageDefaults);
  const respondImage = () => new Response(JSON.stringify({ data: [{ b64_json: b64("X") }] }), { status: 200 });

  reset(respondImage);
  await withDefaults(model("flux"), { input: [{ type: "text", text: "p" }] });
  assert.equal(JSON.parse(calls[0].init.body).size, "1904x1072", "16:9 at 2K from the config");

  reset(respondImage);
  await withDefaults(model("flux"), { input: [{ type: "text", text: "p" }] }, { aspectRatio: "1:1", size: "1K" });
  assert.equal(JSON.parse(calls[0].init.body).size, "1024x1024", "the caller's options beat the config");

  refreshConfig(mkdtempSync(join(tmpdir(), "media-reset-")), true);
});

test("config validation rejects impossible image defaults", () => {
  const before = { size: getImageDefaultSize(), ratio: getImageDefaultAspectRatio() };
  setSetting("imageDefaultSize", "9K");
  setSetting("imageDefaultAspectRatio", "bogus");
  assert.equal(getImageDefaultSize(), before.size);
  assert.equal(getImageDefaultAspectRatio(), before.ratio);

  setSetting("imageDefaultSize", "4K");
  setSetting("imageDefaultAspectRatio", "16:9");
  assert.equal(getImageDefaultSize(), "4K");
  assert.equal(getImageDefaultAspectRatio(), "16:9");

  setSetting("imageDefaultSize", "1K");
  setSetting("imageDefaultAspectRatio", "1:1");
});

// ---------------------------------------------------------------------------
// Extension surface
// ---------------------------------------------------------------------------

/** A PNG header with the given IHDR dimensions — enough for `pngSize`. */
function fakePng(width, height) {
  const buffer = Buffer.alloc(33);
  buffer[0] = 0x89;
  buffer[1] = 0x50;
  buffer.write("NG", 2);
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

/** Fake registry: records the call and answers with one PNG. */
function fakeModelRegistry(onGenerate) {
  const calls = [];
  return {
    calls,
    registry: {
      getModelOfType: (type, provider, id) => ({ id, type, provider }),
      generateImages: async (model, context, options) => {
        calls.push({ model, context, options });
        if (onGenerate) return onGenerate({ model, context, options });
        return { stopReason: "stop", output: [{ type: "image", data: fakePng(640, 480).toString("base64"), mimeType: "image/png" }] };
      },
    },
  };
}

async function loadExtension() {
  const { default: mediaExtension } = await import("../dist/media.js");
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  const fakePi = {
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand: (name, options) => commands.set(name, options),
    on: (event, handler) => handlers.set(event, handler),
  };
  await mediaExtension(fakePi);
  // A second load in the same process is the `pi -e <path>` case: no-op.
  await mediaExtension(fakePi);
  return { tools, commands, handlers };
}

const media = await loadExtension();
const imageCommand = media.commands.get("gwdg-image");

test("the extension registers both tools and the image command, idempotently", async () => {
  const { tools } = media;
  assert.deepEqual([...tools.keys()].sort(), ["gwdg_embed", "gwdg_image"]);
  assert.ok(imageCommand, "/gwdg-image is registered");
  assert.deepEqual([...media.commands.keys()].sort(), ["gwdg-embed", "gwdg-image"]);
  // Every GWDG tool is opt-in: none of them should cost prompt space by default.
  assert.equal(tools.get("gwdg_embed").defaultActive, false);
  assert.equal(tools.get("gwdg_image").defaultActive, false);
  assert.ok(media.handlers.has("session_shutdown"));
  const image = tools.get("gwdg_image");
  assert.match(image.description, /Flux/);
  assert.match(tools.get("gwdg_embed").description, /4096 dimensions/);
});

// ---------------------------------------------------------------------------
// /gwdg-image
// ---------------------------------------------------------------------------

function commandContext({ cwd, registry, notes }) {
  return { cwd, modelRegistry: registry, ui: { notify: (message, level) => notes.push({ message, level }) } };
}

test("the image command generates without a model turn", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "media-cmd-"));
  const { registry, calls } = fakeModelRegistry();
  const notes = [];

  await imageCommand.handler('a red fox --ratio=16:9 --size=2K --seed=7', commandContext({ cwd, registry, notes }));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.aspectRatio, "16:9");
  assert.equal(calls[0].options.size, "2K");
  assert.equal(calls[0].options.metadata.seed, 7);
  assert.equal(calls[0].model.id, "flux", "no --image means the generating backend");
  assert.equal(notes.length, 1);
  assert.equal(notes[0].level, "info");
  assert.match(notes[0].message, /GWDG Image AI — flux/);
  assert.match(notes[0].message, /640x480/, "the real PNG dimensions come back");
});

test("a quoted prompt stays whole and --image switches to the edit backend", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "media-cmd2-"));
  const source = join(cwd, "in.png");
  writeFileSync(source, fakePng(64, 64));
  const { registry, calls } = fakeModelRegistry();
  const notes = [];

  await imageCommand.handler(`"make the sky --purple" --image=${source}`, commandContext({ cwd, registry, notes }));

  assert.equal(calls[0].model.id, "image-edit-2511");
  assert.deepEqual(calls[0].context.input[0], { type: "text", text: "make the sky --purple" });
  assert.equal(calls[0].context.input[1].type, "image");
  assert.equal(notes[0].level, "info");
});

test("the image command reports bad arguments instead of generating", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "media-cmd3-"));
  const { registry, calls } = fakeModelRegistry();
  const notes = [];

  await imageCommand.handler("--ratio=16:9", commandContext({ cwd, registry, notes }));
  assert.equal(notes.at(-1).level, "warning");
  assert.match(notes.at(-1).message, /Missing prompt/);

  await imageCommand.handler("a fox --nope", commandContext({ cwd, registry, notes }));
  assert.match(notes.at(-1).message, /Unknown option --nope/);

  await imageCommand.handler("a fox --seed=abc", commandContext({ cwd, registry, notes }));
  assert.match(notes.at(-1).message, /--seed expects a whole number/);

  await imageCommand.handler("a fox --ratio", commandContext({ cwd, registry, notes }));
  assert.match(notes.at(-1).message, /--ratio needs a value/);

  assert.equal(calls.length, 0);
});

test("a provider failure in the command is an error notification", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "media-cmd4-"));
  const { registry } = fakeModelRegistry(() => ({ stopReason: "error", errorMessage: "HTTP 500: boom", output: [] }));
  const notes = [];

  await imageCommand.handler("a fox", commandContext({ cwd, registry, notes }));

  assert.equal(notes.at(-1).level, "error");
  assert.match(notes.at(-1).message, /HTTP 500: boom/);
});

// ---------------------------------------------------------------------------
// /gwdg-embed
// ---------------------------------------------------------------------------

const embedCommand = media.commands.get("gwdg-embed");

test("the embed command registers next to the image one", () => {
  assert.ok(embedCommand, "/gwdg-embed is registered");
  assert.deepEqual([...media.commands.keys()].sort(), ["gwdg-embed", "gwdg-image"]);
});

test("each argument is one text, quoted ones keep their spaces", async () => {
  reset(() => embeddingResponse([[1, 0], [0, 1]]));
  const cwd = mkdtempSync(join(tmpdir(), "media-embcmd-"));
  const out = join(cwd, "v.json");
  const notes = [];

  await embedCommand.handler('"the food was delicious" "the waiter was rude" --out=' + out, {
    cwd,
    ui: { notify: (message, level) => notes.push({ message, level }) },
  });

  assert.deepEqual(JSON.parse(calls[0].init.body).input, ["the food was delicious", "the waiter was rude"]);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].level, "info");
  assert.match(notes[0].message, /GWDG embeddings — e5-mistral-7b-instruct, 2 dims, 2 text\(s\)/);
  assert.match(notes[0].message, /Cosine similarity \(1\.000 = identical\)/);
  assert.equal(JSON.parse(readFileSync(out, "utf8")).count, 2);
});

test("the embed command reports bad arguments instead of embedding", async () => {
  reset(() => embeddingResponse([[1, 0]]));
  const cwd = mkdtempSync(join(tmpdir(), "media-embcmd2-"));
  const notes = [];
  const ctx = { cwd, ui: { notify: (message, level) => notes.push({ message, level }) } };

  await embedCommand.handler("--out=x.json", ctx);
  assert.equal(notes.at(-1).level, "warning");
  assert.match(notes.at(-1).message, /Missing text/);

  await embedCommand.handler("a --nope", ctx);
  assert.match(notes.at(-1).message, /Unknown option --nope/);

  await embedCommand.handler("a --model", ctx);
  assert.match(notes.at(-1).message, /--model needs a value/);

  assert.equal(calls.length, 0);
});

test("a provider failure in the embed command is an error notification", async () => {
  reset(() => new Response(JSON.stringify({ error: { message: "Unknown model/service" } }), { status: 404 }));
  const cwd = mkdtempSync(join(tmpdir(), "media-embcmd3-"));
  const notes = [];

  await embedCommand.handler("a --model=nope", { cwd, ui: { notify: (message, level) => notes.push({ message, level }) } });

  assert.equal(notes.at(-1).level, "error");
  assert.match(notes.at(-1).message, /404: Unknown model\/service/);
});
