#!/usr/bin/env bash
# One example dev stack at this checkout, sample data at SCALE, then the serve
# probe (probe.py). Run from the checkout's root on a test VM, through its slot:
#   OUT=<folder outside the clone> SCALE=10 bash stack/probe/serve_tuning/run.sh
set -u
out=${OUT:?OUT names a folder outside the clone}
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
rm -rf "$out"
mkdir -p "$out"
chmod 777 "$out"
export SOURCES__SAMPLE_ECOMMERCE__SCALE=${SCALE:-10}
cleanup() {
  set +e
  for id in $(docker ps -aq --filter label=org.metrics-book.probe=serve-tuning); do
    docker rm -f "$id" > /dev/null
  done
  (cd examples/ecommerce && uv run mb dev reset --json > "$out/reset.json" 2>&1)
  echo "cleanup done"
}
trap cleanup EXIT
echo "up start $(date -u +%H:%M:%S) scale $SOURCES__SAMPLE_ECOMMERCE__SCALE load $(cut -d' ' -f1-3 /proc/loadavg)"
(cd examples/ecommerce && uv run mb dev up --core ../.. --wait --json > "$out/up.json" 2> "$out/up.err") ||
  {
    echo "up failed"
    tail -c 2000 "$out/up.json" "$out/up.err"
    exit 1
  }
field() { python3 -c "import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])" "$1" "$2"; }
url=$(field "$out/up.json" url)
project=$(field "$out/up.json" project_name)
echo "stack $project at $url up $(date -u +%H:%M:%S)"
python3 -c "import json,sys; d=json.load(open(sys.argv[1])); print('sample_data', json.dumps(d.get('sample_data'))[:600])" "$out/up.json"
uv run python stack/dev/page_timing.py management/overview --url "$url" --project "$project" \
  --rounds 1 --warm 0 > /dev/null 2>> "$out/timing.err" || echo "warm-up read failed"
for _ in $(seq 60); do
  awk '{exit !($1 < 2.5)}' /proc/loadavg && break
  sleep 10
done
echo "probe start $(date -u +%H:%M:%S) load $(cut -d' ' -f1-3 /proc/loadavg)"
uv run python "$here/probe.py" --project "$project" --url "$url" --out "$out" \
  --rounds "${ROUNDS:-3}" --warm "${WARM:-3}" \
  --variants "${VARIANTS:-base,threads1,threads_half,no_insertion_order,file_cache_off}" \
  "${STEPS:-all}" || echo "probe failed"
echo "end $(date -u +%H:%M:%S) load $(cut -d' ' -f1-3 /proc/loadavg)"
