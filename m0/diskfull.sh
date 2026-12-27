#!/bin/bash
# Runs inside a privileged throwaway container: a 1.5 GB ext4 disk in a file, filled by uid 1000 while the databases (uid 2000) write.
set -u; U="setpriv --reuid=1000 --regid=1000 --clear-groups"; S="setpriv --reuid=2000 --regid=2000 --clear-groups"
mkdir -p /mnt/d && mount -o loop "/img/${DISK:-e.ext4}" /mnt/d || exit 1   # made on the host: truncate -s 1500M e.ext4; mkfs.ext4 -F -m 0 -N 20000 e.ext4
trap 'cd /; umount /mnt/d && echo "virtual disk closed"' EXIT
mkdir /mnt/d/db /mnt/d/step; chown 2000:2000 /mnt/d/db; chown 1000:1000 /mnt/d/step
coproc B { $S env HOME=/tmp bun /m0/diskfull.ts /mnt/d/db; }; read -r x <&${B[0]}; echo "databases: $x"
put() { echo "$1" >&${B[1]}; }; left() { df --output=avail,iavail /mnt/d | tail -1 | xargs echo "   free blocks, free inodes:"; }
rest() { put write; read -r x <&${B[0]}; echo "   $x"; }
if [ "${1:-}" = inodes ]; then echo "all inodes used by empty files"; $U bash -c 'cd /mnt/d/step; i=0; while : >f$i; do i=$((i+1)); done' 2>/dev/null; left; rest
 echo "and then all blocks used too"; $U bash -c 'cat /dev/zero >>/mnt/d/step/f0' 2>/dev/null; $U bash -c 'cat /dev/zero >>/mnt/d/step/f1' 2>/dev/null; left; rest; put check; cat <&${B[0]}; exit; fi
echo "1. disk full by data, while the databases write"; ($U dd if=/dev/zero of=/mnt/d/step/big bs=1M 2>/dev/null; $U dd if=/dev/zero of=/mnt/d/step/small bs=4k 2>/dev/null) & put write; read -r x <&${B[0]}; echo "   during: $x"; wait %2 2>/dev/null || sleep 5; left; rest
echo "2. a deleted file that is still open"; $U bash -c 'exec 3<>/mnt/d/step/big; rm /mnt/d/step/big; sleep 25' & sleep 1; left; rest
echo "3. all inodes used by empty files"; $U bash -c 'cd /mnt/d/step; i=0; while : >f$i; do i=$((i+1)); done' 2>/dev/null; left; rest
echo "4. stopping the step and removing its files gives the room back"; pkill -u 1000; sleep 1; find /mnt/d/step -mindepth 1 -delete; left; rest
put check; cat <&${B[0]}
