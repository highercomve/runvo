echo "id=$(id -u) $(grep CapEff /proc/self/status | tr -s '\t' ' ')"
for f in control.sock spool.ndjson; do cat /run/hn/$f >/dev/null 2>&1 && echo "LEAK $f" || echo "blocked $f"; done
curl -s --max-time 2 --unix-socket /run/hn/control.sock http://x/ >/dev/null 2>&1; [ $? = 7 ] && echo "blocked connect" || echo "LEAK connect"
P=$(pgrep -f shim.ts | head -1); (cat /proc/$P/environ >/dev/null) 2>/dev/null && echo "LEAK environ" || echo "blocked environ"
ls /proc/$P/fd >/dev/null 2>&1 && echo "LEAK fd" || echo "blocked fd"; kill -9 $P 2>/dev/null && echo "LEAK kill" || echo "blocked kill"
echo x > /etc/claude-code/managed-settings.json 2>/dev/null && echo "LEAK settings" || echo "blocked settings"
ls -l /proc/self/fd | awk 'NR>1{print $NF}' | grep -vE 'pipe|/proc|null' | sed 's/^/inherited: /'
