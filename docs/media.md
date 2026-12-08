# Image AI and embeddings

> Back to [AGENTS.md](../AGENTS.md) · user-facing summary in [README.md](../README.md).
> GWDG documentation: <https://docs.ai.gwdg.de/en/technical/saia-platform/index.html#text-to-image>,
> …[#image-to-image](https://docs.ai.gwdg.de/en/technical/saia-platform/index.html#image-to-image),
> …[#embeddings](https://docs.ai.gwdg.de/en/technical/saia-platform/index.html#embeddings).
> Measured against the live service on **2026-12-07**.

`extensions/media.ts` adds two **image models** to the `gwdg` provider and two tools
(`gwdg_image`, `gwdg_embed`). `index.ts` loads this module's factory, so the
package keeps one `pi.extensions` entry and one module graph.

## Image models

| Model id | Endpoint | Body | Input | Measured |
|---|---|---|---|---|
| `flux` | `POST /v1/images/generations` | JSON, `response_format: b64_json` | text | 2 s, `{created, data:[{b64_json, url, revised_prompt}]}` |
| `image-edit-2511` | `POST /v1/images/edits` | multipart, header `inference-service: image-edit-2511` | text + image | 11.6–15 s, **raw `image/png`** (not JSON) |

Both are `type: "image"`, `api: "media-images"`, `output: ["image"]`, cost zero.
They do not appear in `/model` (that is pi's rule for non-chat models) and are
not listed by `/v1/models` either — the ids are the documented ones.

`flux` generates from a prompt only. Pass it an image block and the handler
returns an error naming `image-edit-2511` instead of quietly ignoring it.

### One implementation, two entry points

The `media-images` handler registered with the provider is the only client:

- codemode: `const m = await models.getModelOfType("image", "gwdg", "flux")`
  then `models.generateImages(m, { input }, { aspectRatio, size })`
- the `gwdg_image` tool calls `ctx.modelRegistry.generateImages()`, so it works
  without codemode and cannot drift from the codemode path. Both tools are
  `defaultActive: false`; enable them with `--tools gwdg_image,gwdg_embed` or
  `defaultTools` entries. codemode reaches the models regardless;
- `/gwdg-image` (`/gwdg-image a red fox --ratio=16:9 --size=2K --out=fox.png`)
  takes the same route for the human path, so a picture costs no model turn. It
  shares `runImageGeneration` with the tool and the quoted-argument parser
  (`extensions/args.ts`) with `/gwdg-transcribe`. Pass `--image=<file>` to edit
  an existing PNG/JPEG instead of generating one.

Errors come back as `stopReason: "error"` with `errorMessage` (codemode reads
those fields; a throw would look like a script crash).

### Sizes

pi passes a provider-neutral `aspectRatio` (`"16:9"`) and `size` (`"1K"/"2K"/"4K"`);
the API wants `<width>x<height>`. The documented caps are `width ≤ 1920`,
`height ≤ 1080`, and beyond that two measured quirks decide the mapping:

- **Portrait is allowed, tall is not**: `1080x1920` answers
  `422 Height must be between 1 and 1080`. 9:16 has to render at 608 wide.
- **Both sides are floored to a multiple of 16**: `1920x1080` comes back
  `1920x1072`, `1024x680` → `1024x672`, `1024x1024` unchanged.

So `resolveImageSize` emits 16-multiples and treats 1072 as the height cap,
which makes what it asks for what arrives:

| Request | Size sent | Note |
|---|---|---|
| (none) | `1024x1024` | the API's own default |
| `1:1` + 2K | `1072x1072` | height-capped square |
| `16:9` + 2K | `1904x1072` | aspect-true at the cap, not a stretched 1920 |
| `9:16` + 2K | `608x1072` | portrait is height-bound |
| `4:3` + 1K | `1024x768` | |
| `21:9` + 2K | `1920x816` | |
| `4K` (any) | as 2K | note: the API caps at 1920x1080 |

Every clamp is reported back as a text block, so `4K` never silently becomes 2K.

### Defaults

A call that names neither ratio nor size falls back to the config
([configuration.md](./configuration.md)):

| Setting | Env | Default |
|---|---|---|
| `imageDefaultSize` | `PI_GWDG_IMAGE_SIZE` | `1K` |
| `imageDefaultAspectRatio` | `PI_GWDG_IMAGE_ASPECT_RATIO` | `1:1` |

Both are in `/gwdg-settings` (size: the three labels; aspect ratio: the eight
the tool offers). Explicit `aspectRatio`/`size` on a call always win — from the
tool, and from a codemode script — so the defaults only fill the gaps. They are
resolved in `imageDefaults()`, which is handed to `createGenerateImages`, so the
provider and the tool cannot disagree about them.

### The edit backend picks the size

`image-edit-2511` keeps the **input's** aspect ratio and chooses its own
resolution; `aspectRatio`/`size` cannot be honoured there and the result says so.
Measured: 512×512 → 1024×1024, 640×480 JPEG → 1184×896, 1904×1072 → 1376×768.
Output is always PNG, whatever the input was. `gwdg_image` reads the real
dimensions out of the returned PNG's IHDR and reports them, so the number in the
tool result is the file's actual size.

An **identical repeat is served from a cache**: the same image with the same
prompt and settings came back in 0.07 s instead of the 11–15 s a fresh edit
takes. Consistent with the documented fixed default seed. Do not read a fast
answer as "the backend got faster".

### Extra knobs

`ImagesOptions` carries only `aspectRatio`, `size` and a free-form `metadata`.
The documented API knobs travel through `metadata` and are validated before use:

| metadata key | Range | Endpoint |
|---|---|---|
| `seed` | 0–4294967295 | both |
| `num_inference_steps` | 1–30 | both |
| `quality` | `standard` \| `hd` | generations |
| `true_cfg_scale` | 1.0–10.0 | edits |
| `negative_prompt` | ≤ 4000 chars | edits |

Invalid values are dropped rather than forwarded.

### Capacity errors

A `503` (`No instance available for service '<id>'`) means the host has no free
backend instance: the tool passes the message through unchanged. Retry later.
Voice AI reports the same condition as `Server is currently busy` (5 live
sessions per GPU).

### Quota and content marking

Both endpoints are on `chat-ai.academiccloud.de`, the same host and the same
quota as chat (`x-ratelimit-*`: 10/10 s, 900/h, 21600/d), so the provider's
global `fetch` wrapper already handles their 429s — the media code has no retry
logic of its own.

Every generated and edited image is marked as AI-generated by GWDG (metadata
plus an invisible watermark). Nothing here removes that.

## Embeddings

pi has no embedding model type, so this is tool-only: one batched
`POST /v1/embeddings` per call, `encoding_format: "float"`. The tool is
registered with `defaultActive: false` — enable it per run with
`--tools gwdg_embed`, or permanently with `"defaultTools": ["+gwdg_embed"]` —
the same rule as the other GWDG tools.

- `e5-mistral-7b-instruct` → **4096 dimensions**, L2-normalised, `usage.prompt_tokens`
  reported, 0.17 s for two texts.
- An unknown model answers `404 {"error":{"message":"Unknown model/service"}}` —
  loud, unlike the audio endpoint — so the id is passed through unvalidated.
- Up to 32 texts per call; one request, not one per text.

4096 floats are ~20 KB of JSON *per text*, so raw vectors never go into the
context. `gwdg_embed` writes them to a JSON file (a temp file, or `out`) and
returns:

```json
{ "model": "e5-mistral-7b-instruct", "dimensions": 4096,
  "count": 3, "texts": ["…"], "vectors": [[…]] }
```

and inline a cosine similarity matrix for up to 20 texts, or the strongest 5
pairs above that (21 texts = 210 pairs).

`/gwdg-embed` is the same thing without a model turn:

```bash
/gwdg-embed "the food was delicious" "the waiter was rude"
/gwdg-embed "a red fox" "a snowy forest" --out ~/notes/vectors.json
```

**One text per argument** — an unquoted multi-word argument becomes several
texts, so quote anything containing spaces. Measured baseline worth keeping in
mind: two unrelated sentences still score ~0.55 with this model, so compare
within a set rather than against a fixed threshold.

## Testing

`test/media.test.mjs` covers the size table (including the multiple-of-16 and
portrait-cap rules), both request shapes, the raw-PNG path, the error results,
the metadata validation, cosine math, the vectors file, and the tool
registrations — all against a scripted `globalThis.fetch`, no network.

`tools/gwdg-media-smoke.sh` is the repeatable live counterpart — one generation,
one edit, one embedding batch, straight against the endpoints with curl (not
through pi, so it answers "is the service, the key and the payload fine"). It
asserts the measured invariants and exits non-zero when one breaks:

```bash
tools/gwdg-media-smoke.sh                        # 1024x1024, edit, embed 2 texts
tools/gwdg-media-smoke.sh --size 1904x1072       # the 16:9 2K shape
tools/gwdg-media-smoke.sh --out /tmp/x --keep    # keep the images
tools/gwdg-media-smoke.sh --skip-embed           # images only
```

It needs bash, curl and python3 (JSON, base64, PNG headers) — no ffmpeg.
