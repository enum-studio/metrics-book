"""Probe anfra's query cache on the pinned image, as the stack would serve it.

Answers what docs/decisions/anfra/query_cache.md rests on: where the cache
writes, whether a repeated query is a hit and what a hit saves, whether
cache.min_cached_at keeps an entry from before a mart switch from being served
after it, and what happens as the cache's tmpfs fills. anfra runs hardened, on
an internal network as in stack/compose.yml, and writes
docs/decisions/anfra/query_cache_probe.json. MB_QCACHE_OPEN_NETWORK=1 gives it
a route out instead and writes query_cache_probe.open_network.json. Exits 1
when it stopped, 2 when a gate criterion failed, 0 when all passed.

It reuses run_probe.py's sample marts and project, under names of its own.
"""

import json
import os
import sys
import time
import urllib.error
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any

import yaml

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import run_probe as rp  # noqa: E402
from testkit.names import checkout_id, label  # noqa: E402

rp.NAME = label("mb", checkout_id(rp.REPO_ROOT, "-"), "qcache", separator="-")
rp.ANFRA = label(rp.NAME, "anfra", separator="-")
rp.ANFRA_WRITABLE = label(rp.NAME, "anfra-small", separator="-")
rp.POSTGRES = label(rp.NAME, "postgres", separator="-")
rp.STORE = label(rp.NAME, "store", separator="-")
rp.MARTS_VOLUME = label(rp.NAME, "marts", separator="-")
rp.CONFIG_VOLUME = label(rp.NAME, "anfra-config", separator="-")
NESTED = label(rp.NAME, "anfra-nested", separator="-")
# The pinned images, from stack/compose.yml.
IMAGES: dict[str, str] = {}
CLIENT = label(rp.NAME, "client", separator="-")
# anfra runs on an internal network, as the stack's query network is, and
# requests come from a container beside it. MB_QCACHE_OPEN_NETWORK=1 gives it
# a route out, to see what the cache does when it can download what it asks.
INTERNAL = os.environ.get("MB_QCACHE_OPEN_NETWORK") != "1"
CALL = """
import json, sys, urllib.request, urllib.error
url, body = sys.argv[1], sys.argv[2].encode()
request = urllib.request.Request(url, data=body, method="POST",
    headers={"Content-Type": "application/json", "Accept": "application/json"})
try:
    with urllib.request.urlopen(request, timeout=120) as response:
        print(json.dumps([response.status, json.load(response)]))
except urllib.error.HTTPError as error:
    print(json.dumps([error.code, json.load(error)]))
except Exception as error:
    print(json.dumps([0, {"error": {"message": str(error)}}]))
"""


def call_inside(base_url: str, op: str, body: dict[str, Any]) -> tuple[int, Any]:
    out = rp.docker(
        "exec", CLIENT, "python", "-c", CALL, f"{base_url}/api/core.{op}",
        json.dumps(body), check=False,
    ).stdout  # fmt: skip
    if not out.strip():
        raise urllib.error.URLError("no answer")
    status, answer = json.loads(out)
    if status == 0:
        raise urllib.error.URLError(answer["error"]["message"])
    return status, answer


WRITABLE = ("/home/anfra/.anfra/repos", "/tmp", "/home/anfra/.duckdb")
OUT = rp.DECISIONS / (
    "query_cache_probe.json"
    if os.environ.get("MB_QCACHE_OPEN_NETWORK") != "1"
    else "query_cache_probe.open_network.json"
)
REPEATS = 15
# Every order row, so a run reads the whole fct_orders and a hit reads Parquet.
ALL_ORDERS = "select * from marts.fct_orders order by order_id"
DAILY = """explore { measures { total_net_sales_excl_vat, number_of_orders }
  dimensions { day: fct_orders.order_placed_date | day() } }"""


# canal-query's cache engine is DuckDB, which creates ~/.duckdb when it
# connects: on a read-only root that fails every read of an entry.
DUCKDB_HOME = (
    f"/home/anfra/.duckdb:size={os.environ.get('MB_QCACHE_DUCKDB_SIZE', '64m')},"
    f"uid=1000,gid=1000,mode=0700,{os.environ.get('MB_QCACHE_DUCKDB_EXEC', 'noexec')}"
)


def start(
    probe: rp.Probe,
    name: str,
    repos_tmpfs: str,
    extra: tuple[str, ...] = ("--tmpfs", DUCKDB_HOME),
) -> str:
    """Starts anfra hardened as run_probe.start_anfra does, with the cache on and
    repository state on its own tmpfs, as stack/compose.yml mounts it."""
    project = probe.project
    rp.docker(
        "run", "--detach", "--name", name, "--network", rp.NAME,
        "--user", "1000:1000", "--read-only", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges:true", "--memory", "2g", "--cpus", "2",
        "--tmpfs", "/tmp:size=64m",
        # The base image unpacks its sidecars here; a project image carries them.
        "--tmpfs", "/home/anfra/.anfra:size=512m,uid=1000,gid=1000,mode=0700,exec",
        "--tmpfs", f"/home/anfra/.anfra/repos:{repos_tmpfs}",
        *extra,
        *(() if INTERNAL else ("--publish", "127.0.0.1::7878")),
        "--volume", f"{project}:{project}:ro",
        "--volume", f"{rp.CONFIG_VOLUME}:{probe.config}:ro",
        "--volume", f"{rp.MARTS_VOLUME}:{probe.marts}:ro",
        "--workdir", str(project),
        "--env", "ANFRA_LOG_STDERR=1",
        "--env", "ANFRA_QUERY_CACHE_ENABLED=1",
        "--env", "ANFRA_NODE_ENV_ANFRA_WORKERS=1",
        "--env", f"PGPASSWORD={probe.password}",
        IMAGES['anfra'], "serve", "--no-apps", "--addr", "0.0.0.0:7878",
    )  # fmt: skip
    if INTERNAL:
        base_url = f"http://{name}:7878"
    else:
        port = rp.docker("port", name, "7878/tcp").stdout.split()[0]
        base_url = f"http://{port}"
    rp.wait_for("anfra did not answer core.status", lambda: rp.healthy(base_url), 120)
    return base_url


def query(url: str, body: dict[str, Any]) -> tuple[int, Any]:
    return rp.call(url, "query", body)


def run_ms(answer: dict[str, Any]) -> dict[str, int]:
    """anfra's own timings: each step's length and the whole."""
    steps = answer["timings"]["steps"]
    ends = [step["start_ms"] for step in steps[1:]] + [answer["timings"]["end_ms"]]
    lengths = {
        step["step"]: end - step["start_ms"]
        for step, end in zip(steps, ends, strict=True)
    }
    return lengths | {"end_ms": answer["timings"]["end_ms"]}


def median_timings(url: str, body: dict[str, Any]) -> dict[str, Any]:
    seen: list[dict[str, int]] = []
    hits: list[bool] = []
    for _ in range(REPEATS):
        status, answer = query(url, body)
        if status != 200:
            raise rp.ProbeError(f"query failed with HTTP {status}: {answer}")
        seen.append(run_ms(answer))
        hits.append(bool(answer.get("cache", {}).get("hit")))
    keys = sorted({key for row in seen for key in row})
    median = {k: sorted(row.get(k, 0) for row in seen)[len(seen) // 2] for k in keys}
    return {"median_ms": median, "hits": sum(hits), "of": REPEATS}


def listing(container: str, *paths: str) -> list[str]:
    """Every file under paths in the container, with its size."""
    script = (
        'for p in "$@"; do find "$p" -xdev \\( -type f -o -type s \\) '
        "-exec ls -ln {} +; done"
    )
    out = rp.docker("exec", container, "sh", "-c", script, "sh", *paths, check=False)
    return sorted(
        " ".join(line.split()[4:5] + line.split()[8:])
        for line in out.stdout.splitlines()
        if line.strip()
    )


def processes(container: str) -> list[str]:
    script = 'for p in /proc/[0-9]*; do tr "\\0" " " < "$p/cmdline"; echo; done'
    out = rp.docker("exec", container, "sh", "-c", script, check=False).stdout
    return sorted(
        {
            line.strip().split(" ")[0] + " " + " ".join(line.split()[1:2])
            for line in out.splitlines()
            if line.strip()
        }
    )


def mounts(container: str) -> list[str]:
    out = rp.docker("exec", container, "cat", "/proc/self/mounts").stdout
    return [
        line
        for line in out.splitlines()
        if "tmpfs" in line or "/data" in line or "anfra-probe" in line
    ]


def switch_and_time(probe: rp.Probe, run_id: str) -> str:
    """Moves current, and returns the time it had moved, from the clock the
    containers share."""
    staged, current = probe.marts / f".current-{run_id}", probe.marts / "current"
    switch = (
        "import os, sys, datetime; os.symlink(*sys.argv[1:3]);"
        "os.replace(*sys.argv[2:4]);"
        "print(datetime.datetime.now(datetime.UTC).isoformat().replace('+00:00', 'Z'))"
    )
    return rp.docker(
        "exec", rp.STORE, "python", "-c", switch, run_id, str(staged), str(current)
    ).stdout.strip()


def total(answered: tuple[int, Any]) -> tuple[str, bool | None, str | None]:
    status, answer = answered
    if status != 200:
        raise rp.ProbeError(f"query failed with HTTP {status}: {answer}")
    cache = answer.get("cache") or {}
    return (
        str(answer["result"]["records"][0][0]),
        cache.get("hit"),
        cache.get("cached_at"),
    )


def run(probe: rp.Probe, answers: dict[str, Any], failed: list[str]) -> None:
    def gate(key: str, passed: bool, **evidence: Any) -> None:
        answers[key] = {"passed": passed, "gate": True, **evidence}
        if not passed:
            failed.append(key)
        print(f"{'yes' if passed else 'NO '}  {key}")

    def finding(key: str, **evidence: Any) -> None:
        answers[key] = evidence
        print(f"     {key}")

    if INTERNAL:
        # No route out: the stack's query network has none either.
        rp.docker("network", "create", "--internal", rp.NAME)
        real = rp.docker
        rp.docker = lambda *a, check=True: (
            real(*a, check=check)
            if a[:2] != ("network", "create")
            else real("network", "inspect", rp.NAME)
        )
    rp.start_helpers(probe, IMAGES["postgres"])
    if INTERNAL:
        rp.docker(
            "run", "--detach", "--name", CLIENT, "--network", rp.NAME,
            "--memory", "128m", rp.HELPER_IMAGE, "sleep", "3600",
        )  # fmt: skip
        rp.call = call_inside
    rp.load_raw(probe)
    first = rp.write_run(
        probe, sales_factor=1, copies=rp.SCALE_ONE_COPIES, daily_sales="rows"
    )
    rp.write_serve_file(probe, first)
    rp.switch_current(probe, first)
    rp.write_project(probe)

    repos = "size=256m,uid=1000,gid=1000,mode=0700,noexec"
    # 0. As 0.22.0's probe ran it: no writable ~/.duckdb.
    bare = start(probe, rp.ANFRA, repos, ())
    body: dict[str, Any] = {"dataset": "ecommerce_sales", "query": rp.TOTAL_SALES}
    body = body | {"cache": {"duration": "1h"}}
    tries = [query(bare, body) for _ in range(2)]
    logs = rp.docker("logs", "--tail", "40", rp.ANFRA, check=False)
    finding(
        "without_writable_duckdb_home",
        statuses=[status_code for status_code, _ in tries],
        errors=[
            line
            for line in (logs.stdout + logs.stderr).splitlines()
            if "cache engine" in line and "connect" in line
        ][-1:],
    )
    rp.docker("rm", "--force", rp.ANFRA)
    url = start(probe, rp.ANFRA, repos)
    status = rp.call(url, "status", {})[1]
    repo_id = status["repo"]["id"]
    finding(
        "status_with_cache_on",
        cache=status.get("cache")
        or status.get("query_cache")
        or {k: v for k, v in status.items() if "cache" in k},
    )
    finding(
        "files_before_a_query",
        files=listing(rp.ANFRA, *WRITABLE),
        processes=processes(rp.ANFRA),
    )

    # 1. A repeated query, uncached, then cached.
    plain = {"dataset": "ecommerce_sales", "query": DAILY}
    cached = plain | {"cache": {"duration": "1h"}}
    first_answer = query(url, cached)
    second_answer = query(url, cached)
    gate(
        "repeat_is_a_hit",
        first_answer[0] == 200
        and second_answer[0] == 200
        and first_answer[1].get("cache", {}).get("hit") is False
        and second_answer[1].get("cache", {}).get("hit") is True
        and first_answer[1]["result"] == second_answer[1]["result"],
        first=first_answer[1].get("cache") if first_answer[0] == 200 else first_answer,
        second=second_answer[1].get("cache")
        if second_answer[0] == 200
        else second_answer,
        answer_keys=sorted(second_answer[1]) if second_answer[0] == 200 else None,
    )
    if "repeat_is_a_hit" in failed:
        raise rp.ProbeError("a repeated query was not answered from the cache")
    sql_plain = {
        "lang": "sql",
        "data_source": "serve",
        "query": ALL_ORDERS,
    }
    sql_cached = sql_plain | {"cache": {"duration": "1h"}}
    query(url, sql_cached)
    timings = {
        "aql_daily_uncached": median_timings(url, plain),
        "aql_daily_hit": median_timings(url, cached),
        "sql_all_orders_uncached": median_timings(url, sql_plain),
        "sql_all_orders_hit": median_timings(url, sql_cached),
    }
    saved = (
        timings["aql_daily_hit"]["hits"] == REPEATS
        and timings["sql_all_orders_hit"]["hits"] == REPEATS
        and timings["sql_all_orders_hit"]["median_ms"]["end_ms"]
        < timings["sql_all_orders_uncached"]["median_ms"]["end_ms"]
    )
    gate("hit_saves_time", saved, timings=timings)

    # 2. Where it writes, and what runs.
    finding(
        "where_it_writes",
        repo_id=repo_id,
        files=listing(rp.ANFRA, *WRITABLE),
        processes=processes(rp.ANFRA),
        mounts=mounts(rp.ANFRA),
        writable_elsewhere=rp.docker(
            "exec",
            rp.ANFRA,
            "sh",
            "-c",
            "find / -xdev -newer /proc/1 -type f 2>/dev/null | head -20",
            check=False,
        ).stdout.split(),
    )
    cache_dir = f"/home/anfra/.anfra/repos/{repo_id}/cache/query"
    # Before any query wrote it, the repos tmpfs held logs, runtime state and
    # the store; what the cache adds must be in its folder, and nowhere else.
    files = listing(rp.ANFRA, *WRITABLE)
    outside = [
        line
        for line in files
        if line not in answers["files_before_a_query"]["files"]
        and not line.split(" ", 1)[1].startswith(f"{cache_dir}/")
        and "/cache/compile-cache/" not in line
        and "/logs/" not in line
        and not line.endswith(".sock")
    ]
    gate("writes_only_in_its_folder", not outside, cache_dir=cache_dir, outside=outside)

    # 3. A switch: the entry from before it, with and without the bound.
    sale = {"dataset": "ecommerce_sales", "query": rp.TOTAL_SALES}
    before = total(
        query(
            url,
            {
                "dataset": "ecommerce_sales",
                "query": rp.TOTAL_SALES,
                "cache": {"duration": "1h"},
            },
        )
    )
    again = total(
        query(
            url,
            {
                "dataset": "ecommerce_sales",
                "query": rp.TOTAL_SALES,
                "cache": {"duration": "1h"},
            },
        )
    )
    second = rp.write_run(probe, 2, copies=rp.SCALE_ONE_COPIES, daily_sales="rows")
    switched_at = switch_and_time(probe, second)
    unbounded = total(
        query(
            url,
            {
                "dataset": "ecommerce_sales",
                "query": rp.TOTAL_SALES,
                "cache": {"duration": "1h"},
            },
        )
    )
    bound = {"duration": "1h", "min_cached_at": switched_at}
    bounded = total(
        query(
            url, {"dataset": "ecommerce_sales", "query": rp.TOTAL_SALES, "cache": bound}
        )
    )
    bounded_again = total(
        query(
            url, {"dataset": "ecommerce_sales", "query": rp.TOTAL_SALES, "cache": bound}
        )
    )
    uncached = total(
        query(url, {"dataset": "ecommerce_sales", "query": rp.TOTAL_SALES})
    )
    gate(
        "bound_refuses_entry_from_before_switch",
        Decimal(bounded[0]) == Decimal(uncached[0]) == 2 * Decimal(before[0])
        and bounded[1] is False
        and bounded_again[1] is True
        and Decimal(bounded_again[0]) == Decimal(uncached[0]),
        before=before,
        before_again=again,
        switched_at=switched_at,
        bounded=bounded,
        bounded_again=bounded_again,
        uncached=uncached,
    )
    finding(
        "without_a_bound_the_old_entry_serves",
        unbounded=unbounded,
        stale=Decimal(unbounded[0]) == Decimal(before[0]),
    )
    # The bound is the time the write began: one a moment before the switch
    # is refused, one a moment after is served.
    late = datetime.fromisoformat(str(bounded[2]).replace("Z", "+00:00"))

    def at(moment: datetime) -> tuple[str, bool | None, str | None]:
        stamp = moment.isoformat().replace("+00:00", "Z")
        body = {"duration": "1h", "min_cached_at": stamp}
        return total(query(url, sale | {"cache": body}))

    finding(
        "bound_compares_write_start",
        cached_at=bounded[2],
        switched_at=switched_at,
        bound_at_cached_at=at(late),
        bound_a_millisecond_later=at(late + timedelta(milliseconds=1)),
    )

    # 4. Filling the cache's tmpfs: answers continue, uncached.
    rp.docker("rm", "--force", rp.ANFRA)
    small = start(
        probe, rp.ANFRA_WRITABLE, "size=4m,uid=1000,gid=1000,mode=0700,noexec"
    )
    fill: list[dict[str, Any]] = []
    for limit in range(1, 13):
        body = {
            "lang": "sql",
            "data_source": "serve",
            "cache": {"duration": "1h"},
            "query": f"select *, {limit} as n from marts.fct_orders order by order_id",
        }
        status_code, answer = query(small, body)
        used = rp.docker(
            "exec", rp.ANFRA_WRITABLE, "df", "-k", "/home/anfra/.anfra/repos"
        ).stdout.split()[-4:-2]
        fill.append(
            {
                "status": status_code,
                "used_kib": used,
                "cache": answer.get("cache")
                if status_code == 200
                else answer.get("error"),
            }
        )
    after_fill = rp.call(small, "status", {})
    repeat_after = query(
        small,
        {
            "lang": "sql",
            "data_source": "serve",
            "cache": {"duration": "1h"},
            "query": "select *, 1 as n from marts.fct_orders order by order_id",
        },
    )
    logs = rp.docker("logs", "--tail", "30", rp.ANFRA_WRITABLE, check=False)
    gate(
        "full_tmpfs_answers_uncached",
        all(row["status"] == 200 for row in fill)
        and after_fill[0] == 200
        and after_fill[1]["server"]["state"] == "healthy"
        and repeat_after[0] == 200,
        fill=fill,
        healthy_after=after_fill[1].get("server"),
        repeat_after=repeat_after[1].get("cache")
        if repeat_after[0] == 200
        else repeat_after,
        log_tail=[
            line
            for line in (logs.stdout + logs.stderr).splitlines()
            if "cache" in line.lower()
        ][-8:],
    )
    rp.docker("rm", "--force", rp.ANFRA_WRITABLE)

    # 5. A tmpfs of the cache's own, nested at its folder: can anfra start?
    state = f"/home/anfra/.anfra/repos/{repo_id}"
    nested_path = f"{state}/cache/query"
    try:
        nested_url = start(
            probe,
            NESTED,
            repos,
            (
                "--tmpfs",
                DUCKDB_HOME,
                "--tmpfs",
                f"{nested_path}:size=8m,uid=1000,gid=1000,mode=0700,noexec",
            ),
        )
        nested = query(nested_url, cached)
        finding(
            "nested_cache_tmpfs",
            started=True,
            query=nested[1].get("cache") if nested[0] == 200 else nested,
            owners=rp.docker(
                "exec",
                NESTED,
                "sh",
                "-c",
                f"ls -lnd {state} {state}/*",
                check=False,
            ).stdout.splitlines(),
        )
    except rp.ProbeError as error:
        logs = rp.docker("logs", "--tail", "15", NESTED, check=False)
        finding(
            "nested_cache_tmpfs",
            started=False,
            error=str(error)[:300],
            log_tail=(logs.stdout + logs.stderr).splitlines()[-8:],
        )
    rp.docker("rm", "--force", NESTED, check=False)


def main() -> int:
    import os
    import shutil
    import tempfile

    os.environ["RUNTIME__DLTHUB_TELEMETRY"] = "false"
    compose = yaml.safe_load((rp.REPO_ROOT / "stack" / "compose.yml").read_text())
    IMAGES["anfra"] = compose["x-base-images"]["anfra"]
    IMAGES["postgres"] = compose["services"]["postgres"]["image"]
    probe = rp.Probe(
        Path(
            tempfile.mkdtemp(
                prefix="anfra-qcache-", dir=rp.REPO_ROOT / ".metrics_book/state"
            )
        ).resolve()
    )
    answers: dict[str, Any] = {}
    failed: list[str] = []
    started = time.monotonic()
    try:
        rp.remove_leftovers()
        rp.docker("rm", "--force", NESTED, check=False)
        run(probe, answers, failed)
    except rp.ProbeError as error:
        stopped = str(error)
        logs = rp.docker("logs", "--tail", "60", rp.ANFRA, check=False)
        answers["stopped"] = {
            "error": stopped,
            "anfra_errors": sorted({
                line for line in (logs.stdout + logs.stderr).splitlines()
                if '"level":"ERROR"' in line and "cache engine" in line
                and "Request handled" not in line
            }),
        }  # fmt: skip
        print(stopped, file=sys.stderr)
    finally:
        rp.docker("rm", "--force", NESTED, check=False)
        rp.docker("rm", "--force", CLIENT, check=False)
        rp.remove_leftovers()
        shutil.rmtree(probe.workdir)
    text = json.dumps(
        {
            "anfra_image": IMAGES["anfra"],
            "measured_at": datetime.now(UTC).date().isoformat(),
            "seconds": round(time.monotonic() - started),
            "answers": answers,
        },
        indent=1,
        default=str,
    )
    text = text.replace(str(probe.workdir), "<tmp>").replace(str(Path.home()), "~")
    OUT.write_text(text + "\n")
    if "stopped" in answers:
        return 1
    if failed:
        print(f"the gate fails: {', '.join(failed)}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
