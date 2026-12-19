#!/usr/bin/env bash
# Smoke test a deployed stack: health, readiness, and (with an API key) that the key works. With "demo" as the third
# argument, for a stack that uses the bundled stand-in for GitHub, also the main flow: connect, read two months of runs,
# and check the costs, the findings and a price the team sets itself.
# Usage: scripts/smoke.sh <base-url> [api-key] [demo]
set -euo pipefail
BASE="${1:?usage: smoke.sh <base-url> [api-key] [demo]}"
KEY="${2:-}"
DEMO="${3:-}"
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

[ "$(status "$BASE/healthz")" = 200 ] || fail "healthz"
[ "$(status "$BASE/readyz")" = 200 ] || fail "readyz"
[ "$(status "$BASE/v1/report")" = 401 ] || fail "costs were served without a key"

if [ -n "$KEY" ]; then
  AUTH=(-H "authorization: Bearer $KEY" -H "content-type: application/json")
  send() { curl -sf -X "$1" "$BASE$2" "${AUTH[@]}" "${@:4}" -d "$3"; }
  get() { curl -sf "$BASE$1" "${AUTH[@]}"; }
  wait_for() { for _ in $(seq 1 60); do get "$1" | grep -Eq "$2" && return 0; sleep 1; done; fail "$3: $(get "$1" | head -c 2000)"; }
  get /v1/report | grep -q '"costUsd":' || fail "report"

  if [ "$DEMO" = demo ]; then
    RUNNER=nscloud-ubuntu-22.04-amd64-4x16
    [ "$(status -X PUT "$BASE/v1/github" "${AUTH[@]}" -d '{"org":"northpeak","token":"not-a-real-token"}')" = 400 ] || fail "a bad token was saved"
    send PUT /v1/github '{"org":"northpeak","token":"demo-github-token"}' >/dev/null || fail "connect GitHub"
    wait_for /v1/github '"name":"storefront"' "repositories not listed"
    wait_for /v1/report '"reposStillReading":0' "history not read"
    get /v1/report | grep -Eq '"costUsd":[1-9]' || fail "no cost"
    get /v1/report | grep -Eq '"previousCostUsd":[1-9]' || fail "no comparison"
    for kind in superseded reruns runaway short_jobs arm; do
      get /v1/report | grep -q "\"kind\":\"$kind\"" || fail "no $kind finding"
    done
    ID=$(get "/v1/workflows?limit=1" | grep -o '"id":[0-9]*' | head -1 | grep -o '[0-9]*')
    get "/v1/workflows/$ID" | grep -q '"medianSeconds":' || fail "workflow detail"
    send PUT /v1/rates "{\"runner\":\"$RUNNER\",\"usdPerMinute\":null}" || fail "clear a price"
    get /v1/report | grep -Eq '"unpricedMinutes":[1-9]' || fail "minutes without a price are not reported"
    send PUT /v1/rates "{\"runner\":\"$RUNNER\",\"usdPerMinute\":0.01}" || fail "set a price"
    get /v1/report | grep -q '"unpricedMinutes":0' || fail "a new price did not reach the report"
  fi
fi
echo "smoke ok: $BASE"
