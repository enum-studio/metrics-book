#!/usr/bin/env bash
# Names-only opt-in from mb secrets provision --enable-delivery. This script
# never enables a login or changes a password, including on healthcheck replay.
set -euo pipefail

rules=('# Isolated delivery roles; generated from the operator opt-in.')
case "${MB_DELIVERY_ROLES:-}" in
  '') ;;
  consumer)
    rules+=('host metrics_book sync_grant_consumer all scram-sha-256')
    ;;
  sync)
    rules+=('host metrics_book sync_grant_consumer,sync_result_writer all scram-sha-256')
    ;;
  sync_postgres)
    rules+=('host metrics_book sync_grant_consumer,sync_result_writer all scram-sha-256')
    rules+=('host warehouse warehouse_export_reader all scram-sha-256')
    ;;
  *)
    echo 'MB_DELIVERY_ROLES must be consumer, sync or sync_postgres' >&2
    exit 1
    ;;
esac

# pg_hba.conf includes this file from the pinned image's data directory. Only
# postgres and root can create files there: the server refuses to start unless
# postgres owns it with mode 0700 or 0750. A world-writable /tmp would let any
# process in the container create the file first and have its rules included.
included=/var/lib/postgresql/18/docker
if [[ "${PGDATA:-}" != "$included" ]]; then
  # Another data directory, such as a recovery server's, is never included.
  if ((${#rules[@]} > 1)); then
    echo "Delivery authentication needs PGDATA=$included, which pg_hba.conf includes" >&2
    exit 1
  fi
  exit 0
fi
owner_mode=$(stat -c '%U %a' "$included")
if [[ -L "$included" || ("$owner_mode" != 'postgres 700' && "$owner_mode" != 'postgres 750') ]]; then
  echo 'The data directory must belong to postgres with mode 0700 or 0750' >&2
  exit 1
fi
target="$included/metrics-book-sender-hba.conf"
if [[ -L "$target" ]]; then
  echo 'Delivery authentication file must not be a symbolic link' >&2
  exit 1
fi
# A run killed before its rename leaves its temporary file in the volume. Only
# older ones go, so a concurrent run's own file stays.
find "$included" -maxdepth 1 -name '.metrics-book-sender-hba.*' -type f -mmin +1 -delete
temporary=$(mktemp "$included/.metrics-book-sender-hba.XXXXXX")
trap 'rm -f "$temporary"' EXIT
printf '%s\n' "${rules[@]}" > "$temporary"
# The healthcheck runs as root and first-start init as postgres; either way
# the file is postgres's own, so each replaces the other's.
if [[ $(id -u) == 0 ]]; then
  chown postgres:postgres "$temporary"
fi
chmod 0600 "$temporary"
if ! cmp -s "$temporary" "$target"; then
  mv -f "$temporary" "$target"
  PGOPTIONS='-c statement_timeout=1500ms -c lock_timeout=500ms -c default_transaction_read_only=off' \
    psql --host=/var/run/postgresql --username=postgres --dbname=metrics_book \
    --no-psqlrc --no-password --quiet --set=ON_ERROR_STOP=1 \
    --command='select pg_reload_conf()' > /dev/null
fi
