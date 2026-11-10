// End-to-end tests for the 429 fetch interceptor — the part of the repo that
// cannot be unit-tested through the pure helpers, because its behaviour lives in
// the wait/cancel decisions and in the Response it hands back.
//
// No network and no pi: `globalThis.fetch` is a scripted fake installed BEFORE
// the extension registers (the interceptor captures whatever fetch is current),
// and the ExtensionAPI is a no-op proxy that records event handlers so the
// message_end rewrite can be driven directly.
//
// Runs against the compiled output: `npm test` builds first.
import test from "node:test";
import assert from "node:assert/strict";

const HOST = "chat-ai.academiccloud.de";
const HOUR_BODY = JSON.stringify({
  error: { message: "Rate limit exceeded: user hourly request limit reached (900 of 900). Retry after 1 seconds." },
});
const DAY_BODY = JSON.stringify({
  error: { message: "Rate limit exceeded: user daily request limit reached (21600 of 21600). Retry after 1 seconds." },
});
const TEN_BODY = JSON.stringify({
  error: { message: "Rate limit exceeded: user 10s request limit reached (3 of 3). Retry after 1 seconds." },
});

/** Live 2026-11-10 429 header set (see test/rate-limits.test.mjs for the 200 shape). */
function rateLimitHeaders({ remaining10s = 2, remainingHour = 898, remainingDay = 21598, retryAfter = "1" } = {}) {
  const h = new Headers({
    "content-type": "application/json",
    // Transport-level framing of the ORIGINAL (gzipped) body: the interceptor
    // rebuilds the response and must not carry these over.
    "content-encoding": "gzip",
    "content-length": "37",
    "x-ratelimit-limit-requests-10s": "3",
    "x-ratelimit-remaining-requests-10s": String(remaining10s),
    "x-ratelimit-reset-requests-10s": "12",
    "x-ratelimit-limit-requests-hour": "900",
    "x-ratelimit-remaining-requests-hour": String(remainingHour),
    "x-ratelimit-reset-requests-hour": "5612",
    "x-ratelimit-limit-requests-day": "21600",
    "x-ratelimit-remaining-requests-day": String(remainingDay),
    "x-ratelimit-reset-requests-day": "30812",
    "retry-after": retryAfter,
    "x-should-retry": "true",
    "x-ratelimit-scope": "user",
  });
  return h;
}

const json = (body, status = 200) => new Response(body, {
  status,
  headers: { "content-type": "application/json" },
});

const realFetch = globalThis.fetch;
/** Queue of responses for the scripted upstream; each fetch shifts one. */
let plan = [];
const calls = [];
globalThis.fetch = async (input) => {
  calls.push(typeof input === "string" ? input : input.url);
  const next = plan.shift();
  return next ? next() : json('{"data":[]}');
};

process.env.GWDG_API_KEY = process.env.GWDG_API_KEY ?? "test-key";
process.env.PI_GWDG_SHARED_STATE = "0";              // no state file I/O
process.env.PI_GWDG_MAX_RATE_LIMIT_WAIT_SEC = "2";   // 2 s budget: exhaustion is quick
delete process.env.PI_GWDG_DEBUG;                    // keep `npm test` output clean
delete process.env.PI_GWDG_TRACE;

const { default: factory } = await import("../dist/index.js");

const handlers = new Map();
const registered = {};
const pi = new Proxy({}, {
  get(_target, prop) {
    if (prop === "on") return (name, handler) => { handlers.set(name, handler); return () => {}; };
    if (prop === "registerProvider") return (name, config) => { registered[name] = config; };
    if (prop === "events") return { emit() {}, on() { return () => {}; } };
    return () => {};
  },
  has() { return false; },
});

await factory(pi);

/** Minimal ExtensionContext for the GWDG provider; only what the handlers touch. */
const ctx = {
  mode: "rpc",
  cwd: process.cwd(),
  model: { provider: "gwdg" },
  ui: { theme: { fg: (_color, text) => text }, setStatus() {}, notify() {}, setWidget() {}, addAutocompleteProvider() {} },
};

test.after(() => {
  globalThis.fetch = realFetch;
});

test("the extension registers and wraps globalThis.fetch", () => {
  assert.ok(registered.gwdg, "provider registered");
  assert.deepEqual(registered.gwdg.api, "openai-completions");
  assert.notEqual(globalThis.fetch, realFetch, "fetch must be wrapped");
});

test("10 s-bound 429: waits retry-after, retries in-process, returns the 200", async () => {
  plan = [
    () => new Response(TEN_BODY, { status: 429, headers: rateLimitHeaders({ remaining10s: 0, retryAfter: "1" }) }),
    () => json('{"ok":true}'),
  ];
  calls.length = 0;
  const started = Date.now();
  const res = await globalThis.fetch(`https://${HOST}/v1/chat/completions`, { method: "POST" });
  const elapsed = Date.now() - started;

  assert.equal(res.status, 200);
  assert.equal(await res.text(), '{"ok":true}');
  assert.equal(calls.length, 2, "one wait, one retry");
  assert.ok(elapsed >= 900, `expected the ~1 s retry-after wait, got ${elapsed}ms`);
});

test("hour-bound 429 with no own history: loops on the hint until the budget runs out", async () => {
  // 2 s budget, 1 s hint -> two waits fit, the third round would overrun.
  // The window is exhausted by another consumer of the key, so no local slot
  // exists and `retry-after` is the only bound.
  plan = Array.from({ length: 5 }, () =>
    () => new Response(HOUR_BODY, { status: 429, statusText: "Too Many Requests", headers: rateLimitHeaders({ remainingHour: 0, retryAfter: "1" }) }));
  calls.length = 0;
  const res = await globalThis.fetch(`https://${HOST}/v1/chat/completions`, { method: "POST" });

  assert.equal(res.status, 429, "the budget stops the loop");
  assert.equal(res.headers.get("x-should-retry"), "false", "pi-ai must not retry it");
  assert.equal(res.headers.get("retry-after"), null, "retry-after is deleted on the cancel path");
  assert.equal(res.headers.get("content-encoding"), null, "decoded body must not claim gzip");
  assert.equal(res.headers.get("content-length"), null, "stale length must be dropped");
  const body = await res.text();
  assert.equal(body, HOUR_BODY, "the provider body survives the rebuild");
  assert.equal(calls.length, 3, "two waits plus the cancelled round");

  // The report for this cancel: individual resets were within budget, the budget as a
  // whole was not — that wording, the marker and the retry-suppression phrase are all
  // load-bearing (see docs/rate-limit-internals.md).
  const rewritten = handlers.get("message_end")({
    message: { role: "assistant", provider: "gwdg", stopReason: "error", errorMessage: `429: ${body}`, content: [] },
  }, ctx)?.message?.errorMessage;
  assert.ok(rewritten, "the errored turn must be rewritten");
  assert.ok(rewritten.includes("GWDG rate limited — quota exceeded"), rewritten);
  // Required by pi-ai's non-retryable pattern list: keeps the agent-session
  // auto-retry from re-running the doomed request.
  assert.ok(rewritten.includes("quota exceeded"), rewritten);
  assert.ok(rewritten.includes("retrying past the budget"), rewritten);
  assert.ok(rewritten.includes("hourly window (limit 900/h)"), rewritten);
  assert.ok(rewritten.includes("Provider response: 429: "), rewritten);
});

test("hour-bound 429 held elsewhere: the peer-held round cap stops the loop early", async () => {
  // Budget 2 s, hint 0.05 s: the budget alone would allow ~40 rounds, so what stops
  // this loop is the peer-held round cap (10 retries), not the budget. A window this
  // session cannot fill cannot be freed by retrying either.
  plan = Array.from({ length: 20 }, () =>
    () => new Response(HOUR_BODY, { status: 429, headers: rateLimitHeaders({ remainingHour: 0, retryAfter: "0.05" }) }));
  calls.length = 0;
  const res = await globalThis.fetch(`https://${HOST}/v1/chat/completions`, { method: "POST" });

  assert.equal(res.status, 429);
  assert.equal(res.headers.get("x-should-retry"), "false");
  assert.equal(calls.length, 11, "initial request + 10 retries");

  // Self-contained: this request is the one that set the cancel detail, so the test
  // does not depend on state left behind by the previous ones.
  const rewritten = handlers.get("message_end")({
    message: {
      role: "assistant",
      provider: "gwdg",
      stopReason: "error",
      errorMessage: `429: ${await res.text()}`,
      content: [],
    },
  }, ctx)?.message?.errorMessage;

  assert.ok(rewritten, "the errored turn must be rewritten");
  // The budget was NOT what stopped it, so the report must not claim it was.
  assert.ok(rewritten.includes("after 10 retries"), rewritten);
  assert.ok(rewritten.includes("spending the rest of the"), rewritten);
  assert.ok(!rewritten.includes("retrying past the budget"), rewritten);
  assert.ok(rewritten.includes("hourly window (limit 900/h)"), rewritten);
});

test("day-bound 429 waits on the hint, never on the hours-long header", async () => {
  // A session cannot fill 21600/day through a 3-per-10 s limiter, so a day-bound 429
  // is peer-held by construction: the day reset header (exact calendar delta, ~6 h
  // here) must NOT become the wait, or every day-bound 429 would cancel on budget
  // while the server is saying seconds. Budget 2 s + a 0.05 s hint: the round cap
  // stops it after 10 retries, and the report names the daily window.
  plan = Array.from({ length: 20 }, () =>
    () => new Response(DAY_BODY, { status: 429, headers: rateLimitHeaders({ remainingDay: 0, retryAfter: "0.05" }) }));
  calls.length = 0;
  const res = await globalThis.fetch(`https://${HOST}/v1/chat/completions`, { method: "POST" });

  assert.equal(res.status, 429);
  assert.equal(calls.length, 11, "initial request + 10 retries, not one per header hour");

  const rewritten = handlers.get("message_end")({
    message: { role: "assistant", provider: "gwdg", stopReason: "error", errorMessage: `429: ${await res.text()}`, content: [] },
  }, ctx)?.message?.errorMessage;
  assert.ok(rewritten, "the errored turn must be rewritten");
  assert.ok(rewritten.includes("daily window (limit 21600/day)"), rewritten);
  // The header reset (30812 s) must not appear as the wait or the budget story.
  assert.ok(!rewritten.includes("~9 h"), rewritten);
  assert.ok(rewritten.includes("after 10 retries"), rewritten);
});

test("agent_end drops a cancel that no message consumed", async () => {
  // Cancel once more, then let the turn end WITHOUT the message_end rewrite
  // (a cancelled request that ends as "aborted" never consumes the flag).
  plan = Array.from({ length: 5 }, () =>
    () => new Response(HOUR_BODY, { status: 429, headers: rateLimitHeaders({ remainingHour: 0, retryAfter: "1" }) }));
  const res = await globalThis.fetch(`https://${HOST}/v1/chat/completions`, { method: "POST" });
  assert.equal(res.status, 429);

  handlers.get("agent_end")({ type: "agent_end", messages: [] }, ctx);

  // A later, unrelated GWDG rate-limit error must not inherit the stale report (nor
  // the retry suppression that comes with it).
  const out = handlers.get("message_end")({
    message: { role: "assistant", provider: "gwdg", stopReason: "error", errorMessage: "429: some later failure", content: [] },
  }, ctx);
  assert.equal(out, undefined, "stale cancel state must not rewrite a later error");
});

test("a foreign host's 429 is passed through untouched", async () => {
  plan = [() => new Response("nope", { status: 429, headers: { "retry-after": "3" } })];
  const res = await globalThis.fetch("https://example.invalid/v1/chat/completions", { method: "POST" });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "3");
  assert.equal(await res.text(), "nope");
});
