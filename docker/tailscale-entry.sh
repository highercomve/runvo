#!/bin/sh
# Starts tailscaled in userspace mode, runs `tailscale up` when signed out so the sign-in
# link appears in the log, and enables `tailscale serve` as soon as both sign-in and Serve are ready.
set -eu

SOCK="${TS_SOCKET:-/tmp/ts.sock}"
STATEDIR="${TS_STATE_DIR:-/var/lib/tailscale}"
TS_NAME="${RUNVO_TS_NAME:-runvo}"
UPSTREAM="${RUNVO_PRIVATE_UPSTREAM:-http://server:8081}"
TS_BIN="${TS_BIN:-tailscale}"
TSD_BIN="${TSD_BIN:-tailscaled}"
POLL_SECONDS="${TS_POLL_SECONDS:-5}"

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

SERVE_DONE=0
LAST_SERVE_MSG=""
UP_STARTED=0

while kill -0 "$TSD_PID" 2>/dev/null; do
  STATE="$(get_state)"
  if [ "$STATE" = "Running" ]; then
    if [ "$SERVE_DONE" -eq 0 ]; then
      DNS_NAME="$(get_dns_name)"
      if SERVE_OUT="$("$TS_BIN" --socket="$SOCK" serve --bg --yes "$UPSTREAM" 2>&1)"; then
        SERVE_DONE=1
        if [ -n "$DNS_NAME" ]; then
          echo "Tailscale ready: https://${DNS_NAME}"
        else
          echo "Tailscale serve enabled."
        fi
      else
        if [ "$SERVE_OUT" != "$LAST_SERVE_MSG" ]; then
          echo "Tailscale is signed in, waiting for Serve to be enabled: ${SERVE_OUT}"
          LAST_SERVE_MSG="$SERVE_OUT"
        fi
      fi
    fi
  elif [ "$UP_STARTED" -eq 0 ]; then
    UP_STARTED=1
    echo "Starting Tailscale sign-in for node ${TS_NAME}..."
    "$TS_BIN" --socket="$SOCK" up --hostname="$TS_NAME" 2>&1 &
    UP_PID=$!
  elif [ -n "$UP_PID" ] && ! kill -0 "$UP_PID" 2>/dev/null; then
    # Retry `tailscale up` if it exited before sign-in finished.
    wait "$UP_PID" 2>/dev/null || true
    UP_STARTED=0
    UP_PID=""
  fi
  sleep "$POLL_SECONDS"
done

wait "$TSD_PID" 2>/dev/null || true
