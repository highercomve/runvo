#!/usr/bin/env bash
# M0: N step networks with small own subnets, one proxy in all of them. Removes only what it created (label hn-m0net=<run>).
set -u; cd "$(dirname "$0")"; N=${1:-50}; run=$$; IMG=harnessnitor-m0; L="hn-m0net=$run"
LAN=$(ip -4 route get 1.1.1.1 | sed -n 's/.*src \([0-9.]*\).*/\1/p'); T=$(mktemp -d); chmod 755 "$T"
ip() { local n=$(( $1 * 16 + $2 )); echo "10.213.$((n/256)).$((n%256))"; }
clean() { kill "${H:-}" 2>/dev/null; c=$(docker ps -aq --filter "label=$L"); [ -n "$c" ] && docker rm -f $c >/dev/null; n=$(docker network ls -q --filter "label=$L"); [ -n "$n" ] && docker network rm $n >/dev/null
 echo "left behind: $(docker ps -aq --filter "label=$L" | wc -l) containers, $(docker network ls -q --filter "label=$L" | wc -l) networks"; }
trap clean EXIT
limits="--label $L --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges -v $PWD:/m0:ro --entrypoint bun"
bun -e 'Bun.serve({port:8099,hostname:"0.0.0.0",fetch:()=>new Response("hi")}); setTimeout(()=>process.exit(),400000)' & H=$!
t=$(date +%s%N); fail=0
for i in $(seq 0 $((N-1))); do
 docker network create --internal --label "$L" -o com.docker.network.bridge.gateway_mode_ipv4=isolated --subnet "$(ip $i 0)/28" "hn-m0net-$run-$i" >/dev/null || fail=$((fail+1)); done
echo "created $N networks, $fail failed, $(( ($(date +%s%N)-t)/1000000 )) ms"
{ echo "{"; for i in $(seq 0 $((N-1))); do [ $((i%2)) = 0 ] && h=example.com || h=api.github.com; [ $i -gt 0 ] && echo ,; echo "\"$(ip $i 2)\":[\"$h\",\"lan.test\",\"localhost\",\"self.test\"]"; done; echo "}"; } > "$T/rules.json"; chmod 644 "$T/rules.json"
P=$(docker run -d $limits --add-host "lan.test:$LAN" --add-host self.test:1.0.0.1 -e HOST_PUBLIC=1.0.0.1 -v "$T:/rules:ro" $IMG /m0/proxy.ts)
t=$(date +%s%N); for i in $(seq 0 $((N-1))); do docker network connect --ip "$(ip $i 2)" "hn-m0net-$run-$i" "$P" || echo "connect $i failed"; done
echo "proxy joined all, $(( ($(date +%s%N)-t)/1000000 )) ms"
# a listening neighbour in networks 0 and 1
for i in 0 1; do docker run -d $limits --network "hn-m0net-$run-$i" --ip "$(ip $i 3)" $IMG -e 'Bun.serve({port:8099,hostname:"0.0.0.0",fetch:()=>new Response("hi")})' >/dev/null; done; sleep 2
echo "control, normal network reaches host: $(docker run --rm $limits $IMG -e "console.log(await fetch('http://$LAN:8099').then(r=>r.text()).catch(e=>e.message))")"
echo "control, same network reaches neighbour: $(docker run --rm $limits --network "hn-m0net-$run-0" $IMG -e "console.log(await fetch('http://$(ip 0 3):8099').then(r=>r.text()).catch(e=>e.message))")"
one() { i=$1; [ $((i%2)) = 0 ] && { a=example.com; b=api.github.com; k=1; } || { a=api.github.com; b=example.com; k=0; }
 echo "$i $(docker run --rm $limits --network "hn-m0net-$run-$i" $IMG /m0/netclient.ts "$(ip $i 2)" $a $b "$(ip $k 3)" "$(ip $k 2)" "$LAN" "$(ip $i 1)" 2>&1 | tail -1)"; }
for s in $(seq 0 10 $((N-1))); do for i in $(seq $s $((s+9))); do [ $i -lt $N ] && one $i & done; wait $(jobs -p | grep -v "^$H$"); done > "$T/out"
echo "passed: $(grep -c ' pass$' "$T/out") of $N"; grep -v ' pass$' "$T/out" | head -5
