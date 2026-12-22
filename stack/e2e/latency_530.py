"""Measure page read latency on a scale 1 dev stack, idle and while a chain builds.

Issue 530. A measurement, not a test: this branch is not for merge. One run
sizes one stack (--size host or --size 8g), waits for its first chain and
catalog, reads three pages with 4 reads in flight, first idle for a fixed
window, then for as long as a full chain runs with one large CSV export always
in flight. It then times the sample's load job with 1 and 4 normalize workers.
Every stage prints one JSON line; the last line is the whole result.

    uv run python stack/e2e/latency_530.py --size 8g
"""

import argparse
import glob
import json
import os
import statistics
import subprocess
import sys
import tempfile
import threading
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import httpx

_CHECKOUT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(_CHECKOUT), str(_CHECKOUT / "stack/testkit/src")]

from e2e_support import (  # noqa: E402
    CORE_ROOT,
    OUTSIDE_BUILD_LANE,
    E2eStack,
    dev_up,
    make_project,
    owned_run,
    run,
    stack_port,
    tear_down,
)

from metrics_book import sizing  # noqa: E402

DEV_ADMIN = "dev@metrics-book.test"
HOME = "management/overview"
CANDIDATES = (
    "management/overview",
    "management/profit",
    "management/acquisition",
    "management/retention",
    "operations/performance",
    "products/inventory",
)
BODY = {"filters": {}, "inline_complete": True, "defer_kpi_comparison_series": True}
VD = "fct_ecommerce_high_level__variant_days."
OL = "fct_orders_base__order_lines."
EXPORTS = (
    (
        "ecommerce_inventory",
        "explore { dimensions { "
        + ", ".join(
            VD + name
            for name in (
                "variant_day_sk",
                "calendar_date",
                "variant_id",
                "product_id",
                "warehouse_id",
                "units_on_hand",
                "unit_cost_excl_vat_eur",
                "stock_value_at_cost_excl_vat_eur",
                "units_sold",
                "units_returned",
                "units_received",
            )
        )
        + " } }",
    ),
    (
        "ecommerce_sales",
        "explore { dimensions { "
        + ", ".join(
            OL + name
            for name in ("order_line_id", "order_id", "customer_id", "customer_type")
        )
        + " } }",
    ),
)
EXPORT_LIMIT = 50_000
STARTED = time.monotonic()


def say(stage: str, **details: object) -> None:
    line = {"stage": stage, "at": round(time.monotonic() - STARTED, 1), **details}
    print(json.dumps(line, default=str), flush=True)


def host_facts() -> dict[str, Any]:
    swaps = Path("/proc/swaps").read_text().splitlines()[1:]
    meminfo = {
        line.split(":")[0]: line.split(":")[1].strip()
        for line in Path("/proc/meminfo").read_text().splitlines()
        if line.split(":")[0] in ("MemTotal", "MemAvailable", "SwapTotal", "SwapFree")
    }
    return {
        "time": datetime.now(UTC).isoformat(),
        "cpus": os.cpu_count(),
        "load": [round(x, 2) for x in os.getloadavg()],
        "swaps": swaps,
        "meminfo": meminfo,
    }


def percentile(values: list[float], at: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    rank = (len(ordered) - 1) * at / 100
    low = int(rank)
    high = min(low + 1, len(ordered) - 1)
    return round(ordered[low] + (ordered[high] - ordered[low]) * (rank - low), 1)


def stats(values: list[float]) -> dict[str, Any]:
    return {
        "n": len(values),
        "p50": percentile(values, 50),
        "p95": percentile(values, 95),
        "p99": percentile(values, 99),
        "mean": round(statistics.fmean(values), 1) if values else None,
        "max": round(max(values), 1) if values else None,
    }


def client(url: str) -> httpx.Client:
    made = httpx.Client(
        base_url=url,
        headers={"Origin": url},
        trust_env=False,
        timeout=300,
        limits=httpx.Limits(keepalive_expiry=0.5),
    )
    signed = made.post("/api/auth/dev/sign-in", json={"email": DEV_ADMIN})
    if signed.status_code != 200:
        raise SystemExit(f"dev sign-in refused: {signed.status_code}")
    return made


def read_page(http: httpx.Client, page: str) -> dict[str, Any]:
    wall = time.time()
    started = time.perf_counter()
    first: float | None = None
    done: dict[str, Any] | None = None
    block_errors = 0
    status = None
    failure = None
    try:
        with http.stream("POST", f"/api/v1/pages/{page}/read", json=BODY) as answer:
            status = answer.status_code
            if status != 200:
                failure = answer.read()[:200].decode(errors="replace")
            else:
                for raw in answer.iter_lines():
                    if not raw:
                        continue
                    line = json.loads(raw)
                    if first is None and "block" in line:
                        first = time.perf_counter()
                    if line.get("done") is True:
                        done = line
                    elif "error" in line:
                        block_errors += 1
    except (httpx.HTTPError, ValueError) as error:
        failure = type(error).__name__ + ": " + str(error)[:160]
    ended = time.perf_counter()
    timing = (done or {}).get("timing") or {}
    return {
        "page": page,
        "start": wall,
        "end": wall + (ended - started),
        "ok": failure is None and done is not None,
        "status": status,
        "failure": failure,
        "block_errors": block_errors,
        "client_ms": round((ended - started) * 1000, 1),
        "first_part_ms": None if first is None else round((first - started) * 1000, 1),
        "server_total_ms": timing.get("total_ms"),
        "warehouse_ms": timing.get("warehouse_ms"),
        "queries": (done or {}).get("queries"),
    }


def readers(
    url: str, pages: list[str], stop: threading.Event, deadline: float | None
) -> list[dict[str, Any]]:
    """4 reads in flight until stop is set or the deadline passes."""
    reads: list[dict[str, Any]] = []
    lock = threading.Lock()

    def loop(index: int) -> None:
        http = client(url)
        n = index
        try:
            while not stop.is_set() and (deadline is None or time.time() < deadline):
                read = read_page(http, pages[n % len(pages)])
                n += 1
                with lock:
                    reads.append(read)
        finally:
            http.close()

    threads = [threading.Thread(target=loop, args=(i,)) for i in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    return reads


def summarize(reads: list[dict[str, Any]]) -> dict[str, Any]:
    ok = [r for r in reads if r["ok"]]
    out: dict[str, Any] = {
        "reads": len(reads),
        "failed": len(reads) - len(ok),
        "failures": sorted({str(r["failure"])[:120] for r in reads if not r["ok"]})[:5],
        "reads_with_block_errors": sum(r["block_errors"] > 0 for r in ok),
        "client_ms": stats([r["client_ms"] for r in ok]),
        "server_total_ms": stats(
            [r["server_total_ms"] for r in ok if r["server_total_ms"] is not None]
        ),
        "warehouse_ms": stats(
            [r["warehouse_ms"] for r in ok if r["warehouse_ms"] is not None]
        ),
        "by_page": {},
    }
    if ok:
        span = max(r["end"] for r in ok) - min(r["start"] for r in ok)
        out["window_seconds"] = round(span, 1)
        out["reads_per_second"] = round(len(ok) / span, 2) if span else None
    for page in sorted({r["page"] for r in reads}):
        mine = [r for r in ok if r["page"] == page]
        out["by_page"][page] = {
            "client_ms": stats([r["client_ms"] for r in mine]),
            "queries": statistics.median([r["queries"] for r in mine])
            if mine
            else None,
        }
    return out


def buckets(reads: list[dict[str, Any]], origin: float, width: float = 30.0) -> list:
    out: dict[int, list[float]] = {}
    for r in reads:
        if r["ok"]:
            out.setdefault(int((r["start"] - origin) // width), []).append(
                r["client_ms"]
            )
    return [
        {
            "from_s": int(k * width),
            "n": len(v),
            "p50": percentile(v, 50),
            "p95": percentile(v, 95),
        }
        for k, v in sorted(out.items())
    ]


def export_once(http: httpx.Client, dataset: str, aql: str) -> dict[str, Any]:
    started = time.perf_counter()
    wall = time.time()
    try:
        answer = http.post(
            "/api/v1/query",
            json={"dataset": dataset, "aql": aql, "limit": EXPORT_LIMIT},
            timeout=900,
        )
        queried = time.perf_counter()
        if answer.status_code != 200:
            return {
                "ok": False,
                "start": wall,
                "status": answer.status_code,
                "failure": answer.text[:300],
                "seconds": round(queried - started, 2),
            }
        body = answer.json()
        csv_url = body.get("csv_url")
        size = 0
        if csv_url:
            with http.stream("GET", csv_url, timeout=900) as download:
                if download.status_code != 200:
                    return {
                        "ok": False,
                        "start": wall,
                        "status": download.status_code,
                        "failure": "csv " + download.read()[:200].decode(),
                    }
                for chunk in download.iter_bytes():
                    size += len(chunk)
        ended = time.perf_counter()
        return {
            "ok": True,
            "start": wall,
            "end": wall + (ended - started),
            "total_rows": body.get("total_rows"),
            "csv_bytes": size,
            "query_seconds": round(queried - started, 2),
            "seconds": round(ended - started, 2),
        }
    except httpx.HTTPError as error:
        return {
            "ok": False,
            "start": wall,
            "failure": type(error).__name__,
            "seconds": round(time.perf_counter() - started, 2),
        }


DISK = """
import json, os, shutil
vanished = 0
def size(path):
    # A load's scratch files come and go while it is walked; count those.
    global vanished
    total = 0
    for folder, _, files in os.walk(path):
        for name in files:
            try:
                total += os.lstat(os.path.join(folder, name)).st_blocks * 512
            except FileNotFoundError:
                vanished += 1
    return total
build = shutil.disk_usage('/data/build')
marts = shutil.disk_usage('/data/marts')
out = {'build_disk_total': build.total, 'build_disk_free': build.free,
       'marts_disk_total': marts.total, 'marts_disk_free': marts.free,
       'build_bytes': size('/data/build'), 'marts_bytes': size('/data/marts')}
for name in sorted(os.listdir('/data/build')):
    path = '/data/build/' + name
    out['build/' + name] = size(path) if os.path.isdir(path) else (
        os.lstat(path).st_blocks * 512)
out['vanished_files'] = vanished
print(json.dumps(out))
"""


def disk(stack: E2eStack) -> dict[str, Any]:
    try:
        found = stack.jobs_python(DISK, user=OUTSIDE_BUILD_LANE)
        found["t"] = time.time()
        return found
    except Exception as error:
        return {"error": str(error)[:200], "t": time.time()}


CGROUP_FILES = (
    "memory.max",
    "memory.peak",
    "memory.current",
    "memory.low",
    "memory.swap.current",
    "memory.swap.max",
    "memory.swap.peak",
    "cpu.max",
    "cpu.weight",
)


def cgroups(project: str) -> dict[str, Any]:
    listed = subprocess.run(
        [
            "docker",
            "ps",
            "--no-trunc",
            "--filter",
            f"label=com.docker.compose.project={project}",
            "--format",
            '{{.ID}} {{.Names}} {{.Label "com.docker.compose.service"}}',
        ],
        capture_output=True,
        text=True,
        check=False,
    ).stdout.split("\n")
    out: dict[str, Any] = {}
    for line in filter(None, listed):
        ident, name, service = line.split(" ", 2)
        places = [
            f"/sys/fs/cgroup/docker/{ident}",
            f"/sys/fs/cgroup/system.slice/docker-{ident}.scope",
        ]
        found = next((p for p in places if os.path.isdir(p)), None)
        if found is None:
            matches = glob.glob(f"/sys/fs/cgroup/**/*{ident}*", recursive=True)
            found = next((m for m in matches if os.path.isdir(m)), None)
        entry: dict[str, Any] = {"cgroup": found}
        if found:
            for name_ in CGROUP_FILES:
                try:
                    entry[name_] = Path(found, name_).read_text().strip()
                except OSError:
                    entry[name_] = None
            events_file = Path(found, "memory.events")
            events = events_file.read_text().split() if events_file.exists() else []
            entry["memory.events"] = dict(zip(events[::2], events[1::2], strict=True))
        out[name if service in out else service] = entry
    return out


def chain_row(stack: E2eStack, run_id: str) -> dict[str, Any]:
    (row,) = stack.sql(
        "jobs_rw",
        "metrics_book",
        "select id, job, status, error, "
        "extract(epoch from started_at) as started, "
        "extract(epoch from finished_at) as finished "
        "from run where id = %s",
        (run_id,),
    )
    return row


def steps(stack: E2eStack, run_id: str) -> list[dict[str, Any]]:
    found = stack.steps(run_id)
    out = []
    for step in found:
        detail = step.get("detail")
        if isinstance(detail, str):
            detail = json.loads(detail)
        keep = {}
        if isinstance(detail, dict):
            keep = {
                k: v
                for k, v in detail.items()
                if k.endswith("_ms") or k in ("rows", "phase")
            }
        out.append(
            {
                "name": step["name"],
                "kind": step["kind"],
                "wall_ms": step["wall_ms"],
                "status": step["status"],
                "peak_rss_mib": round(step["peak_rss_bytes"] / 1048576, 1)
                if step.get("peak_rss_bytes")
                else None,
                **({"detail": keep} if keep else {}),
            }
        )
    return out


def sizing_record() -> dict[str, Any]:
    def capture(argv: list[str]) -> str:
        return subprocess.run(argv, capture_output=True, text=True, check=True).stdout

    host = sizing.docker_host(capture)
    sized = sizing.size(host, sizing.read_settings((), os.environ), deployment="dev")
    return {
        "host_memory_mib": host.memory_mib,
        "host_cpus": host.cpus,
        "budget_memory_mib": sized.budget_memory.value,
        "budget_cpus": sized.budget_cpus.value,
        "cpu_mode": sized.cpu_mode,
        "variables": sized.variables(),
    }


def wait_first_chain(stack: E2eStack, result: dict[str, Any]) -> None:
    """make_project empties the schedules, so mb dev up asks for no chain:
    the first one is asked for here, as the e2e groups do."""
    stack.settled()
    job = stack.run_job("chain")
    result["first_chain"] = {
        "run_id": job.id,
        "status": job.status,
        "error": job.error,
        "seconds": round(job.wall_seconds, 1),
        "steps": steps(stack, job.id),
    }
    say("first_chain", **result["first_chain"])
    if job.status != "passed":
        raise SystemExit("the first chain did not pass")
    ok = stack.wait_for_row(
        "select 1 from catalog_sync where status = 'passed'", seconds=900
    )
    say("catalog", passed=ok)
    if not ok:
        raise SystemExit("no catalog sync passed")


def measure(options: argparse.Namespace) -> dict[str, Any]:
    result: dict[str, Any] = {
        "issue": 530,
        "size": options.size,
        "commit": run(["git", "rev-parse", "HEAD"]).strip(),
        "host_at_start": host_facts(),
        "settings": {
            "idle_seconds": options.idle_seconds,
            "in_flight": 4,
            "export_limit": EXPORT_LIMIT,
        },
    }
    say("start", **result)
    for name in sizing.SETTINGS:
        os.environ.pop(name, None)
    if options.size == "8g":
        os.environ["MB_STACK_MEMORY"] = "6876m"
        os.environ["MB_STACK_CPUS"] = "2"
    os.environ["SOURCES__SAMPLE_ECOMMERCE__SCALE"] = "1"
    os.environ.pop("SOURCES__SAMPLE_ECOMMERCE__END_DATE", None)
    os.environ["MB_MEASURE_NORMALIZE_WORKERS"] = "1"
    os.environ["MB_DEV_PORT"] = str(stack_port())
    result["sizing"] = sizing_record()
    say("sizing", **result["sizing"])

    state = CORE_ROOT / ".metrics_book/state/e2e"
    state.mkdir(parents=True, exist_ok=True)
    parent = Path(tempfile.mkdtemp(prefix="latency530_", dir=state))
    root = make_project(parent, "duckdb", group="latency530")
    try:
        up_started = time.monotonic()
        dev_up(root)
        say("up", seconds=round(time.monotonic() - up_started))
        with tempfile.TemporaryDirectory(prefix="latency530_auth_") as home:
            stack = E2eStack(root, "duckdb", Path(home).resolve(), "latency530")
            wait_first_chain(stack, result)
            result["cgroups_after_first_chain"] = cgroups(stack.project_name)
            say("cgroups", cgroups=result["cgroups_after_first_chain"])
            measure_stack(stack, root, options, result)
    finally:
        try:
            tear_down(root)
        except Exception as error:
            say("teardown_failed", error=str(error)[:300])
    return result


def measure_stack(
    stack: E2eStack, root: Path, options: argparse.Namespace, result: dict[str, Any]
) -> None:
    url = stack.url
    # Warm up: every candidate twice, so compiled SQL is kept; pick pages.
    http = client(url)
    warm = [read_page(http, page) for page in CANDIDATES for _ in range(3)]
    result["warmup"] = summarize(warm)["by_page"]
    say("warmup", by_page=result["warmup"])
    pages = [HOME, *options.pages]
    result["pages"] = pages
    # Choose the export: the first shape the API answers.
    export_shape = None
    for dataset, aql in EXPORTS:
        tried = export_once(http, dataset, aql)
        say("export_probe", dataset=dataset, **tried)
        if tried["ok"]:
            export_shape = (dataset, aql)
            result["export_probe"] = {"dataset": dataset, **tried}
            break
    http.close()
    result["export"] = {"dataset": export_shape and export_shape[0]}

    # Idle.
    result["host_before_idle"] = host_facts()
    deadline = time.time() + options.idle_seconds
    idle_reads = readers(url, pages, threading.Event(), deadline)
    result["host_after_idle"] = host_facts()
    result["idle"] = summarize(idle_reads)
    say("idle", **result["idle"], host=result["host_after_idle"])

    # Under build: a full chain, one export always in flight, 4 reads in flight.
    result["host_before_build"] = host_facts()
    result["disk_before_build"] = disk(stack)
    stop = threading.Event()
    chain: dict[str, Any] = {}

    def chain_thread() -> None:
        chain["requested"] = time.time()
        try:
            job = stack.run_job("chain")
            chain.update(run_id=job.id, status=job.status, error=job.error)
        except Exception as error:
            chain["exception"] = str(error)[:500]
        finally:
            chain["returned"] = time.time()
            stop.set()

    exports: list[dict[str, Any]] = []

    def export_thread() -> None:
        if export_shape is None:
            return
        http = client(url)
        try:
            while not stop.is_set():
                exported = export_once(http, *export_shape)
                exports.append(exported)
                # A refused export must not turn into a tight loop of requests.
                if not exported["ok"]:
                    stop.wait(5)
        finally:
            http.close()

    samples: list[dict[str, Any]] = []

    def disk_thread() -> None:
        while not stop.wait(10):
            samples.append(disk(stack))

    started = [
        threading.Thread(target=chain_thread),
        threading.Thread(target=export_thread),
        threading.Thread(target=disk_thread),
    ]
    for thread in started:
        thread.start()
    build_reads = readers(url, pages, stop, None)
    for thread in started:
        thread.join()
    result["host_after_build"] = host_facts()
    result["disk_after_build"] = disk(stack)
    say("chain", **chain)
    if "run_id" in chain:
        row = chain_row(stack, chain["run_id"])
        chain["started"] = float(row["started"])
        chain["finished"] = float(row["finished"])
        chain["seconds"] = round(chain["finished"] - chain["started"], 1)
        chain["steps"] = steps(stack, chain["run_id"])
        inside = [
            r
            for r in build_reads
            if r["start"] >= chain["started"] and r["end"] <= chain["finished"]
        ]
    else:
        inside = build_reads
    result["chain"] = chain
    result["build"] = summarize(inside)
    result["build_all_reads"] = summarize(build_reads)
    result["build_buckets"] = buckets(inside, chain.get("started", 0))
    done = [e for e in exports if e.get("ok")]
    result["export"].update(
        count=len(exports),
        failed=len(exports) - len(done),
        failures=[e.get("failure") for e in exports if not e.get("ok")][:3],
        seconds=[e["seconds"] for e in exports],
        rows=done[0]["total_rows"] if done else None,
        csv_bytes=done[0]["csv_bytes"] if done else None,
        first_start=exports[0]["start"] if exports else None,
    )
    peaks: dict[str, Any] = {}
    for sample in samples:
        for key, value in sample.items():
            if key.startswith("build/") or key in ("build_bytes", "marts_bytes"):
                peaks[key] = max(peaks.get(key, 0), value)
            if key in ("build_disk_free", "marts_disk_free"):
                peaks["min_" + key] = min(peaks.get("min_" + key, value), value)
    result["disk_peaks_during_build"] = peaks
    result["disk_samples"] = len(samples)
    result["cgroups_after_build"] = cgroups(stack.project_name)
    idle_p95 = result["idle"]["client_ms"]["p95"]
    build_p95 = result["build"]["client_ms"]["p95"]
    result["ratio_p95"] = (
        round(build_p95 / idle_p95, 2) if idle_p95 and build_p95 else None
    )
    result["target_met"] = (
        result["ratio_p95"] <= 1.5 if result["ratio_p95"] is not None else None
    )
    say(
        "build",
        **result["build"],
        ratio_p95=result["ratio_p95"],
        export=result["export"],
        disk_peaks=peaks,
        buckets=result["build_buckets"],
        chain_seconds=chain.get("seconds"),
        chain_steps=chain.get("steps"),
        host=result["host_after_build"],
        cgroups=result["cgroups_after_build"],
    )
    say("partial_result", result=result)

    # Normalize workers: the load job alone, ABBA, the jobs container fresh
    # before each so its memory.peak is that load's.
    loads: list[dict[str, Any]] = []
    order = [1, 4, 4, 1][: options.loads]
    for workers in order:
        if time.monotonic() - STARTED > options.budget_minutes * 60:
            say("load_skipped", workers=workers, reason="budget")
            continue
        os.environ["MB_MEASURE_NORMALIZE_WORKERS"] = str(workers)
        stack.compose(
            "up", "--detach", "--wait", "--no-deps", "--force-recreate", "jobs"
        )
        host = host_facts()
        job = stack.run_job("load")
        found = steps(stack, job.id)
        jobs_cgroup = cgroups(stack.project_name).get("jobs", {})
        entry = {
            "workers": workers,
            "status": job.status,
            "error": job.error,
            "wall_seconds": round(job.wall_seconds, 1),
            "load_before": host["load"],
            "dlt_steps": [s for s in found if s["kind"] == "dlt_pipeline"],
            "jobs_memory_peak_mib": round(int(jobs_cgroup["memory.peak"]) / 1048576)
            if jobs_cgroup.get("memory.peak")
            else None,
            "jobs_memory_max": jobs_cgroup.get("memory.max"),
            "jobs_swap_peak": jobs_cgroup.get("memory.swap.peak"),
            "jobs_oom": (jobs_cgroup.get("memory.events") or {}).get("oom_kill"),
            "steps": found,
        }
        loads.append(entry)
        say("load", **entry)
    result["normalize"] = loads
    result["host_at_end"] = host_facts()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--size", choices=("host", "8g"), required=True)
    parser.add_argument("--idle-seconds", type=int, default=240)
    parser.add_argument(
        "--pages",
        nargs=2,
        default=["management/profit", "management/acquisition"],
    )
    parser.add_argument("--loads", type=int, default=4)
    parser.add_argument("--budget-minutes", type=float, default=50)
    options = parser.parse_args()
    with owned_run():
        result = measure(options)
        print("RESULT " + json.dumps(result, default=str), flush=True)


if __name__ == "__main__":
    main()
