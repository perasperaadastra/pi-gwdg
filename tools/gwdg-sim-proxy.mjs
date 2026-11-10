#!/usr/bin/env node
/**
 * gwdg-sim-proxy — a zero-dependency relay proxy for testing the pi-gwdg
 * rate-limit / 429 handling without actually exhausting your real quota.
 *
 * What it does
 * ------------
 * - Transparently forwards every request (including streaming SSE chat
 *   completions and the Authorization header) to the real GWDG endpoint.
 * - Rewrites the rate-limit headers on *successful* responses so the numbers
 *   look scarier than reality: `x-ratelimit-limit-requests-*` and
 *   `x-ratelimit-remaining-requests-*` are divided by RATELIMIT_DIVISOR
 *   (default 2 = "cut in half").
 * - Injects synthetic HTTP 429 responses on demand, shaped like a real GWDG
 *   rate-limit error (status 429, `retry-after` and `x-should-retry: true`
 *   headers, `x-ratelimit-*-requests-*` window headers with remaining 0, and
 *   the live error body). The body names the binding window
 *   (`user <window> request limit reached (L of L)`) because that string — not
 *   `retry-after` — is what the extension's `parseBindingWindow` uses to decide
 *   whether to wait or cancel; SIM_WINDOW picks which window it names.
 *
 * 429 injection modes (env SIM_MODE):
 *   off      (default) — pure relay, only header halving. Trigger 429s manually
 *                        via the control endpoint (see below).
 *   firstN   — the first SIM_FIRST chat requests of the session return a 429
 *              (default 1), then everything succeeds. Deterministic: the first
 *              prompt's request 429s, pi retries, retry passes. No timing race.
 *   everyN   — every SIM_EVERY-th chat request returns a 429 (default N=3).
 *   bucket   — a token bucket of SIM_LIMIT tokens (default 3). Each chat request
 *              spends one; when empty, returns 429 until SIM_RESET_SEC seconds
 *              (default 30) have passed, then refills.
 *
 * Manual control (works in any mode, great for triggering mid-session):
 *   curl -X POST localhost:$PORT/__sim/429     # arm a one-shot 429 for the next request
 *   curl -X POST localhost:$PORT/__sim/reset   # reset counters / disarm
 *   curl        localhost:$PORT/__sim/status   # inspect current state
 *
 * Env vars:
 *   PORT               (default 8787)
 *   UPSTREAM           (default https://chat-ai.academiccloud.de)
 *   RATELIMIT_DIVISOR  (default 2)
 *   SIM_MODE           off | firstN | everyN | bucket   (default off)
 *   SIM_FIRST          (firstN mode, default 1)
 *   SIM_EVERY          (everyN mode, default 3)
 *   SIM_LIMIT          (bucket mode, default 3)
 *   SIM_RESET_SEC      (429 retry-after / reset seconds, default 30)
 *   SIM_WINDOW         10s | hour | day (window named in the 429 body, default 10s)
 *
 * Point pi at it by adding to `.pi/gwdg.json` in your project:
 *   { "baseUrl": "http://localhost:8787/v1" }
 * (then restart pi, or /gwdg-refresh). Your real GWDG_API_KEY is forwarded
 * upstream unchanged.
 *
 * Test it with the extension loaded from the working tree, not from the
 * installed package — `pi -e <dir>` adds a SECOND instance next to an installed
 * pi-gwdg and every handler then runs twice:
 *   pi -ne -e ./pi-gwdg -p "say ok"      # -ne drops discovered packages
 */
import http from "node:http";
import https from "node:https";
import { URL } from "node:url";

const PORT = Number(process.env.PORT ?? 8787);
const UPSTREAM = new URL(process.env.UPSTREAM ?? "https://chat-ai.academiccloud.de");
const DIVISOR = Math.max(1, Number(process.env.RATELIMIT_DIVISOR ?? 2));
const SIM_MODE = process.env.SIM_MODE ?? "off";
const SIM_EVERY = Math.max(1, Number(process.env.SIM_EVERY ?? 3));
const SIM_LIMIT = Math.max(0, Number(process.env.SIM_LIMIT ?? 3));
const SIM_FIRST = Math.max(1, Number(process.env.SIM_FIRST ?? 1));
const SIM_RESET_SEC = Math.max(1, Number(process.env.SIM_RESET_SEC ?? 30));
// Which window the synthetic 429 body names. The live bodies read
// "user 10s request limit reached (3 of 3). Retry after N seconds." for the
// 10s window and "user hourly request limit reached (900 of 900)..." for the
// hour window; day/month are unmeasured and reuse the hourly wording pattern.
const SIM_WINDOW = (() => {
  const raw = (process.env.SIM_WINDOW ?? "10s").toLowerCase();
  return ["10s", "hour", "day"].includes(raw) ? raw : "10s";
})();
const WINDOW_LABEL = { "10s": "10s", hour: "hourly", day: "daily" };
const WINDOW_LIMIT = { "10s": 3, hour: 900, day: 21600 };

// --- Simulation state -------------------------------------------------------
let requestCount = 0;          // counts chat/completions requests
let firstNServed = 0;          // firstN mode: how many 429s served so far
let armedOneShot = false;      // manual one-shot 429
let bucketTokens = SIM_LIMIT;  // bucket mode
let bucketResetAt = 0;         // ms timestamp when bucket refills

function log(...args) {
  console.error(`[sim-proxy]`, ...args);
}

function isChatRequest(reqUrl) {
  return /\/chat\/completions\/?$/.test(reqUrl.split("?")[0]);
}

/** Decide whether this request should be answered with a synthetic 429. */
function shouldInject429(reqUrl) {
  // Only ever inject on chat requests — never on model-list / warmup calls, so
  // a one-shot reliably lands on your prompt's request (not pi's startup calls).
  if (!isChatRequest(reqUrl)) return { hit: false };

  if (armedOneShot) {
    armedOneShot = false;
    return { hit: true, reason: "one-shot" };
  }

  // Deterministic: the first SIM_FIRST chat requests of the session get a 429,
  // then everything succeeds. Retries land on request #2+, which pass — so the
  // turn completes after pi's built-in backoff. Zero timing ambiguity.
  if (SIM_MODE === "firstN") {
    if (firstNServed < SIM_FIRST) {
      firstNServed += 1;
      return { hit: true, reason: `firstN (${firstNServed}/${SIM_FIRST})` };
    }
    return { hit: false };
  }

  if (SIM_MODE === "everyN") {
    requestCount += 1;
    if (requestCount % SIM_EVERY === 0) return { hit: true, reason: `everyN (#${requestCount})` };
    return { hit: false };
  }

  if (SIM_MODE === "bucket") {
    const now = Date.now();
    if (bucketTokens <= 0 && now < bucketResetAt) {
      return { hit: true, reason: "bucket empty" };
    }
    if (bucketTokens <= 0 && now >= bucketResetAt) {
      bucketTokens = SIM_LIMIT; // refill
      log(`bucket refilled to ${SIM_LIMIT}`);
    }
    bucketTokens -= 1;
    if (bucketTokens < 0) {
      bucketTokens = 0;
      bucketResetAt = now + SIM_RESET_SEC * 1000;
      return { hit: true, reason: "bucket drained" };
    }
    return { hit: false };
  }

  return { hit: false };
}

/** Write a synthetic 429 that mimics a real GWDG rate-limit response. */
function send429(res, resetSec) {
  // Verbatim live shape (2026-11-10): the "user <window> request limit
  // reached (L of L)" phrasing is the only dependable statement about which
  // window bound, so it must match what the server sends.
  const limit = WINDOW_LIMIT[SIM_WINDOW];
  const body = JSON.stringify({
    error: {
      message:
        `Rate limit exceeded: user ${WINDOW_LABEL[SIM_WINDOW]} request limit reached ` +
        `(${limit} of ${limit}). Retry after ${resetSec} seconds.`,
      type: "rate_limit_exceeded",
      param: null,
      code: "rate_limit_exceeded",
    },
  });
  const nowSec = Math.floor(Date.now() / 1000);
  // Reset headers as the live API computes them: 10s = seconds to the next 10 s
  // wall boundary + 10; hour = seconds to the next calendar hour + 3600 (its
  // target is the boundary AFTER the next one); day = exact delta to 23:00Z
  // (server-local midnight). The extension ignores the sub-day values on purpose,
  // so this is about feeding it the right shape, not the right wait.
  const reset10s = 10 + (10 - (nowSec % 10));
  const resetHour = 3600 + (3600 - (nowSec % 3600));
  const resetDay = ((23 * 3600 - (nowSec % 86400) + 86400) % 86400) || 86400;
  // The window the body names is the one that actually bound, so it is the
  // exhausted one; the others are not (the live 429 keeps reporting the full
  // header set, with remaining 0 only for the binding window).
  const remainingFor = (window) => (window === SIM_WINDOW ? 0 : WINDOW_LIMIT[window] - 2);
  const headers = {
    "content-type": "application/json",
    // Live scheme (verified 2026-11-10): per-window headers carry a `-requests`
    // infix and the shortest window is 10s — there is no minute window, and the
    // month window is gone entirely. The footer computes sub-day resets
    // client-side and ignores the reset values below.
    "x-ratelimit-limit-requests-10s": String(WINDOW_LIMIT["10s"]),
    "x-ratelimit-remaining-requests-10s": String(remainingFor("10s")),
    "x-ratelimit-reset-requests-10s": String(reset10s),
    "x-ratelimit-limit-requests-hour": String(WINDOW_LIMIT.hour),
    "x-ratelimit-remaining-requests-hour": String(remainingFor("hour")),
    "x-ratelimit-reset-requests-hour": String(resetHour),
    "x-ratelimit-limit-requests-day": String(WINDOW_LIMIT.day),
    "x-ratelimit-remaining-requests-day": String(remainingFor("day")),
    "x-ratelimit-reset-requests-day": String(resetDay),
    // No month window: the live API stopped sending one (2026-11-10, absent on
    // both 200s and 429s). The extension keeps the field as legacy-optional.
    "x-ratelimit-scope": "user",
    // The live API sends `x-should-retry: true` on 429s; the extension's cancel
    // path overwrites it with false, the wait path re-fetches in-process.
    "x-should-retry": "true",
    "content-length": Buffer.byteLength(body),
  };
  // The standard `Retry-After` header is what pi-ai's retryProviderRequest
  // reads for its retry delay. Set SIM_NO_RETRY_AFTER=1 to omit it and emit
  // only the x-ratelimit-*-requests-* headers — this exercises the
  // extension's reset synthesis from window data. Default: include it.
  if (process.env.SIM_NO_RETRY_AFTER !== "1") {
    headers["retry-after"] = String(resetSec);
  }
  res.writeHead(429, headers);
  res.end(body);
}

/** Halve (divide by DIVISOR) the numeric rate-limit headers on a real response. */
function rewriteHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    const k = key.toLowerCase();
    const isCount =
      /^x-ratelimit-(limit|remaining)-requests-(10s|hour|day|month)$/.test(k);
    if (isCount && value !== undefined) {
      const raw = Array.isArray(value) ? value[0] : value;
      const n = Number(raw);
      if (Number.isFinite(n)) {
        out[key] = String(Math.floor(n / DIVISOR));
        continue;
      }
    }
    out[key] = value;
  }
  return out;
}

// --- Control endpoints ------------------------------------------------------
function handleControl(req, res) {
  const path = req.url.replace(/\?.*$/, "");
  if (path === "/__sim/429" && req.method === "POST") {
    armedOneShot = true;
    log("armed one-shot 429 for the next request");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, armed: true }));
    return true;
  }
  if (path === "/__sim/reset" && req.method === "POST") {
    armedOneShot = false;
    requestCount = 0;
    firstNServed = 0;
    bucketTokens = SIM_LIMIT;
    bucketResetAt = 0;
    log("state reset");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return true;
  }
  if (path === "/__sim/status") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        mode: SIM_MODE,
        divisor: DIVISOR,
        window: SIM_WINDOW,
        resetSec: SIM_RESET_SEC,
        requestCount,
        firstNServed,
        armedOneShot,
        bucketTokens,
        bucketResetInSec: bucketResetAt ? Math.max(0, Math.ceil((bucketResetAt - Date.now()) / 1000)) : 0,
        upstream: UPSTREAM.origin,
      }, null, 2),
    );
    return true;
  }
  return false;
}

// --- Proxy ------------------------------------------------------------------
const server = http.createServer((req, res) => {
  if (req.url.startsWith("/__sim")) {
    if (handleControl(req, res)) return;
  }

  const inject = shouldInject429(req.url);
  if (inject.hit) {
    log(`→ 429 (${inject.reason}) ${req.method} ${req.url}`);
    // Drain the request body so the client's write side closes cleanly.
    req.resume();
    send429(res, SIM_RESET_SEC);
    return;
  }

  // Forward upstream, preserving method/path/headers/body.
  const upstreamHeaders = { ...req.headers };
  upstreamHeaders.host = UPSTREAM.host; // vhost must match the real endpoint

  const upstreamReq = https.request(
    {
      protocol: UPSTREAM.protocol,
      hostname: UPSTREAM.hostname,
      port: UPSTREAM.port || 443,
      method: req.method,
      path: req.url,
      headers: upstreamHeaders,
      servername: UPSTREAM.hostname, // SNI
    },
    (upstreamRes) => {
      const rewritten = rewriteHeaders(upstreamRes.headers);
      res.writeHead(upstreamRes.statusCode ?? 502, rewritten);
      upstreamRes.pipe(res); // stream SSE/body straight through
    },
  );

  upstreamReq.on("error", (err) => {
    log("upstream error:", err.message);
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json" });
    }
    res.end(JSON.stringify({ error: { message: `proxy upstream error: ${err.message}` } }));
  });

  req.pipe(upstreamReq); // stream request body upstream
});

server.listen(PORT, () => {
  log(`listening on http://localhost:${PORT}  →  ${UPSTREAM.origin}`);
  log(`mode=${SIM_MODE} divisor=${DIVISOR} resetSec=${SIM_RESET_SEC}` +
    (SIM_MODE === "everyN" ? ` every=${SIM_EVERY}` : "") +
    (SIM_MODE === "bucket" ? ` limit=${SIM_LIMIT}` : ""));
  log(`point pi at:  "baseUrl": "http://localhost:${PORT}/v1"  (in .pi/gwdg.json)`);
});
