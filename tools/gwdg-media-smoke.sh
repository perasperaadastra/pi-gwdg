#!/usr/bin/env bash
# GWDG Image AI + embeddings smoke test — one generation, one edit, one
# embedding batch, straight against the live endpoints with curl (deliberately
# not through pi: this answers "is the service, the key and the payload fine",
# independent of the extension).
#
# Needs bash, curl and python3 (JSON/base64/PNG handling). ffmpeg is not needed:
# the edit uses the image generated a moment earlier.
#
# Last verified against the live service: 2026-12-07 (flux ~2 s, edit 11-15 s,
# embeddings 0.17 s; output floored to multiples of 16, height capped at 1080).
#
#   ./gwdg-media-smoke.sh                 generate 1024x1024, edit it, embed 2 texts
#   ./gwdg-media-smoke.sh --size 1904x1072
#   ./gwdg-media-smoke.sh --out /tmp/x --keep
#
# The checks that matter (they encode measured behaviour, see docs/media.md):
#   - generated PNG dimensions are multiples of 16 and at most 1920x1080
#   - the edit endpoint answers with raw image bytes, not JSON
#   - an embedding is 4096 float dimensions, L2-normalised
# Exit status: 0 only when every requested step passed.
set -u

: "${GWDG_API_KEY:?GWDG_API_KEY must be set}"

BASE="${GWDG_BASE_URL:-https://chat-ai.academiccloud.de/v1}"
KEY="${GWDG_API_KEY}"
SIZE="1024x1024"
OUT=""
KEEP=""
SKIP_EMBED=""

while [ $# -gt 0 ]; do
  case "$1" in
    --size) SIZE="${2:?--size needs a value}"; shift 2 ;;
    --out) OUT="${2:?--out needs a directory}"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    --skip-embed) SKIP_EMBED=1; shift ;;
    -h|--help) sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1 (try --help)" >&2; exit 2 ;;
  esac
done

command -v python3 >/dev/null 2>&1 || { echo "python3 is required" >&2; exit 2; }
if [ -z "$OUT" ]; then
  OUT=$(mktemp -d) || exit 1
  [ -n "$KEEP" ] || trap 'rm -rf "$OUT"' EXIT
fi
mkdir -p "$OUT" || exit 1

FAILED=0
pass() { echo "  PASS  $*"; }
fail() { echo "  FAIL  $*" >&2; FAILED=1; }

echo "GWDG media smoke test"
echo "  base: $BASE"
echo "  out:  $OUT"
echo

# ---------------------------------------------------------------------------
# 1. Text to image
# ---------------------------------------------------------------------------

echo "1) text to image (flux, $SIZE)"
GEN=$(curl -sS -D "$OUT/gen.hdr" -o "$OUT/gen.json" \
  -w '%{http_code} %{time_starttransfer}' \
  -X POST "$BASE/images/generations" \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d "{\"prompt\":\"a red fox in a snowy forest, watercolor\",\"model\":\"flux\",\"size\":\"$SIZE\",\"n\":1,\"response_format\":\"b64_json\"}")
GEN_CODE=$(echo "$GEN" | awk '{print $1}')
GEN_T=$(echo "$GEN" | awk '{print $2}')
echo "  HTTP $GEN_CODE after ${GEN_T}s"

if [ "$GEN_CODE" = "200" ]; then
  PARSED=$(python3 - "$OUT/gen.json" "$OUT/fox.png" <<'PY'
import base64, json, struct, sys
src, dst = sys.argv[1], sys.argv[2]
payload = json.load(open(src))
items = payload.get("data") or []
if not items or not items[0].get("b64_json"):
    print("ERR no b64_json in the response"); sys.exit(1)
raw = base64.b64decode(items[0]["b64_json"])
open(dst, "wb").write(raw)
if raw[:8] != b"\x89PNG\r\n\x1a\n":
    print("ERR payload is not a PNG"); sys.exit(1)
width, height = struct.unpack(">II", raw[16:24])
print(f"{width} {height} {len(raw)}")
PY
)
  if echo "$PARSED" | grep -q '^ERR'; then
    fail "$PARSED"
  else
    W=$(echo "$PARSED" | awk '{print $1}'); H=$(echo "$PARSED" | awk '{print $2}'); B=$(echo "$PARSED" | awk '{print $3}')
    echo "  PNG $W x $H, $B bytes -> $OUT/fox.png"
    [ $((W % 16)) -eq 0 ] && [ $((H % 16)) -eq 0 ] && pass "both sides are multiples of 16" || fail "$W x $H is not a multiple of 16 on both sides (docs claim it is)"
    [ "$W" -le 1920 ] && [ "$H" -le 1080 ] && pass "within the 1920x1080 cap" || fail "exceeds the documented caps"
  fi
else
  fail "generation returned HTTP $GEN_CODE: $(head -c 300 "$OUT/gen.json")"
fi
grep -iE '^x-ratelimit-remaining-requests-(10s|hour|day):' "$OUT/gen.hdr" | tr -d '\r' | sed 's/^/  /'
echo

# ---------------------------------------------------------------------------
# 2. Image to image
# ---------------------------------------------------------------------------

echo "2) image to image (image-edit-2511)"
if [ -f "$OUT/fox.png" ]; then
  EDIT=$(curl -sS -D "$OUT/edit.hdr" -o "$OUT/fox-purple.png" \
    -w '%{http_code} %{time_starttransfer} %{content_type}' \
    -X POST "$BASE/images/edits" \
    -H "Authorization: Bearer $KEY" \
    -H "inference-service: image-edit-2511" \
    -F "prompt=make the sky purple" \
    -F "image=@$OUT/fox.png" \
    -F "num_inference_steps=5")
  EDIT_CODE=$(echo "$EDIT" | awk '{print $1}')
  EDIT_T=$(echo "$EDIT" | awk '{print $2}')
  EDIT_TYPE=$(echo "$EDIT" | awk '{print $3}')
  echo "  HTTP $EDIT_CODE after ${EDIT_T}s, content-type $EDIT_TYPE"
  if [ "$EDIT_CODE" = "200" ]; then
    EDIT_SIZE=$(python3 - "$OUT/fox-purple.png" <<'PY'
import struct, sys
raw = open(sys.argv[1], "rb").read()
if raw[:8] != b"\x89PNG\r\n\x1a\n":
    print("ERR not a PNG"); sys.exit(1)
w, h = struct.unpack(">II", raw[16:24])
print(f"{w} {h} {len(raw)}")
PY
)
    case "$EDIT_TYPE" in
      image/*) pass "answered with image bytes, not JSON" ;;
      *) fail "content-type $EDIT_TYPE — expected image/*" ;;
    esac
    if echo "$EDIT_SIZE" | grep -q '^ERR'; then
      fail "$EDIT_SIZE"
    else
      echo "  PNG $(echo "$EDIT_SIZE" | awk '{print $1}') x $(echo "$EDIT_SIZE" | awk '{print $2}'), $(echo "$EDIT_SIZE" | awk '{print $3}') bytes -> $OUT/fox-purple.png"
      echo "  note: the edit backend picks its own resolution from the input aspect ratio"
      pass "edit produced an image"
    fi
  else
    fail "edit returned HTTP $EDIT_CODE: $(head -c 200 "$OUT/fox-purple.png")"
  fi
else
  fail "skipped: no generated image to edit"
fi
echo

# ---------------------------------------------------------------------------
# 3. Embeddings
# ---------------------------------------------------------------------------

if [ -n "$SKIP_EMBED" ]; then
  echo "3) embeddings (skipped)"
else
  echo "3) embeddings (e5-mistral-7b-instruct, 2 texts)"
  EMB=$(curl -sS -o "$OUT/emb.json" -w '%{http_code} %{time_starttransfer}' \
    -X POST "$BASE/embeddings" \
    -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
    -d '{"input":["the food was delicious","the waiter was rude"],"model":"e5-mistral-7b-instruct","encoding_format":"float"}')
  EMB_CODE=$(echo "$EMB" | awk '{print $1}')
  EMB_T=$(echo "$EMB" | awk '{print $2}')
  echo "  HTTP $EMB_CODE after ${EMB_T}s"
  if [ "$EMB_CODE" = "200" ]; then
    EMB_OUT=$(python3 - "$OUT/emb.json" <<'PY'
import json, math, sys
payload = json.load(open(sys.argv[1]))
rows = payload.get("data") or []
if len(rows) != 2:
    print(f"ERR expected 2 embeddings, got {len(rows)}"); sys.exit(1)
a, b = (row["embedding"] for row in rows)
dim = len(a)
norm = math.sqrt(sum(x * x for x in a))
cos = sum(x * y for x, y in zip(a, b)) / (norm * math.sqrt(sum(y * y for y in b)))
print(f"{dim} {norm:.4f} {cos:.4f} {payload.get('usage', {}).get('prompt_tokens')}")
PY
)
    if echo "$EMB_OUT" | grep -q '^ERR'; then
      fail "$EMB_OUT"
    else
      DIM=$(echo "$EMB_OUT" | awk '{print $1}'); NORM=$(echo "$EMB_OUT" | awk '{print $2}')
      COS=$(echo "$EMB_OUT" | awk '{print $3}'); TOK=$(echo "$EMB_OUT" | awk '{print $4}')
      echo "  $DIM dims, norm $NORM, cosine $COS, $TOK prompt tokens"
      [ "$DIM" = "4096" ] && pass "4096 dimensions" || fail "expected 4096 dimensions, got $DIM"
      python3 -c "import sys; sys.exit(0 if abs($NORM - 1) < 0.01 else 1)" && pass "vector is L2-normalised" || fail "norm $NORM is not ~1"
    fi
  else
    fail "embeddings returned HTTP $EMB_CODE: $(head -c 200 "$OUT/emb.json")"
  fi
fi
echo

if [ "$FAILED" -eq 0 ]; then
  echo "OK — all checks passed ($OUT)"
  exit 0
fi
echo "FAILED — see the FAIL lines above ($OUT)" >&2
exit 1
