/**
 * Rate limit tracking for GWDG provider.
 *
 * Extracts rate limit info from response headers and maintains
 * a module-level singleton tracking the most recent rate limit state.
 *
 * Debug logging is gated through config's isDebugEnabled() so it
 * respects both config file and PI_GWDG_DEBUG env var.
 */

import { debug as dbg } from "./debug.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RateLimitState {
  /** Unix ms when the rate limit resets */
  resetTimestamp: number;
  /** Seconds until reset (from retry-after header) */
  retryAfter: number;
}

/** Emitted on every provider response */
export interface ProviderRateLimitEvent {
  /** Provider name, e.g. "gwdg" */
  provider: string;
  /** HTTP status code from the response */
  status: number;
  /** When this event was emitted (Date.now()) */
  timestamp: number;
  /** Per-window quota snapshot */
  windows: RateLimitWindows;
  /** Active rate limit state, or null if not rate limited */
  retryAfter: RateLimitState | null;
}

/** Emitted on 429 (non-null retryAfter guaranteed) */
export interface ProviderRateLimitedEvent extends ProviderRateLimitEvent {
  /** Non-null — rate limit is active */
  retryAfter: RateLimitState;
  /** True if retry-after was from an explicit header, false if backfilled */
  isRetryAfter: boolean;
}

/** Per-window quota snapshot (optional, for /gwdg-status display) */
export interface RateLimitWindows {
  /** 10-second burst window sent by the live API (x-ratelimit-*-requests-10s).
   *  Reset is seconds until the window resets. */
  tenSeconds?: { limit: number; remaining: number; reset: number };
  hour?: { limit: number; remaining: number; reset: number };
  day?: { limit: number; remaining: number; reset: number };
  /** Legacy-optional: the API sent this window until at least 2026-11-03 and
   *  stopped by 2026-11-10. Every consumer renders it only when present. */
  month?: { limit: number; remaining: number; reset: number };
}

export interface ProviderRateLimit {
  /** Active rate limit, or null if not rate limited */
  retryAfter: RateLimitState | null;
  /** Latest known quota snapshot */
  windows: RateLimitWindows;
}

// ---------------------------------------------------------------------------
// Module-level state (singleton)
// ---------------------------------------------------------------------------

let currentRateLimit: ProviderRateLimit = { retryAfter: null, windows: {} };

export function getRateLimitState(): ProviderRateLimit {
  return currentRateLimit;
}

export function setRateLimitState(state: Partial<ProviderRateLimit>): void {
  if (state.retryAfter !== undefined) {
    dbg("setRateLimitState: setting retryAfter=%j", state.retryAfter);
    currentRateLimit.retryAfter = state.retryAfter;
  }
  if (state.windows !== undefined) {
    dbg("setRateLimitState: setting windows=%j", state.windows);
    currentRateLimit.windows = state.windows;
  }
}

/** Clear retry-after state (rate limit expired) */
export function clearRetryAfter(): void {
  dbg("clearRetryAfter: clearing active rate limit state");
  currentRateLimit.retryAfter = null;
}

// ---------------------------------------------------------------------------
// Header extraction
// ---------------------------------------------------------------------------

/**
 * RateLimitWindows key → live header suffix.
 *
 * Live GWDG API (re-verified 2026-11-10) sends per-window headers as
 *   x-ratelimit-{limit,remaining,reset}-requests-{10s,hour,day}
 * The shortest window is 10 seconds; there is no minute window. Earlier
 * header schemes (plain `x-ratelimit-limit-hour` etc.) were dropped when the
 * API changed.
 *
 * `month` is kept as a **legacy-optional** window: the API sent it until at
 * least 2026-11-03 and stopped by 2026-11-10 (absent on 200s and 429s alike).
 * Nothing depends on it being present — every consumer renders it only when set
 * — so this row costs nothing and keeps a returning month window working.
 */
const WINDOW_KEYS: ReadonlyArray<readonly [key: keyof RateLimitWindows, suffix: string]> = [
  ["tenSeconds", "requests-10s"],
  ["hour", "requests-hour"],
  ["day", "requests-day"],
  ["month", "requests-month"],
];

/**
 * Extract per-window rate limit info from response headers.
 *
 * Live GWDG returns headers like:
 *   x-ratelimit-limit-requests-10s: 3
 *   x-ratelimit-remaining-requests-10s: 0
 *   x-ratelimit-reset-requests-10s: 12
 *   x-ratelimit-limit-requests-hour: 900
 *   ... (same shape for day, plus day/month when the API sends them), and
 *   x-ratelimit-scope: user on 429s.
 *
 * Every window carries an explicit per-window reset header (a delta in
 * seconds). A window whose reset is missing is skipped: the live API always
 * sends all three, and the former calendar-boundary fallback assumed UTC
 * boundaries that do not match the server's local calendar (23:00 UTC
 * midnight), so guessing was worse than omitting. The API's earlier
 * plain-suffix scheme (x-ratelimit-limit-hour etc.) is no longer accepted.
 */
export function extractRateLimitsFromHeaders(headers: Headers | Record<string, string | string[] | undefined>): RateLimitWindows {
  const windows: RateLimitWindows = {};
  dbg("extractRateLimitsFromHeaders: parsing headers");

  // Helper: get a header value as a number (case-insensitive)
  const getHeader = (name: string): number | undefined => {
    let val: string | string[] | undefined;

    if (typeof (headers as any).get === "function") {
      val = (headers as Headers).get(name) ?? undefined;
    } else {
      val = (headers as Record<string, string | string[] | undefined>)[name];
    }

    if (val === undefined || val === null) return undefined;
    const str = Array.isArray(val) ? val[0] : val;
    const n = Number(str);
    return Number.isFinite(n) ? n : undefined;
  };

  // Extract per-window limits
  for (const [key, suffix] of WINDOW_KEYS) {
    const limit = getHeader(`x-ratelimit-limit-${suffix}`);
    const remaining = getHeader(`x-ratelimit-remaining-${suffix}`);
    const reset = getHeader(`x-ratelimit-reset-${suffix}`);

    // Skip a window that is only partially reported (or not at all).
    if (limit === undefined || remaining === undefined || reset === undefined) continue;

    (windows as any)[key] = { limit, remaining, reset };
  }

  return windows;
}

/**
 * The window that actually binds, parsed from the 429 body.
 *
 * Live bodies (2026-11-10, verbatim):
 *   "Rate limit exceeded: user 10s request limit reached (3 of 3). Retry after 1 seconds."
 * and the hour-bound shape measured 2026-11-03:
 *   "Rate limit exceeded: user hourly request limit reached (900 of 900). Retry after 7 seconds."
 * `retry-after` is small either way (the hour-bound 429 carried retry-after: 7),
 * and the sub-day reset headers are wall-clock formulas, so this string is the
 * only dependable statement about which window rejected the request.
 */
export function parseBindingWindow(bodyText: string): keyof RateLimitWindows | undefined {
  const m = bodyText.match(/\buser\s+(10s|hourly|hour|daily|day|monthly|month)\s+request\s+limit\b/i);
  if (!m) return undefined;
  switch (m[1].toLowerCase()) {
    case "10s":
      return "tenSeconds";
    case "hourly":
    case "hour":
      return "hour";
    case "daily":
    case "day":
      return "day";
    default:
      return "month";
  }
}

/**
 * Extract retry-after info from response headers.
 *
 * Checks `retry-after` header first (seconds), falling back to `ratelimit-reset` (seconds).
 * Returns null if neither header is present or parseable.
 */
export function extractRetryAfter(headers: Headers | Record<string, string | string[] | undefined>): RateLimitState | null {
  dbg("extractRetryAfter: searching for retry-after or ratelimit-reset headers");
  const getHeader = (name: string): number | undefined => {
    let val: string | string[] | undefined;

    if (typeof (headers as any).get === "function") {
      val = (headers as Headers).get(name) ?? undefined;
    } else {
      val = (headers as Record<string, string | string[] | undefined>)[name];
    }

    if (val === undefined || val === null) return undefined;
    const str = Array.isArray(val) ? val[0] : val;
    const n = Number(str);
    return Number.isFinite(n) ? n : undefined;
  };

  // Try retry-after first
  const retryAfterSec = getHeader("retry-after") ?? getHeader("Retry-After");
  if (retryAfterSec !== undefined && retryAfterSec > 0) {
    dbg("extractRetryAfter: found retry-after=%ds", retryAfterSec);
    return {
      retryAfter: retryAfterSec,
      resetTimestamp: Date.now() + retryAfterSec * 1000,
    };
  }

  // Fallback to ratelimit-reset
  const resetSec = getHeader("ratelimit-reset");
  if (resetSec !== undefined && resetSec > 0) {
    dbg("extractRetryAfter: fallback ratelimit-reset=%ds", resetSec);
    return {
      retryAfter: resetSec,
      resetTimestamp: Date.now() + resetSec * 1000,
    };
  }

  dbg("extractRetryAfter: no retry-after or ratelimit-reset header found, returning null");
  return null;
}

// ---------------------------------------------------------------------------
// Client-side sliding-window tracking
// ---------------------------------------------------------------------------

/**
 * The live sub-day reset headers are NOT countdowns. Measured live (2026-10-29,
 * re-verified 2026-11-03 and again 2026-11-10):
 *
 *   x-ratelimit-reset-requests-10s  = seconds to the next 10 s wall boundary + 10
 *     (2026-11-10: 12 at 14:26:27Z, 15 at 14:29:06Z — always a 10 s multiple
 *     10–20 s ahead)
 *   x-ratelimit-reset-requests-hour = seconds to the next calendar hour + 3600 —
 *     i.e. its target is the boundary AFTER the next one (2026-11-03: 7193 at
 *     13:00:07Z → 15:00:00Z; 2026-11-10: 5612 at 14:26:28Z → 16:00:00Z)
 *   x-ratelimit-reset-requests-day = EXACT delta to the server-local calendar
 *     boundary (23:00 UTC = local midnight; 30812 at 14:26:28Z)
 *   x-ratelimit-reset-requests-month = the same shape, but the window itself is
 *     GONE from live responses since 2026-11-10 (see WINDOW_KEYS).
 *
 * The limiters behind them (measured 2026-11-03: ~150 scripted probes plus a
 * 1200-request drain over 50 min):
 *   - 10 s and hour are **sliding windows over accepted requests**. The 10 s
 *     window is the clearest: after a 3-request burst the next admission came
 *     only 10 s after the OLDEST accepted request, while under sustained traffic
 *     successful requests settled into one per `window/limit` ≈ 3.3 s for 50 min
 *     straight (with `retry-after` tracking that 3–4 s). Sliding behaviour also
 *     explains `remaining-10s` reading 0 across period boundaries — a window that
 *     is kept full never empties.
 *   - hour behaves the same way (rem-hour rose +4 during 60 s of no traffic,
 *     net-flat under steady traffic; +1 increments per ageing request 2026-10-29).
 *   - day behaves the same way too: it ages out, so it is NOT the plain counter
 *     earlier notes called it (2026-11-10 16:47Z: remaining fell by 1 across 2
 *     accepted requests and by 8 across 9, i.e. one unit restored in each phase,
 *     ~6 h before the 23:00Z reset). The day *reset header* is still an exact
 *     calendar delta — that is about the header, not about when a slot frees.
 *   - a 429 consumes no hour/day quota (counters frozen across six consecutive
 *     429s), so retry loops are cheap.
 *   - `retry-after` (1–8 s observed, only on 429) is a hint at the next admitted
 *     slot: 3–4 s — i.e. `window/limit` — under sustained traffic, but sometimes
 *     smaller than the true wait after a burst (honouring it exactly still drew a
 *     fresh 429 in 2 of 3 measured rounds; 2026-11-10 saw four in a row at 4 s,
 *     3 s, 3 s, 3 s). The interceptor keeps it as the wait on purpose — an extra
 *     round costs no hour/day quota, so retrying as early as the server says is
 *     cheaper than padding the wait to this session's own slot, which is only the
 *     fallback for a 429 that carries no hint.
 *   - the hint is small for EVERY window (an hour-bound 429 carried 7 s), which is
 *     why the binding window has to come from the 429 body and why an hour-bound
 *     429 is not retried on the hint at all unless this session's own requests are
 *     what filled the hour window.
 */
const acceptedRequests: number[] = [];

/** Record a GWDG request the server accepted (status < 400). */
export function recordAcceptedRequest(nowMs: number = Date.now()): void {
  acceptedRequests.push(nowMs);
  const cutoff = nowMs - 3600_000; // longest tracked window
  while (acceptedRequests.length > 0 && acceptedRequests[0] < cutoff) acceptedRequests.shift();
}

/**
 * Seconds until this session's next slot frees inside a sliding window; 0 when a
 * slot is free right now. `windowMs` is 10_000 (burst) or 3_600_000 (hour),
 * `limit` is that window's limit from the headers (3, 900, …).
 *
 * The limit matters, and not only for the countdown:
 *
 *   - count < limit → this session's own accepted requests cannot be what filled
 *     the window, so a local slot is free and the answer is 0. An exhausted window
 *     is then somebody else's usage of the same API key, and no local number can
 *     say when it frees (the interceptor then has only the server's hint).
 *   - count ≥ limit → the window stays full until only `limit` requests remain, so
 *     a slot frees when the request that OVERFLOWS the window ages out, not when
 *     the oldest one does. After a burst of exactly `limit` requests that is the
 *     oldest one (measured: the next admission came 10 s after the OLDEST
 *     accepted request).
 *
 * Under sustained own traffic this degenerates to ≈ one inter-request gap (the
 * window stays full and a slot frees every `window/limit`), which is why the footer
 * only shows it while the window is exhausted.
 *
 * Rounded UP to the next whole second: a partial second is not a free slot, and the
 * value ends up in user-facing text ("resets in 10s", never "9.621s") and in the
 * shared-state timestamp.
 */
export function slidingWindowResetSec(windowMs: number, limit: number, nowMs: number = Date.now()): number {
  const cutoff = nowMs - windowMs;
  const inWindow = acceptedRequests.filter((t) => t >= cutoff);
  // Unknown limit: no statement about a free local slot is possible.
  if (!(limit > 0) || inWindow.length < limit) return 0;
  const frees = inWindow[inWindow.length - limit];
  return Math.ceil(Math.max(0, (frees + windowMs - nowMs) / 1000));
}
