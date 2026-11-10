// Regression tests for the rate-limit header/model logic — the parts of this
// repo whose behaviour was established by live measurement (see
// docs/rate-limiting.md) and which are therefore easy to break silently.
//
// Runs against the compiled output: `npm test` builds first.
import test from "node:test";
import assert from "node:assert/strict";

import {
  extractRateLimitsFromHeaders,
  extractRetryAfter,
  parseBindingWindow,
} from "../dist/rate-limits.js";

// Headers exactly as the live API sent them 2026-11-10 (a 200 response).
// The month window is gone: it is absent from every 2026-11-10 sample, on both
// 200s and 429s. Keep a separate case for the legacy shape below.
const liveHeaders = {
  date: "Tue, 10 Nov 2026 14:26:27 GMT",
  server: "uvicorn",
  "x-ratelimit-limit-requests-10s": "3",
  "x-ratelimit-remaining-requests-10s": "2",
  "x-ratelimit-reset-requests-10s": "12",
  "x-ratelimit-limit-requests-hour": "900",
  "x-ratelimit-remaining-requests-hour": "765",
  "x-ratelimit-reset-requests-hour": "5612",
  "x-ratelimit-limit-requests-day": "21600",
  "x-ratelimit-remaining-requests-day": "20457",
  "x-ratelimit-reset-requests-day": "30812",
};

// The 2026-11-03 shape, still parsed so a returning month window keeps working.
const legacyMonthHeaders = {
  "x-ratelimit-limit-requests-month": "348000",
  "x-ratelimit-remaining-requests-month": "342902",
  "x-ratelimit-reset-requests-month": "2368814",
};

test("extractRateLimitsFromHeaders reads the live requests-* scheme verbatim", () => {
  const w = extractRateLimitsFromHeaders(liveHeaders);
  assert.deepEqual(w.tenSeconds, { limit: 3, remaining: 2, reset: 12 });
  assert.deepEqual(w.hour, { limit: 900, remaining: 765, reset: 5612 });
  assert.deepEqual(w.day, { limit: 21600, remaining: 20457, reset: 30812 });
  // No month window in the live shape: consumers must render it only if present.
  assert.equal(w.month, undefined);
});

test("extractRateLimitsFromHeaders still parses a legacy month window", () => {
  const w = extractRateLimitsFromHeaders({ ...liveHeaders, ...legacyMonthHeaders });
  assert.deepEqual(w.month, { limit: 348000, remaining: 342902, reset: 2368814 });
  assert.deepEqual(w.tenSeconds, { limit: 3, remaining: 2, reset: 12 });
});

test("extractRateLimitsFromHeaders works on a Headers instance", () => {
  const h = new Headers();
  for (const [k, v] of Object.entries(liveHeaders)) h.set(k, v);
  const w = extractRateLimitsFromHeaders(h);
  assert.equal(w.tenSeconds?.limit, 3);
  assert.equal(w.month, undefined);
});

test("extractRateLimitsFromHeaders ignores the retired plain-suffix scheme", () => {
  // Pre-2026-10 API shape; dropped on purpose.
  const w = extractRateLimitsFromHeaders({
    "x-ratelimit-limit-hour": "60",
    "x-ratelimit-remaining-hour": "59",
    "x-ratelimit-reset-hour": "1200",
  });
  assert.deepEqual(w, {});
});

test("extractRateLimitsFromHeaders skips a window that is only partially reported", () => {
  // No period: every window needs limit + remaining + reset. The former
  // calendar-boundary fallback is gone — it guessed UTC boundaries while the
  // server's day boundary is 23:00 UTC, so a guess was worse than a gap.
  const noReset = extractRateLimitsFromHeaders({
    "x-ratelimit-limit-requests-10s": "3",
    "x-ratelimit-remaining-requests-10s": "0",
  });
  assert.deepEqual(noReset, {});

  const noRemaining = extractRateLimitsFromHeaders({
    "x-ratelimit-limit-requests-hour": "900",
    "x-ratelimit-reset-requests-hour": "5612",
  });
  assert.deepEqual(noRemaining, {});
});

test("extractRetryAfter prefers retry-after, falls back to ratelimit-reset", () => {
  const withRetryAfter = extractRetryAfter({ "retry-after": "7" });
  assert.equal(withRetryAfter?.retryAfter, 7);

  const withReset = extractRetryAfter({ "ratelimit-reset": "12" });
  assert.equal(withReset?.retryAfter, 12);

  // retry-after wins when both are present, even if the reset is larger.
  const both = extractRetryAfter({ "retry-after": "3", "ratelimit-reset": "99" });
  assert.equal(both?.retryAfter, 3);

  assert.equal(extractRetryAfter({}), null);
  assert.equal(extractRetryAfter({ "retry-after": "0" }), null);
});

test("parseBindingWindow recognises every live 429 body shape", () => {
  /** @type {Array<[string, string | undefined]>} */
  const cases = [
    [
      '{"error":{"message":"Rate limit exceeded: user 10s request limit reached (3 of 3). Retry after 3 seconds."}}',
      "tenSeconds",
    ],
    [
      '{"error":{"message":"Rate limit exceeded: user hourly request limit reached (900 of 900). Retry after 7 seconds."}}',
      "hour",
    ],
    [
      '{"error":{"message":"Rate limit exceeded: user daily request limit reached (21600 of 21600). Retry after 12 seconds."}}',
      "day",
    ],
    [
      '{"error":{"message":"Rate limit exceeded: user monthly request limit reached (348000 of 348000). Retry after 30 seconds."}}',
      "month",
    ],
    ['{"error":{"message":"Rate limit exceeded: something else"}}', undefined],
    ["", undefined],
  ];
  for (const [body, expected] of cases) {
    assert.equal(parseBindingWindow(body), expected, body);
  }
});

test("slidingWindowResetSec: a full 10 s window frees its first slot at oldest+10", async () => {
  // Fresh module instance: accepted request history is module state.
  const mod = await import(`../dist/rate-limits.js?sliding=${Date.now()}`);
  const t0 = 1_000_000;
  mod.recordAcceptedRequest(t0);
  mod.recordAcceptedRequest(t0 + 120);
  mod.recordAcceptedRequest(t0 + 250);

  // Measured behaviour: after a burst the next admission waits for the OLDEST
  // accepted request, not the newest (10 s window, burst of 3). Values in seconds,
  // rounded up (a partial second is not a free slot): 9.7 s -> 10.
  assert.equal(mod.slidingWindowResetSec(10_000, 3, t0 + 300), 10);
  assert.equal(mod.slidingWindowResetSec(10_000, 3, t0 + 9_000), 1);
  assert.equal(mod.slidingWindowResetSec(10_000, 3, t0 + 10_000), 0);

  // Hour window still holds all three.
  assert.equal(mod.slidingWindowResetSec(3_600_000, 3, t0 + 10_000), 3590);

  // Limit-aware: 3 requests do NOT fill the live hour window (900), so a local
  // slot is free and the answer is 0 — the exhaustion behind such a 429 belongs
  // to another consumer of the key, and the interceptor has only the server hint.
  assert.equal(mod.slidingWindowResetSec(3_600_000, 900, t0 + 10_000), 0);
  // Same rule below the 10 s limit, and when the limit is unknown (0).
  assert.equal(mod.slidingWindowResetSec(10_000, 4, t0 + 9_000), 0);
  assert.equal(mod.slidingWindowResetSec(3_600_000, 0, t0 + 10_000), 0);

  // Nothing tracked → 0 (the footer's gate relies on this).
  const empty = await import(`../dist/rate-limits.js?empty=${Date.now()}`);
  assert.equal(empty.slidingWindowResetSec(10_000, 3, t0), 0);
});

test("slidingWindowResetSec: more accepted than the limit frees at the overflowing request", async () => {
  // Can happen when peers share the API key, or when the server admitted a burst
  // before the window filled. A slot frees when only `limit` requests remain, so
  // the request at index (count - limit) is the one that matters.
  const mod = await import(`../dist/rate-limits.js?over=${Date.now()}`);
  const t0 = 2_000_000;
  for (let i = 0; i < 5; i++) mod.recordAcceptedRequest(t0 + i * 1_000);

  // count 5, limit 3 -> the 3rd-oldest (t0+2s) must age out: +10 s from there.
  assert.equal(mod.slidingWindowResetSec(10_000, 3, t0 + 3_000), 9);
  // count 5, limit 5 -> exactly full, so the OLDEST (t0) is the one that frees.
  assert.equal(mod.slidingWindowResetSec(10_000, 5, t0 + 3_000), 7);
  assert.equal(mod.slidingWindowResetSec(10_000, 6, t0 + 3_000), 0);
});

test("slidingWindowResetSec: the hour window frees at the overflowing request + 1 h", async () => {
  const mod = await import(`../dist/rate-limits.js?hour=${Date.now()}`);
  const t0 = 5_000_000;
  mod.recordAcceptedRequest(t0);
  mod.recordAcceptedRequest(t0 + 600_000);

  // Two accepted against a limit of 2 fill the hour window; the oldest one is
  // what has to age out (10 s before it does, 10 s remain).
  assert.equal(mod.slidingWindowResetSec(3_600_000, 2, t0 + 3_590_000), 10);
  // Once it ages out (and nothing else is in the window) the slot is free.
  assert.equal(mod.slidingWindowResetSec(3_600_000, 2, t0 + 3_600_000), 0);
  // Against the live hour limit these two requests are nowhere near full.
  assert.equal(mod.slidingWindowResetSec(3_600_000, 900, t0 + 3_590_000), 0);
});
