#!/bin/sh
# Starts tailscaled in userspace mode, runs `tailscale up` when signed out so the sign-in
# link appears in the log, prints `tailscale serve` output immediately, and logs
# `Tailscale ready: https://<DNSName>` only once `tailscale serve status --json` confirms it.
set -eu

SOCK="${TS_SOCKET:-/tmp/ts.sock}"
STATEDIR="${TS_STATE_DIR:-/var/lib/tailscale}"
TS_NAME="${RUNVO_TS_NAME:-runvo}"
UPSTREAM="${RUNVO_PRIVATE_UPSTREAM:-http://server:8081}"
TS_BIN="${TS_BIN:-tailscale}"
TSD_BIN="${TSD_BIN:-tailscaled}"
POLL_SECONDS="${TS_POLL_SECONDS:-5}"
OUTSIDE_FILE="${RUNVO_OUTSIDE_FILE:-/var/lib/runvo-outside/outside.json}"
OUTSIDE_INTERVAL="${TS_OUTSIDE_INTERVAL:-600}"

update_outside_file() {
  local json ip now_ms tmp dir
  dir="$(dirname "$OUTSIDE_FILE")"
  [ -d "$dir" ] || return 1
  json="$("$TS_BIN" --socket="$SOCK" netcheck --format=json 2>/dev/null || true)"
  ip="$(printf '%s\n' "$json" | sed -n 's/.*"GlobalV4"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 | cut -d: -f1 || true)"
  [ -n "$ip" ] || return 1
  now_ms="$(( $(date +%s) * 1000 ))"
  tmp="${OUTSIDE_FILE}.tmp.$$"
  printf '{"addresses":["%s"],"readAt":%s}\n' "$ip" "$now_ms" > "$tmp"
  mv "$tmp" "$OUTSIDE_FILE"
}

"$TSD_BIN" \
  --tun=userspace-networking \
  --statedir="$STATEDIR" \
  --socket="$SOCK" &
TSD_PID=$!

UP_PID=""
cleanup() {
  if [ -n "$UP_PID" ]; then
    kill -TERM "$UP_PID" 2>/dev/null || true
  fi
  kill -TERM "$TSD_PID" 2>/dev/null || true
  wait "$TSD_PID" 2>/dev/null || true
}
trap cleanup INT TERM

# Wait briefly for tailscaled's socket.
i=0
while [ ! -S "$SOCK" ] && [ "$i" -lt 30 ]; do
  i=$((i + 1))
  sleep 0.2
done

get_state() {
  "$TS_BIN" --socket="$SOCK" status --json 2>/dev/null | sed -n 's/.*"BackendState"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 || true
}

get_dns_name() {
  "$TS_BIN" --socket="$SOCK" status --json 2>/dev/null | sed -n 's/.*"DNSName"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 | sed 's/\.$//' || true
}

serve_is_active() {
  local status_json
  status_json="$("$TS_BIN" --socket="$SOCK" serve status --json 2>/dev/null || true)"
  case "$status_json" in
    *"\"Web\""*|*"$UPSTREAM"*) return 0 ;;
    *) return 1 ;;
  esac
}

SERVE_DONE=0
SIGNED_IN_LOGGED=0
LAST_SERVE_MSG=""
UP_STARTED=0
LAST_OUTSIDE_CHECK=0
NEXT_OUTSIDE_INTERVAL=10

while kill -0 "$TSD_PID" 2>/dev/null; do
  NOW_SEC="$(date +%s)"
  if [ "$((NOW_SEC - LAST_OUTSIDE_CHECK))" -ge "$NEXT_OUTSIDE_INTERVAL" ]; then
    if update_outside_file; then NEXT_OUTSIDE_INTERVAL="$OUTSIDE_INTERVAL"; fi
    LAST_OUTSIDE_CHECK="$NOW_SEC"
  fi
  STATE="$(get_state)"
  if [ "$STATE" = "Running" ]; then
    if [ "$SIGNED_IN_LOGGED" -eq 0 ]; then
      echo "Tailscale is signed in."
      SIGNED_IN_LOGGED=1
    fi
    if [ "$SERVE_DONE" -eq 0 ]; then
      if serve_is_active; then
        SERVE_DONE=1
        DNS_NAME="$(get_dns_name)"
        if [ -n "$DNS_NAME" ]; then
          echo "Tailscale ready: https://${DNS_NAME}"
        else
          echo "Tailscale serve enabled."
        fi
      else
        # Print serve output straight away so any "Enable Serve" URL appears in the log at once.
        SERVE_OUT="$("$TS_BIN" --socket="$SOCK" serve --bg --yes "$UPSTREAM" 2>&1 || true)"
        if [ -n "$SERVE_OUT" ] && [ "$SERVE_OUT" != "$LAST_SERVE_MSG" ]; then
          echo "Tailscale serve: ${SERVE_OUT}"
          LAST_SERVE_MSG="$SERVE_OUT"
        fi
        # Confirm via `serve status --json` before reporting ready.
        if serve_is_active; then
          SERVE_DONE=1
          DNS_NAME="$(get_dns_name)"
          if [ -n "$DNS_NAME" ]; then
            echo "Tailscale ready: https://${DNS_NAME}"
          else
            echo "Tailscale serve enabled."
          fi
        fi
      fi
    fi
  elif [ "$UP_STARTED" -eq 0 ]; then
    UP_STARTED=1
    echo "Starting Tailscale sign-in for node ${TS_NAME}..."
    "$TS_BIN" --socket="$SOCK" up --hostname="$TS_NAME" 2>&1 &
    UP_PID=$!
  elif [ -n "$UP_PID" ] && ! kill -0 "$UP_PID" 2>/dev/null; then
    wait "$UP_PID" 2>/dev/null || true
    UP_STARTED=0
    UP_PID=""
  fi
  sleep "$POLL_SECONDS"
done

wait "$TSD_PID" 2>/dev/null || true
