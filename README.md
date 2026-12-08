# pi-gwdg

> **Not officially affiliated with GWDG.** This is a community project.

GWDG provider for pi — access GWDG AI services models (LLMs, embeddings, vision)
through pi's model selector, plus GWDG Voice AI transcription, Image AI and
embeddings as tools.

## Quick Start

```bash
export GWDG_API_KEY=your-key-here
pi install git:github.com/perasperaadastra/pi-gwdg

# Select a model
/model gwdg/<model-id>
```

### Developing on the working tree

```bash
pi -ne -e ./pi-gwdg
```

`-ne` (`--no-extensions`) matters: a plain `pi -e <path>` **adds** the working
tree next to an installed copy of this package, so both instances register every
handler and each response is counted twice (which corrupts the 10 s/hour
countdown) and each event is emitted twice. The extension also refuses to
initialise a second time per process, so a duplicate load shows up as one silent
no-op rather than doubled bookkeeping — but `-ne -e` is the supported way.

## Commands

| Command | Description |
|---------|-------------|
| `/gwdg-status` | Show connection status, rate limits, model count, and the Voice AI line (endpoint, key, whether long jobs get their own dispatcher) |
| `/gwdg-info <model>` | Show details for a specific model |
| `/gwdg-models` | List all available models grouped by capability (text / vision / embeddings), each with its current `demand` (live load indicator from the API, higher = busier) |
| `/gwdg-refresh` | Force-refresh model list from API, update cache, re-register provider |
| `/gwdg-simulate-ratelimit [seconds]` | Simulate a 429 with the given reset (default 30s) to exercise the countdown banner / cancel report and the wait-vs-cancel decision without exhausting real quota. Press `escape` to end the simulated wait early, as the banner offers |
| `/gwdg-settings [scope]` | Interactive TUI settings editor for hide footer, debug, footer timeout, cache TTL, max rate-limit wait, emit rate limit events, **Voice AI model and format**, and **model overrides submenu** (add/edit/delete per-model overrides with field-level editor for maxTokens, contextWindow, reasoning, input, thinkingLevelMap). `scope` can be `project` (default, saves to `.pi/gwdg.json`) or `global` (saves to `${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/extensions/gwdg.json`). Autocomplete for `project`/`global` is installed via `session_start`. |
| `/gwdg-image <prompt> [flags]` | Generate or edit an image without a model turn: `--ratio=16:9`, `--size=1K|2K|4K`, `--image=<local png/jpg>` (edits that file), `--seed=42`, `--out=<path>`. Quote the prompt when it contains `--words`. Same registry path as the `gwdg_image` tool |
| `/gwdg-embed <text> [<text> …]` | Embed texts and print a cosine matrix: one text per argument, quote texts containing spaces (`/gwdg-embed "the food was delicious" "the waiter was rude"`). `--model=<id>`, `--out=<path>` for the vectors |
| `/gwdg-transcribe <file> [flags]` | Transcribe, translate to English, or subtitle one local audio/video file with GWDG Voice AI: `--srt`, `--vtt`, `--json`, `--diarize`, `--translate`, `--lang=de`, `--model=whisper-large-v3`, `--out=<path>`, `--terms="Name, Term"`. With the default `text` format the transcript is printed in the TUI; `srt`/`vtt`/`json` write a file. The same work is available to the model as the `gwdg_transcribe` tool |
## Configuration

`GWDG_API_KEY` is required; everything else has a default. Settings come from
env vars, `.pi/gwdg.json` (project), and `${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/extensions/gwdg.json`
(global), in that order of precedence, and can also be edited live via
`/gwdg-settings`.

Full env var list, config file schema, per-model overrides, and the
`thinkingLevelMap` reference are in **[docs/configuration.md](./docs/configuration.md)**.

## Cache

Models are cached to `${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/cache/pi-gwdg/models-cache.json`.
Default TTL is 30 days. Run `/gwdg-refresh` to bypass the cache.

## Endpoint

`https://chat-ai.academiccloud.de/v1` — OpenAI-compatible API.
See [GWDG SAIA documentation](https://docs.hpc.gwdg.de/services/ai-services/saia/) for details.

## Voice AI (transcription)

`gwdg_transcribe` (and `/gwdg-transcribe`) uploads one local audio or video
file — mp3, wav, m4a, ogg, opus, flac, aac, mp4, mkv, mov, webm, up to 2 GB — to
<https://saia.gwdg.de/v1> and returns the transcript, an English translation, or
subtitles. Free for Academic Cloud users, processed in Göttingen.

- Models `whisper-large-v2` (default) and `whisper-large-v3`; speaker labels,
  SRT/VTT, vocabulary hints (`terms`) and JSON with segments and timings.
- Long results follow the bash tool's contract: 2000 lines / 50KB inline, the
  rest in a temp file whose path is reported. `out` writes somewhere durable.
- Its own quota (10/10 s, 900/h, 21600/d) and its own 429 handling; the provider
  footer's rate-limit state is untouched.
- Jobs are queued on a GPU cluster — a cold start measured 37–51 s — so the
  client uses its own undici dispatcher to escape pi's `httpIdleTimeoutMs`
  (60 s here). If that dispatcher is unavailable, `/gwdg-status` says so.

Env: `GWDG_VOICE_URL` (base URL), `GWDG_VOICE_API_KEY` (falls back to
`GWDG_API_KEY`). Defaults for the model, the format and a durable output
directory live in `gwdg.json` (`voiceDefaultModel`, `voiceDefaultFormat`,
`voiceOutDir`); model and format are also in `/gwdg-settings`. Endpoint
details, measured behaviour, limits, privacy and the timeout escape hatch:
**[docs/voice.md](./docs/voice.md)**.

## Image AI and embeddings

Two more tools, backed by `extensions/media.ts`. None of the three GWDG tools
is active by default — see [Tool activation](#tool-activation):

- **`gwdg_image`** — draw a picture from a prompt (`flux`) or edit a local
  PNG/JPEG with a prompt (`image-edit-2511`). Writes a PNG, returns the path and
  shows the image. `aspectRatio` + `size` (`1K`/`2K`/`4K`) are mapped onto the
  API's `WxH`, which caps at 1920 wide and 1072 high (portrait is height-bound);
  every clamp is reported, and the real size is read back from the PNG.
- **`gwdg_embed`** — embed 1–32 texts (`e5-mistral-7b-instruct`, 4096 dims) and
  compare them. The vectors go to a JSON file; the result carries a cosine
  matrix (or the strongest pairs above 20 texts).

The same image generation is available as a pi **image model**, so codemode
scripts use it too — one implementation, two entry points:

```js
const painter = await models.getModelOfType("image", "gwdg", "flux");
const result = await models.generateImages(painter, { input: [{ type: "text", text: "a red fox" }] }, { aspectRatio: "16:9", size: "2K" });
if (result.stopReason !== "stop") return result.errorMessage;
for (const block of result.output) if (block.type === "image") image(block);
```

Defaults for the ratio and the size live in `gwdg.json` (`imageDefaultAspectRatio`,
`imageDefaultSize`) and are also editable in `/gwdg-settings`; explicit options on
a call always win. Endpoints, size rules, measured timings, the metadata knobs
and the embeddings file format: **[docs/media.md](./docs/media.md)**.

## Tool activation

`gwdg_transcribe`, `gwdg_image` and `gwdg_embed` are all registered with
`defaultActive: false`: they cost no prompt space until you ask for them. Their
**commands** (`/gwdg-transcribe`, `/gwdg-image`, `/gwdg-embed`) are always
available, because pi does not gate commands on tool activation.

```bash
pi --tools +gwdg_image                # add one to the defaults (built-ins stay)
pi --tools +gwdg_image,+gwdg_embed     # add several
pi --tools gwdg_image                  # allowlist mode: ONLY this tool (built-ins off)
pi --exclude-tools gwdg_transcribe     # remove one that a setting enabled
```

`--tools` cannot mix plain names with `+name`/`-name` entries — pi reports
"tool names cannot be mixed with +name or -name entries" (measured), so pick one
mode per invocation.

Permanently, in [settings](docs/configuration.md): `"defaultTools": ["+gwdg_image",
"+gwdg_embed", "+gwdg_transcribe"]`.

## Rate Limits

On a 429, the extension either waits for the quota to reset (with a live
countdown banner) or cancels the request — whichever `maxRateLimitWaitSec`
dictates — and can share rate-limit state between concurrent pi sessions on the
same API key so peers don't all discover a limit the hard way. `maxRateLimitWaitSec`
is a per-request budget for the whole wait loop, so a window held by another
consumer of the key cannot stall a request indefinitely; when the window is held
elsewhere, the loop gives up after a few retries instead of waiting out the whole
budget.

See **[docs/rate-limiting.md](./docs/rate-limiting.md)** for the full behavior
and configuration, and [docs/rate-limit-internals.md](./docs/rate-limit-internals.md)
for the implementation.

## Cross-Extension Rate Limit Access

Other extensions can subscribe to GWDG rate-limit data on pi's shared event bus
(opt-in via `emitRateLimitEvents`). See **[docs/events.md](./docs/events.md)**
for the events, TypeScript types, and an example consumer.
