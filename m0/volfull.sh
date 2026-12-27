#!/usr/bin/env bash
# M0: steps fill a small shared ext4 disk; a small runner measures, stops the one that grows fastest and gives the room back. ./volfull.sh <image file ext4, 1500 MB>
set -u; cd "$(dirname "$0")"; IMG=$(realpath "$1"); L=hn-m0vol=1; P="docker run --rm --privileged --network none -v /dev:/dev -v $(dirname "$IMG"):/img debian:stable-slim"
LOOP=$($P losetup -f --show "/img/$(basename "$IMG")"); docker volume create --label $L --opt type=ext4 --opt device="$LOOP" hn-m0vol >/dev/null
printf 'FROM debian:stable-slim\nVOLUME /data\n' | docker build -q -t hn-m0volimg --label $L - >/dev/null
clean() { docker rm -f $(docker ps -aq --filter label=$L) >/dev/null 2>&1; docker volume rm hn-m0vol >/dev/null; $P losetup -d "$LOOP"; docker rmi hn-m0volimg >/dev/null; echo "cleaned: $(docker ps -aq --filter label=$L | wc -l) containers, $(docker volume ls -q --filter label=$L | wc -l) volumes left"; }; trap clean EXIT
V="docker run --rm --network none -v hn-m0vol:/v debian:stable-slim"
$V sh -c 'mkdir -p /v/db /v/s; chown 2000:2000 /v/db'
docker run -d --name hn-m0voldb --label $L --user 2000:2000 -i --network none -e HOME=/tmp -v hn-m0vol:/v -v "$PWD:/m0:ro" --entrypoint bash harnessnitor-m0 -c 'mkfifo /tmp/p; sleep 1000 >/tmp/p & exec bun /m0/diskfull.ts /v/db </tmp/p' >/dev/null; sleep 6
docker run -d --name hn-m0volmon --label $L --network none -v hn-m0vol:/v debian:stable-slim sleep 1000 >/dev/null
step() { docker exec hn-m0volmon sh -c "mkdir -p /v/s/$1/data /v/s/$1/tmp; chown -R 1000:1000 /v/s/$1"; m="--mount type=volume,src=hn-m0vol"; docker run -d --name "hn-m0vol-$1" --label $L --user 1000:1000 --cap-drop ALL --read-only --network none $m,dst=/data,volume-subpath=s/$1/data $m,dst=/tmp,volume-subpath=s/$1/tmp hn-m0volimg bash -c "$2" >/dev/null; }
free() { docker exec hn-m0volmon df --output=avail,iavail /v | tail -1; }
use() { docker exec hn-m0volmon sh -c "for s in $*; do echo \$(du -s --inodes /v/s/\$s | cut -f1) \$(du -sk /v/s/\$s | cut -f1) \$s; done"; }
db() { n=$(docker logs hn-m0voldb | wc -l); docker exec -u 2000 hn-m0voldb sh -c 'echo write >/tmp/p'; for _ in $(seq 40); do [ "$(docker logs hn-m0voldb | wc -l)" -gt "$n" ] && break; sleep 0.25; done; docker logs hn-m0voldb | tail -1 | grep -oE '"(app|runner)":\{"ok":[0-9]+,"of":[0-9]+' | tr '\n' ' '; }
B0=$(free | awk '{print $1}'); I0=$(free | awk '{print $2}')
watch_case() { echo "== $1"; step good 'i=0; while [ $i -lt 60 ]; do head -c 100000 /dev/zero >>/data/ok; i=$((i+1)); sleep 0.5; done'; step bad "$2"; t=$(date +%s%N); min=999999999
 for _ in $(seq 120); do set -- $(free); [ "$1" -lt "$min" ] && min=$1; if [ "$1" -lt $((B0/5)) ] || [ "$2" -lt $((I0/5)) ]; then # emergency: stop the one that uses most, by room or by files
   w=$(use good bad | awk '{s=$1*50+$2; if(s>m){m=s;n=$3}} END{print n}'); [ -n "${HINT:-}" ] && w=$HINT; docker kill hn-m0vol-$w >/dev/null; docker wait hn-m0vol-$w >/dev/null; echo "stopped: $w after $(( ($(date +%s%N)-t)/1000000 )) ms, free now: $(free) (lowest seen $min KB)"; docker exec hn-m0volmon find /v/s/$w -mindepth 1 -delete; break; fi; sleep 0.1; done
 echo "other step still running: $(docker inspect -f '{{.State.Running}}' hn-m0vol-good); after its folders are gone, free: $(free) of $B0 $I0; anonymous volumes: $(docker inspect -f '{{range .Mounts}}{{.Name}} {{end}}' hn-m0vol-bad | tr ' ' '\n' | grep -vc 'hn-m0vol\|^$')"; echo "databases: $(db)"; docker rm -f hn-m0vol-good hn-m0vol-bad >/dev/null; docker exec hn-m0volmon find /v/s -mindepth 1 -delete; }
watch_case "fills the VOLUME of its image" 'cat /dev/zero >/data/big'
watch_case "fills /tmp" 'cat /dev/zero >/tmp/big'
HINT=bad watch_case "a deleted file that is still open" 'exec 3>/data/x; rm /data/x; cat /dev/zero >&3'
watch_case "millions of empty files" 'cd /data; i=0; while :; do : >f$i; i=$((i+1)); done'
