# Rate Limits

> Back to [README.md](../README.md). For the internal implementation (fetch
> interceptor, shared-state file format, testing harnesses), see
> [rate-limit-internals.md](./rate-limit-internals.md).

GWDG enforces per-request rate limits in three windows (10 s, hour, day)
communicated via `x-ratelimit-*-requests-*` response headers. A fourth, `month`,
was sent until at least 2026-11-03 and had disappeared by 2026-11-10; the
extension still parses and displays it if it ever returns, and nothing depends on
it. The extension tracks remaining quota in the status footer, and on a 429 it
makes a **bounded** wait-or-cancel decision based on when the quota actually
resets:

- **Reset within `maxRateLimitWaitSec`** (default 3600s) → wait for the reset,
  then retry automatically. A live countdown to the true reset is shown in a
  banner above the editor while the request waits (see
  [Rate-Limit Banner](#rate-limit-banner)).
- **Reset beyond `maxRateLimitWaitSec`** (e.g. an hour/day window) → cancel the
  request immediately instead of blocking on a far-off reset. The cancelled turn's
  error message explains why, when the quota resets, and how to raise the budget.
  `maxRateLimitWaitSec: 0` cancels on the first 429.
- **Still limited after spending the whole `maxRateLimitWaitSec` budget on this
  one request** → cancel with a different message ("still rate limited after … of
  waiting"). The budget is per request, not per round, so the retry loop is bounded
  in wall time even when every individual reset is small. This happens when
  another session or another consumer of the API key keeps the burst window full.
- **Still limited after a handful of retries against a window this session cannot
  free** → cancel as well, with its own message. A window held elsewhere has no
  convergence argument (nothing this session does frees it), so after
  `PEER_HELD_WINDOW_MAX_ROUNDS` (10) retries the loop stops instead of occupying the
  request for the rest of the budget — ~1 min at the measured 3–10 s hint rather
  than up to an hour. This covers the hour window and the day/month ones (a session
  cannot fill 21600/day through a 3-per-10 s limiter, so those are peer-held by
  construction). The hint-driven rounds (10 s window) keep no round cap: there
  every round is new information, and a count would abort requests that were about
  to succeed.

The wait/cancel threshold is configurable via `maxRateLimitWaitSec`
(config file) or `PI_GWDG_MAX_RATE_LIMIT_WAIT_SEC` (env), and editable in
`/gwdg-settings`. Both surfaces always report the **true** provider reset, even
when it exceeds the wait budget.

## Sub-Day Reset Headers Are Not Countdowns

Live measurement (2026-10-29 campaign, re-verified 2026-11-03 with ~60
scripted probes against chat-ai.academiccloud.de):

- `x-ratelimit-reset-requests-10s` = seconds to the next 10 s wall boundary **+ 10**
  (every 2026-11-03 sample landed on a 10 s multiple 11–20 s ahead).
- `x-ratelimit-reset-requests-hour` = seconds to the next calendar hour **+ 3600**,
  i.e. it always names the boundary *after* the next one (7193 s at 13:00:07Z and
  7122 s at 13:01:18Z both point at 15:00:00Z).
- `x-ratelimit-reset-requests-day` is an **exact** delta to the server-local
  calendar boundary (23:00 UTC = local midnight). The `month` window used the same
  shape but is no longer sent (see above).
- `rem` is the remaining quota *after* the request that received the response.
- `x-ratelimit-scope: user` accompanies every 429 (and turns up sporadically on
  200s); quota is per API key, not per session.

### The limiters behind the headers

| Window | Enforcement |
| --- | --- |
| 10 s, hour, day | **sliding windows over accepted requests** |
| month | not sent since 2026-11-10; nothing is assumed about it |

The sliding model has been wrong twice in this repo's history, so here is what
actually pins it down (2026-11-03: ~150 scripted probes plus a 1200-request drain
over 50 min; re-checked 2026-11-10 16:47Z on a nearly idle key):

- **After a 3-request burst the next admission came only 10 s after the OLDEST
  accepted request**, not 10 s after the last one and not on a wall boundary —
  two clean rounds disagreed until carryover from the previous round was taken
  into account (the second round started with `remaining-10s = 1`, so its oldest
  slot was already 7 s old and freed early). The 2026-11-10 round separates the
  model from both rivals: a burst at `:50.66/.79/.92` (0.66 s past the boundary)
  drew no admission until `:58.81` (`retry-after` counting down 9→1 with the wall
  clock) and the first was admitted at `:00.99`, i.e. 10.33 s after the oldest —
  a **fixed wall bucket** would have admitted three in a row right after the
  boundary, and a **continuously refilling token bucket** would have admitted one
  ~3.4 s after the burst. Nothing was admitted in between.
- **Under sustained traffic admissions settled at one per `window/limit` ≈ 3.3 s**
  for the whole 50 min drain — exactly what a sliding window does when it stays
  full, and what `retry-after` reported (3–4 s) throughout. The 2026-11-10 round
  shows the same cadence to 0.1 s once the window is full (3.36/3.42/3.35/3.37/
  3.36 s apart).
- `remaining-10s` reading `0` across period boundaries is consistent: a window
  that is kept full never empties.
- hour behaves the same way (`rem-hour` rose +4 during 60 s with no traffic,
  net-flat under steady traffic; +1 increments per ageing request 2026-10-29).
- day does too — its counter **ages out**, it is not the plain counter earlier
  notes called it: on 2026-11-10 16:47Z it fell by 1 across 2 accepted requests and
  by 8 across 9, i.e. one unit was *restored* in each phase, ~6 h before the
  23:00Z reset. What the calendar fixes is the day *reset header*, not the
  enforcement — which is why a day-bound 429 is handled like the peer-held hour
  case (server hint as the wait, not the hours-long header).

Consequences to watch for when measuring again: a *half-full* window makes any
burst-then-probe test lie about the recovery time, the probing session's own turn
requests fill the same window (see below), and a continuously busy peer makes
"sliding" and "rate-shaping" look alike — the 2026-11-10 16:43Z attempt was
inconclusive for exactly that reason, and only the 16:47Z run (no peer traffic
beyond the probe itself) separated them.

Two more measured properties that matter for 429 handling:

- **A 429 consumes no hour/day quota** — the counters stayed frozen across six
  consecutive 429s. Retrying is therefore free *in quota*; only wall-clock time is
  lost, which is why the retry loop is capped separately (see above).
- **`retry-after` is a hint, not a guarantee.** It appears only on 429s, is
  small (1–8 s), and equals `window/limit` under sustained traffic but can be too
  small after a burst: honouring it exactly still drew a fresh 429 in 2 of 3
  measured rounds (2026-11-10: four in a row at 4 s, 3 s, 3 s, 3 s). The
  interceptor therefore loops on fresh 429s, each with its own decision, and
  keeps the hint as the wait — retrying as early as the server allows. An extra
  round costs no hour/day quota, and that is cheaper than padding a 3 s wait to a
  ~10 s window. It is not always pessimistic either: the same probe run measured
  hints of 10 s and 2 s that were both truthful (`honour 2`: sleeping them admitted
  the retry). Only an unbounded loop would make trusting the hint dangerous, which
  is what the per-request budget prevents.

### What the footer does with this

The footer shows the counts verbatim from the headers. Both sub-day `⏱` are
client-side predictions from this session's accepted requests — the moment the
request that overflows the window ages out — and appear only while the window is
exhausted (`remaining <= 0`) **and** this session's own accepted count reaches
the window's limit. Below the limit a local slot is free, so the exhaustion is
another consumer's and no local number describes the wait; the footer then shows
the counts alone. The day `⏱` (and the month `⏱`, if the API ever sends that
window again) comes straight from the headers.

The tracked history only sees this session's requests — traffic from peer
sessions sharing the API key (scope: `user`) is invisible to it, so the computed
sub-day resets are exact for this session and approximate while peers are
active. This includes **your own pi session when it runs through GWDG**: every
turn spends a request in the same 3-per-10 s window that any measurement is
trying to observe. `tools/gwdg-header-probe.sh` therefore settles 10 s before
each run; keep a measurement inside a single invocation so no turn traffic
interleaves.

### When the hour window binds

Measured 2026-11-03 by draining 1742 requests over 61 min (two runs; the second
brought `rem-hour` from 225 to 0):

```
status=429  hour=0/900  reset-requests-hour=4349  retry-after=7
body: "user hourly request limit reached (900 of 900). Retry after 7 seconds."
```

So neither header describes the real wait: `retry-after` is **7 s** for an
exhausted hour quota, and the hour reset header is the wall-clock formula
(43 s to the next calendar hour + 3600 → 16:00:00Z, ~72 min ahead). Trusting
`retry-after` here would make the interceptor wait 7 s, take a fresh hour-bound
429, and repeat — silently disabling the "cancel instead of blocking" path for
however long the quota stays exhausted.

The interceptor therefore reads the **window name out of the 429 body**
(`parseBindingWindow`) and decides per window:

- **10 s bound** → `retry-after`, i.e. retry as early as the server allows; the
loop re-decides on each fresh 429. Honouring the hint exactly sometimes draws
another 429 (measured 4 s, 3 s, 3 s, 3 s in a row), which is accepted on purpose:
a 429 costs no hour/day quota, so an extra round is cheaper than padding the wait.
This session's sliding slot is used only when the hint is missing.
- **hour bound** → `max(retry-after, this session's own sliding slot)` when its own
  accepted requests fill the hour window (count ≥ the header's `limit`), so the
  slot is a real countdown. When they do not, a local slot is free: the exhausted
  hour quota belongs to another consumer of the key, no local number describes
  when it frees, and the loop keeps the server's hint — bounded by the whole-request
  budget and by a 10-round cap, because rounds cannot change the outcome. That
  costs one cheap 429 per round and no hour/day quota, and the cap turns it into
  the "still rate limited after N retries" cancel — whose report says the hourly
  window was held elsewhere.
- **day (or legacy month) bound** → the server's `retry-after`, same reasoning as a
  peer-held hour window: one session cannot fill 21600/day through a 3-per-10 s
  limiter, so a day-bound 429 always belongs to another consumer of the key, and the
  header is an exact calendar delta to 23:00Z — hours away, and never the moment a
  slot frees (the day counter ages out, see
  [above](#the-limiters-behind-the-headers)).

One caveat on the client estimate: the hour counter reached 900 while this
session had made ≈750 accepted requests within the hour, so the server's hour
bookkeeping counts somewhat more than accepted requests (or spans slightly more
than an hour). The computed slot is therefore a lower bound — fine when waiting
on it, since under-estimating only means another cheap 429 and a fresh decision,
and the reason an hour-bound 429 is only *waited* on when this session's own
requests can account for the exhaustion.

Also measured: the drain is slow by construction, since the 10 s cap admits
1080 requests/hour against a 900/hour budget, so the window erodes only while
your send rate exceeds the rate at which your own earlier requests age out.
Burning a full hour here is a one-way operation for the probing session.

## Rate-Limit Banner

While a 429 wait is in progress, the countdown appears in the extension's own
keyed widget above the editor, deliberately styled like pi's built-in retry
indicator (warning-coloured spinner, muted text, cancel hint):

```
⠹ Working…                                                   ← pi's own loader
  ⠹ GWDG rate limited — retrying in 12m 05s... (escape to cancel)
> _
```

It is cleared as soon as the retry fires, the wait is cancelled with **ESC**, the
turn ends, or the quota recovers.

**ESC during a real wait** cancels the in-flight request, which ends the wait. A
wait with no request behind it — only `/gwdg-simulate-ratelimit` produces one —
listens for the key itself, so the hint means the same thing there. It gives up
the key whenever the agent is streaming, so cancelling the simulation never costs
you the ability to interrupt a real turn.

**Why a widget and not the working message.** `ctx.ui.setWorkingMessage()` writes
to a single global slot with no ownership: "restoring" it resets it to pi's
default rather than to whatever another extension had set, so two extensions that
both use it silently overwrite each other. Widgets are keyed per extension
(`gwdg-rate-limit` here), so they cannot collide. `setWidget` also works in RPC
mode, where `setWorkingMessage` is a no-op.

Per UI mode:

| Mode | Banner |
|------|--------|
| `tui` | Animated spinner + countdown + `(escape to cancel)` hint |
| `rpc` | Same countdown as `setWidget` widget lines (one update/second), no spinner or key hint |
| `print` / `json` | No UI exists in these modes; the wait is logged once via `PI_GWDG_DEBUG=1` / `PI_GWDG_TRACE` instead |

## Footer Auto-Clear

After each normal response, the quota status in the footer is cleared after
`footerTimeoutSec` seconds (default 60). Each new response resets the timer,
giving you a full timeout from the latest activity. Set `footerTimeoutSec: 0`
to keep the status visible until the next response.

## Cross-Session Rate Limit Coordination

GWDG counts quota **per API key**, but pi's rate-limit state is **per process**.
Run three pi sessions against the same key and each one believes it owns the full
10s/hour/day allowances — each discovers otherwise only by burning its own
request on a 429.

The extension closes that gap by sharing rate-limit state between concurrent
sessions through a small JSON file. When any session hits a 429 it publishes the
reset; every other session reads it just before sending and waits out the limit
instead of rediscovering it. **On by default.**

```
session A ──429──▶ publishes reset ──▶ ┌──────────────────────┐
                                       │ $XDG_RUNTIME_DIR/    │
session B ─────── reads before send ──▶│   pi-gwdg/<hash>.json│
session C ─────── reads before send ──▶└──────────────────────┘
```

**Where it lives.** `$XDG_RUNTIME_DIR/pi-gwdg/<hash>.json` — tmpfs, so the
coordination costs no disk I/O and is cleared on reboot. When `XDG_RUNTIME_DIR`
is unset (non-systemd hosts, some containers, ssh without `pam_systemd`) it falls
back to `${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/extensions/gwdg-state/`. Override with `sharedStateDir` /
`PI_GWDG_SHARED_STATE_DIR`. `/dev/shm` is deliberately **not** used: it is mode
`1777`, so a predictable path there would let another local user pre-create the
file and receive our writes.

**Scoping.** The filename is a truncated SHA-256 of the endpoint host and the API
key, so sessions on different keys never suppress each other. The key itself
never appears in the path or the payload.

**Behaviour and limits:**

- The pre-flight check only ever **waits**, never cancels. If the shared reset
  lies beyond `maxRateLimitWaitSec`, the request is sent anyway and the normal
  429 cancel path handles the real response.
- It waits **at most once** per request, so a stream of busy peers cannot starve
  a session indefinitely. A limit that is still in force simply produces a 429,
  handled as usual.
- Waking peers are spread by up to `sharedStateJitterMs` (default 1000ms) so they
  do not all fire at the same instant and immediately re-exhaust the window.
- Every read and write is **fail-open**: a missing, corrupt, or unwritable state
  file degrades silently to the per-process behaviour described above.
- Same host, same user only. It does not coordinate across machines, across user
  accounts, or across container mount namespaces.
- Coordination does not *create* quota. If aggregate demand exceeds the limit,
  this turns scattered 429s into orderly waiting — a latency and noise win, not a
  throughput one.

`/gwdg-status` shows the resolved file path, any active peer limit, and how long
ago it was published. Turn the whole thing off with `sharedRateLimitState: false`,
`PI_GWDG_SHARED_STATE=0`, or the toggle in `/gwdg-settings`.

## Architecture (Summary)

The extension parses rate-limit headers from **successful** responses via
`after_provider_response`. For **429** responses it wraps `globalThis.fetch`
(a `fetch` interceptor installed at provider registration), because the
`openai-completions` API type uses the OpenAI SDK internally and the SDK throws
on non-2xx responses **before** the `onResponse` callback fires — so
`after_provider_response` never sees a 429.

The interceptor is scoped to the GWDG base URL. **Before** each request it runs
the shared-state pre-flight check described above, waiting out a limit a peer
session already hit. On a 429 it:

1. Extracts `x-ratelimit-*` / `retry-after` headers and computes the **true**
   provider reset (uncapped), and publishes it to the shared state file so peer
   sessions hold off too. The `retry-after` used here is a hint (see
   [above](#sub-day-reset-headers-are-not-countdowns)), so landing once is not
   guaranteed — the loop in step 3 re-decides on every fresh 429.
2. Decides `willWait` — see the two reasons in
   [rate-limit-internals.md](./rate-limit-internals.md#429-flow-fetch-interceptor):
   the reset must be within `maxRateLimitWaitSec`, and the *whole request* must
   still be within that budget.
3. Takes control of retry timing:
   - **Wait:** pauses for the true reset **inside the interceptor** using an
     abortable delay, then retries the request itself (looping if it gets a
     fresh 429). The wait is done here rather than by handing `Retry-After` to
     the SDK because the SDK's inter-retry sleep is not abortable — delegating it
     would make **ESC** laggy (the cancel would only take effect after the full
     wait elapsed). Doing it here lets ESC abort the wait immediately.
   - **Cancel:** deletes `Retry-After` and sets `x-should-retry: false` so
     pi-ai's retry layer (`retryProviderRequest`, which reads this header) does
     not retry.
4. Drives user feedback via the most recently captured UI context: the live
   countdown banner on the wait path, or (on the cancel path) the rewritten error
   message described below.

**The cancel report lives in the error message.** A countdown needs a surface
that can be repainted; a finished turn cannot be. So on the cancel path the
explanation goes where the turn actually ends — the errored assistant message,
whose raw `429: {…}` provider text is replaced with:

```
GWDG rate limited — quota exceeded. Quota resets in ~120 min (at 14:48), beyond the
~60 min max wait, so the request was cancelled instead of blocking on it.
Raise the budget with /gwdg-settings → maxRateLimitWaitSec (or
$PI_GWDG_MAX_RATE_LIMIT_WAIT_SEC); /gwdg-status shows the current quota.
```

No notification is emitted for that path, since it would duplicate the message.
Paths with no errored message of their own still notify: `/gwdg-simulate-ratelimit`
with the same wording (it demonstrates that exact decision), and the
`message_end`/`agent_end` fallback — a 429 that surfaced as a finished, errored
turn instead of being caught in flight — with its own, since nothing chose to skip
a wait there:

```
GWDG rate limited — quota exceeded. The request failed with a rate-limit error
before the wait-and-retry path could handle it. Quota resets in 60s (around 13:39)
— estimated, since the error path carries no headers.
/gwdg-status shows the current quota.
```

**All of this is scoped to the GWDG provider.** The interceptor matches on the
GWDG host, and the event-level fallbacks check the errored message's provider
(falling back to the active model's). This matters because rate-limit *text* looks
the same everywhere: without the check, another provider's 429 — pi's own
`FreeUsageLimitError`, say — would be reported as a GWDG quota problem and point
you at `maxRateLimitWaitSec`, which has nothing to do with it. The same scoping
keeps another provider's `x-ratelimit-*` headers out of `/gwdg-status`.

**Suppressing pi's auto-retry on cancel (GWDG only).** pi has a second retry
layer above the SDK — its agent-session auto-retry (`retry.maxRetries`, default
3, 2s/4s/8s backoff). It classifies a failure purely from the assistant
`errorMessage` text, so a cancelled 429 (message contains "429"/"rate limit")
would otherwise still be retried. The rewrite above is also what prevents that:
it contains **"quota exceeded"**, one of pi-ai's non-retryable patterns, so pi
classifies the message as non-retryable and skips its backoff loop — without
changing pi's global retry settings or affecting other providers (the rewrite is
scoped to the `gwdg` provider). This uses exactly the provider-scoped
`message_end` rewrite pattern the pi custom-provider docs prescribe (documented
there for context-overflow normalization). The wait path leaves the message
untouched, so pi's retry remains a backstop there.

| Event | Purpose |
|-------|---------|
| `after_provider_response` | Extract rate-limit headers from **successful** GWDG responses; update footer; emit event-bus events |
| `message_end` / `agent_end` | Observe a terminal GWDG `stopReason: "error"` (429) as a notification fallback; clear a stale banner; on the cancel path, rewrite the GWDG error message (user-facing report + auto-retry suppression) |
| `session_start` | Capture UI context early; install custom autocomplete provider for `/gwdg-settings <scope>` argument completion (`project`/`global`) |
| `session_shutdown` | Cancel footer auto-clear + banner timers; clear GWDG status indicator and banner widget; clear debug context |
