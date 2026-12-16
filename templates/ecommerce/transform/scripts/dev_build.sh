#!/usr/bin/env bash
# Builds a selection of the template's dbt models, with their tests and unit tests,
# on freshly generated sample data in a throwaway warehouse:
#
#   dev_build.sh [--warehouse duckdb|postgres] [--keep DIR] [--budget-records] SELECTOR
#
# The template is not a dbt project: its models are built in a throwaway project
# that mb init makes and mb templates install copies this checkout's template into,
# the same way a person's project gets it. SELECTOR is a dbt selector over that
# project, such as "path:models/templates/ecommerce/base_packages/orders_base" or
# "tag:template:ecommerce".
#
# duckdb loads into a temp file. postgres starts this checkout's own
# pgvector/pgvector:pg18 container on a port derived from the checkout path, and
# stops it at exit. Every file it writes is under .metrics_book/state/dev/ and is
# removed at exit, except what --keep keeps: on duckdb, the build's
# build.duckdb and its lake of marts are built in DIR, which must not exist yet,
# because the lake records where its files are; manifest.json is moved there and
# the run's id is written to DIR/run_id. A build that fails removes DIR.
#
# --budget-records loads testkit.budgets' period budget rows into
# raw_records.budget. Without it, each type the project publishes is an empty
# typed table, as the chain's records load makes it before anyone publishes.
set -euo pipefail

usage() {
  echo "usage: dev_build.sh [--warehouse duckdb|postgres] [--keep DIR] [--budget-records] SELECTOR" >&2
  exit 2
}

warehouse=duckdb
keep=""
selector=""
budget_records=false
while [ $# -gt 0 ]; do
  case "$1" in
    --warehouse)
      [ $# -ge 2 ] || usage
      warehouse="$2"
      shift 2
      ;;
    --budget-records)
      budget_records=true
      shift
      ;;
    --keep)
      [ $# -ge 2 ] || usage
      keep="$2"
      shift 2
      ;;
    -*) usage ;;
    *)
      [ -z "$selector" ] || usage
      selector="$1"
      shift
      ;;
  esac
done
[ -n "$selector" ] || usage
if [ -n "$keep" ]; then
  if [ "$warehouse" != duckdb ]; then
    echo "dev_build.sh: --keep keeps a duckdb build only" >&2
    exit 2
  fi
  if [ -e "$keep" ]; then
    echo "dev_build.sh: --keep $keep already exists" >&2
    exit 2
  fi
  mkdir -p "$(dirname "$keep")"
  keep="$(cd "$(dirname "$keep")" && pwd)/$(basename "$keep")"
fi
case "$warehouse" in
  duckdb | postgres) ;;
  *)
    echo "dev_build.sh: unknown warehouse '$warehouse', expected duckdb or postgres" >&2
    exit 2
    ;;
esac

# The same rows on every run: scale 0.1 of the default seed, ending on a fixed day.
scale=0.1
end_date=2026-10-24

scripts_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
checkout="$(git -C "$scripts_dir" rev-parse --show-toplevel)"
cd "$checkout"

mkdir -p .metrics_book/state/dev
state="$(mktemp -d "$checkout/.metrics_book/state/dev/build.XXXXXX")"
downloads=""
container=""
loading=""
kept=false
cleanup() {
  if [ -n "$loading" ]; then
    kill "$loading" 2> /dev/null || true
    wait "$loading" || true
  fi
  if [ -n "$keep" ] && [ "$kept" = false ]; then
    rm -rf "$keep"
  fi
  if [ -n "$downloads" ]; then
    rm -rf "$downloads"
  fi
  if [ -n "$container" ]; then
    docker stop "$container" > /dev/null
  fi
  rm -rf "$state"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

mkdir -p "$checkout/.cache/dbt-downloads"
downloads="$(mktemp -d "$checkout/.cache/dbt-downloads/run.XXXXXX")"
export DBT_DOWNLOADS_DIR="$downloads"

export DBT_SEND_ANONYMOUS_USAGE_STATS=false
export DBT_TARGET_PATH="$state/target"
export DBT_LOG_PATH="$state/logs"
export RUNTIME__DLTHUB_TELEMETRY=false
# What the runner sets for a run (docs/build/README.md): the run's id. On duckdb
# the marts go to the lake beside the build file (metrics_book.lake).
MB_RUN_ID="$(uv run python -c 'import uuid; print(uuid.uuid4())')"
export MB_RUN_ID
build_dir="$state"
if [ -n "$keep" ]; then
  build_dir="$keep"
  mkdir -p "$build_dir"
fi

load=(uv run python "$scripts_dir/load_sample_data.py" --warehouse "$warehouse"
  --scale "$scale" --end-date "$end_date" --pipelines-dir "$state/pipelines")
# The one profile writer, shared with mb check (apps/cli/src/metrics_book/dbt_profile.py).
profile=(uv run python -m metrics_book.dbt_profile --warehouse "$warehouse"
  --out-dir "$state")

# The load needs nothing of the project, so on duckdb it runs while the project
# is made. On postgres the server starts first.
if [ "$warehouse" = duckdb ]; then
  "${load[@]}" --duckdb-path "$build_dir/build.duckdb" &
  loading=$!
fi

project="$state/project"
uv run mb init "$project" --name dev_build > /dev/null
uv run mb templates install ecommerce --project "$project" > /dev/null
project_dir="$project/transform"

if [ "$warehouse" = duckdb ]; then
  "${profile[@]}" --duckdb-path "$build_dir/build.duckdb"
else
  name="$(basename "$checkout")-dev-warehouse"
  if docker container inspect "$name" > /dev/null 2>&1; then
    echo "dev_build.sh: container $name already exists, from another dev_build.sh" \
      "in this checkout or one that was killed. Remove it with: docker rm -f $name" >&2
    exit 1
  fi
  checksum="$(printf '%s' "$checkout" | cksum | cut -d ' ' -f 1)"
  port=$((20000 + checksum % 10000))
  DBT_ENV_SECRET_WAREHOUSE_PASSWORD="$(uv run python -c 'import secrets; print(secrets.token_hex(16))')"
  export DBT_ENV_SECRET_WAREHOUSE_PASSWORD
  # The data lives on the container's own disk, removed with it. On a tmpfs it
  # would count against the 1 GB as memory, and the 1.7 million rows of the
  # variant-day grid alone push the container into swap.
  POSTGRES_PASSWORD="$DBT_ENV_SECRET_WAREHOUSE_PASSWORD" docker run --detach --rm \
    --name "$name" --memory 1g --pids-limit 512 --init \
    --env POSTGRES_DB=warehouse --env POSTGRES_USER=warehouse --env POSTGRES_PASSWORD \
    --publish "127.0.0.1:$port:5432" \
    pgvector/pgvector:pg18@sha256:38681dc6eaf55308e2a4c6de392d131652dcfac70e1263e35cd9b5ea3fe39782 > /dev/null
  container="$name"
  # The image's first start runs a server on the socket only, then restarts it;
  # asking over TCP waits for the real one.
  for _ in $(seq 60); do
    if docker exec "$container" pg_isready --host 127.0.0.1 --quiet; then
      break
    fi
    sleep 1
  done
  docker exec "$container" pg_isready --host 127.0.0.1 --quiet
  url="postgresql://warehouse:$DBT_ENV_SECRET_WAREHOUSE_PASSWORD@127.0.0.1:$port/warehouse"
  MB_DEV_WAREHOUSE_URL="$url" "${load[@]}"
  "${profile[@]}" --postgres-port "$port"
fi

dbt_flags=(--project-dir "$project_dir" --profiles-dir "$state")
uv run dbt deps "${dbt_flags[@]}"
if [ -n "$loading" ]; then
  wait "$loading"
  loading=""
fi

# The chain loads the project's published records before every build, so the
# models read raw_records as they find it. Without --budget-records each
# published type is loaded empty, as before anyone publishes.
records=(uv run python -m testkit.budgets --warehouse "$warehouse"
  --pipelines-dir "$state/pipelines")
if [ "$budget_records" = false ]; then
  records+=(--empty-for "$project")
fi
if [ "$warehouse" = duckdb ]; then
  PYTHONPATH="$checkout/stack/testkit/src${PYTHONPATH:+:$PYTHONPATH}" "${records[@]}" --duckdb-path "$build_dir/build.duckdb"
else
  PYTHONPATH="$checkout/stack/testkit/src${PYTHONPATH:+:$PYTHONPATH}" MB_DEV_WAREHOUSE_URL="$url" "${records[@]}"
fi

# A selector that matches nothing is an error, not an empty build that passes.
# A test runs only when the selection builds every model it reads, so a base
# package builds on its own while the tests between packages wait for a build
# of them all (docs/design/ecommerce_marts.md, Packages).
uv run dbt build "${dbt_flags[@]}" --select "$selector" \
  --indirect-selection buildable \
  --warn-error-options '{"error": ["NoNodesForSelectionCriteria"]}'

if [ -n "$keep" ]; then
  # What the runner's lake_maintain does before a publish: small files merged,
  # no delete file.
  uv run python -m metrics_book.lake maintain "$keep/lake"
  mv "$state/target/manifest.json" "$keep/"
  printf '%s\n' "$MB_RUN_ID" > "$keep/run_id"
  kept=true
fi
