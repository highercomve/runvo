#!/bin/sh
# M0, inside a privileged throwaway docker:dind: a Docker whose own disk is completely full. What still works?
mkdir -p /d && mount -o loop /img/w.ext4 /d || exit 1
dockerd --data-root /d/docker --exec-root /run/dx --containerd-namespace m0 >/tmp/dockerd.log 2>&1 & DP=$!
i=0; until docker info >/dev/null 2>&1; do i=$((i+1)); [ $i -gt 60 ] && { tail -5 /tmp/dockerd.log; exit 1; }; sleep 0.5; done
docker load -q -i /img/deb.tar; mkdir -p /d/steps/a /d/steps/b; chown 1000:1000 /d/steps/*
left() { df -k /d | awk 'NR==2{printf "%s KB", $4}'; df -i /d | awk 'NR==2{print ", " $4 " files free"}'; }
t() { n=$1; shift; o=$(timeout 25 "$@" 2>&1); r=$?; echo "   $n: $([ $r = 0 ] && echo works || echo "FAILS: $(echo "$o" | tail -1 | cut -c1-170)")"; }
try() { t "inspect" docker inspect good; t "stop the step that fills" docker kill bad; sleep 1; t "its end is known" sh -c '[ "$(docker inspect -f "{{.State.Running}}" bad)" = false ]'; t "a new container (create)" docker create --name new debian:stable-slim true; t "a new container (create and start)" docker run --rm --network none debian:stable-slim true; docker rm -f new >/dev/null 2>&1
 echo "   now a plain process deletes the step's files, without Docker"; find /d/steps/$1 -xdev -mindepth 1 -delete; echo "   free: $(left)"; t "a new container afterwards" docker run --rm --network none debian:stable-slim true; docker rm -f good bad >/dev/null 2>&1; }
docker run -d --name good --network none debian:stable-slim sleep 600 >/dev/null
docker run -d --name bad --user 1000 --network none -v /d/steps/a:/w debian:stable-slim sh -c 'cat /dev/zero >/w/x; cat /dev/zero >/w/y; sleep 600' >/dev/null; sleep 8
echo "1. no free block: $(left)"; try a
docker run -d --name good --network none debian:stable-slim sleep 600 >/dev/null
docker run -d --name bad --user 1000 --network none -v /d/steps/b:/w debian:stable-slim bash -c 'cd /w; i=0; while :; do : >f$i || break; i=$((i+1)); done 2>/dev/null; sleep 600' >/dev/null
i=0; while [ "$(df -i /d | awk 'NR==2{print $4}')" -gt 0 ] && [ $i -lt 60 ]; do sleep 0.5; i=$((i+1)); done
echo "2. no free file entry: $(left)"; try b
kill $DP; wait $DP 2>/dev/null; umount /d && echo "virtual disk closed"
