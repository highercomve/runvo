#!/usr/bin/env bash
# ./tailscale.sh up | login | status | down    Two Tailscale nodes without privileges: hn-app (private) and hn-hooks (public by Funnel). M0 only.
set -u; cd "$(dirname "$0")"; IMG=tailscale/tailscale:stable
case ${1:-} in
 up) docker network create hn-m0ts >/dev/null 2>&1
  docker run -d --name hn-m0ts-web --label harnessnitor=m0ts --network hn-m0ts --network-alias web --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges -v "$PWD:/m0:ro" --entrypoint bun harnessnitor-m0 /m0/tsapp.ts >/dev/null
  for n in app hooks; do docker run -d --name hn-m0ts-$n --label harnessnitor=m0ts --network hn-m0ts --cap-drop ALL --security-opt no-new-privileges -v hn-m0ts-$n:/var/lib/tailscale --entrypoint tailscaled $IMG --tun=userspace-networking --statedir=/var/lib/tailscale --socket=/tmp/ts.sock >/dev/null; done;;
 login) for n in app hooks; do docker exec hn-m0ts-$n timeout 12 tailscale --socket=/tmp/ts.sock up --hostname=hn-$n 2>&1 | grep -E 'https://|Success' | sed "s/^[[:space:]]*/hn-$n: /"; done;;
 status) for n in app hooks; do echo "hn-$n: $(docker exec hn-m0ts-$n tailscale --socket=/tmp/ts.sock status --json | grep -E '"BackendState"|"DNSName"' | head -2 | tr -d ' \n')"; done;;
 down) docker rm -f $(docker ps -aq --filter label=harnessnitor=m0ts); docker network rm hn-m0ts;; *) echo "up|login|status|down";; esac
