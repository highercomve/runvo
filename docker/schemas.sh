# shellcheck shell=bash
# Used by ./setup and ./start. Stops if the databases of this installation belong to another version than this folder.
# An installed setup image has the same migrations as the databases that it made or updated.
check_schemas() {
  local image="$1" app runner installed schemas
  shift
  [ -d "$ROOT/packages/db/src/migrations" ] || return 0
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    echo "The images of this installation are missing. Run ./update to build them again." >&2
    exit 1
  fi
  app="$(find "$ROOT/packages/db/src/migrations" -maxdepth 1 -name '[0-9][0-9][0-9].sql' | wc -l)"
  runner="$(find "$ROOT/packages/runner/src/start/migrations" -maxdepth 1 -name '[0-9][0-9][0-9].sql' 2>/dev/null | wc -l || true)"
  installed="$(docker run --rm --pull never --network none "$@" "$image" sh -c '
    find /app/packages/db/src/migrations -maxdepth 1 -name "[0-9][0-9][0-9].sql" | wc -l
    find /app/packages/runner/src/start/migrations -maxdepth 1 -name "[0-9][0-9][0-9].sql" 2>/dev/null | wc -l
  ')"
  readarray -t schemas <<< "$installed"
  if [ "$app" -lt "${schemas[0]}" ]; then
    echo "This database needs a newer version of Runvo." >&2
    exit 1
  fi
  if [ "$app" -gt "${schemas[0]}" ] || [ "$runner" -gt "${schemas[1]}" ]; then
    echo "Run ./update to update the databases." >&2
    exit 1
  fi
}
