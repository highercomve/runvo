#!/usr/bin/env bash
# ./load.sh <minutes>   Four Claude steps on one login for a while, each turn a new container; every ~5 min one is killed while it works. M0 only.
cd "$(dirname "$0")"; A="setpriv --reuid=1000 --regid=1000 --clear-groups --inh-caps=-all"; end=$(( $(date +%s) + $1*60 )); o=$(mktemp -d)
for i in 1 2 3 4; do (while [ $(date +%s) -lt $end ]; do M0_TEST=load$i timeout 90 ./run.sh claude bridge $A bun /m0/claude.ts burst ld$i </dev/null 2>&1 | tail -1 | grep . || echo "no output (killed)"; sleep 12; done >"$o/$i") & p="$p $!"; done
k=0; while [ $(( $(date +%s) + 300 )) -lt $end ]; do sleep 290; n=$((k%4+1)); for _ in $(seq 300); do id=$(docker ps -q --filter label=m0test=load$n); [ -n "$id" ] && break; sleep 0.1; done; sleep 1.5; [ -n "$id" ] && docker kill -s KILL "$id" >/dev/null 2>&1 && k=$((k+1)); done
wait $p; echo "killed on purpose: $k"; for i in 1 2 3 4; do echo "step $i: $(grep -c ^PASS "$o/$i") passed, $(grep -vc ^PASS "$o/$i") not"; grep -v ^PASS "$o/$i" | sort | uniq -c | cut -c1-250; done
