/**
 * Voice AI client tests — compiled output against a scripted `globalThis.fetch`.
 *
 * Same shape as interceptor.test.mjs: no network, no pi process. Each test
 * installs a responder, calls `transcribe()` from `dist/voice.js`, and inspects
 * both the returned content and the multipart body that was sent.
 *
 * The 429 cases use `retry-after: 0`, which the client raises to a 1 s floor —
 * two of them make this file take ~4 s.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transcribe, voiceDispatcherState, voiceStatusLine } from "../dist/voice.js";
import { refreshConfig } from "../dist/config.js";

process.env.GWDG_API_KEY = "test-key";
process.env.GWDG_VOICE_URL = "https://voice.test/v1";
delete process.env.GWDG_VOICE_API_KEY;
// The config module reads `${PI_CODING_AGENT_DIR}/extensions/gwdg.json`; point it
// at an empty temp dir so a real global config cannot change these results.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-gwdg-test-agent-"));
delete process.env.PI_GWDG_VOICE_MODEL;
delete process.env.PI_GWDG_VOICE_FORMAT;
delete process.env.PI_GWDG_VOICE_OUT_DIR;

// ---------------------------------------------------------------------------
// Scripted transport
// ---------------------------------------------------------------------------

let calls = [];
let respond = () => new Response("BEEP", { status: 200 });

globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), init });
  return respond(String(url), init);
};

function reset(responder) {
  calls = [];
  respond = responder;
}

/** A short, real file on disk — openAsBlob needs one. */
function sampleFile(name = "sample.wav", content = "RIFFnot-really-a-wav") {
  const dir = mkdtempSync(join(tmpdir(), "voice-test-"));
  const path = join(dir, name);
  writeFileSync(path, content);
  return { dir, path };
}

function bodyOf(call) {
  return call.init.body;
}

// ---------------------------------------------------------------------------
// Happy paths
// ---------------------------------------------------------------------------

test("transcribes a file and sends the documented form fields", async () => {
  const { dir, path } = sampleFile();
  reset(() => new Response("SPEAKER_00: Hallo.\n", { status: 200 }));

  const result = await transcribe({ path }, { cwd: dir });

  assert.equal(result.content, "SPEAKER_00: Hallo.\n");
  assert.equal(result.summary.model, "whisper-large-v2");
  assert.equal(result.summary.task, "transcribe");
  assert.equal(result.summary.out, undefined, "a short transcript stays in context");
  assert.equal(result.summary.attempts, 1);
  assert.equal(result.summary.diarize, false);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://voice.test/v1/audio/transcriptions");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.authorization, "Bearer test-key");
  const form = bodyOf(calls[0]);
  assert.ok(form instanceof FormData);
  assert.equal(form.get("model"), "whisper-large-v2");
  assert.equal(form.get("response_format"), "text");
  assert.equal(form.get("diarize"), "false");
  assert.equal(form.get("language"), null);
  assert.equal(form.get("file").name, "sample.wav");
});

test("translate uses the translations endpoint and forwards options", async () => {
  const { dir, path } = sampleFile("talk.m4a");
  reset(() => new Response("[SPEAKER_00] Hello.\n", { status: 200 }));

  await transcribe(
    { path, task: "translate", language: "DE", diarize: true, model: "whisper-large-v3", terms: "KISSKI, GWDG" },
    { cwd: dir },
  );

  assert.equal(calls[0].url, "https://voice.test/v1/audio/translations");
  const form = bodyOf(calls[0]);
  assert.equal(form.get("language"), "de", "language codes are lowercased");
  assert.equal(form.get("diarize"), "true");
  assert.equal(form.get("prompt"), "KISSKI, GWDG");
  assert.equal(form.get("model"), "whisper-large-v3");
});

test("json format asks for verbose_json and writes the raw JSON to a file", async () => {
  const { dir, path } = sampleFile();
  const payload = { text: "Hallo Welt", segments: [{ start: 0, end: 1 }, { start: 1, end: 2 }], duration: 12.5 };
  reset(() => new Response(JSON.stringify(payload), { status: 200 }));

  const result = await transcribe({ path, format: "json" }, { cwd: dir });

  assert.equal(bodyOf(calls[0]).get("response_format"), "verbose_json");
  assert.equal(result.summary.segments, 2);
  assert.equal(result.summary.durationSec, 12.5);
  assert.match(result.content, /^Hallo Welt/);
  assert.match(result.content, /JSON with segments and timings saved to: \S+\.json\]/);
  assert.deepEqual(JSON.parse(readFileSync(result.summary.out, "utf8")), payload);
});

test("an empty transcript is explained instead of returned blank", async () => {
  const { dir, path } = sampleFile();
  reset(() => new Response("\n", { status: 200 }));

  const result = await transcribe({ path }, { cwd: dir });

  assert.match(result.content, /returned no text: the file may contain no speech/);
  assert.equal(result.summary.chars, 1);
});

test("out writes a durable copy and is reported in the summary", async () => {
  const { dir, path } = sampleFile();
  const target = join(dir, "notes.srt");
  reset(() => new Response("1\n00:00:00,000 --> 00:00:01,000\nHallo\n", { status: 200 }));

  const result = await transcribe({ path, format: "srt", out: target }, { cwd: dir });

  assert.equal(result.summary.out, target);
  assert.match(readFileSync(target, "utf8"), /00:00:00,000 --> 00:00:01,000/);
});

// ---------------------------------------------------------------------------
// Truncation contract
// ---------------------------------------------------------------------------

test("long transcripts are truncated head-first and the full text goes to a temp file", async () => {
  const { dir, path } = sampleFile();
  const lines = Array.from({ length: 3000 }, (_, i) => `line ${String(i + 1).padStart(4, "0")}`);
  reset(() => new Response(lines.join("\n"), { status: 200 }));

  const result = await transcribe({ path }, { cwd: dir });

  assert.equal(result.summary.truncated, true);
  assert.match(result.content, /^line 0001/);
  assert.match(
    result.content,
    /\[Transcript truncated: 2000 of 3000 lines \(\d+(\.\d+)?KB of \d+(\.\d+)?KB\)\. Full output saved to: \S+\.transcript\.txt\]/,
  );
  const written = result.summary.out;
  assert.equal(readFileSync(written, "utf8").split("\n").length, 3000);
});

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

test("a 429 is retried once the window clears", async () => {
  const { dir, path } = sampleFile();
  let round = 0;
  reset(() => {
    round += 1;
    if (round === 1) {
      return new Response(
        JSON.stringify({ detail: "Rate limit exceeded: user 10s request limit reached (10 of 10). Retry after 0 seconds." }),
        { status: 429, headers: { "retry-after": "0" } },
      );
    }
    return new Response("BEEP", { status: 200 });
  });

  const result = await transcribe({ path }, { cwd: dir });

  assert.equal(calls.length, 2, "the upload is re-sent as a fresh multipart body");
  assert.equal(result.summary.attempts, 2);
  assert.equal(result.content, "BEEP");
});

test("a 429 that outlives the retry budget fails with the server's own words", async () => {
  const { dir, path } = sampleFile();
  reset(
    () =>
      new Response(JSON.stringify({ detail: "Rate limit exceeded: user 10s request limit reached (10 of 10). Retry after 0 seconds." }), {
        status: 429,
        headers: { "retry-after": "0" },
      }),
  );

  await assert.rejects(() => transcribe({ path }, { cwd: dir }), /still rate limited after 3 retries.*10 of 10/s);
  assert.equal(calls.length, 4, "initial attempt + 3 retry rounds");
});

// ---------------------------------------------------------------------------
// Input and server errors
// ---------------------------------------------------------------------------

test("rejects an unknown model instead of letting the API silently default", async () => {
  const { dir, path } = sampleFile();
  reset(() => new Response("BEEP", { status: 200 }));

  await assert.rejects(() => transcribe({ path, model: "whisper-large-v9" }, { cwd: dir }), /Unsupported model "whisper-large-v9"/);
  assert.equal(calls.length, 0);
});

test("rejects a language that is not a code shape", async () => {
  const { dir, path } = sampleFile();
  reset(() => new Response("BEEP", { status: 200 }));

  await assert.rejects(() => transcribe({ path, language: "german" }, { cwd: dir }), /Unsupported language code "german"/);
});

test("missing, empty and oversized files fail before any upload", async () => {
  const { dir, path } = sampleFile();
  reset(() => new Response("BEEP", { status: 200 }));

  await assert.rejects(() => transcribe({ path: join(dir, "nope.wav") }, { cwd: dir }), /File not found/);

  const empty = join(dir, "empty.wav");
  writeFileSync(empty, "");
  await assert.rejects(() => transcribe({ path: empty }, { cwd: dir }), /File is empty/);

  const huge = join(dir, "huge.wav");
  writeFileSync(huge, "x");
  truncateSync(huge, 2 * 1024 * 1024 * 1024 + 1);
  await assert.rejects(() => transcribe({ path: huge }, { cwd: dir }), /at most 2 GB per upload.*ffmpeg/);

  assert.equal(calls.length, 0);
});

test("a missing API key is reported before the upload", async () => {
  const { dir, path } = sampleFile();
  reset(() => new Response("BEEP", { status: 200 }));
  const saved = process.env.GWDG_API_KEY;
  delete process.env.GWDG_API_KEY;
  try {
    await assert.rejects(() => transcribe({ path }, { cwd: dir }), /No API key/);
  } finally {
    process.env.GWDG_API_KEY = saved;
  }
  assert.equal(calls.length, 0);
});

test("HTTP errors carry the useful part of the server's answer", async () => {
  const { dir, path } = sampleFile();
  reset(() => new Response("", { status: 500 }));
  await assert.rejects(() => transcribe({ path }, { cwd: dir }), /500 with an empty body.*language code.*damaged/s);

  reset(() => new Response(JSON.stringify({ detail: "bad key" }), { status: 401 }));
  await assert.rejects(() => transcribe({ path }, { cwd: dir }), /rejected the API key \(401\)/);
});

// ---------------------------------------------------------------------------
// Extension surface
// ---------------------------------------------------------------------------

/** Capture what the factory registers without a pi process. */
async function loadExtension() {
  const { default: voiceExtension } = await import("../dist/voice.js");
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  await voiceExtension({
    registerTool: (tool) => tools.set(tool.name, tool),
    registerCommand: (name, options) => commands.set(name, options),
    on: (event, handler) => handlers.set(event, handler),
  });
  return { tools, commands, handlers };
}

const extension = await loadExtension();

function commandContext(dir, notes) {
  return { cwd: dir, ui: { notify: (message, level) => notes.push({ message, level }) } };
}

const transcribeCommand = extension.commands.get("gwdg-transcribe");

if (transcribeCommand) {
  test("the command registers with the same defaults as the tool", () => {
    assert.ok(extension.tools.has("gwdg_transcribe"));
    assert.match(transcribeCommand.description, /Voice AI/);
    // Opt-in: the snippet and guidelines stay out of untranscribing sessions.
    assert.equal(extension.tools.get("gwdg_transcribe").defaultActive, false);
  });

  test("quoted --terms survive the argument splitter", async () => {
    const { dir, path } = sampleFile();
    reset(() => new Response("BEEP", { status: 200 }));
    const notes = [];

    await transcribeCommand.handler(`"${path}" --terms="KISSKI, GWDG" --diarize`, commandContext(dir, notes));

    assert.equal(bodyOf(calls[0]).get("prompt"), "KISSKI, GWDG");
    assert.equal(bodyOf(calls[0]).get("diarize"), "true");
    assert.equal(notes.length, 1);
    assert.equal(notes[0].level, "info");
    assert.match(notes[0].message, /GWDG Voice AI — sample\.wav/);
  });

  test("the command prints the transcript for text output", async () => {
    const { dir, path } = sampleFile();
    reset(() => new Response("BEEP", { status: 200 }));
    const notes = [];

    await transcribeCommand.handler(`"${path}"`, commandContext(dir, notes));

    // Summary first, then the words themselves — a character count alone is not
    // an answer to "/gwdg-transcribe memo.wav".
    assert.match(notes[0].message, /GWDG Voice AI — sample\.wav[\s\S]*\n\nBEEP$/);
  });

  test("subtitle and JSON formats stay a summary — the body belongs in the file", async () => {
    const { dir, path } = sampleFile();
    reset(() => new Response("BEEP", { status: 200 }));
    const notes = [];

    await transcribeCommand.handler(`"${path}" --srt --out=${join(dir, "out.srt")}`, commandContext(dir, notes));

    assert.match(notes[0].message, /Written:/);
    assert.doesNotMatch(notes[0].message, /BEEP/);
  });

  test("the command reports bad arguments instead of uploading", async () => {
    const { dir, path } = sampleFile();
    reset(() => new Response("BEEP", { status: 200 }));
    const notes = [];

    await transcribeCommand.handler(`"${path}" --nope`, commandContext(dir, notes));
    assert.equal(notes.at(-1).level, "warning");
    assert.match(notes.at(-1).message, /Unknown option --nope/);

    await transcribeCommand.handler(`"${path}" --lang`, commandContext(dir, notes));
    assert.match(notes.at(-1).message, /--lang needs a value/);

    await transcribeCommand.handler("", commandContext(dir, notes));
    assert.match(notes.at(-1).message, /^Usage: \/gwdg-transcribe/);

    assert.equal(calls.length, 0);
  });

  test("a failing run is reported as an error notification", async () => {
    const { dir } = sampleFile();
    reset(() => new Response("BEEP", { status: 200 }));
    const notes = [];

    await transcribeCommand.handler(`${join(dir, "gone.wav")}`, commandContext(dir, notes));

    assert.equal(notes.at(-1).level, "error");
    assert.match(notes.at(-1).message, /File not found/);
  });
}

// ---------------------------------------------------------------------------
// Configured defaults
// ---------------------------------------------------------------------------

test("configured defaults set the model, the format and a durable output directory", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "voice-defaults-"));
  const outDir = join(cwd, "transcripts");
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(
    join(cwd, ".pi", "gwdg.json"),
    JSON.stringify({ voiceDefaultModel: "whisper-large-v3", voiceDefaultFormat: "srt", voiceOutDir: outDir }),
  );
  // Force the read: the config module caches for 10 s.
  refreshConfig(cwd, true);

  const { path } = sampleFile();
  reset(() => new Response("1\n00:00:00,000 --> 00:00:01,000\nHallo\n", { status: 200 }));
  const result = await transcribe({ path }, { cwd });

  assert.equal(bodyOf(calls[0]).get("model"), "whisper-large-v3");
  assert.equal(bodyOf(calls[0]).get("response_format"), "srt");
  assert.equal(result.summary.model, "whisper-large-v3");
  assert.equal(result.summary.format, "srt");
  assert.equal(result.summary.out, join(outDir, "sample.transcript.srt"));
  assert.match(readFileSync(result.summary.out, "utf8"), /Hallo/);

  // Leave the shared module state on defaults for the tests after this one.
  refreshConfig(mkdtempSync(join(tmpdir(), "voice-reset-")), true);
});

test("a bad configured model fails loudly instead of silently defaulting", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "voice-badmodel-"));
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi", "gwdg.json"), JSON.stringify({ voiceDefaultModel: "whisper-large-v9" }));
  refreshConfig(cwd, true);

  const { path } = sampleFile();
  reset(() => new Response("BEEP", { status: 200 }));
  await assert.rejects(() => transcribe({ path }, { cwd }), /Unsupported model "whisper-large-v9"/);

  refreshConfig(mkdtempSync(join(tmpdir(), "voice-reset-")), true);
});

test("the global config is honoured and a project config wins over it", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-gwdg-test-agent-global-"));
  mkdirSync(join(agentDir, "extensions"));
  writeFileSync(
    join(agentDir, "extensions", "gwdg.json"),
    JSON.stringify({ voiceDefaultModel: "whisper-large-v3", voiceDefaultFormat: "vtt", voiceOutDir: join(agentDir, "global-out") }),
  );
  const cwd = mkdtempSync(join(tmpdir(), "voice-scope-"));
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi", "gwdg.json"), JSON.stringify({ voiceOutDir: join(cwd, "project-out") }));

  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    refreshConfig(cwd, true);
    const { path } = sampleFile();
    reset(() => new Response("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHallo\n", { status: 200 }));

    const result = await transcribe({ path }, { cwd });

    // Global supplies the model and the format; the project only overrides the
    // output directory — the merge is global then project, key by key.
    assert.equal(bodyOf(calls[0]).get("model"), "whisper-large-v3");
    assert.equal(bodyOf(calls[0]).get("response_format"), "vtt");
    assert.equal(result.summary.out, join(cwd, "project-out", "sample.transcript.vtt"));
  } finally {
    process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    refreshConfig(mkdtempSync(join(tmpdir(), "voice-reset-")), true);
  }
});

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

test("without a reachable undici the client stays on plain fetch", async () => {
  const { dir, path } = sampleFile();
  reset(() => new Response("BEEP", { status: 200 }));
  await transcribe({ path }, { cwd: dir });

  // node's own module graph has no undici here, so the fallback path is the
  // one under test — and the status line has to admit it.
  assert.equal(voiceDispatcherState(), "unavailable");
  const line = voiceStatusLine();
  assert.match(line, /^Voice AI: https:\/\/voice\.test\/v1/);
  assert.match(line, /key ✅ configured/);
  assert.match(line, /plain fetch/);
});
