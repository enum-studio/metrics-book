"""Compare anfra's process counts on a scale 1 dev stack: page times, then publishes.

Issue 962. A measurement, not a test: this branch is not for merge. One run holds
one setup (--processes, each with --memory MiB, 428 MiB for each open file). It
times three pages with one reader and with ten, cold (a fresh api process) and
warm. Then it saves a target every few minutes under steady reads: each save makes
records_refresh publish a run. After each it says which data files are open and
what every anfra process holds. Every stage prints one JSON line.

    uv run python stack/e2e/engines_962.py --processes 5 --memory 1796
"""

import argparse
import os
import subprocess
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import httpx
from latency_530 import (
    BODY,
    CANDIDATES,
    CORE_ROOT,
    OUTSIDE_BUILD_LANE,
    E2eStack,
    cgroups,
    client,
    dev_up,
    host_facts,
    make_project,
    owned_run,
    read_page,
    say,
    sizing,
    sizing_record,
    stack_port,
    stats,
    summarize,
    tear_down,
    wait_first_chain,
)

from metrics_book.commands.budgets import budget_item

PAGES = ["management/overview", "management/profit", "management/acquisition"]
READERS = 4
# Which served files some process holds open: a reader's lock on the file, which
# the kernel shows across containers. Views and tables of each run apart.
OPEN_FILES = """
import fcntl, glob, json, os, struct
LOCK = 'hhqqi4x'
def held(path):
    with open(path, 'rb') as h:
        asked = struct.pack(LOCK, fcntl.F_WRLCK, 0, 0, 0, 0)
        back = fcntl.fcntl(h, fcntl.F_GETLK, asked)
        return struct.unpack(LOCK, back)[0] != fcntl.F_UNLCK
out = {'tables': [], 'views': [], 'tables_on_disk': 0, 'errors': []}
found = [('tables', p) for p in glob.glob('/data/marts/*/.serve/serve.duckdb')]
views = glob.glob('/data/anfra_config/**/*.duckdb', recursive=True)
found += [('views', p) for p in views]
for kind, path in found:
    try:
        out['tables_on_disk'] += kind == 'tables'
        if held(path):
            name = path.split('/')[-3 if kind == 'tables' else -1][:20]
            out[kind].append([name, os.path.getsize(path) >> 20])
    except OSError as error:
        out['errors'].append(str(error)[:120])
print(json.dumps(out))
"""
REFRESHES = (
    "select r.id::text as id, r.status, r.error, "
    "extract(epoch from r.started_at)::float as started, "
    "extract(epoch from r.finished_at)::float as finished "
    "from job_request q join run r on r.id = q.run_id "
    "where q.job = 'records_refresh' order by q.requested_at"
)


def anfras(project: str) -> list[dict[str, Any]]:
    """What each anfra process holds, by its container's own memory files."""
    out = []
    for name, entry in cgroups(project).items():
        if "anfra" not in name or not entry.get("cgroup"):
            continue
        lines = Path(entry["cgroup"], "memory.stat").read_text().split("\n")
        held = next(int(x.split()[1]) for x in lines if x.startswith("anon "))
        out.append(
            {"anon_mib": held >> 20, "limit_mib": int(entry["memory.max"]) >> 20}
        )
    return out


def restart_api(project: str, url: str) -> None:
    found = subprocess.run(
        [
            "docker",
            "ps",
            "-q",
            "--filter",
            f"label=com.docker.compose.project={project}",
            "--filter",
            "label=com.docker.compose.service=api",
        ],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.split()
    assert len(found) == 1, found
    subprocess.run(["docker", "restart", found[0]], check=True, capture_output=True)
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        try:
            if (
                httpx.get(url + "/health", timeout=5, trust_env=False).status_code
                == 200
            ):
                return
        except httpx.HTTPError:
            pass
        time.sleep(0.25)
    raise SystemExit("the api did not come back within 120 s")


def at_once(url: str, count: int, offset: int) -> list[dict[str, Any]]:
    """count people opening a page in the same moment, each signed in already."""
    people = [client(url) for _ in range(count)]
    try:
        with ThreadPoolExecutor(count) as pool:
            return list(
                pool.map(
                    lambda n: read_page(people[n], PAGES[(n + offset) % len(PAGES)]),
                    range(count),
                )
            )
    finally:
        for each in people:
            each.close()


def page_times(stack: E2eStack, options: argparse.Namespace) -> None:
    url = stack.url
    http = client(url)
    for page in CANDIDATES:
        read_page(http, page)
    http.close()
    for count, rounds in ((1, options.rounds * 3), (10, options.rounds)):
        cold: list[dict[str, Any]] = []
        warm: list[dict[str, Any]] = []
        for n in range(rounds):
            restart_api(stack.project_name, url)
            cold += at_once(url, count, n)
            for _ in range(2):
                warm += at_once(url, count, n)
        for case, reads in (("cold", cold), ("warm", warm)):
            say(
                "page_times",
                case=case,
                readers=count,
                **summarize(reads),
                load=os.getloadavg()[0],
            )


def publishes(stack: E2eStack, options: argparse.Namespace) -> None:
    url, stop = stack.url, threading.Event()
    reads: list[dict[str, Any]] = []
    kills: list[dict[str, Any]] = []
    events = subprocess.Popen(
        [
            "docker",
            "events",
            "--filter",
            f"label=com.docker.compose.project={stack.project_name}",
            "--filter",
            "event=oom",
            "--format",
            "{{.Actor.Attributes.name}}",
        ],
        stdout=subprocess.PIPE,
        text=True,
    )

    def listen() -> None:
        assert events.stdout is not None
        for line in events.stdout:
            kills.append({"at": time.time(), "name": line.strip()[-12:]})
            say("killed", **kills[-1])

    def reader(index: int) -> None:
        http, n = client(url), index
        while not stop.is_set():
            read = read_page(http, CANDIDATES[n % len(CANDIDATES)])
            reads.append(read)
            n += 1
            if not read["ok"]:
                stop.wait(0.5)
        http.close()

    for target, arguments in [(listen, ()), *((reader, (n,)) for n in range(READERS))]:
        threading.Thread(target=target, args=arguments, daemon=True).start()
    admin = client(url)
    for n in range(options.saves + 1):
        began = time.time()
        finished = None
        if n:
            item = budget_item(
                "total_net_sales_excl_vat",
                f"2027-{n:02d}",
                f"{100_000 + n}.50",
                None,
                None,
            )
            saved = admin.post(
                "/api/v1/actions/set_budget",
                params={"dry_run": "false"},
                json={"items": [item]},
            )
            assert saved.status_code == 200, saved.text[:300]
            while time.time() < began + 420:
                ran = stack.sql("jobs_rw", "metrics_book", REFRESHES)
                if len(ran) >= n and ran[-1]["finished"]:
                    finished = {
                        "runs": len(ran),
                        "status": ran[-1]["status"],
                        "error": ran[-1]["error"],
                        "after_save_s": round(ran[-1]["finished"] - began),
                    }
                    break
                time.sleep(2)
        # The run's tables are written and read for a while before the next save.
        time.sleep(max(options.hold, began + options.every - time.time()))
        mine = [r for r in reads if r["start"] >= began]
        good = [r["client_ms"] for r in mine if r["ok"] and not r["block_errors"]]
        say(
            "publish",
            publish=n,
            run=finished,
            open=stack.jobs_python(OPEN_FILES, user=OUTSIDE_BUILD_LANE),
            anfra=anfras(stack.project_name),
            reads=len(mine),
            failed=sum(not r["ok"] for r in mine),
            with_failed_blocks=sum(r["block_errors"] > 0 for r in mine),
            client_ms=stats(good),
            killed_so_far=len(kills),
            load=os.getloadavg()[0],
        )
    stop.set()
    events.terminate()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--processes", type=int, required=True)
    parser.add_argument("--memory", type=int, required=True)
    parser.add_argument("--rounds", type=int, default=5)
    parser.add_argument("--saves", type=int, default=8)
    parser.add_argument("--every", type=int, default=150)
    parser.add_argument("--hold", type=int, default=25)
    options = parser.parse_args()
    for name in sizing.SETTINGS:
        os.environ.pop(name, None)
    os.environ["MEASURE_ANFRA_PROCESSES"] = str(options.processes)
    os.environ["MEASURE_ANFRA_TOTAL_MIB"] = str(options.processes * options.memory)
    os.environ["SOURCES__SAMPLE_ECOMMERCE__SCALE"] = "1"
    os.environ["MB_DEV_PORT"] = str(stack_port())
    say(
        "start",
        processes=options.processes,
        memory=options.memory,
        host=host_facts(),
        body=BODY,
    )
    say("sizing", **sizing_record())
    with owned_run():
        state = CORE_ROOT / ".metrics_book/state/e2e"
        state.mkdir(parents=True, exist_ok=True)
        root = make_project(
            Path(tempfile.mkdtemp(prefix="engines962_", dir=state)),
            "duckdb",
            group="engines962",
        )
        try:
            dev_up(root)
            with tempfile.TemporaryDirectory(prefix="engines962_auth_") as home:
                stack = E2eStack(root, "duckdb", Path(home).resolve(), "engines962")
                wait_first_chain(stack, {})
                say(
                    "ready",
                    anfra=anfras(stack.project_name),
                    open=stack.jobs_python(OPEN_FILES, user=OUTSIDE_BUILD_LANE),
                )
                page_times(stack, options)
                publishes(stack, options)
        finally:
            tear_down(root)


if __name__ == "__main__":
    main()
