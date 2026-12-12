#!/usr/bin/env bash
# The three-way serving probe on a VM, from a checkout of this commit:
# the template's publish, scaled to a synthetic generation of about 4.6 GB of
# Parquet, served to anfra as views, a frozen catalog and native tables.
# Everything it writes stays under .metrics_book/state/probe-serve, which the
# host's Docker can mount, and is removed at the end except results.json.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
probe=stack/probe/serve_parquet_vs_native
work="$PWD/.metrics_book/state/probe-serve"
factor="${FACTOR:-620}"
rm -rf "$work/gen" "$work/run" "$work/ext"
mkdir -p "$work/ext"
state=$(uv run --frozen --no-sync python apps/web/scripts/check_ui_project.py api-semantic | tail -1)
views=$(ls "$state"/anfra_config/serve-*.duckdb)
arch=$(docker info --format '{{.Architecture}}')
case "$arch" in x86_64) platform=linux_amd64 ;; aarch64) platform=linux_arm64 ;; *)
  echo "arch $arch"
  exit 2
  ;;
esac
# The first match only: under pipefail, find | head ends in SIGPIPE, and find
# exits 1 on any folder it may not read.
extension=$(find / -path "*/v1.5.6/$platform/ducklake.duckdb_extension" -print -quit 2> /dev/null || true)
test -n "$extension"
cp "$extension" "$work/ext/"
chmod 0644 "$work/ext/ducklake.duckdb_extension"
echo "load $(uptime)"
uv run --frozen --no-sync python "$probe/make_generation.py" --views "$views" --out "$work/gen" --factor "$factor"
uv run --frozen --no-sync python "$probe/anfra_bench.py" --views "$work/gen/serve-synthetic.duckdb" \
  --catalog "$work/gen/lake.ducklake" --mount "$work/gen" --out "$work/run" \
  --pages "$probe/pages.json" --semantic templates/ecommerce/semantic \
  --ducklake-ext "$work/ext" --rounds "${ROUNDS:-3}" --warm "${WARM:-5}"
echo "load $(uptime)"
python3 "$probe/summarize.py" "$work/run/results.json"
cp "$work/run/results.json" "$work/results.json"
rm -rf "$work/gen" "$work/run" "$work/ext"
