"""Time a page read on a dev stack: where its time goes, warm and cold.

Each round restarts the API container (a fresh process, so a cold read),
reads the page once, then reads it --warm more times. Every read records the
client's own clock (headers, first line, last byte) and the server's
breakdown from the read's last line (docs/decisions/request_timing.md):
total, warehouse, overhead, each stage's wall time and the critical path.
It prints the median and p95 of each, per case, and with --out keeps every
read as one JSON line.

The stack must be a dev stack (mb dev up): it signs in with the dev sign-in.
Run one benchmark per stack at a time; other load on the machine moves the
numbers, so compare arms only as alternating pairs on the same stack.

    uv run python stack/dev/page_timing.py management/overview \\
        --url http://127.0.0.1:<port> --project <compose project> \\
        --rounds 6 --warm 3 --filter period=last_30_days --json

--project names the compose project whose api container a cold round
restarts; without it, every read is warm. With it, nothing is timed before
the stack's catalog has passed its first sync (--catalog-wait seconds at
most): until then the catalog names none of the project's metrics, a page's
blocks fail and its read plans nothing, which times a stack still loading
its sample data. `mb dev up --wait` waits for the same run.

--browser loads the page in headless Chromium instead and reads the web
app's own marks (apps/web/src/pages/page-timing.ts): first figure, the
read's last line, and settled, when every block's data has arrived and
drawn, each from navigation start. A cold load is a fresh API process and a
fresh browser context; a warm one reloads the page in the same context, so a
read kept from the earlier load counts as kept. Filters go in the address.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import statistics
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import httpx

DEV_ADMIN = "dev@metrics-book.test"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("page", help="the page's path, such as management/overview")
    parser.add_argument("--url", required=True, help="the dev stack's API origin")
    parser.add_argument(
        "--project", help="the compose project whose api a cold round restarts"
    )
    parser.add_argument("--rounds", type=int, default=6)
    parser.add_argument("--warm", type=int, default=3, help="warm reads per round")
    parser.add_argument(
        "--filter", action="append", default=[], help="name=value, repeatable"
    )
    parser.add_argument("--out", type=Path, help="append every read here as JSON")
    parser.add_argument("--json", action="store_true", help="print the summary as JSON")
    parser.add_argument(
        "--browser", action="store_true", help="load the page in headless Chromium"
    )
    parser.add_argument(
        "--catalog-wait",
        type=float,
        default=3600,
        help="seconds to wait for the stack's first passed catalog sync",
    )
    options = parser.parse_args(argv)
    if options.project is not None:
        waited = wait_for_catalog(options.project, options.url, options.catalog_wait)
        if waited >= 1:
            print(f"the catalog passed its sync after {waited:.0f} s", file=sys.stderr)
    if options.browser:
        return browser_main(options)

    filters: dict[str, Any] = {}
    for each in options.filter:
        name, _, value = each.partition("=")
        filters.setdefault(name, []).append(value)
    body = {
        "filters": {k: v[0] if len(v) == 1 else v for k, v in filters.items()},
        # As the web app reads a page.
        "inline_complete": True,
        "defer_kpi_comparison_series": True,
    }
    reads: list[dict[str, Any]] = []
    with httpx.Client(
        base_url=options.url,
        headers={"Origin": options.url},
        trust_env=False,
        timeout=60,
    ) as client:
        sign_in(client)
        for round_number in range(options.rounds):
            cold = options.project is not None
            if cold:
                restart_api(options.project, options.url, client)
            for at in range(1 + options.warm):
                read = read_page(client, options.page, body)
                read["case"] = "cold" if cold and at == 0 else "warm"
                read["round"] = round_number
                reads.append(read)
                if options.out:
                    with options.out.open("a") as sink:
                        sink.write(json.dumps(read) + "\n")
    summary = summarize(reads)
    if options.json:
        print(json.dumps(summary, indent=2))
    else:
        print(render(summary))
    return 0


def sign_in(client: httpx.Client) -> None:
    # The auth routes refuse a POST that names no origin, as a browser's does.
    signed = client.post(
        "/api/auth/dev/sign-in",
        json={"email": DEV_ADMIN},
        headers={"Origin": str(client.base_url).rstrip("/")},
    )
    if signed.status_code != 200:
        sys.exit(f"dev sign-in refused: {signed.status_code}; is this a dev stack?")


def api_container(project: str, url: str) -> str:
    """The api container of `project`, refusing one that does not serve `url`."""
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
    if len(found) != 1:
        sys.exit(f"expected one api container in {project}, found {len(found)}")
    # Refuse a project that is not the stack under test.
    port = str(httpx.URL(url).port)
    published = subprocess.run(
        ["docker", "port", found[0]], check=True, capture_output=True, text=True
    ).stdout
    if not any(line.rsplit(":", 1)[-1] == port for line in published.splitlines()):
        sys.exit(f"the api of {project} does not publish port {port} of --url")
    return found[0]


# Whether a catalog sync has passed: until one has, the catalog names none of
# the project's metrics, so a page's blocks fail and its read plans nothing.
CATALOG_READY = """
import pg from 'pg';
const client = new pg.Client({connectionString: process.env.DATABASE_URL});
try {
    await client.connect();
    const { rows } = await client.query(
        "select exists(select 1 from catalog_sync where status = 'passed') as ready");
    console.log(JSON.stringify(rows[0].ready));
} finally { await client.end(); }
"""


def wait_for_catalog(project: str, url: str, timeout: float) -> float:
    """Waits until the stack's catalog has passed a sync; the seconds waited."""
    container = api_container(project, url)
    started = time.monotonic()
    while True:
        answered = subprocess.run(
            ["docker", "exec", "-i", container, "node", "--input-type=module", "-"],
            input=CATALOG_READY,
            capture_output=True,
            text=True,
            check=False,
        )
        if answered.stdout.strip() == "true":
            return time.monotonic() - started
        if time.monotonic() - started > timeout:
            sys.exit(
                f"no catalog sync passed within {timeout:.0f} s; "
                "is the sample data run still going? (mb dev logs jobs)"
            )
        time.sleep(5)


def restart_api(project: str, url: str, client: httpx.Client) -> None:
    """Restarts the api container that serves `url`, and waits for it."""
    container = api_container(project, url)
    subprocess.run(["docker", "restart", container], check=True, capture_output=True)
    deadline = time.monotonic() + 120
    while time.monotonic() < deadline:
        try:
            if client.get("/health").status_code == 200:
                return
        except httpx.TransportError:
            # Refused or reset while the container restarts: not up yet.
            continue
        finally:
            time.sleep(0.25)
    sys.exit("the api did not come back within 120 s")


def read_page(client: httpx.Client, page: str, body: dict[str, Any]) -> dict[str, Any]:
    started = time.perf_counter()
    first_line: float | None = None
    done: dict[str, Any] | None = None
    parts = errors = 0
    with client.stream("POST", f"/api/v1/pages/{page}/read", json=body) as answer:
        headers = time.perf_counter()
        if answer.status_code != 200:
            sys.exit(f"page read refused: {answer.status_code} {answer.read()!r}")
        for raw in answer.iter_lines():
            if not raw:
                continue
            line = json.loads(raw)
            if first_line is None and "block" in line:
                first_line = time.perf_counter()
            if line.get("done") is True:
                done = line
            elif "error" in line:
                errors += 1
            elif "block" in line:
                parts += 1
        ended = time.perf_counter()
    if done is None or "timing" not in done:
        sys.exit("the read ended without a done line carrying timing")
    timing = done["timing"]
    return {
        "client_ms": ms(ended - started),
        "headers_ms": ms(headers - started),
        "first_part_ms": None if first_line is None else ms(first_line - started),
        "parts": parts,
        "errors": errors,
        "queries": done["queries"],
        "server": timing,
        # What the client waited for that the warehouse did not run.
        "client_overhead_ms": ms(ended - started) - timing["warehouse_ms"],
    }


def summarize(reads: list[dict[str, Any]]) -> dict[str, Any]:
    cases: dict[str, Any] = {}
    for case in ("cold", "warm"):
        chosen = [read for read in reads if read["case"] == case]
        if not chosen:
            continue
        series: dict[str, list[float]] = {}
        seen_stages = sorted(
            {stage for read in chosen for stage in read["server"]["stages"]}
        )
        for read in chosen:
            server = read["server"]
            for name in ("client_ms", "first_part_ms", "client_overhead_ms"):
                add(series, name, read[name])
            for name in ("total_ms", "warehouse_ms", "overhead_ms"):
                add(series, f"server.{name}", server[name])
            # A stage a read did not use counts as 0 for that read, so a
            # median is over every read of the case.
            stages = server["stages"]
            path = server["critical_path"]
            for stage in seen_stages:
                each = stages.get(stage, {"wall_ms": 0, "count": 0})
                add(series, f"wall.{stage}", each["wall_ms"])
                add(series, f"count.{stage}", each["count"])
            for stage in [*seen_stages, "other"]:
                add(series, f"path.{stage}", path.get(stage, 0))
        cases[case] = {
            "reads": len(chosen),
            "stats": {
                name: {"median": percentile(values, 50), "p95": percentile(values, 95)}
                for name, values in series.items()
            },
        }
    return cases


def render(summary: dict[str, Any]) -> str:
    lines: list[str] = []
    for case, each in summary.items():
        lines.append(f"{case}: {each['reads']} reads (median / p95, ms)")
        stats = each["stats"]
        for name in (
            "client_ms",
            "first_part_ms",
            "client_overhead_ms",
            "server.total_ms",
            "server.warehouse_ms",
            "server.overhead_ms",
        ):
            if name in stats:
                each_stat = stats[name]
                lines.append(
                    f"  {name:24} {each_stat['median']:8.1f} {each_stat['p95']:8.1f}"
                )
        lines.append("  critical path (each instant to the most specific stage):")
        paths = sorted(
            (name for name in stats if name.startswith("path.")),
            key=lambda name: -stats[name]["median"],
        )
        for name in paths:
            stage = name.removeprefix("path.")
            wall = stats.get(f"wall.{stage}")
            count = stats.get(f"count.{stage}")
            extra = (
                f"   wall {wall['median']:7.1f}, calls {count['median']:5.0f}"
                if wall and count
                else ""
            )
            lines.append(
                f"    {stage:12} {stats[name]['median']:8.1f} {stats[name]['p95']:8.1f}"
                + extra
            )
    return "\n".join(lines)


# The web app's marks and the document's own milestones, from navigation start.
READ_MARKS = """() => {
  const measure = (name) => performance.getEntriesByName(name, "measure")[0];
  const [document] = performance.getEntriesByType("navigation");
  const done = measure("mb:read-done");
  return {
    document_ms: document ? document.responseEnd : null,
    dom_ready_ms: document ? document.domContentLoadedEventEnd : null,
    first_figure_ms: measure("mb:first-figure")?.duration ?? null,
    read_done_ms: done?.duration ?? null,
    settled_ms: measure("mb:settled")?.duration ?? null,
    read: done?.detail ?? null,
  };
}"""


def browser_main(options: argparse.Namespace) -> int:
    from playwright.sync_api import TimeoutError as PlaywrightTimeout
    from playwright.sync_api import sync_playwright

    query = "&".join(options.filter)
    target = f"/pages/{options.page}" + (f"?{query}" if query else "")
    loads: list[dict[str, Any]] = []
    with (
        httpx.Client(base_url=options.url, trust_env=False, timeout=60) as client,
        sync_playwright() as playwright,
    ):
        browser = playwright.chromium.launch()
        for round_number in range(options.rounds):
            cold = options.project is not None
            if cold:
                restart_api(options.project, options.url, client)
            context = browser.new_context(base_url=options.url)
            signed = context.request.post(
                "/api/auth/dev/sign-in",
                data={"email": DEV_ADMIN},
                headers={"Origin": options.url},
            )
            if signed.status != 200:
                sys.exit(f"dev sign-in refused: {signed.status}; is this a dev stack?")
            page = context.new_page()
            for at in range(1 + options.warm):
                if at == 0:
                    page.goto(target)
                else:
                    page.reload()
                # A load that never settles is recorded with the marks it reached.
                with contextlib.suppress(PlaywrightTimeout):
                    page.wait_for_function(
                        "() => performance.getEntriesByName('mb:settled').length > 0",
                        timeout=60_000,
                    )
                load = page.evaluate(READ_MARKS)
                load["case"] = "cold" if cold and at == 0 else "warm"
                load["round"] = round_number
                loads.append(load)
                if options.out:
                    with options.out.open("a") as sink:
                        sink.write(json.dumps(load) + "\n")
            context.close()
        browser.close()
    summary = summarize_loads(loads)
    if options.json:
        print(json.dumps(summary, indent=2))
    else:
        print(render_loads(summary))
    return 0


def summarize_loads(loads: list[dict[str, Any]]) -> dict[str, Any]:
    cases: dict[str, Any] = {}
    for case in ("cold", "warm"):
        chosen = [load for load in loads if load["case"] == case]
        if not chosen:
            continue
        series: dict[str, list[float]] = {}
        for load in chosen:
            for name in (
                "document_ms",
                "dom_ready_ms",
                "first_figure_ms",
                "read_done_ms",
                "settled_ms",
            ):
                add(series, name, load[name])
            timing = (load["read"] or {}).get("timing")
            if timing is not None:
                for name in ("total_ms", "warehouse_ms", "overhead_ms"):
                    add(series, f"server.{name}", timing[name])
        cases[case] = {
            "loads": len(chosen),
            "settled": sum(load["settled_ms"] is not None for load in chosen),
            "kept_reads": sum(
                bool((load["read"] or {}).get("kept")) for load in chosen
            ),
            "stats": {
                name: {"median": percentile(values, 50), "p95": percentile(values, 95)}
                for name, values in series.items()
            },
        }
    return cases


def render_loads(summary: dict[str, Any]) -> str:
    lines: list[str] = []
    for case, each in summary.items():
        lines.append(
            f"{case}: {each['loads']} loads, {each['settled']} settled, "
            f"{each['kept_reads']} with a kept read (median / p95, ms from navigation)"
        )
        for name, stat in each["stats"].items():
            lines.append(f"  {name:24} {stat['median']:8.1f} {stat['p95']:8.1f}")
    return "\n".join(lines)


def add(series: dict[str, list[float]], name: str, value: float | None) -> None:
    if value is not None:
        series.setdefault(name, []).append(value)


def percentile(values: list[float], at: int) -> float:
    if len(values) == 1:
        return values[0]
    if at == 50:
        return round(statistics.median(values), 1)
    ordered = sorted(values)
    rank = (len(ordered) - 1) * at / 100
    low = int(rank)
    high = min(low + 1, len(ordered) - 1)
    return round(ordered[low] + (ordered[high] - ordered[low]) * (rank - low), 1)


def ms(seconds: float) -> float:
    return round(seconds * 1000, 1)


if __name__ == "__main__":
    raise SystemExit(main())
