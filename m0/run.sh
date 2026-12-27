#!/usr/bin/env bash
# ./run.sh <volume folder> <network> <command...>   Runs a command under the shim with the plan's limits. M0 only.
set -euo pipefail
cd "$(dirname "$0")"; slot=$1 net=$2; shift 2; [[ $slot =~ ^[a-z0-9-]+$ ]] || { echo "bad folder name"; exit 2; }
tty=(); [ -t 0 ] && tty=(-it)
docker run --rm -v hn-m0-run:/r -v hn-m0-home:/h debian:stable-slim sh -c 'mkdir -p "/r/$0" "/h/$0" && chgrp 2000 "/r/$0" && chmod 2750 "/r/$0" && chown 1000:1000 "/h/$0"' "$slot"
exec docker run ${M0_EXTRA:-} "${tty[@]}" --rm --init --label harnessnitor=m0 --label "m0test=${M0_TEST:-none}" --read-only --tmpfs /tmp:exec --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add KILL \
  --security-opt no-new-privileges --network "$net" --memory 3g --pids-limit 512 -v "$PWD:/m0:ro" \
  --mount "type=volume,src=hn-m0-run,dst=/run/hn,volume-subpath=$slot" --mount "type=volume,src=hn-m0-home,dst=/home/agent,volume-subpath=$slot" harnessnitor-m0 "$@"
