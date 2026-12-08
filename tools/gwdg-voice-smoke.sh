#!/usr/bin/env bash
# GWDG Voice AI smoke test — one upload, end to end, straight to the endpoint
# with curl (deliberately not through pi: this answers "is the service, the key
# and the upload fine", independent of the extension).
# Zero deps beyond bash + curl (+ ffmpeg for the generated tone).
#
# Last verified against the live service: 2026-12-07 (warm ~0.5-1.5 s,
# cold 37-51 s for a 1 s file, 429 body shape).
#
#   ./gwdg-voice-smoke.sh                     1 s tone, whisper-large-v2, text
#   ./gwdg-voice-smoke.sh --file talk.m4a     transcribe a real recording
#   ./gwdg-voice-smoke.sh --json --diarize    the structured form with speakers
#   ./gwdg-voice-smoke.sh --model whisper-large-v3 --srt
#
# What this checks that the test suite cannot: the key, the endpoint and the
# dispatcher against the real service. The unit tests use a scripted fetch.
#
# Read the timing line: over ~50000 ms the request was close to pi's
# httpIdleTimeoutMs (60000 here), which is the ceiling the extension's own
# undici dispatcher exists to lift. Over 60000 ms it *was* lifted — a plain
# fetch would have died with "Headers Timeout Error".
set -u

: "${GWDG_API_KEY:?GWDG_API_KEY must be set}"

BASE="${GWDG_VOICE_URL:-https://saia.gwdg.de/v1}"
KEY="${GWDG_VOICE_API_KEY:-$GWDG_API_KEY}"
MODEL="whisper-large-v2"
FORMAT="text"
DIARIZE="false"
FILE=""
TASK="transcribe"

while [ $# -gt 0 ]; do
  case "$1" in
    --model) MODEL="${2:?--model needs a value}"; shift 2 ;;
    --file) FILE="${2:?--file needs a value}"; shift 2 ;;
    --json) FORMAT="verbose_json"; shift ;;
    --srt) FORMAT="srt"; shift ;;
    --vtt) FORMAT="vtt"; shift ;;
    --diarize) DIARIZE="true"; shift ;;
    --translate) TASK="translate"; shift ;;
    -h|--help) sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1 (try --help)" >&2; exit 2 ;;
  esac
done

WORK=""
cleanup() { [ -n "$WORK" ] && rm -rf "$WORK"; }
trap cleanup EXIT

if [ -z "$FILE" ]; then
  command -v ffmpeg >/dev/null 2>&1 || { echo "ffmpeg is needed to generate the test tone, or pass --file" >&2; exit 2; }
  WORK=$(mktemp -d) || exit 1
  FILE="$WORK/pi-voice-smoke.wav"
  ffmpeg -hide_banner -loglevel error -f lavfi -i "sine=frequency=440:duration=1" -ar 16000 -ac 1 "$FILE" -y || exit 1
  ORIGIN="generated (1 s sine)"
else
  ORIGIN="given"
fi
[ -f "$FILE" ] || { echo "no such file: $FILE" >&2; exit 1; }

ENDPOINT="$BASE/audio/$([ "$TASK" = "translate" ] && echo translations || echo transcriptions)"
SIZE=$(wc -c <"$FILE" | tr -d ' ')

echo "GWDG Voice AI smoke test"
echo "  endpoint: $ENDPOINT"
echo "  key:      set ($([ -n "${GWDG_VOICE_API_KEY:-}" ] && echo GWDG_VOICE_API_KEY || echo GWDG_API_KEY))"
echo "  file:     $FILE ($SIZE bytes, $ORIGIN)"
echo "  request:  model=$MODEL format=$FORMAT diarize=$DIARIZE"
echo

HDR=$(mktemp) || exit 1
BODY=$(mktemp) || exit 1
# The same fields the extension sends (voice.ts buildForm).
RESULT=$(curl -sS -D "$HDR" -o "$BODY" \
  -w '%{http_code} %{time_starttransfer} %{time_total}' \
  -X POST "$ENDPOINT" \
  -H "Authorization: Bearer $KEY" \
  -F "file=@$FILE" \
  -F "model=$MODEL" \
  -F "response_format=$FORMAT" \
  -F "diarize=$DIARIZE")
STATUS=$(echo "$RESULT" | awk '{print $1}')
TTFB=$(echo "$RESULT" | awk '{print $2}')
TOTAL=$(echo "$RESULT" | awk '{print $3}')

# Milliseconds, for the warning thresholds below.
TTFB_MS=$(awk -v s="$TTFB" 'BEGIN { printf "%d", s * 1000 }')

echo "HTTP $STATUS  ttfb=$(awk -v s="$TTFB" 'BEGIN { printf "%.2f", s }')s total=$(awk -v s="$TOTAL" 'BEGIN { printf "%.2f", s }')s"
grep -iE '^retry-after:|^x-should-retry:|^x-ratelimit-(limit|remaining)-requests-(10s|hour|day):' "$HDR" | tr -d '\r' | sed 's/^/  /'
echo "  body: $(head -c 400 "$BODY" | tr -d '\n')"
echo

if [ "$TTFB_MS" -ge 60000 ]; then
  echo "note: this request outlived pi's default idle timeout (60 s). Through pi it"
  echo "      only survives thanks to the extension's own undici dispatcher — if the"
  echo "      tool ever fails at ~60 s, check the /gwdg-status 'long jobs' field."
elif [ "$TTFB_MS" -ge 50000 ]; then
  echo "note: close to the 60 s idle ceiling — a slower queue would hit it."
fi

[ "$STATUS" = "200" ] || { echo "FAIL: expected HTTP 200" >&2; exit 1; }
echo "OK"
