#!/usr/bin/env bash
set -euo pipefail

repo=$(cd "$(dirname "$0")/.." && pwd)
scratch=$(mktemp -d)
server=''
cleanup() {
  if [[ -n "$server" ]]; then
    kill "$server" 2>/dev/null || true
    wait "$server" 2>/dev/null || true
  fi
  rm -rf "$scratch"
}
trap cleanup EXIT

port=${SMOKE_PORT:-14747}
origin="http://127.0.0.1:$port"
token_file="$scratch/.local/state/opencode-dashboard/access-token"
HOME="$scratch" XDG_STATE_HOME="$scratch/state" DASHBOARD_PORT="$port" DASHBOARD_PERMISSION_REPLIES=0 \
  node --experimental-strip-types "$repo/src/standalone.ts" >"$scratch/server.log" 2>&1 &
server=$!

for attempt in {1..50}; do
  if [[ -s "$token_file" ]]; then break; fi
  if ! kill -0 "$server" 2>/dev/null; then break; fi
  sleep 0.1
done
if [[ ! -s "$token_file" ]]; then
  cat "$scratch/server.log" >&2
  exit 1
fi

request() { curl --silent --show-error --max-time 5 --output "$scratch/body" --write-out '%{http_code}' "$@"; }
expect() {
  local expected=$1 actual
  shift
  actual=$(request "$@")
  if [[ "$actual" != "$expected" ]]; then
    printf 'Expected HTTP %s, got HTTP %s\n' "$expected" "$actual" >&2
    exit 1
  fi
}

expect 200 "$origin/login"
expect 200 "$origin/theme.css"
expect 401 "$origin/api/dashboard"
expect 403 -H 'Host: example.invalid' "$origin/login"
expect 303 -H "Origin: $origin" --cookie-jar "$scratch/cookies" --data-urlencode "token@$token_file" "$origin/auth/exchange"
expect 200 --cookie "$scratch/cookies" "$origin/"
grep -q '/assets/.*\.js' "$scratch/body"
expect 200 --cookie "$scratch/cookies" "$origin/api/dashboard"
expect 403 --cookie "$scratch/cookies" -H "Origin: $origin" -H 'Content-Type: application/json' \
  --data '{}' "$origin/api/permissions/reply"
expect 303 --cookie "$scratch/cookies" -H "Origin: $origin" -X POST "$origin/auth/logout"
expect 401 --cookie "$scratch/cookies" "$origin/api/dashboard"
printf 'Loopback HTTP smoke test passed.\n'
