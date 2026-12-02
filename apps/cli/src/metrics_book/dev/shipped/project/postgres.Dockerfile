# syntax=docker/dockerfile:1.20.0@sha256:26147acbda4f14c5add9946e2fd2ed543fc402884fd75146bd342a7f6271dc1d
# check=skip=InvalidDefaultArgInFrom
# Railway's Postgres carries the init scripts compose bind-mounts on a VM.
# mb build reads BASE_IMAGE from services.postgres.image in project compose.yml.
# Passwords arrive as runtime variables on first start, never as build arguments.
# The health check replays the access_owner guard and the delivery HBA opt-in
# on Railway as compose does.
# The Railway deploy test must still prove volume ownership, RAILWAY_RUN_UID,
# VOLUME handling, image USER handling and private network names.
ARG BASE_IMAGE
FROM ${BASE_IMAGE}
COPY .metrics_book/stack/postgres/init/ /docker-entrypoint-initdb.d/
USER 999:999
CMD ["postgres", "-c", "jit=off", "-c", "log_error_verbosity=terse", "-c", "log_min_error_statement=panic", "-c", "shared_preload_libraries=pg_stat_statements", "-c", "pg_stat_statements.track_utility=off", "-c", "autovacuum_naptime=15s", "-c", "hba_file=/docker-entrypoint-initdb.d/pg_hba.conf"]
# The probe chains two commands with &&, which needs the shell form.
# hadolint ignore=DL3025
HEALTHCHECK --interval=5s --timeout=5s --retries=10 --start-period=60s CMD pg_isready -h 127.0.0.1 -p 5432 -U postgres && PGOPTIONS='-c statement_timeout=0 -c lock_timeout=0 -c idle_in_transaction_session_timeout=0 -c transaction_timeout=0 -c idle_session_timeout=0 -c default_transaction_read_only=off' psql --host=/var/run/postgresql --username=postgres --dbname=metrics_book --no-psqlrc --no-password --quiet --set=ON_ERROR_STOP=1 --file=/docker-entrypoint-initdb.d/02_access_owner.sql --file=/docker-entrypoint-initdb.d/03_sync_roles.sql --file=/docker-entrypoint-initdb.d/04_publication.sql && /docker-entrypoint-initdb.d/05_sender_hba.sh
