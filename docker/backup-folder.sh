# Sourced by setup, start and update. Only the dedicated backup directory is bound.
backup_env() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }

backup_folder() {
  local saved
  saved="$(backup_env RUNVO_BACKUP_FOLDER)"
  saved="${saved#\'}"
  saved="${saved%\'}"
  printf '%s\n' "${saved:-$ROOT/backups}"
}

backup_folder_error() {
  printf 'Runvo cannot write to the backup folder %s.\n' "$1" >&2
  printf 'Create or mount it, then run: mkdir -p -- %q && ./setup backup-folder %q\n' "$1" "$1" >&2
  printf 'If the folder is yours but closed for writing, run: chmod u+rwx -- %q && ./setup backup-folder %q\n' "$1" "$1" >&2
  printf 'For a dedicated folder owned by another user, run: sudo chown "$(id -u):$(id -g)" -- %q && ./setup backup-folder %q\n' "$1" "$1" >&2
  printf 'If it is on a read-only disk, mount it read-write or choose a writable folder with ./setup backup-folder /path/to/backups.\n' >&2
  return 1
}

probe_backup_folder() {
  local folder="$1" image="$2"
  local labels=()
  if [ -n "$(backup_env RUNVO_TEST_ID)" ]; then labels=(--label "runvo.test=$(backup_env RUNVO_TEST_ID)"); fi
  docker run --rm --network none "${labels[@]}" --user 2000:2000 --mount "type=bind,source=$folder,target=/backups" "$image" sh -ec '
    case "$(stat -c "%g:%a" /backups)" in 2000:[2367][0-7][0-7]0) ;; *) exit 1 ;; esac
    tmp=$(mktemp /backups/.runvo-write.XXXXXXXX)
    rm -- "$tmp"
  '
}

set_backup_folder() {
  local requested="$1" image="$2" mode="$3" folder tmp zone
  local labels=()
  if [ -n "$(backup_env RUNVO_TEST_ID)" ]; then labels=(--label "runvo.test=$(backup_env RUNVO_TEST_ID)"); fi
  if [ "$mode" = default ]; then
    [ ! -L "$requested" ] && mkdir -p -m 0700 -- "$requested" || { backup_folder_error "$requested"; return 1; }
  fi
  folder="$(cd -- "$requested" 2>/dev/null && pwd -P)" || { backup_folder_error "$requested"; return 1; }
  if [[ "$ROOT/" == "$folder/"* || "$folder" == / || "$folder" == *[\'\",\\]* || "$folder" == *$'\n'* || "$folder" == *$'\r'* ]]; then
    echo "Choose a dedicated backup folder, for example ./setup backup-folder /path/to/backups." >&2
    return 1
  fi
  if ! [ -w "$folder" ] ||
    ! docker run --rm --network none "${labels[@]}" --user 0:0 --mount "type=bind,source=$folder,target=/backups" "$image" sh -ec 'chgrp 2000 /backups; chmod g+rwxs,o-rwx /backups' ||
    ! probe_backup_folder "$folder" "$image"; then
    backup_folder_error "$folder"
    return 1
  fi
  zone="$(backup_env RUNVO_BACKUP_TIME_ZONE)"
  if [ -z "$zone" ] && [ -r /etc/timezone ]; then read -r zone < /etc/timezone || true; fi
  if [ -z "$zone" ]; then
    zone="$(readlink /etc/localtime || true)"
    zone="${zone##*/zoneinfo/}"
  fi
  [[ "$zone" =~ ^[[:alnum:]_+/-]+$ ]] || zone=UTC
  tmp="$ENV_FILE.backups.$$"
  { sed -e '/^RUNVO_BACKUP_FOLDER=/d' -e '/^RUNVO_BACKUP_TIME_ZONE=/d' -e '$a\' "$ENV_FILE"; printf "RUNVO_BACKUP_FOLDER='%s'\nRUNVO_BACKUP_TIME_ZONE=%s\n" "$folder" "$zone"; } > "$tmp"
  chmod --reference="$ENV_FILE" "$tmp"
  mv -- "$tmp" "$ENV_FILE"
}

ensure_backup_folder() {
  local folder
  if [ -z "$(backup_env RUNVO_BACKUP_FOLDER)" ]; then
    set_backup_folder "$ROOT/backups" "$1" default
    return
  fi
  folder="$(backup_folder)"
  if ! [ -d "$folder" ] || [ -L "$folder" ] || ! probe_backup_folder "$folder" "$1"; then
    backup_folder_error "$folder"
  fi
}

prune_update_backups() {
  local folder="$1" name
  {
    while IFS= read -r -d '' name; do
      name="${name##*/}"
      if [[ "$name" =~ ^runvo-backup-(update-)?([0-9]{8}T[0-9]{6})Z?-([0-9]+)\.rvb$ ]]; then
        printf '%s %s %s\n' "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}" "$name"
      fi
    done < <(find "$folder" -maxdepth 1 -type f -name 'runvo-backup-*.rvb' -print0)
  } | sort -k1,1r -k2,2nr -k3,3r | tail -n +4 |
    while read -r _ _ name; do rm -f -- "$folder/$name" || exit 1; done
}
