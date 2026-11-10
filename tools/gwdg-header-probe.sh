#!/usr/bin/env bash
# GWDG rate-limit header probe — re-verification tool for the claims in
# docs/rate-limiting.md. Zero deps (bash + curl); needs $GWDG_API_KEY.
#
# Last full re-verification: 2026-11-10 (windows 10s/hour/day, no month).
#
#   ./gwdg-header-probe.sh sample [n] [gap]   dump the live windows + binding window, n times
#   ./gwdg-header-probe.sh burst [n]          n rapid requests: 10 s limiter shape
#   ./gwdg-header-probe.sh window [r] [int]   clean 10 s-shape test: 3 fills after a boundary, `int`s probes
#   ./gwdg-header-probe.sh honour [rounds]    burst, sleep retry-after, retry: is it truthful?
#   ./gwdg-header-probe.sh idle [sec]         sample, wait, sample: hour window ageing
#   ./gwdg-header-probe.sh exhaust-hour       drain until an hour-bound 429 (SLOW, see warning)
#
# Every request is one call to meta-llama-3.1-8b-instruct with max_tokens 1, so
# a full run costs a few hundred day/month requests. 429s are free: measured
# 2026-11-03, a rejected request consumes no hour/day/month quota.
#
# WARNING (exhaust-hour): a pi session that itself runs through the GWDG
# provider shares this quota. Draining the hour window 429s the agent's OWN
# requests for up to an hour — run it only from a session on another provider.
#
# Two sources of confusion to keep in mind: (a) the session that invokes this
# script already spent a request on the turn that runs it, inside the same
# 3-requests/10 s window — hence the settle wait before every command; (b) any
# further turn traffic interleaves with a long run and silently shifts the
# counts. Keep a measurement inside one invocation.
set -u

: "${GWDG_API_KEY:?GWDG_API_KEY must be set}"
URL="${GWDG_PROBE_URL:-https://chat-ai.academiccloud.de/v1/chat/completions}"
MODEL="${GWDG_PROBE_MODEL:-meta-llama-3.1-8b-instruct}"

# One request. Prints: status, the live windows, retry-after/x-should-retry, the
# binding window named in a 429 body (the same string parseBindingWindow keys on),
# and the wall clock. Prints the body text too when the request was not a 200.
post() {
  local tag="${1:-req}" hdr body st
  hdr=$(mktemp) || return 1
  body=$(mktemp) || return 1
  curl -sS -D "$hdr" -o "$body" -X POST "$URL" \
    -H "Authorization: Bearer $GWDG_API_KEY" -H "Content-Type: application/json" \
    -d "{\"model\":\"$MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}],\"max_tokens\":1}"
  st=$(head -1 "$hdr" | awk '{print $2}')

  local limits=("10s" hour day) w
  local -A lim rem rst
  for w in "${limits[@]}"; do
    lim[$w]=$(grep -i "^x-ratelimit-limit-requests-$w:" "$hdr" | awk '{print $2}' | tr -d '\r')
    rem[$w]=$(grep -i "^x-ratelimit-remaining-requests-$w:" "$hdr" | awk '{print $2}' | tr -d '\r')
    rst[$w]=$(grep -i "^x-ratelimit-reset-requests-$w:" "$hdr" | awk '{print $2}' | tr -d '\r')
  done
  # The month window was dropped by the API (2026-11-10: absent on both 200s and
  # 429s). Print it only if a server ever sends it again.
  local month
  month=$(grep -i '^x-ratelimit-limit-requests-month:' "$hdr" | awk '{print $2}' | tr -d '\r')

  # Callers inspect these; a 200 body is a whole completion and carries no signal.
  LAST_STATUS=$st
  LAST_RETRY_AFTER=$(grep -i '^retry-after:' "$hdr" | awk '{print $2}' | tr -d '\r')
  LAST_BODY=$(tr -d '\n' < "$body" | cut -c1-300)

  # Which window actually bound. Only a 429 body says so ("user <window> request
  # limit reached (L of L)"), and it is the only dependable statement — the
  # extension's parseBindingWindow keys on exactly this string, so a wording
  # change must show up here. Same mapping as extensions/rate-limits.ts.
  LAST_BINDING=-
  case "$(tr '[:upper:]' '[:lower:]' <<<"$LAST_BODY")" in
    *"user 10s request limit"*) LAST_BINDING=10s ;;
    *"user hourly request limit"*|*"user hour request limit"*) LAST_BINDING=hour ;;
    *"user daily request limit"*|*"user day request limit"*) LAST_BINDING=day ;;
    *"user monthly request limit"*|*"user month request limit"*) LAST_BINDING=month ;;
  esac

  printf '%s status=%-3s 10s=%s/%s(rst %s) hour=%s/%s(rst %s) day=%s/%s(rst %s)%s retry-after=%s x-should-retry=%s binding=%s at=%s\n' \
    "$tag" "$st" \
    "${rem[10s]:--}" "${lim[10s]:--}" "${rst[10s]:--}" \
    "${rem[hour]:--}" "${lim[hour]:--}" "${rst[hour]:--}" \
    "${rem[day]:--}" "${lim[day]:--}" "${rst[day]:--}" \
    "${month:+ month=$month}" \
    "${LAST_RETRY_AFTER:--}" \
    "$(grep -i '^x-should-retry:' "$hdr" | awk '{print $2}' | tr -d '\r' | sed 's/^$/-/')" \
    "$LAST_BINDING" \
    "$(date -u +%H:%M:%S.%3N)"

  if [ "$st" != "200" ]; then
    printf '    body: %s\n' "$LAST_BODY"
  fi
  rm -f "$hdr" "$body"
}

# Give the caller's own 10 s window back before the real work starts: the pi turn
# that invoked this script spent one request moments ago, in the very
# 3-requests/10 s bucket the script is about to measure.
settle() {
  local secs="${GWDG_PROBE_SETTLE:-10}"
  [ "$secs" -gt 0 ] || return 0
  echo "settling ${secs}s so the caller's own turn request leaves the 10 s window"
  sleep "$secs"
}

cmd_sample() {
  local n="${1:-6}" gap="${2:-0}" i
  for i in $(seq 1 "$n"); do post "sample$i"; if [ "$gap" -gt 0 ]; then sleep "$gap"; fi; done
}

cmd_burst() {
  local n="${1:-8}" i
  for i in $(seq 1 "$n"); do post "burst$i"; done
}

# Clean 10 s-shape test. Fills 3 requests just AFTER a wall boundary, then probes
# every second for 12 s. A wall-clock bucket frees the window only at the NEXT
# boundary (~+10 s, i.e. probe10); rate-shaping (one admission per window/limit)
# admits one far earlier (~+3-4 s). Run it as a single invocation so that no turn
# traffic of the calling session interleaves with it.
cmd_window() {
  local rounds="${1:-2}" interval="${2:-1}" r i now wait_ns
  for r in $(seq 1 "$rounds"); do
    now=$(date +%s%N)
    wait_ns=$(( 10000000000 - (now % 10000000000) + 500000000 ))
    [ "$wait_ns" -ge 10000000000 ] && wait_ns=$(( wait_ns - 10000000000 ))
    sleep "$(awk -v ns="$wait_ns" 'BEGIN{printf "%.3f", ns/1e9}')"
    echo "--- round $r: 3 fills 0.5 s after the boundary, then probes every ${interval}s ---"
    for i in 1 2 3; do post "fill$i"; done
    for i in $(seq 1 24); do sleep "$interval"; post "probe$i"; done
    sleep 2
  done
}

cmd_honour() {
  local rounds="${1:-3}" r i ra
  for r in $(seq 1 "$rounds"); do
    echo "--- round $r ---"
    sleep 12   # let the 10 s window clear
    for i in 1 2 3; do post "fill$i"; done
    post "hit"
    [ "$LAST_STATUS" = "429" ] || { echo "  no 429 on the hit — 10 s window not exhausted"; continue; }
    ra=$LAST_RETRY_AFTER
    if [ -n "$ra" ]; then
      echo "  sleeping retry-after=${ra}s (+0.3 s slack)"
      sleep "$ra"; sleep 0.3
      post "after-retry-after"
    else
      echo "  hit 429 without retry-after"
    fi
  done
}

cmd_idle() {
  local secs="${1:-60}"
  post "before-idle"
  echo "  idling ${secs}s with no requests (hour counter should RISE if the window slides)"
  sleep "$secs"
  post "after-idle"
}

cmd_exhaust_hour() {
  local i=0 max="${1:-1200}" ra
  echo "draining the hour window; stop when a 429 names a window other than 10s (~35 min, ~630 requests)"
  echo "after that point this session's own turns 429 until drain requests age out (~1 h)"
  while [ "$i" -lt "$max" ]; do
    i=$((i + 1))
    post "drain$i"
    if [ "$LAST_STATUS" = "429" ]; then
      if ! grep -qi '10s request limit' <<<"$LAST_BODY"; then
        echo "!!! non-10s 429 after $i requests — headers and body above are the answer"
        ra=${LAST_RETRY_AFTER:-0}
        echo "    retry-after=${ra:-none}"
        echo "    body: $LAST_BODY"
        if [ "${ra:-0}" -gt 0 ] && [ "$ra" -le 3600 ]; then
          echo "    => resetSec=$ra <= maxRateLimitWaitSec 3600: the interceptor would WAIT and retry, never reach the cancel path"
        else
          echo "    => retry-after absent or beyond 3600: the interceptor cancels (or falls back to the window scan)"
        fi
        return 0
      fi
      ra=${LAST_RETRY_AFTER:-3}
      sleep "$ra"
    fi
  done
  echo "gave up after $i requests without a non-10s 429"
}

case "${1:-sample}" in
  sample)       shift || true; settle; cmd_sample "$@" ;;
  burst)        shift || true; settle; cmd_burst "$@" ;;
  window)       shift || true; settle; cmd_window "$@" ;;
  honour)       shift || true; settle; cmd_honour "$@" ;;
  idle)         shift || true; settle; cmd_idle "$@" ;;
  exhaust-hour) shift || true; settle; cmd_exhaust_hour "$@" ;;
  *)            sed -n '2,20p' "$0"; exit 2 ;;
esac
