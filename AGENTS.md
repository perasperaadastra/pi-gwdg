# pi-gwdg — AGENTS.md

[pi](https://github.com/earendil-works/pi) extension providing a custom LLM
provider for **GWDG AI services** (OpenAI-compatible, `https://chat-ai.academiccloud.de/v1`).

> **General usage, commands, configuration, environment variables, and
> cross-extension rate-limit events** → [README.md](./README.md)

---

## Project Structure

```
pi-gwdg/
├── AGENTS.md                       ← this file
├── README.md                       ← user-facing docs (commands, config, env vars)
├── docs/                           ← detailed docs, see below
├── package.json                    ← pi: {extensions: ["./extensions/index.ts"]} — ONE entry (constraint 17), type: module
├── tsconfig.json                   ← target es2022, module es2022, bundler
├── extensions/
│   ├── index.ts                    ← Extension entry: provider registration, events, commands, fetch interceptor
│   ├── models.ts                   ← Model discovery (API fetch + cache)
│   ├── rate-limits.ts              ← Rate limit state tracking (module-level singleton), types
│   ├── shared-state.ts             ← Cross-session rate-limit state over a tmpfs file (transport for the per-process singleton)
│   ├── config.ts                   ← Config loading (global + project JSON merge), env overlay, model overrides
│   ├── debug.ts                    ← Shared debug logging (TUI-aware, respects config/env) + file tracer
│   ├── voice.ts                    ← GWDG Voice AI: transcription tool, /gwdg-transcribe, own undici dispatcher (called by index.ts)
│   ├── media.ts                    ← GWDG Image AI (two image models, /gwdg-image) + embeddings tool (called by index.ts)
│   ├── args.ts                     ← Quoted-argument parser shared by the /gwdg-* commands
│   └── ambient.d.ts                ← Ambient type declarations for external modules
├── tools/
│   ├── gwdg-sim-proxy.mjs          ← Zero-dep relay proxy for testing 429 handling against real upstream
│   ├── gwdg-header-probe.sh        ← Zero-dep live header probe (see constraint 16)
│   ├── gwdg-voice-smoke.sh         ← Zero-dep live Voice AI upload: key, endpoint, latency, quota headers
│   └── gwdg-media-smoke.sh         ← Live image generate/edit + embedding, asserting the measured invariants
├── test/
│   ├── rate-limits.test.mjs        ← pure helpers: header parsing, parseBindingWindow, sliding predictor
│   ├── interceptor.test.mjs        ← end-to-end 429 handling against a scripted fetch
│   ├── voice.test.mjs              ← Voice AI client against a scripted fetch (no network)
│   ├── media.test.mjs              ← image models, size mapping, embeddings (scripted fetch)
│   └── package.test.mjs            ← one-entry wiring, pinned by reading the sources
├── dist/                           ← Compiled JS output (tsc build target)
└── node_modules/                   ← Installed dependencies
```

## Key Architecture

Provider registration, event handlers, model mapping, config module, debug
logging, ambient types, and the command table are documented in
**[docs/architecture.md](./docs/architecture.md)**.

The 429 fetch interceptor, the rate-limit banner UI, the cancel-report /
auto-retry-suppression logic, the cross-session shared-state file format, and
the testing harnesses (sim proxy, RPC mode, pty driver) are documented in
**[docs/rate-limit-internals.md](./docs/rate-limit-internals.md)**.

## Development

### Build

```bash
npx tsc        # or: npm run build
npm test       # builds, then runs test/*.test.mjs against dist/
```

`rate-limits.test.mjs` covers the pure helpers whose behaviour was established by
live measurement (header parsing, `parseBindingWindow`, the sliding-window
predictor); `interceptor.test.mjs` calls the real factory with a scripted
`globalThis.fetch` in place and covers what only shows up end-to-end — the 10 s
wait-and-retry, the three cancel reasons (budget, peer-held round cap, day-bound
hint wait), the `message_end` rewrite, and a foreign host's 429 passing through
untouched. Both run against compiled output, so they need the build first.

TypeScript source files in `extensions/` are compiled to `dist/` (as configured
in `tsconfig.json`: `outDir: "dist"`, `rootDir: "extensions"`).

### Key Constraints

1. No custom `streamSimple` — uses built-in `openai-completions`.
2. No key rotation — single endpoint, single API key.
3. All imports use `@earendil-works/...` (not `@mariozechner/...`).
4. No `openai` dependency. 429 handling wraps `globalThis.fetch` (the realm-wide
   fetch the SDK uses) rather than patching the SDK — the extension's own `openai`
   copy would differ from pi-ai's, so a prototype patch would never fire.
5. Cache uses `getAgentDir()` from `@earendil-works/pi-coding-agent`.
6. API key ref: `apiKey: "$GWDG_API_KEY"`.
7. Config follows pi-search-hub pattern (global + project merge, TTL-guarded refresh).
8. `extensions/ambient.d.ts` declares **only Node built-ins**, so `tsc` passes
   without `@types/node`. It must never declare the pi packages
   (`@earendil-works/pi-*`): an ambient `declare module` shadows the real one, and
   the extension then typechecks against a hand-written stub instead of the pi
   that runs it. That is how this repo stayed green while drifting from pi
   0.80.6 to 1.5.x. devDeps pin the pi packages to the running minor (`~1.5.x`,
   not `^`, which would re-admit 1.6 silently); `peerDependencies` states the real
   floor (`>=1.5.1 <2`) instead of `*`, since the code now depends on 1.5 behaviour
   (`ExtensionContext` on event handlers, required `status`/`headers` on
   `after_provider_response`, the `x-should-retry` convention in
   `retryProviderRequest`).
9. All debug logging goes through `extensions/debug.ts`; config gating via `isDebugEnabled()`.
10. **`fetch` interceptor** (`installFetchInterceptor`) — guarded by **identity**
    (`globalThis.__gwdgFetchWrapper === globalThis.fetch`, not a boolean),
    scoped to the GWDG host, wrapped in `try/catch` for graceful degradation. On
    the wait path it performs an **abortable** delay and retries in-process (so
    ESC cancels immediately); on the cancel path it sets `x-should-retry: false`,
    which pi-ai 1.5.1's `retryProviderRequest` reads via
    `isRetryableProviderError` (mirroring the SDK header convention) to skip its
    own retry. `AbortError` is always rethrown from the wrapper's `try/catch` so
    cancellation propagates.
    **Why identity, and why re-install on `session_start`:** pi 1.5.1 runs
    `configureHttpDispatcher()` → `undici.install()` before *and* after extensions
    load (and again on an `httpIdleTimeoutMs` change). Its own guard
    (`globalThis.fetch === originalGlobalFetch | installedGlobalFetch`) leaves our
    wrapper alone today, but a boolean would keep us believing we were watching
    after any replacement, and every 429 would go unhandled. Re-chaining is free:
    the new wrapper wraps whatever fetch is current.
    **Why `session_shutdown` unwraps instead:** pi re-evaluates extension modules on
    `/reload` (jiti with `moduleCache: false`, after `clearExtensionCache()`), so the
    reloaded instance is a NEW module with NEW state while `globalThis.fetch` still
    points at the dead instance's wrapper — identity matches, so it would skip
    installing and leave the old closure in charge of `pendingRateLimitCancel`, the
    UI ctx and `acceptedRequests`, all of which nothing updates any more (verified:
    after a reload the cancel report and the pi-retry suppression are gone).
    `restoreFetchInterceptor` therefore puts back the pre-wrap fetch (remembered as
    `__gwdgFetchOriginal`) and clears both markers — but only for a wrapper **it**
    installed (`installedFetchWrapper` ownership token), never one pi replaced.
11. **pi auto-retry suppression is GWDG-scoped** via the `message_end`
    errorMessage rewrite (which must keep the phrase "quota exceeded"), gated on
    `pendingRateLimitCancel` — and the provider check runs **before** the flag is
    consumed, so a foreign errored turn cannot swallow the GWDG turn's rewrite.
    It couples to pi-ai's private non-retryable regex list
    (`NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN` — contains `quota exceeded`,
    `insufficient_quota`, `billing`, `out of budget`, … — tested **before**
    `RETRYABLE_PROVIDER_ERROR_PATTERN`, which matches `rate.?limit`,
    `too many requests`, 429/5xx). Verified against pi-ai 1.5.1 (2026-11-10):
    a cancelled 429 with pi's default retry settings ends in one provider
    request, no backoff loop. Re-verify against the installed pi if retry
    behaviour on cancel regresses.
12. **One pi-gwdg instance per process.** `pi -e <path>` loads an extension *in
    addition to* an installed copy of the same package, and every handler then
    runs twice — verified on pi 1.5.1: `recordAcceptedRequest()` counts two
    accepted requests per response (which corrupts the sliding-window prediction
    behind the 10 s/hour countdown), the shared-state file and `pi:rate-limits`
    are published twice, and the cancel report is computed twice. The factory
    therefore sets `globalThis.__gwdgExtensionActive` before its first `await`
    and returns early if it is already set; `session_shutdown` clears it so
    `/reload` can register again — which is only safe together with the fetch unwrap
    of constraint 10, since the reloaded instance is a new module that needs a fetch
    it can wrap with its own state. The module-level rate-limit state is per process
    anyway, so a second instance can only double-count. To test the working tree,
    use `pi -ne -e ./pi-gwdg` (drops discovered packages) rather than `-e` next to
    an installed copy.
13. **Every rate-limit observation point must be provider-scoped.** One extension
    runtime sees the whole session's traffic, and "429"/"rate limit" text is
    universal, so an unscoped path reports another provider's quota error as a
    GWDG one (and lets its headers into our window state). The interceptor scopes
    by request host; `message_end`/`agent_end` scope by
    `isGwdgProviderMessage(msg, ctx)`; `after_provider_response` scopes by
    `ctx.model.provider`, since the event carries no provider. Report text must
    also match the path that produced it — the cancel report asserts a
    wait-vs-budget decision that the post-hoc fallback never made
    (`buildFallbackRateLimitMessage`). See
    [docs/rate-limit-internals.md](./docs/rate-limit-internals.md#provider-scoping).
14. **Shared state is fail-open and advisory.** Every read/write in
    `shared-state.ts` swallows its own errors, and the pre-flight check only ever
    delays a request — it never cancels one and never blocks on a reset beyond
    `maxRateLimitWaitSec`. Nothing in the request path may become dependent on
    the file existing, being readable, or being truthful. Never write the API key
    into the payload or the filename (hash it), and never put the file somewhere
    world-writable such as `/dev/shm`. The file carries **one** timestamp, so
    never publish a reset you cannot determine: a peer's real hold-off would be
    erased by it (the interceptor skips the publish entirely on the peer-held hour
    window, where only a ~7 s hint is known).
15. **Never use `ctx.ui.setWorkingMessage` (or `setWorkingIndicator`) for
    extension state.** Both are single global slots with no ownership, so
    extensions overwrite each other and "restoring" resets to pi's default rather
    than the previous owner's value. Use keyed surfaces — `setWidget(key, …)`,
    `setStatus(key, …)` — which pi stores per key. `CANCEL_REPORT_MARKER` plays
    the same role for text we write into messages: it makes our own output
    recognisable so the `message_end`/`agent_end` fallback never re-reports it.
16. **Header layout and reset semantics are measured, not assumed** (live
    campaign 2026-10-29, re-verified 2026-11-03, **re-verified again 2026-11-10**).

    **Windows.** The live API sends `x-ratelimit-{limit,remaining,reset}-requests-
    {10s,hour,day}` — three windows. There is no minute window, and the
    **month window is gone** (absent from every 2026-11-10 sample: 200s *and*
    429s). `RateLimitWindows.month` and its parser row stay as
    **legacy-optional** — every consumer renders it only when present — so a
    returning month window needs no code change, and nothing may assume it exists.
    429s additionally carry `retry-after`, `x-should-retry: true` and
    `x-ratelimit-scope: user` plus the full window headers. Re-verified with
    `tools/gwdg-header-probe.sh sample` / `honour` on 2026-11-10: `10s=0/3` on a
    200 is normal (the request consumed the last slot), and a 429 can arrive even
    after a 10 s settle because other consumers of the key fill the same window.

    **Resets are wall-clock formulas, not countdowns.** 10s = seconds to the next
    10 s wall boundary + 10; hour = seconds to the next calendar hour + 3600 (its
    target is the boundary *after* the next one); day = exact delta to the
    server-local calendar boundary (23:00 UTC = local midnight). 2026-11-10
    samples: 10s `12` at 14:26:27Z and `15` at 14:29:06Z, hour `5612` at
    14:26:28Z (→ 16:00Z), day `30812` (→ 23:00Z); the later `sample` run fits the
    same formulas exactly (10s `14`/hour `4214`/day `25814` at 15:49:46Z, i.e.
    `10 + (10 − s%10)`, `3600 + (3600 − s%3600)` and `82800 − (s%86400)`).

    **Enforcement.** 10 s, hour **and day** are sliding windows over accepted
    requests (after a 3-request burst the next admission came 10 s after the
    *oldest* accepted request; under sustained traffic admissions settled at one per
    `window/limit` ≈ 3.3 s for 50 min, with `retry-after` reporting 3–4 s). A
    nearly-idle re-run on 2026-11-10 16:47Z separates that from both rivals: a burst
    0.66 s past a boundary drew nothing until the oldest aged out (admitted at
    `:00.99`, oldest+10 s = `:00.66`), where a fixed wall bucket would have admitted
    three immediately after the boundary and a refilling token bucket one ~3.4 s
    after the burst; admissions then resumed at 3.36 s spacing. **Day ages out too**
    — it is *not* a plain counter (2026-11-10: −1 for 2 accepted requests, −8 for 9,
    i.e. a unit restored in each phase, ~6 h before the 23:00Z reset); what the
    calendar fixes is the day *reset header*, not the enforcement. The footer
    predicts both sub-day `⏱` with `slidingWindowResetSec` (0 while this session's
    own accepted count is below the window's limit — a free local slot, so the
    number would be meaningless), gated on `remaining <= 0`, and takes the day `⏱`
    from the header (calendar boundary — a display convenience, not a slot time).
    The predictor also decides the hour- and day-bound wait: it frees a slot at the
    request that *overflows* the window, which is the oldest one only when the
    window is exactly full.

    **`retry-after` is a hint** — 1–10 s, sometimes smaller than the true wait:
    2026-11-10 measured four consecutive 429s carrying `retry-after` 4 s, 3 s,
    3 s, 3 s while the window stayed full, and 2026-11-03 saw six rounds before an
    admission; the same day's `honour 2` run measured truthful hints of 10 s and
    2 s (the retry after sleeping them was admitted). The interceptor deliberately
    **retries as early as the server says** (`retry-after`) and re-decides on
    every fresh 429: a 429 consumes no hour/day quota, so an extra round costs one
    request and no allowance, which is preferred over padding the wait.
    `slidingWindowResetSec(10_000, limit)` is only
    the fallback for a 429 that arrives *without* `retry-after`; the window's own
    reset header is a wall-clock formula (10–20 s ahead) and would over-wait.

    **The binding window comes from the 429 body, never from `retry-after`.**
    Verified 2026-11-03: an hour-bound 429 (`hour=0/900`) carried `retry-after: 7`
    while its reset header pointed ~72 min ahead. `parseBindingWindow` maps the
    body text to a window (live 2026-11-10: `Rate limit exceeded: user 10s request
    limit reached (3 of 3). Retry after 1 seconds.`). Day/month-bound are
    peer-held by construction (no session fills 21600/day through a 3-per-10 s
    limiter), so they wait on the hint like a peer-held hour window — never on the
    header, which is always hours away. Hour-bound uses this session's sliding slot
    **only when its own accepted requests fill the hour window** (count ≥ the
    `limit` from the headers); when they do not, a local slot is free, which means
    another consumer of the key holds the exhausted hour quota and no local number
    describes the wait — the loop then keeps the ~7 s `retry-after` hint, bounded by
    the per-request budget *and* the peer-held round cap, and the resulting
    `exhausted` report says so (`CancelDetail.peerHeld`). Trusting the hint for a
    big window is only safe *because* of those bounds: in the old unbounded loop it
    silently disabled the cancel path — that was a real bug, fixed there. The
    retry-after-absent fallback scan reads the header resets and is off by up to one
    window length.

    **The retry loop is bounded by the budget, and — only for a peer-held window —
    by a round cap.** `maxRateLimitWaitSec` applies to the *whole request*, so once
    the cumulative wait plus the next reset would exceed it, the loop stops. Without
    that, a window held by another consumer of the key makes the loop unbounded in
    *wall time*, even though 429s consume no hour/day quota (each round is one cheap
    429 at ~`resetSec` intervals). A peer-held window (own count < limit — the hour
    one when this session did not fill it, and the day/month ones by construction,
    since a session cannot make 21600 requests/day through a 3-per-10 s limiter) has
    no convergence argument at all — nothing this session does frees it — so
    `PEER_HELD_WINDOW_MAX_ROUNDS` (10) stops it after ~1 min instead of occupying
    the request for the rest of a default 3600 s budget. The hint-driven 10 s rounds
    keep no caps: there every round is new information (measured worst convergence:
    six rounds), and a count would abort requests that were about to succeed. Both
    stops take the cancel path with `CancelDetail.kind === "exhausted"`;
    `stopped: "budget" | "rounds"` and the report wording keep them apart, because
    "resets beyond the budget" would be a lie when every individual reset was
    within it (and "budget spent" a lie when the round cap stopped the loop).
    A day-bound 429 therefore waits on `retry-after` like the hour case, never on
    the header (which is always hours away and would cancel every day-bound 429).

    **Measure with `tools/gwdg-header-probe.sh`**; remember the probing session
    itself spends a request per turn in the same 3-per-10 s window (hence its
    10 s settle wait, one measurement per invocation), that a half-full window
    makes any burst-then-probe recovery test lie, and that another client sharing
    the API key moves the counters under you (2026-11-10: −43 hour *and* −43 day
    in 139 s while the probing session made ~6 requests — so remaining counts are
    not "yours").

17. **Voice AI (`extensions/voice.ts`) is a separate concern with its own
    facts** (measured 2026-12-07, details in [docs/voice.md](./docs/voice.md)):
    - It talks to `saia.gwdg.de`, whose quota (10/10 s, 900/h, 21600/d) and 429
      body are **not** the chat provider's. Its 429s must never be fed into
      `rate-limits.ts`: a foreign quota would corrupt the footer's 10 s/sliding
      prediction, which is measured behaviour (constraint 16).
    - The API accepts **unknown model names with 200**, so the tool whitelists
      `whisper-large-v2`/`-v3`; anything else would silently run the default.
    - `language` is a *spoken*-language hint: an unsupported code answers 500
      (`xx` measured), a supported-but-wrong one yields fluent nonsense
      (`de` on an English clip), never an error.
    - A job is one long POST (no job id, no polling), so the request must outlive
      pi's `httpIdleTimeoutMs`. `import("undici")` does **not** resolve from an
      extension; `createRequire(process.argv[1]).resolve("undici")` returns pi's
      own copy, and a dispatcher built from it is accepted by `globalThis.fetch`
      (measured: plain 60469 ms `Headers Timeout Error` vs dispatch 90015 ms).
      Keep the fallback to plain fetch — degrade, never fail.
    - There is **one** `pi.extensions` entry: `index.ts` calls this extension's
      factory (`await voiceExtension(pi)`) and media's, so voice, media and the
      provider share one module graph — one config singleton, one debug context,
      one dispatcher state. Do not re-add an entry for these files; pi keeps no
      module cache between entries, so a second one would duplicate every import
      they share. The `__gwdg*Active` guards remain only to survive an explicit
      `-e extensions/voice.ts` load.
    - `gwdg_transcribe` is `defaultActive: false`, and so are the image and
      embedding tools: **no GWDG tool costs prompt space by default**. The
      `/gwdg-*` commands are unaffected — pi does not gate commands on tool
      activation — so the human paths always work.

18. **Image and embedding facts live in `extensions/media.ts`** (measured
    2026-12-07, details in [docs/media.md](./docs/media.md)):
    - The image models are **static**: `/v1/models` lists chat models only, so
      `flux` and `image-edit-2511` are hardcoded. They are added to the provider
      in **both** registration sites (initial load and `/gwdg-refresh`): pi's
      `registerProvider` merges defined keys over the previous registration, so a
      defined `models` array **replaces** the old one — the refresh path passing
      chat models alone would delete `gwdg_image`'s backends until the next load.
    - `type: "image"` models are invisible to `/model` and to `getAll()`; the
      display commands fetch them with `getModelsOfType("image", …)`.
      `/gwdg-info` must not assume `contextWindow`/`maxTokens` exist.
    - **Sizes**: the API documents `≤1920×1080` but floors both sides to a
      multiple of 16 (`1920x1080` → `1920x1072`, `1024x680` → `1024x672`), and
      rejects any height above 1080 (`1080x1920` → 422). `resolveImageSize` is
      the single place that encodes this: it emits 16-multiples and treats 1072
      as the cap. Do not round elsewhere.
    - The edit backend answers **raw `image/png`** (not JSON), needs the
      `inference-service: image-edit-2511` header, and **chooses its own
      resolution** from the input aspect ratio — `aspectRatio`/`size` cannot be
      honoured there; say so in a note instead of pretending. Read the real
      dimensions back from the PNG's IHDR (`pngSize`), never from the request.
    - Provider errors are returned as `stopReason: "error"` + `errorMessage`,
      never thrown: codemode reads those fields and a throw reads as a script
      crash.
    - `gwdg_image` goes through `ctx.modelRegistry.generateImages()`. It must not
      grow its own HTTP client — codemode and the tool share one implementation.
      `/gwdg-image` shares `runImageGeneration` with the tool and `/gwdg-embed`
      shares `embedReport`/`embedTexts`, so the human paths cannot drift either;
      all three commands parse arguments with `extensions/args.ts`.
    - The ratio/size defaults (`imageDefaultAspectRatio`, `imageDefaultSize`) are
      resolved in `imageDefaults()` and passed into `createGenerateImages`, so the
      provider and the tool read the same values; a caller's explicit options
      always win. Changing where they are read means changing that seam, not the
      two call sites.
    - Both image endpoints are on `chat-ai.academiccloud.de`, the same host and
      quota as chat, so the global fetch wrapper already handles their 429s. Do
      not add a second retry path.
    - pi has **no embedding model type**, so embeddings are tool-only: one
      batched request, vectors to a file (4096 floats/text is ~20 KB), only a
      cosine matrix or the top pairs inline. Unknown model ids answer 404 here,
      so unlike Voice AI they are not whitelisted.

### Related Docs

- [README.md](./README.md) — commands, env vars, config files, cross-extension events
- [docs/architecture.md](./docs/architecture.md) — provider registration, events, model mapping, config, debug logging, commands
- [docs/rate-limit-internals.md](./docs/rate-limit-internals.md) — fetch interceptor, banner, cancel report, cross-session state, testing
- [docs/configuration.md](./docs/configuration.md) — env vars, config file schema, thinking level map
- [docs/rate-limiting.md](./docs/rate-limiting.md) — user-facing rate-limit behavior
- [docs/events.md](./docs/events.md) — cross-extension rate-limit event bus
- [docs/voice.md](./docs/voice.md) — Voice AI endpoint, models, formats, limits, idle-timeout escape hatch
- [docs/media.md](./docs/media.md) — Image AI models, size caps (16-multiples, portrait limit), embeddings
- [GWDG SAIA docs](https://docs.hpc.gwdg.de/services/ai-services/saia/)
