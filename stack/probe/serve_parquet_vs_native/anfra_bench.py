"""Three ways to serve one published generation to anfra, timed through anfra.

Views over the generation's Parquet (today), a frozen DuckLake catalog of the
same snapshot, and native DuckDB tables copied from the views. Each variant
runs in its own anfra container, hardened as the API's test fixture runs it.
Every block is a page block's AQL sent to anfra's core.query, as the api sends
it. Its warehouse time is anfra's executing_query step, the number the api's
server timing reports as `warehouse`. CPU and memory come from the container's
cgroup. Answers are hashed and must match across variants.

  uv run python anfra_bench.py --views <serve-run.duckdb> --catalog <lake.ducklake> \
      --mount <parquet folder> --out <work dir> --pages pages.json \
      --semantic <semantic folder> --ducklake-ext <dir with ducklake.duckdb_extension>

pages.json: {"<page>": [{"block": "...", "dataset": "...", "aql": "..."}]}.
The catalog's data path and the views' Parquet paths must lie in the mounts.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import shutil
import statistics
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path

import duckdb

ANFRA = (
    "ghcr.io/holistics/anfra:0.25.1"
    "@sha256:772daf2519cc09c56f8538d75271dc823f66a2b0e62a4970ed609fac937d5581"
)
CORE_SETTINGS = "aql:\n  compiler:\n    version: v2\n"
LABEL = "org.metrics-book.probe=serve-storage"


def sh(*arguments: str) -> str:
    done = subprocess.run(arguments, capture_output=True, text=True, check=False)
    if done.returncode != 0:
        raise RuntimeError(f"{' '.join(arguments[:4])}: {done.stderr[-800:]}")
    return done.stdout.strip()


def build_native(views: Path, out: Path, mounts: list[str]) -> float:
    """Copies every view of the serving file into a native table, same names.

    The copy runs here, not in anfra's container, so a view naming a container
    path (a host:container mount) is read through its host path instead.
    """
    if out.exists():
        out.unlink()
    moved = [
        (inside, host)
        for host, _, inside in (m.partition(":") for m in mounts)
        if inside and inside != host
    ]
    started = time.perf_counter()
    # DuckDB sizes itself from the host, not the container's cap.
    con = duckdb.connect(
        str(out),
        config={
            "memory_limit": "6GB",
            "temp_directory": str(out.parent / "spill"),
            "threads": min(4, os.cpu_count() or 1),
        },
    )
    con.execute(f"attach '{views}' as v (read_only)")
    rows = con.execute(
        "select schema_name, view_name, sql from duckdb_views() "
        "where database_name = 'v' and not internal order by 1, 2"
    ).fetchall()
    for schema, view, text in rows:
        con.execute(f'create schema if not exists "{schema}"')
        if not moved:
            con.execute(
                f'create table "{schema}"."{view}" as '
                f'select * from v."{schema}"."{view}"'
            )
            continue
        sql = text
        for inside, host in moved:
            sql = sql.replace(f"'{inside}", f"'{host}")
        # The view, read from host paths, then its table under the same name.
        con.execute(sql)
        con.execute(
            f'create table "{schema}"."{view}__native" as '
            f'select * from "{schema}"."{view}"'
        )
        con.execute(f'drop view "{schema}"."{view}"')
        con.execute(f'alter table "{schema}"."{view}__native" rename to "{view}"')
    con.execute("detach v")
    con.execute("checkpoint")
    con.close()
    shutil.rmtree(out.parent / "spill", ignore_errors=True)
    return time.perf_counter() - started


def freeze(catalog: Path, out: Path) -> float:
    """The generation's own DuckLake catalog, copied as publish would freeze it."""
    started = time.perf_counter()
    shutil.copyfile(catalog, out)
    return time.perf_counter() - started


def repo_for(work: Path, semantic: Path, variant: str, path: str) -> Path:
    repo = work / f"repo-{variant}"
    shutil.rmtree(repo, ignore_errors=True)
    for part in ("models", "datasets"):
        shutil.copytree(semantic / part, repo / part)
    sh(
        "uv",
        "run",
        "--frozen",
        "--no-sync",
        "python",
        "-m",
        "metrics_book.semantic_source",
        "prepare",
        str(repo),
    )
    (repo / ".anfra").mkdir()
    (repo / ".anfra/config.yml").write_text(CORE_SETTINGS)
    (repo / ".anfra/data_sources.yml").write_text(
        "data_sources:\n  serve:\n    type: duckdb\n    connection:\n"
        f"      path: {json.dumps(path)}\n"
    )
    for name in repo.rglob("*"):
        name.chmod(0o755 if name.is_dir() else 0o644)
    repo.chmod(0o755)
    return repo


def duckdb_platform() -> str:
    """The platform folder DuckDB reads extensions from, for Docker's host."""
    arch = sh("docker", "info", "--format", "{{.Architecture}}")
    return {"x86_64": "linux_amd64", "aarch64": "linux_arm64"}[arch]


def start(
    name: str, repo: Path, mounts: list[str], ext: Path, cpus: str, memory: str
) -> str:
    arguments = [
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
        memory,
        "--cpus",
        cpus,
        "--tmpfs",
        "/tmp:size=64m",
        "--tmpfs",
        "/home/anfra/.anfra:size=512m,uid=1000,gid=1000,mode=0700,exec",
        "--volume",
        f"{repo}:/repo:ro",
        "--volume",
        f"{ext}:/home/anfra/.duckdb/extensions/v1.5.6/{duckdb_platform()}:ro",
    ]
    # A mount is a folder, at the same path inside, or host:container.
    for mount in mounts:
        host, _, inside = mount.partition(":")
        arguments += ["--volume", f"{host}:{inside or host}:ro"]
    arguments += [
        "--workdir",
        "/repo",
        "--env",
        "ANFRA_QUERY_CACHE_ENABLED=0",
        ANFRA,
        "serve",
        "--addr",
        "0.0.0.0:7878",
    ]
    sh(*arguments)
    port = sh("docker", "port", name, "7878/tcp").splitlines()[0].rsplit(":", 1)[1]
    return f"http://127.0.0.1:{port}"


def query(url: str, dataset: str, aql: str) -> dict:
    """One block as the api sends it: streamed, so anfra reports its steps."""
    body = json.dumps(
        {"dataset": dataset, "query": aql, "lang": "aql", "page_size": 1000}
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
                if event.get("type") == "rows":
                    records.extend(event.get("records") or [])
                elif event.get("type") == "summary":
                    timings = event.get("timings") or {}
                elif event.get("type") == "end" and event.get("status") != "succeeded":
                    return {"error": json.dumps(event.get("error"))[:300]}
    except urllib.error.HTTPError as error:
        return {"error": f"{error.code} {error.read()[:300]!r}"}
    wall = (time.perf_counter() - started) * 1000
    steps = timings.get("steps") or []
    end = timings.get("end_ms", 0)
    stage = {"compile": 0.0, "warehouse": 0.0}
    for at, step in enumerate(steps):
        until = steps[at + 1]["start_ms"] if at + 1 < len(steps) else end
        if step["step"] == "executing_query":
            stage["warehouse"] += until - step["start_ms"]
        elif step["step"] == "compiling_query":
            stage["compile"] += until - step["start_ms"]
    if not steps:
        return {"error": "no timings in the stream summary"}
    digest = hashlib.sha256(json.dumps(records).encode()).hexdigest()[:16]
    return {"wall": wall, **stage, "hash": digest, "rows": len(records)}


def cgroup(name: str) -> dict:
    text = sh(
        "docker",
        "exec",
        name,
        "sh",
        "-c",
        "cat /sys/fs/cgroup/cpu.stat /sys/fs/cgroup/memory.current "
        "/sys/fs/cgroup/memory.peak 2>/dev/null; "
        "grep -E '^(anon|file) ' /sys/fs/cgroup/memory.stat",
    )
    lines = text.splitlines()
    out = {}
    for line in lines:
        parts = line.split()
        if len(parts) == 2 and parts[0] == "usage_usec":
            out["cpu_ms"] = int(parts[1]) / 1000
        elif len(parts) == 2 and parts[0] in ("anon", "file"):
            out[f"{parts[0]}_mb"] = int(parts[1]) / 2**20
    numbers = [line for line in lines if line.strip().isdigit()]
    if numbers:
        out["current_mb"] = int(numbers[0]) / 2**20
    if len(numbers) > 1:
        out["peak_mb"] = int(numbers[1]) / 2**20
    return out


def ready(url: str, dataset: str, aql: str, name: str) -> None:
    last = "nothing"
    for _ in range(240):
        try:
            answer = query(url, dataset, aql)
            if "error" not in answer:
                return
            last = f"answered {answer['error']}"
        except (urllib.error.URLError, ConnectionError, OSError) as error:
            # Still starting: the port refuses until anfra listens. Retry.
            last = f"refused {error!r}"
        time.sleep(0.5)
    logs = subprocess.run(
        ["docker", "logs", "--tail", "40", name],
        capture_output=True,
        text=True,
        check=False,
    )
    raise RuntimeError(
        f"anfra {name} at {url} never answered; last: {last[:600]}\n"
        f"its log:\n{logs.stdout[-4000:]}{logs.stderr[-4000:]}"
    )


def run_variant(variant: str, url: str, name: str, pages: dict, warm: int) -> dict:
    report: dict = {}
    for page, blocks in pages.items():
        before = cgroup(name)
        cold = [query(url, b["dataset"], b["aql"]) for b in blocks]
        after = cgroup(name)
        warm_runs = []
        warm_cpu = []
        for _ in range(warm):
            w0 = cgroup(name)
            warm_runs.append([query(url, b["dataset"], b["aql"]) for b in blocks])
            warm_cpu.append(cgroup(name)["cpu_ms"] - w0["cpu_ms"])
        per_block = []
        for index, block in enumerate(blocks):
            runs = [run[index] for run in warm_runs]
            ok = [r for r in runs if "error" not in r]
            per_block.append(
                {
                    "block": block["block"],
                    "cold": cold[index],
                    "warm_warehouse_med": statistics.median(r["warehouse"] for r in ok)
                    if ok
                    else None,
                    "warm_wall_med": statistics.median(r["wall"] for r in ok)
                    if ok
                    else None,
                    "hash": cold[index].get("hash"),
                    "error": cold[index].get("error"),
                }
            )
        report[page] = {
            "cold_page_cpu_ms": after["cpu_ms"] - before["cpu_ms"],
            "warm_page_cpu_ms_med": statistics.median(warm_cpu) if warm_cpu else None,
            "cold_warehouse_ms": sum(b["cold"].get("warehouse", 0) for b in per_block),
            "warm_warehouse_ms": sum(b["warm_warehouse_med"] or 0 for b in per_block),
            "blocks": per_block,
            "memory_after": cgroup(name),
        }
    return report


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--views", type=Path, required=True, help="the serving views file"
    )
    parser.add_argument(
        "--catalog", type=Path, required=True, help="its DuckLake catalog"
    )
    parser.add_argument(
        "--mount",
        action="append",
        required=True,
        help="a folder anfra reads the Parquet from, read-only: a path, mounted "
        "at the same path, or host:container when the views name container paths",
    )
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--pages", type=Path, required=True)
    parser.add_argument("--semantic", type=Path, required=True)
    parser.add_argument("--ducklake-ext", type=Path, required=True)
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--warm", type=int, default=5)
    parser.add_argument("--cpus", default="2.0")
    parser.add_argument("--memory", default="2g")
    parser.add_argument("--variants", default="views,frozen,native")
    parser.add_argument(
        "--ready-aql",
        default="explore { measures { number_of_orders } }",
        help="a trivial query on the first block's dataset, sent until anfra answers",
    )
    options = parser.parse_args()
    work = options.out.resolve()
    work.mkdir(parents=True, exist_ok=True)
    pages = json.loads(options.pages.read_text())
    views = str(options.views.resolve())
    build = {
        "native_s": build_native(Path(views), work / "native.duckdb", options.mount),
        "frozen_s": freeze(options.catalog.resolve(), work / "frozen.ducklake"),
        "views_bytes": os.path.getsize(views),
        "native_bytes": os.path.getsize(work / "native.duckdb"),
        "frozen_bytes": os.path.getsize(work / "frozen.ducklake"),
    }
    paths = {
        "views": f"{views}?access_mode=read_only",
        "frozen": f"ducklake:{work / 'frozen.ducklake'}?access_mode=read_only",
        "native": f"{work / 'native.duckdb'}?access_mode=read_only",
    }
    variants = options.variants.split(",")
    repos = {
        v: repo_for(work, options.semantic.resolve(), v, paths[v]) for v in variants
    }
    first = next(iter(pages.values()))[0]
    results: dict = {"build": build, "rounds": []}
    for round_number in range(options.rounds):
        order = variants[:]
        random.shuffle(order)
        this_round = {}
        for variant in order:
            name = f"mb_probe_serve_{variant}_{os.getpid()}"
            try:
                url = start(
                    name,
                    repos[variant],
                    [*options.mount, str(work)],
                    options.ducklake_ext.resolve(),
                    options.cpus,
                    options.memory,
                )
                # A trivial query, so every page block still reads cold.
                ready(url, first["dataset"], options.ready_aql, name)
                this_round[variant] = {
                    "start_cgroup": cgroup(name),
                    **run_variant(variant, url, name, pages, options.warm),
                }
            finally:
                subprocess.run(
                    ["docker", "rm", "--force", name], capture_output=True, check=False
                )
        results["rounds"].append({"order": order, "results": this_round})
        print(f"round {round_number + 1} done: {order}", flush=True)
    (work / "results.json").write_text(json.dumps(results, indent=1))
    print(work / "results.json")


if __name__ == "__main__":
    main()
