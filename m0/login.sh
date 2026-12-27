#!/usr/bin/env bash
# ./login.sh claude|codex|agy|opencode|pi    Signs in with the CLI's own flow. The login stays in the Docker volume hn-m0-home.
set -euo pipefail
cd "$(dirname "$0")"
case ${1:-} in
  claude) c=(claude auth login);; codex) c=(codex login --device-auth);; agy) c=(agy login --no-browser);;
  opencode) c=(opencode auth login);; pi) c=(pi auth login "${2:?provider, for example: ./login.sh pi openai-codex}" --no-browser);; *) echo "usage: ./login.sh claude|codex|agy|opencode|pi"; exit 2;;
esac
exec ./run.sh "$1" bridge setpriv --reuid=1000 --regid=1000 --clear-groups --inh-caps=-all "${c[@]}"
