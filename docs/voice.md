# Voice AI

> Back to [AGENTS.md](../AGENTS.md) · user-facing summary in [README.md](../README.md).
> GWDG documentation: <https://docs.ai.gwdg.de/en/user/ai-services/voice-ai/> and
> the API section at <https://docs.ai.gwdg.de/en/technical/saia-platform/index.html#voice-to-text>.

`extensions/voice.ts` turns a local recording into text: one tool
(`gwdg_transcribe`), one command (`/gwdg-transcribe`), and one line in
`/gwdg-status`. Everything below was measured against the live service on
**2026-12-07** unless marked otherwise.

The tool is registered with `defaultActive: false`, like the other two GWDG
tools: enable it with `--tools gwdg_transcribe` or a `defaultTools` entry. The
command needs no activation.

## Endpoint

```
POST https://saia.gwdg.de/v1/audio/transcriptions   # transcribe, subtitle
POST https://saia.gwdg.de/v1/audio/translations     # translate to English
Authorization: Bearer <GWDG_API_KEY>
Content-Type: multipart/form-data
```

Form fields: `file`, `model`, `response_format`, `language`, `diarize`,
`prompt` (vocabulary hints). The response *is* the result — there is no job id
and no polling endpoint, so the upload request stays open for the whole GPU job.

`GWDG_VOICE_URL` overrides the base URL, `GWDG_VOICE_API_KEY` overrides the key
(falling back to `GWDG_API_KEY`). The same key works for chat and audio.

## Models

| Model | Translate | Speakers | SRT/VTT | Language | Hints |
|---|---|---|---|---|---|
| `whisper-large-v2` (default) | yes | yes | yes | optional | yes |
| `whisper-large-v3` | yes | yes | yes | optional | yes |

The SAIA docs list exactly these two for the API. Qwen3-ASR 1.7B and Cohere
Transcribe exist in the web UI only.

**Unknown model names are accepted with `200`.** Measured: `model=nope`
returned a Whisper transcript. A typo therefore does not fail — it silently runs
the server default — which is why the tool validates against those two names
instead of passing anything through.

## Formats and speaker labels

`text` → `text`, `srt` → `srt`, `vtt` → `vtt`, `json` → `verbose_json`
(segments, timings, `duration`, speakers). Speaker labels are rendered **by the
server**, inline in every text format — no local re-rendering:

```
text:  SPEAKER_00: Hallo.
srt:   1
       00:00:00,217 --> 00:00:00,980
       [SPEAKER_00] Hallo.
```

`diarize` costs GPU time and is worth switching off for a single speaker.

## Language

Optional for Whisper, and it is a *spoken*-language hint, not a translation
target. Two measured failure modes:

- `language=xx` (well-formed, unsupported) → **HTTP 500 Internal Server Error**
  with the plain text body `Internal Server Error`, not a 400. The tool
  shape-checks the code (`^[a-z]{2,3}$`) and explains a 500 with an empty body.
- `language=de` on an English clip → fluent German nonsense
  (`"Untertitel der Amara.org-Community"`), no error at all. Omit the field
  rather than guess.

## Defaults

Three settings decide what a call that names nothing gets, in
[configuration.md](./configuration.md):

| Setting | Env | Default |
|---|---|---|
| `voiceDefaultModel` | `PI_GWDG_VOICE_MODEL` | `whisper-large-v2` |
| `voiceDefaultFormat` | `PI_GWDG_VOICE_FORMAT` | `text` |
| `voiceOutDir` | `PI_GWDG_VOICE_OUT_DIR` | `""` (temp) |

The model and the format are in the `/gwdg-settings` dialog; `voiceOutDir` is
deliberately not (it is a free-form path, and the same reasoning keeps
`sharedStateDir` out — see the close handler in `index.ts`). A configured
`voiceOutDir` makes every call write `<name>.transcript.<ext>` there, overwriting
an earlier transcript of the same file.

Either config file is honoured: global (`${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/extensions/gwdg.json`)
then project (`.pi/gwdg.json`), the project winning key by key, with the env
vars above overriding both. `/gwdg-settings` writes to the scope you invoke it
with — `project` unless you pass `global`.

`voice.ts` has its own `config.ts` instance, so it calls `refreshConfig()`
itself; like every other setting, a change lands after the 10 s cache TTL.

## Output handling

The tool follows the bash tool's contract: inline content is truncated head-first
at **2000 lines / 50KB** (`truncateHead`, `DEFAULT_MAX_LINES`, `DEFAULT_MAX_BYTES`),
and the result text names the file that holds the rest.

- A transcript that fits stays inline and nothing is written.
- Truncated → the full result goes to `$(mktemp -d)/pi-gwdg-voice-XXXX/<name>.transcript.txt`,
  or into `voiceOutDir` when that is configured.
- `format: srt|vtt|json` always writes a file, because subtitle timings and
  segments are not what a model turn needs.
- `out` (tool) or `--out=` (command) writes somewhere durable instead.
- `/gwdg-transcribe` also prints the transcript itself when the format is `text`,
  so a voice memo is readable in the TUI. Beyond **4000** characters it prints
  the head and points at `--out`; `srt`/`vtt`/`json` stay summary-only, because
  those are file artifacts.

**Temp files are left behind** — `voiceOutDir` or `out` is the way to keep a
transcript deliberately. They live under `$TMPDIR` and are the OS's business.

## Limits and rate limiting

- 2 GB per upload; mp3, wav, m4a, ogg, opus, flac, aac and the containers
  mp4, mkv, mov, webm. Above the limit the tool fails with the FAQ's ffmpeg
  recipe (`ffmpeg -i in -vn -acodec flac out.flac`) instead of uploading.
- Own quota, separate from the chat API: **10 requests/10 s**, 900/hour,
  21600/day, header prefix `x-ratelimit-*`, scope `user`.
- A 429 carries `retry-after` (measured `9`), `x-should-retry: true`, the full
  window headers, and
  `{"detail":"Rate limit exceeded: user 10s request limit reached (10 of 10). Retry after 9 seconds."}`.
  The client waits `retry-after + 1 s` (1–60 s clamp), up to 3 rounds, then fails
  with the server's own words. 429s are answered in ~0.1 s at admission, so a
  retry round is cheap and consumes no hour/day quota.
- These counters are **not** published into the provider's rate-limit state:
  different host, different quota, and mixing them would corrupt the footer's
  10 s/sliding-window prediction (see [rate-limiting.md](./rate-limiting.md)).
- A `503` (`No instance available for service '<id>'`) means the platform has no
  free backend instance. It is passed through with the server's own words; retry
  later.

## Latency and the idle timeout

Measured: a **cold** model load takes 37–51 s even for a 1 s file, warm requests
take 0.6–1.5 s, and jobs queue at peak hours. That matters because pi installs
npm-undici's fetch globally with `headersTimeout` = `bodyTimeout` =
`httpIdleTimeoutMs` — an *idle* timer that starts once the upload is on the wire
and fires when the server stays silent. On this machine `httpIdleTimeoutMs` is
60000, and a plain `fetch` against a server that delays its headers died at
**60469 ms (`Headers Timeout Error`)**.

So the client passes its own dispatcher: `EnvHttpProxyAgent({ headersTimeout: 0,
bodyTimeout: 0 })` from **pi's** undici copy, built with
`createRequire(process.argv[1]).resolve("undici")`. Measured with the same
90 s-delay server: the request then returned at **90015 ms**. `import("undici")`
from an extension does **not** resolve (no `node_modules` above the checkout) —
`process.argv[1]` is pi's entry module and does. `undici 8` rejects
`requestTimeout` outright, so those two options are the whole story.

If the dispatcher cannot be resolved the tool still works, on plain fetch, with
the idle ceiling intact — `/gwdg-status` says which of the two is live:

```
├─ Voice AI: https://saia.gwdg.de/v1 · key ✅ configured (GWDG_VOICE_API_KEY or GWDG_API_KEY) · whisper-large-v2 · long jobs: own dispatcher
```

Raising `/settings` → `httpIdleTimeoutMs` (or `"disabled"`) is the manual
fallback; it also loosens every other HTTP call in the session, which is why it
is not the default advice.

Known gap: a job that outlives the request is unreachable. Whether the queued
job still completes on the cluster is **unverified**; the web UI's job list
keeps results for 30 days, so that is the place to look.

## Privacy

Processing happens on GWDG hardware in Göttingen. Uploaded files are deleted
after the job, live audio is never written to disk, usage records (user, time,
service, model) are kept for capacity planning, and nothing trains a model.
Details: <https://docs.ai.gwdg.de/en/user/ai-services/voice-ai/data-privacy/>.

## Out of scope

- **Live transcription** (`voice-live-ai.academiccloud.de`) is browser-only beta:
  microphone or tab capture, live links, minutes. No API.
- The web UI's job list, AI summaries and chat-about-the-transcript are not
  reachable from here; the extension only moves a file to text and back.
- Batch/queued API uploads are on GWDG's roadmap, not available yet.

## Testing

`test/voice.test.mjs` runs the compiled client against a scripted
`globalThis.fetch` (no network): form fields, the translations endpoint, JSON
mode, `out`, the truncation contract, 429 retry and exhaustion, the model and
language guards, the 2 GB guard, the error texts, the configured defaults in
both config scopes, and the plain-fetch fallback.
`npm test` builds first; the 429 cases add ~4 s of wall time by design.

`tools/gwdg-voice-smoke.sh` is the live counterpart — one curl upload straight
to the endpoint, printing status, time-to-first-byte, the quota headers and the
body. It answers "is the service, the key and the upload fine", independent of
the extension:

```bash
tools/gwdg-voice-smoke.sh                      # 1 s tone, whisper-large-v2, text
tools/gwdg-voice-smoke.sh --file talk.m4a      # a real recording
tools/gwdg-voice-smoke.sh --json --diarize      # speakers + segments
```
