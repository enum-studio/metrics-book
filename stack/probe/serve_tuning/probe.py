"""Where a served read's warehouse time goes on the duckdb views route.

Runs in a metrics-book checkout in the test container, against a dev stack of
the example project (mb dev up). Steps:

  collect  read each page once through the api with a fresh compile, and keep
           the SQL anfra ran for it (compiled_sql), per page
  layout   each served mart's files, row groups and bytes
  profile  each SQL in a plain DuckDB 1.5.6 on the serve file, with and
           without the Parquet metadata cache, and a per-operator profile
  anfra    each variant's anfra (the data source path's settings) started
           fresh per round, hardened as the stack runs it, with the stack's
           anfra CPU and memory: the first query (instance open), the first
           pass over every page (files untouched), warm passes, and passes
           with the api's three queries in flight; page cache evicted or not

    uv run python probe.py --project <p> --url <api> --out <dir> all
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import subprocess
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx

sys.path.insert(0, str(Path.cwd() / "stack/dev"))
import page_timing

ANFRA = (
    "ghcr.io/holistics/anfra:0.25.1"
    "@sha256:772daf2519cc09c56f8538d75271dc823f66a2b0e62a4970ed609fac937d5581"
)
LABEL = "org.metrics-book.probe=serve-tuning"
HERE = Path(__file__).resolve().parent
PAGES = [
    "management/overview",
    "management/profit",
    "products/merchandising",
    "operations/performance",
    "products/inventory",
    "management/retention",
]
BODY = {"filters": {}, "inline_complete": True, "defer_kpi_comparison_series": True}


def sh(*arguments: str, check: bool = True, input: str | None = None) -> str:
    done = subprocess.run(
        arguments, capture_output=True, text=True, check=False, input=input
    )
    if check and done.returncode != 0:
        raise RuntimeError(f"{' '.join(arguments[:5])}: {done.stderr[-1500:]}")
    return done.stdout.strip()


def service(project: str, name: str) -> str:
    found = sh(
        "docker",
        "ps",
        "-q",
        "--filter",
        f"label=com.docker.compose.project={project}",
        "--filter",
        f"label=com.docker.compose.service={name}",
    ).split()
    if len(found) != 1:
        raise RuntimeError(f"expected one {name} in {project}, found {found}")
    return found[0]


def psql(project: str, query: str) -> str:
    return sh(
        "docker",
        "exec",
        service(project, "postgres"),
        "psql",
        "-U",
        "postgres",
        "-d",
        "metrics_book",
        "-tAX",
        "-c",
        query,
    )


def load() -> str:
    return Path("/proc/loadavg").read_text().split()[0]


def stack_facts(project: str) -> dict:
    anfra = service(project, "anfra")
    inspect = json.loads(sh("docker", "inspect", anfra))[0]
    jobs = service(project, "jobs")
    source = sh("docker", "exec", anfra, "cat", "/data/anfra_config/data_sources.yml")
    path = source.split("path:", 1)[1].strip().strip("'\"").split("\n")[0].strip("'\"")
    return {
        "anfra_cpus": inspect["HostConfig"]["NanoCpus"] / 1e9,
        "anfra_memory": inspect["HostConfig"]["Memory"],
        "jobs_image": json.loads(sh("docker", "inspect", jobs))[0]["Config"]["Image"],
        "marts_volume": f"{project}_marts",
        "config_volume": f"{project}_anfra_config",
        "serve_path": path,
        "serve_file": path.split("?", 1)[0],
        "host_cpus": os.cpu_count(),
    }


def duck(facts: dict, out: Path, *arguments: str) -> str:
    """duck.py in the stack's own jobs image, with the volumes read-only."""
    return sh(
        "docker",
        "run",
        "--rm",
        "--init",
        "--pids-limit",
        "256",
        "--label",
        LABEL,
        "--network",
        "none",
        "--cpus",
        str(facts["anfra_cpus"]),
        "--memory",
        str(facts["anfra_memory"]),
        "--read-only",
        "--tmpfs",
        "/tmp:size=256m",
        "--volume",
        f"{facts['marts_volume']}:/data/marts:ro",
        "--volume",
        f"{facts['config_volume']}:/data/anfra_config:ro",
        "--volume",
        f"{HERE}:/probe:ro",
        "--volume",
        f"{out}:/out",
        "--entrypoint",
        "/app/.venv/bin/python3",
        facts["jobs_image"],
        # explain.py takes the same volumes; its first argument names it.
        "/probe/explain.py" if arguments[0] == "explain" else "/probe/duck.py",
        *(arguments[1:] if arguments[0] == "explain" else arguments),
    )


# collect ---------------------------------------------------------------------


def collect(project: str, url: str, out: Path) -> dict:
    pages: dict[str, list[dict]] = {}
    timings: dict[str, dict] = {}
    with httpx.Client(
        base_url=url, headers={"Origin": url}, trust_env=False, timeout=120
    ) as client:
        page_timing.sign_in(client)
        for page in PAGES:
            # A fresh api process and an empty store, so every SQL the page
            # runs is compiled and kept again.
            psql(project, "delete from compiled_sql")
            page_timing.restart_api(project, url, client)
            page_timing.sign_in(client)
            timings[page] = page_timing.read_page(client, page, BODY)
            rows = psql(
                project,
                "select coalesce(json_agg(json_build_object("
                "'dataset', dataset, 'sql', sql) order by used_at), '[]') "
                "from compiled_sql",
            )
            pages[page] = json.loads(rows)
            print(
                f"collect {page}: {len(pages[page])} SQL, warehouse "
                f"{timings[page]['server']['warehouse_ms']} ms",
                flush=True,
            )
    (out / "pages.json").write_text(json.dumps(pages, indent=1))
    (out / "collect_timings.json").write_text(json.dumps(timings, indent=1))
    return pages


# anfra -----------------------------------------------------------------------


def repo(out: Path, variant: str, path: str) -> Path:
    root = out / f"repo-{variant}"
    (root / ".anfra").mkdir(parents=True, exist_ok=True)
    (root / ".anfra/config.yml").write_text("aql:\n  compiler:\n    version: v2\n")
    (root / ".anfra/data_sources.yml").write_text(
        "data_sources:\n  serve:\n    type: duckdb\n    connection:\n"
        f"      path: {json.dumps(path)}\n"
        # A second source for readiness, so the first query of `serve` is
        # still the one that opens it.
        '  ready:\n    type: duckdb\n    connection:\n      path: ":memory:"\n'
    )
    for item in [root, root / ".anfra", *root.rglob("*")]:
        item.chmod(0o755 if item.is_dir() else 0o644)
    return root


def start(name: str, root: Path, facts: dict) -> str:
    sh(
        "docker",
        "run",
        "--pids-limit",
        "512",
        "--init",
        "--detach",
        "--rm",
        "--name",
        name,
        "--label",
        LABEL,
        "--publish",
        "127.0.0.1::7878",
        "--read-only",
        "--user",
        "1000:1000",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges:true",
        "--memory",
        str(facts["anfra_memory"]),
        "--cpus",
        str(facts["anfra_cpus"]),
        "--tmpfs",
        "/tmp:size=64m",
        "--tmpfs",
        "/home/anfra/.anfra:size=512m,uid=1000,gid=1000,mode=0700,exec",
        "--volume",
        f"{root}:/repo:ro",
        "--volume",
        f"{facts['marts_volume']}:/data/marts:ro",
        "--volume",
        f"{facts['config_volume']}:/data/anfra_config:ro",
        "--workdir",
        "/repo",
        "--env",
        "ANFRA_QUERY_CACHE_ENABLED=0",
        "--env",
        "ANFRA_NO_UPDATE_NOTIFIER=1",
        "--env",
        "ANFRA_HIDE_ERROR_CAUSES=0",
        ANFRA,
        "serve",
        "--no-apps",
        "--no-mcp",
        "--addr",
        "0.0.0.0:7878",
    )
    port = sh("docker", "port", name, "7878/tcp").splitlines()[0].rsplit(":", 1)[1]
    url = f"http://127.0.0.1:{port}"
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        try:
            if "error" not in run_sql(url, "select 1", source="ready"):
                return url
        except (urllib.error.URLError, ConnectionError, OSError):
            # Refused or reset until anfra listens: still starting, so retry.
            time.sleep(0.2)
            continue
        time.sleep(0.2)
    logs = sh("docker", "logs", "--tail", "30", name, check=False)
    raise RuntimeError(f"{name} never answered a query: {logs}")


def run_sql(url: str, sql: str, source: str = "serve") -> dict:
    body = json.dumps(
        {"lang": "sql", "data_source": source, "query": sql, "page_size": 1000}
    )
    request = urllib.request.Request(
        f"{url}/api/core.query",
        data=body.encode(),
        headers={"Content-Type": "application/json", "Accept": "application/x-ndjson"},
        method="POST",
    )
    started = time.perf_counter()
    records: list = []
    timings: dict = {}
    try:
        with urllib.request.urlopen(request, timeout=300) as response:
            for line in response:
                if not line.strip():
                    continue
                event = json.loads(line)
                kind = event.get("type")
                if kind == "rows":
                    records.extend(event.get("records") or [])
                elif kind == "summary":
                    timings = event.get("timings") or {}
                elif kind == "end" and event.get("status") != "succeeded":
                    return {"error": json.dumps(event.get("error"))[:400]}
    except urllib.error.HTTPError as error:
        return {"error": f"{error.code} {error.read()[:400]!r}"}
    wall = (time.perf_counter() - started) * 1000
    steps = timings.get("steps") or []
    end = timings.get("end_ms", 0)
    stage: dict[str, float] = {}
    for at, step in enumerate(steps):
        until = steps[at + 1]["start_ms"] if at + 1 < len(steps) else end
        name = step["step"]
        if "." in name:
            continue
        stage[name] = stage.get(name, 0.0) + (until - step["start_ms"])
    digest = hashlib.sha256(json.dumps(records, sort_keys=True).encode()).hexdigest()[
        :16
    ]
    return {
        "wall": wall,
        "connect": stage.get("connecting_to_dw", 0.0),
        "warehouse": stage.get("executing_query", 0.0),
        "fetch": stage.get("fetching_query_result", 0.0),
        "anfra_end": end,
        "hash": digest,
        "rows": len(records),
    }


def cgroup(name: str) -> dict:
    text = sh(
        "docker",
        "exec",
        name,
        "cat",
        "/sys/fs/cgroup/cpu.stat",
        "/sys/fs/cgroup/memory.peak",
    )
    out: dict[str, float] = {}
    for line in text.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[0] in (
            "usage_usec",
            "nr_throttled",
            "throttled_usec",
            "nr_periods",
        ):
            out[parts[0]] = int(parts[1])
        elif len(parts) == 1 and parts[0].isdigit():
            out["memory_peak"] = int(parts[0])
    return out


def delta(after: dict, before: dict) -> dict:
    return {
        "cpu_ms": (after["usage_usec"] - before["usage_usec"]) / 1000,
        "throttled_ms": (after["throttled_usec"] - before["throttled_usec"]) / 1000,
        "nr_throttled": after["nr_throttled"] - before["nr_throttled"],
    }


def page_pass(url: str, name: str, pages: dict, lanes: int) -> dict:
    out = {}
    for page, items in pages.items():
        before = cgroup(name)
        started = time.perf_counter()
        if lanes == 1:
            results = [run_sql(url, item["sql"]) for item in items]
        else:
            with ThreadPoolExecutor(lanes) as pool:
                results = list(pool.map(lambda item: run_sql(url, item["sql"]), items))
        wall = (time.perf_counter() - started) * 1000
        out[page] = {"wall": wall, "queries": results, **delta(cgroup(name), before)}
    return out


def anfra_round(
    variant: str, path: str, facts: dict, pages: dict, out: Path, warm: int, evict: bool
) -> dict:
    name = f"mb_probe_serve_tuning_{variant}_{os.getpid()}"
    root = repo(out, variant, path)
    evicted = (
        json.loads(duck(facts, out, "evict", facts["serve_file"])) if evict else None
    )
    result: dict = {
        "variant": variant,
        "evict": evict,
        "evicted": evicted,
        "load_before": load(),
    }
    try:
        t0 = time.perf_counter()
        url = start(name, root, facts)
        result["start_s"] = time.perf_counter() - t0
        base = cgroup(name)
        result["first_pass"] = page_pass(url, name, pages, 1)
        result["warm"] = [page_pass(url, name, pages, 1) for _ in range(warm)]
        result["lanes3"] = [page_pass(url, name, pages, 3) for _ in range(warm)]
        result["total"] = delta(cgroup(name), base)
        result["memory_peak"] = cgroup(name).get("memory_peak")
    finally:
        sh("docker", "rm", "--force", name, check=False)
    result["load_after"] = load()
    return result


VARIANTS = {
    "base": "",
    "threads1": "&threads=1",
    "threads_half": "&threads={half}",
    "no_insertion_order": "&preserve_insertion_order=false",
    "file_cache_off": "&enable_external_file_cache=false",
}


def anfra(
    facts: dict, pages: dict, out: Path, rounds: int, warm: int, variants: list[str]
) -> list:
    results = []
    half = max(1, int(facts["anfra_cpus"]) // 2)
    for round_number in range(rounds):
        order = [(v, e) for v in variants for e in (False, True)]
        random.shuffle(order)
        for variant, evict in order:
            path = facts["serve_path"] + VARIANTS[variant].format(half=half)
            result = anfra_round(variant, path, facts, pages, out, warm, evict)
            result["round"] = round_number
            results.append(result)
            with (out / "anfra.jsonl").open("a") as sink:
                sink.write(json.dumps(result) + "\n")
            first = sum(
                sum(q.get("warehouse", 0) for q in p["queries"])
                for p in result["first_pass"].values()
            )
            print(
                f"round {round_number} {variant} evict={evict}: "
                f"first-pass warehouse {first:.0f} ms, "
                f"start {result['start_s']:.1f} s, "
                f"load {result['load_before']}->{result['load_after']}",
                flush=True,
            )
    return results


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--project", required=True)
    parser.add_argument("--url", required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--warm", type=int, default=3)
    parser.add_argument("--variants", default=",".join(VARIANTS))
    parser.add_argument("steps", nargs="+")
    options = parser.parse_args()
    out = options.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    out.chmod(0o777)
    facts = stack_facts(options.project)
    (out / "facts.json").write_text(json.dumps(facts, indent=1))
    print(json.dumps(facts), flush=True)
    steps = set(" ".join(options.steps).split())
    if "all" in steps:
        steps = {"collect", "layout", "profile", "anfra"}
    pages = (
        collect(options.project, options.url, out)
        if "collect" in steps
        else json.loads((out / "pages.json").read_text())
    )
    if "layout" in steps:
        (out / "layout.json").write_text(
            duck(facts, out, "layout", facts["serve_file"])
        )
        print("layout done", flush=True)
    if "profile" in steps:
        flat = [{"page": p, **item} for p, items in pages.items() for item in items]
        (out / "sql.json").write_text(json.dumps(flat))
        for label, settings in (
            ("plain", ""),
            ("metadata_cache", "parquet_metadata_cache=true"),
        ):
            arguments = [
                "profile",
                facts["serve_file"],
                "/out/sql.json",
                f"/out/profile-{label}.json",
            ]
            if settings:
                arguments += ["--settings", settings]
            duck(facts, out, *arguments)
            print(f"profile {label} done, load {load()}", flush=True)
    if "explain" in steps:
        flat = [{"page": p, **item} for p, items in pages.items() for item in items]
        (out / "sql.json").write_text(json.dumps(flat))
        print(duck(facts, out, "explain", facts["serve_file"], "/out/sql.json", "/out"))
    if "anfra" in steps:
        anfra(
            facts, pages, out, options.rounds, options.warm, options.variants.split(",")
        )
    print("probe done", flush=True)


if __name__ == "__main__":
    main()
