#!/usr/bin/env bash
# ./four.sh <expire|keep> <nokill|kill> [seconds]   Four Claude steps at the same moment on one shared login. M0 only.
cd "$(dirname "$0")"; A="setpriv --reuid=1000 --regid=1000 --clear-groups --inh-caps=-all"; o=$(mktemp -d)
E='const f="/home/agent/.claude/.credentials.json",fs=require("fs"),j=JSON.parse(fs.readFileSync(f));const h=s=>require("crypto").createHash("sha256").update(s).digest("hex").slice(0,8);'
[ "$1" = expire ] && ./run.sh claude bridge $A node -e "$E"'j.claudeAiOauth.expiresAt=Date.now()-1000;fs.writeFileSync(f,JSON.stringify(j));console.log("token marked expired, fingerprint",h(j.claudeAiOauth.accessToken))' </dev/null
for i in 1 2 3 4; do (M0_TEST=four timeout 80 ./run.sh claude bridge $A bun /m0/claude.ts burst $i </dev/null >"$o/$i" 2>&1) & p[$i]=$!; done
if [ "$2" = kill ]; then for _ in $(seq 100); do id=$(docker ps -q --filter label=m0test=four | head -1); [ -n "$id" ] && break; sleep 0.05; done; sleep "${3:-1}"; docker kill -s KILL "$id" >/dev/null && echo "killed one of the four after ${3:-1} s"; fi
wait; for i in 1 2 3 4; do echo "step $i: $(cat "$o/$i")"; done
./run.sh claude bridge $A node -e "$E"'console.log("login file valid, fingerprint",h(j.claudeAiOauth.accessToken),"valid for min",Math.round((j.claudeAiOauth.expiresAt-Date.now())/60000))' </dev/null
