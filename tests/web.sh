#!/bin/sh
# Browser tests in a network of their own: Chromium drops its requests whenever the computer's networks change, and Docker changes them with every container.
# The link leads nowhere. Without one, Chromium says that it's offline.
set -- bun test --timeout 60000 apps/web packages/client tests/design tests/try "$@"
alone() { unshare --net --map-current-user --keep-caps sh -c 'ip link set lo up && ip link add quiet type dummy && ip addr add 192.0.2.1/24 dev quiet && ip link set quiet up && exec "$@"' sh "$@"; }
if alone true 2>/dev/null; then alone "$@"; else exec "$@"; fi
