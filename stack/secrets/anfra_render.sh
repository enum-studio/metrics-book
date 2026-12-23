#!/bin/bash -p
set +x
set -euo pipefail

# anfra reads the marts from files, so it needs no warehouse or cloud login. One left
# in its environment, in any letter case or as a sidecar override, is removed here.
shopt -s nocasematch
while IFS= read -r name; do
  case "$name" in
    WAREHOUSE_* | GOOGLE_* | GCLOUD_* | GCE_* | CLOUDSDK_* | SNOWFLAKE_* | AWS_* | SF_* | AZURE_* | PG* | ANFRA_*_ENV_WAREHOUSE_* | ANFRA_*_ENV_GOOGLE_* | ANFRA_*_ENV_GCLOUD_* | ANFRA_*_ENV_GCE_* | ANFRA_*_ENV_CLOUDSDK_* | ANFRA_*_ENV_SNOWFLAKE_* | ANFRA_*_ENV_AWS_* | ANFRA_*_ENV_SF_* | ANFRA_*_ENV_AZURE_* | ANFRA_*_ENV_PG*) unset "$name" ;;
  esac
done < <(compgen -e)
shopt -u nocasematch
# Every anfra process mounts this volume, and DuckDB's file names would meet in one
# folder, so each takes a folder of its own, behind a link at the one path the
# manifest names. It holds a lock on that folder through tini until it ends, so a
# folder nobody locks belonged to a process that is gone. A folder it cannot clear
# or make is logged and stops no start: pages rarely spill.
scratch=/data/anfra_scratch
if [[ -d $scratch && ! -L $scratch ]]; then
  exec 8< "$scratch"
  if ! flock -w 30 8; then
    printf 'anfra_scratch_busy: another anfra held its lock for 30 seconds\n' >&2
    exit 1
  fi
  shopt -s nullglob dotglob
  for left in "$scratch"/*; do
    if [[ -d $left && ! -L $left ]]; then
      chmod u+rwx -- "$left" || true
      if ! exec 7< "$left"; then
        printf 'anfra_scratch_left: %s\n' "$left" >&2
        continue
      fi
      flock -n 7 || continue
    fi
    rm -rf -- "$left" || printf 'anfra_scratch_left: %s\n' "$left" >&2
  done
  shopt -u nullglob dotglob
  exec 7<&-
  if own=$(mktemp -d "$scratch/XXXXXXXXXX"); then
    exec 9< "$own"
    flock -n 9
    ln -sfnT -- "$own" /tmp/anfra_scratch
  else
    printf 'anfra_scratch_missing: large queries cannot spill until the next start\n' >&2
  fi
  exec 8<&-
fi
exec "$@"
