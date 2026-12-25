"""Probe the pinned anfra image on sample data; run it on every anfra bump.

Answers "What the probe must prove first" (docs/specs/2026-10-25-open-data-stack.md)
into docs/decisions/anfra/probe.json, and records one answer of each core
operation in docs/decisions/anfra/answers/. Exits 1 when it could not run, 2
when a criterion of the data path failed, 0 when all passed.
"""

import json
import os
import secrets
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from decimal import Decimal
from pathlib import Path
from typing import Any

import dlt
import duckdb
import yaml

from metrics_book_runner.warehouses import ddl

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
sys.path.insert(0, str(REPO_ROOT / "stack/testkit/src"))

from testkit.names import checkout_id, label  # noqa: E402

DECISIONS = REPO_ROOT / "docs" / "decisions" / "anfra"
# Writes into the volumes, and looks at anfra's processes from beside them.
HELPER_IMAGE = (
    "python:3.12-alpine"
    "@sha256:1b668429b3511ab407d8e00648891631b0b1a4d7e15e3ca70f38ab5b91ad4ab4"
)
SCALE = 0.2
# Scale 1 has five times the orders of scale 0.2: a run that repeats each order
# five times has scale 1's row count without generating it.
SCALE_ONE_COPIES = 5
END_DATE = "2026-10-24"  # fixed, so every run of the probe sees the same rows
TIMED_QUERIES = 20
MODELS = ("fct_orders", "dim_customers", "fct_daily_sales")

# Named after the worktree, so probes in parallel checkouts never collide.
NAME = label("mb", checkout_id(REPO_ROOT, "-"), "probe", separator="-")
ANFRA = label(NAME, "anfra", separator="-")
ANFRA_WRITABLE = label(NAME, "anfra-writable", separator="-")
POSTGRES = label(NAME, "postgres", separator="-")
STORE = label(NAME, "store", separator="-")
# Docker volumes, as in stack/compose.yml: a bind mount from macOS answers
# from a cache for a while after a file changes, which no volume on a VM does.
MARTS_VOLUME = label(NAME, "marts", separator="-")
CONFIG_VOLUME = label(NAME, "anfra-config", separator="-")

MONTHLY_SALES = """explore { measures { total_net_sales_excl_vat }
  dimensions { order_month: fct_orders.order_placed_date | month() } }"""
TOTAL_SALES = "explore { measures { total_net_sales_excl_vat } }"
COUNT_ORDERS = "select count(*) from marts.fct_orders"
COUNT_DAILY_SALES = "select count(*) from marts.fct_daily_sales"
COMMUNITY_SETTING = "select current_setting('allow_community_extensions')"
LOADED_EXTENSIONS = """
    select extension_name, install_mode from duckdb_extensions()
    where loaded order by extension_name
"""
# What the served views and anfra's compiled SQL use: read_parquet, the
# scalar functions, and ICU's time zones. Each must be linked into anfra's
# DuckDB, because anfra installs nothing (no route out, a read-only home).
SERVING_EXTENSIONS = ("core_functions", "icu", "parquet")

# One run's marts, as the template's would be; values are parameters.
RUN_ORDERS = """
    select
        orders.order_id || if(copies.n = 0, '', '_' || copies.n) as order_id,
        orders.customer_id,
        cast(orders.created_at as date) as order_placed_date,
        orders.sales_channel,
        -- Multiplied after rounding, so a factor of 2 doubles the total.
        cast(orders.subtotal_price / (1 + vat.rate) as decimal(18, 4))
            * $sales_factor as net_sales_excl_vat_eur,
        orders.cancelled_at is not null as is_cancelled_order,
        orders.is_test as is_test_order
    from raw_sample_ecommerce.orders
    inner join (
        select unnest($country_codes) as country_code, unnest($rates) as rate
    ) as vat
        on orders.shipping_country_code = vat.country_code
    cross join range($copies) as copies (n)
"""
RUN_CUSTOMERS = """
    select customers.customer_id,
        min(cast(orders.created_at as date)) as first_order_date,
        customers.country_code
    from raw_sample_ecommerce.customers
    left join raw_sample_ecommerce.orders using (customer_id)
    group by customers.customer_id, customers.country_code
"""
# A null limit is none.
RUN_DAILY_SALES = """
    select order_placed_date, sum(net_sales_excl_vat_eur) as net_sales
    from read_parquet($orders)
    group by order_placed_date
    limit $limit
"""


class ProbeError(Exception):
    pass


@dataclass
class Probe:
    workdir: Path
    password: str = field(default_factory=lambda: secrets.token_hex(16))
    answers: list[dict[str, Any]] = field(default_factory=list)
    failed: list[str] = field(default_factory=list)

    def __post_init__(self) -> None:
        self.build = self.workdir / "build.duckdb"
        self.marts = self.workdir / "marts"
        self.serve = self.marts / "serve.duckdb"
        self.project = self.workdir / "project"
        self.config = self.workdir / "anfra_config"

    def answer(
        self, key: str, question: str, passed: bool, criterion: bool = False,
        **evidence: Any,
    ) -> None:  # fmt: skip
        """A criterion is one of "What the probe must prove first": the data path
        stands only if every one passes. The rest are findings the design needs."""
        self.answers.append({
            "key": key, "question": question, "passed": passed,
            "criterion": criterion, "evidence": evidence,
        })  # fmt: skip
        if criterion and not passed:
            self.failed.append(key)
        print(f"{'yes' if passed else 'NO '}  {key}: {question}")


def docker(*arguments: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    if arguments[0] == "run":
        arguments = ("run", "--pids-limit", "512", "--init", *arguments[1:])
    result = subprocess.run(
        ["docker", *arguments], capture_output=True, text=True, check=False
    )
    if check and result.returncode != 0:
        raise ProbeError(f"docker {' '.join(arguments[:2])}: {result.stderr.strip()}")
    return result


def call(base_url: str, op: str, body: dict[str, Any]) -> tuple[int, Any]:
    request = urllib.request.Request(
        f"{base_url}/api/core.{op}",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json", "Accept": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, json.load(error)


def sql(base_url: str, query: str, data_source: str = "serve") -> tuple[int, Any]:
    body = {"lang": "sql", "data_source": data_source, "query": query}
    return call(base_url, "query", body)


def aql(base_url: str, query: str) -> tuple[int, Any]:
    return call(base_url, "query", {"dataset": "ecommerce_sales", "query": query})


def value(answered: tuple[int, Any]) -> Any:
    status, answer = answered
    if status != 200:
        raise ProbeError(f"query failed with HTTP {status}: {answer}")
    return answer["result"]["records"][0][0]


def error_of(answered: tuple[int, Any]) -> str | None:
    status, answer = answered
    return None if status == 200 else str(answer["error"]["message"])


def wait_for(what: str, ready: Callable[[], bool], seconds: float = 180) -> None:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if ready():
            return
        time.sleep(0.5)
    raise ProbeError(f"{what} within {seconds}s")


def healthy(base_url: str) -> bool:
    try:
        status, answer = call(base_url, "status", {})
    except (urllib.error.URLError, ConnectionError):
        return False
    return status == 200 and answer["server"]["state"] == "healthy"


def load_raw(probe: Probe) -> None:
    pipeline = dlt.pipeline(
        pipeline_name="anfra_probe",
        destination=dlt.destinations.duckdb(str(probe.build)),
        dataset_name="raw_sample_ecommerce",
        pipelines_dir=str(probe.workdir / "dlt"),
    )
    # The template's sample data is copied into a project, not installed, so
    # it is imported from where it lives, as its own tests do.
    sys.path.insert(0, str(REPO_ROOT / "templates" / "ecommerce" / "sample_data"))
    from sample_ecommerce import source

    resources = source(seed=42, scale=SCALE, end_date=END_DATE)
    pipeline.run(resources.with_resources("orders", "customers"))


def publish(path: Path) -> None:
    """Copies a host path into the volumes, owned by anfra's uid as serve_init's."""
    docker("cp", str(path), f"{STORE}:{path}")
    docker("exec", STORE, "chown", "-R", "1000:1000", str(path))


def write_run(probe: Probe, sales_factor: int, copies: int, daily_sales: str) -> str:
    """Writes one run's marts as Parquet into the volume and returns its run id.
    daily_sales is "rows", "empty" (the columns, no rows) or "missing"."""
    from sample_ecommerce.history import VAT_RATES

    run_id = str(uuid.uuid4())
    run = probe.marts / run_id
    run.mkdir(parents=True)
    orders = run / "fct_orders.parquet"
    # Decimal rates, as the SQL literals they stand for would be.
    vat = {
        "country_codes": list(VAT_RATES),
        "rates": [Decimal(str(rate)) for rate in VAT_RATES.values()],
    }
    with duckdb.connect(str(probe.build)) as con:
        con.execute("set TimeZone = 'UTC'")
        factors = {"sales_factor": sales_factor, "copies": copies}
        con.sql(RUN_ORDERS, params=factors | vat).write_parquet(str(orders))
        con.sql(RUN_CUSTOMERS).write_parquet(str(run / "dim_customers.parquet"))
        if daily_sales != "missing":
            limit = 0 if daily_sales == "empty" else None
            con.sql(
                RUN_DAILY_SALES, params={"orders": str(orders), "limit": limit}
            ).write_parquet(str(run / "fct_daily_sales.parquet"))
    publish(run)
    return run_id


def switch_current(probe: Probe, run_id: str) -> None:
    # Relative, so it resolves wherever the volume is mounted; rename(2) puts
    # the new link in place in one step, so no reader ever finds none.
    staged, current = probe.marts / f".current-{run_id}", probe.marts / "current"
    switch = "import os, sys; os.symlink(*sys.argv[1:3]); os.replace(*sys.argv[2:4])"
    docker("exec", STORE, "python", "-c", switch, run_id, str(staged), str(current))


def write_serve_file(probe: Probe, run_id: str) -> int:
    """Writes the views-only file and returns the storage version in its header."""
    # DuckDB binds a view when it creates it, so the host needs a current too.
    (probe.marts / "current").symlink_to(run_id)
    with duckdb.connect(str(probe.serve)) as con:
        con.execute("create schema marts")
        for model in MODELS:
            parquet = probe.marts / "current" / f"{model}.parquet"
            ddl.create_view_over_parquet(con, "marts", model, parquet)
    publish(probe.serve)
    header = probe.serve.read_bytes()[:20]
    if header[8:12] != b"DUCK":
        raise ProbeError(f"{probe.serve} has no DuckDB header")
    return int.from_bytes(header[12:20], "little")


def view_over_unwritten_parquet(probe: Probe) -> dict[str, Any]:
    parquet = probe.marts / "current" / "not_written_yet.parquet"
    with duckdb.connect() as con:
        try:
            ddl.create_view_over_parquet(con, "main", "later", parquet)
        except duckdb.Error as error:
            return {"created": False, "duckdb_error": str(error).splitlines()[0]}
    return {"created": True}


def write_project(probe: Probe) -> None:
    shutil.copytree(HERE / "project", probe.project)
    subprocess.run(["chmod", "-R", "a+rX", str(probe.project)], check=True)
    probe.config.mkdir()
    postgres = {"host": POSTGRES, "port": 5432, "user": "probe", "dbname": "probe"}
    data_sources: dict[str, dict[str, Any]] = {
        # canal-query hands path to DuckDB as a DSN, so its options reach DuckDB.
        "serve": {"connection": {"path": f"{probe.serve}?access_mode=read_only"}},
        "serve_default_mode": {"connection": {"path": str(probe.serve)}},
        "pg_password_in_file": {"connection": postgres | {"password": probe.password}},
        "pg_password_from_environment": {"connection": postgres},
        "pg_password_reference": {
            "connection": postgres | {"password": "${PROBE_PG_PASSWORD}"}
        },
    }
    for name, data_source in data_sources.items():
        data_source["type"] = "duckdb" if name.startswith("serve") else "postgresql"
    target = probe.config / "data_sources.yml"
    target.write_text(yaml.safe_dump({"data_sources": data_sources}))
    publish(target)
    # The file is on a volume of its own and the project only links to it, as
    # a project image would link to a file serve_init writes.
    (probe.project / ".anfra" / "data_sources.yml").symlink_to(target)


def start_helpers(probe: Probe, postgres_image: str) -> None:
    docker("network", "create", NAME)
    docker(
        "run", "--detach", "--name", POSTGRES, "--network", NAME,
        "--memory", "256m", "--cpus", "0.5",
        "--env", "POSTGRES_USER=probe", "--env", "POSTGRES_DB=probe",
        "--env", f"POSTGRES_PASSWORD={probe.password}",
        postgres_image,
    )  # fmt: skip
    docker(
        "run", "--detach", "--name", STORE, "--network", "none", "--memory", "64m",
        "--volume", f"{MARTS_VOLUME}:{probe.marts}",
        "--volume", f"{CONFIG_VOLUME}:{probe.config}",
        HELPER_IMAGE, "sleep", "3600",
    )  # fmt: skip


def start_anfra(probe: Probe, name: str, image: str, marts_mode: str) -> str:
    """Starts anfra as stack/compose.yml runs it, with the project and the
    volumes at the paths they have on the host; returns its base URL."""
    project = probe.project
    docker(
        "run", "--detach", "--name", name, "--network", NAME,
        "--user", "1000:1000", "--read-only", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges:true", "--memory", "2g", "--cpus", "2",
        "--tmpfs", "/tmp:size=64m",
        "--tmpfs", "/home/anfra/.anfra:size=512m,uid=1000,gid=1000,mode=0700,exec",
        "--publish", "127.0.0.1::7878",
        "--volume", f"{project}:{project}:ro",
        "--volume", f"{CONFIG_VOLUME}:{probe.config}:ro",
        "--volume", f"{MARTS_VOLUME}:{probe.marts}:{marts_mode}",
        "--workdir", str(project),
        "--env", "ANFRA_LOG_STDERR=1",
        "--env", "ANFRA_QUERY_CACHE_ENABLED=0",
        "--env", "ANFRA_NODE_ENV_ANFRA_AML_ENGINE=rust",
        "--env", "ANFRA_NODE_ENV_ANFRA_WORKERS=1",
        "--env", "ANFRA_NODE_ENV_TMPDIR=/home/anfra/.anfra",
        "--env", f"PGPASSWORD={probe.password}",
        "--env", f"PROBE_PG_PASSWORD={probe.password}",
        image, "serve", "--no-apps", "--addr", "0.0.0.0:7878",
    )  # fmt: skip
    base_url = f"http://{docker('port', name, '7878/tcp').stdout.split()[0]}"
    wait_for("anfra did not answer core.status", lambda: healthy(base_url))
    return base_url


def lock_check(probe: Probe, container: str) -> Any:
    result = docker(
        "run", "--rm", "--name", label(container, "lock", separator="-"),
        "--network", "none",
        "--pid", f"container:{container}", "--cap-add", "SYS_PTRACE",
        "--volume", f"{MARTS_VOLUME}:{probe.marts}",
        "--volume", f"{HERE / 'lock_check.py'}:/lock_check.py:ro",
        HELPER_IMAGE, "python", "/lock_check.py", str(probe.serve),
    )  # fmt: skip
    return json.loads(result.stdout)


def remove_leftovers() -> None:
    """Removes what a probe in this worktree left, this run's or a broken one's."""
    for kind, names in (
        ("container", (ANFRA, ANFRA_WRITABLE, POSTGRES, STORE)),
        ("volume", (MARTS_VOLUME, CONFIG_VOLUME)),
        ("network", (NAME,)),
    ):
        for name in names:
            if docker(kind, "inspect", name, check=False).returncode == 0:
                # --volumes takes only the anonymous volume postgres' image declares.
                flags = ["--volumes"] if kind == "container" else []
                docker(kind, "rm", "--force", *flags, name)


def until_seen(query: Callable[[], Any], expected: Any, seconds: float = 30) -> Any:
    """Queries until the answer is the one expected: how many queries, how long."""
    started, queries = time.monotonic(), 0
    while True:
        answer, queries = query(), queries + 1
        waited_ms = round((time.monotonic() - started) * 1000)
        if answer == expected or time.monotonic() - started > seconds:
            return {"seen": answer == expected, "queries": queries, "ms": waited_ms}
        time.sleep(0.1)


def time_query(base_url: str, query: str) -> dict[str, Any]:
    def once() -> float:
        started = time.perf_counter()
        value(aql(base_url, query))
        return round((time.perf_counter() - started) * 1000, 1)

    first_query_ms, walls = once(), sorted(once() for _ in range(TIMED_QUERIES))
    p95_ms = walls[-(-95 * TIMED_QUERIES // 100) - 1]  # nearest rank
    p50_ms = round(statistics.median(walls), 1)
    return {"first_query_ms": first_query_ms, "p50_ms": p50_ms, "p95_ms": p95_ms}


def record(
    probe: Probe, base_url: str, op: str, body: dict[str, Any], name: str
) -> tuple[int, Any]:
    """Calls core.<op> and keeps the request and answer in answers/<name>."""
    status, answer = call(base_url, op, body)
    text = json.dumps({"request": body, "status": status, "response": answer})
    path = DECISIONS / "answers" / name
    path.write_text(text.replace(str(probe.workdir), "<tmp>") + "\n")
    return status, answer


def run_probe(probe: Probe, anfra_image: str, postgres_image: str) -> None:
    start_helpers(probe, postgres_image)
    load_raw(probe)
    first_run = write_run(probe, sales_factor=1, copies=1, daily_sales="empty")
    storage_version = write_serve_file(probe, first_run)
    unwritten = view_over_unwritten_parquet(probe)
    switch_current(probe, first_run)
    write_project(probe)

    # First anfra with path alone, on a writable volume, to see how it holds
    # the file; removed before the read-only one starts, as its lock would bar it.
    url = start_anfra(probe, ANFRA_WRITABLE, anfra_image, "rw")
    value(sql(url, COUNT_ORDERS, "serve_default_mode"))
    default_mode = lock_check(probe, ANFRA_WRITABLE)
    docker("rm", "--force", ANFRA_WRITABLE)

    url = start_anfra(probe, ANFRA, anfra_image, "ro")
    started = docker("inspect", "--format", "{{.State.StartedAt}}", ANFRA).stdout
    version = value(sql(url, "select version()"))
    probe.answer(
        "duckdb_version", "select version() through anfra names its DuckDB version",
        str(version).startswith("v"), version=version,
    )  # fmt: skip
    # anfra 0.25.1 opens every DuckDB data source with community extensions
    # off; DuckDB refuses to loosen the setting once the database is open.
    community = value(sql(url, COMMUNITY_SETTING))
    loosen = error_of(sql(url, "set allow_community_extensions = true"))
    probe.answer(
        "community_extensions_off",
        "anfra opens the served file with community extensions off,"
        " and SQL cannot turn them on",
        str(community).lower() == "false" and loosen is not None
        and str(value(sql(url, COMMUNITY_SETTING))).lower() == "false",
        criterion=True, setting=community, set_true=loosen,
    )  # fmt: skip
    extensions = sql(url, LOADED_EXTENSIONS)
    loaded = {row[0]: row[1] for row in extensions[1]["result"]["records"]}
    probe.answer(
        "serving_extensions_built_in",
        "every extension the served views need is linked into anfra's DuckDB",
        all(loaded.get(name) == "STATICALLY_LINKED" for name in SERVING_EXTENSIONS),
        criterion=True, loaded=loaded,
    )  # fmt: skip
    with duckdb.connect(str(probe.build), read_only=True) as con:
        count_raw = "select count(*) from raw_sample_ecommerce.orders"
        built = con.execute(count_raw).fetchone()
    orders = int(value(sql(url, COUNT_ORDERS)))
    probe.answer(
        "opens_views_only_file",
        f"DuckDB {version} opens a views-only file DuckDB {duckdb.__version__} wrote",
        built is not None and orders == built[0], criterion=True,
        storage_version=storage_version, orders_through_anfra=orders,
    )  # fmt: skip
    probe.answer(
        "holds_file_read_write",
        "with path alone, anfra opens serve.duckdb read-write and keeps a write lock",
        any(holder["read_write"] for holder in default_mode["holders"])
        and default_mode["locks"] == ["WRITE"],
        while_held=default_mode,
        on_read_only_mount=error_of(sql(url, "select 1", "serve_default_mode")),
    )  # fmt: skip
    cached = call(
        url,
        "query",
        {
            "dataset": "ecommerce_sales",
            "query": TOTAL_SALES,
            "cache": {"duration": "1h"},
        },
    )
    probe.answer(
        "query_cache_disabled",
        "even an opt-in request cannot cache rows",
        cached[0] == 200
        and cached[1].get("cache", {}).get("warning", {}).get("code")
        == "cache_disabled",
        criterion=True,
        cache=cached[1].get("cache"),
    )
    before_switch = Decimal(value(aql(url, TOTAL_SALES)))
    empty_rows = int(value(sql(url, COUNT_DAILY_SALES)))
    held = lock_check(probe, ANFRA)
    probe.answer(
        "read_only_access_mode",
        "with path?access_mode=read_only it reads a read-only mount, with a read lock",
        # No holder at all is a no: anfra did not keep the file open.
        bool(held["holders"])
        and not any(holder["read_write"] for holder in held["holders"])
        and held["locks"] == ["READ"],
        while_held=held,
    )  # fmt: skip

    measure = os.environ.get("MB_PROBE_NO_MEASUREMENTS") != "1"
    small = time_query(url, MONTHLY_SALES) if measure else {}
    dataset = "ecommerce_sales"
    for op, body in (
        ("status", {}),
        ("validate", {}),
        ("show", {"fqn": dataset}),
        ("query", {"dataset": dataset, "query": MONTHLY_SALES, "page_size": 3}),
        ("lineage", {"targets": [{"parent": dataset, "child": "number_of_orders"}]}),
        ("search", {"query": ["net sales"]}),
    ):  # fmt: skip
        status, answer = record(probe, url, op, body, f"core.{op}.json")
        probe.answer(
            f"core_{op}", f"core.{op} answers", status == 200,
            criterion=op in ("show", "lineage", "search"),
            error=error_of((status, answer)),
        )  # fmt: skip

    switch_current(probe, write_run(probe, 2, copies=1, daily_sales="rows"))
    seen = until_seen(lambda: Decimal(value(aql(url, TOTAL_SALES))), 2 * before_switch)
    daily_rows = int(value(sql(url, COUNT_DAILY_SALES)))
    restarted = docker("inspect", "--format", "{{.State.StartedAt}}", ANFRA).stdout
    probe.answer(
        "sees_switch_without_restart",
        "a query sees a second run's numbers once current points at it, no restart",
        seen["seen"] and seen["queries"] == 1 and restarted == started, criterion=True,
        total_before=str(before_switch), doubled_total=seen,
        started_at=started.strip(), still_started_at=restarted.strip(),
    )  # fmt: skip

    switch_current(probe, write_run(probe, 1, SCALE_ONE_COPIES, daily_sales="missing"))
    copied = until_seen(lambda: int(value(sql(url, COUNT_ORDERS))), 5 * orders)
    probe.answer(
        "view_over_unwritten_parquet",
        "a view over unwritten Parquet can be created, or an empty file stands in",
        bool(unwritten["created"]) or (empty_rows == 0 and daily_rows > 0),
        criterion=True, duckdb_create_view=unwritten, rows_from_empty_file=empty_rows,
        rows_after_switch=daily_rows,
        query_when_file_missing=error_of(sql(url, COUNT_DAILY_SALES)),
    )  # fmt: skip
    scale_one = time_query(url, MONTHLY_SALES) if measure else {}
    if measure:
        probe.answer(
            "monthly_sales_under_500_ms",
            "total net sales by month answers in under 500 ms (p95) at scale 1",
            copied["seen"] and scale_one["p95_ms"] < 500, criterion=True,
            at_scale_0_2=small, at_scale_1=scale_one | {"orders": 5 * orders},
        )  # fmt: skip

    flags = docker(
        "run",
        "--rm",
        "--name",
        label(NAME, "help", separator="-"),
        anfra_image,
        "serve",
        "--help",
    ).stdout.splitlines()
    target = str(probe.config / "data_sources.yml")
    docker("exec", STORE, "mv", target, f"{target}.moved")
    while_moved = error_of(sql(url, "select 1"))
    docker("exec", STORE, "mv", f"{target}.moved", target)
    probe.answer(
        "data_sources_file",
        "anfra reads <cwd>/.anfra/data_sources.yml on every query, through a symlink",
        error_of(sql(url, "select 1")) is None and while_moved is not None,
        serve_flags_naming_it=[f for f in flags if "data_source" in f or "config" in f],
        query_while_file_moved=while_moved,
    )  # fmt: skip

    ready = ("exec", POSTGRES, "pg_isready", "-h", "127.0.0.1")
    wait_for(
        "postgres was not ready", lambda: not docker(*ready, check=False).returncode
    )
    # In this order, so no connection the file's password opened can be reused.
    logins = {
        name: error_of(sql(url, "select 1", f"pg_password_{name}")) or "answered"
        for name in ("from_environment", "reference", "in_file")
    }
    probe.answer(
        "password_from_environment",
        "a postgresql data source with no password takes PGPASSWORD from anfra's env",
        logins["in_file"] == logins["from_environment"] == "answered",
        logins={name: logins[name] for name in ("from_environment", "in_file")},
    )  # fmt: skip
    # From 0.25.0; up to 0.24.0 anfra sent the reference as it is.
    probe.answer(
        "expands_variables",
        "anfra reads ${PROBE_PG_PASSWORD} in the file from its own environment",
        logins["in_file"] == logins["reference"] == "answered",
        login_with_reference=logins["reference"],
    )  # fmt: skip

    # Last, as the repo no longer compiles: one metric without its label, one
    # over a column fct_orders lacks.
    for broken in sorted((HERE / "broken").iterdir()):
        shutil.copy(broken, probe.project / "datasets")
    noticed = until_seen(lambda: call(url, "validate", {})[1]["valid"], False)
    status, answer = record(probe, url, "validate", {}, "core.validate.broken.json")
    probe.answer(
        "validate_broken_repo",
        "core.validate answers a broken repo with its compile errors and reports",
        status == 200 and bool(answer["diagnostics"]) and bool(answer["reports"]),
        noticed_after=noticed,
    )  # fmt: skip


def main() -> int:
    os.environ["RUNTIME__DLTHUB_TELEMETRY"] = "false"
    compose = yaml.safe_load((REPO_ROOT / "stack" / "compose.yml").read_text())
    anfra_image = compose["x-base-images"]["anfra"]
    probe = Probe(
        Path(
            tempfile.mkdtemp(
                prefix="anfra-probe-", dir=REPO_ROOT / ".metrics_book/state"
            )
        ).resolve()
    )
    (DECISIONS / "answers").mkdir(parents=True, exist_ok=True)
    try:
        remove_leftovers()
        run_probe(probe, anfra_image, compose["services"]["postgres"]["image"])
    except ProbeError as error:
        logs = docker("logs", "--tail", "40", ANFRA, check=False)
        print(f"{logs.stdout}{logs.stderr}\n{error}", file=sys.stderr)
        return 1
    finally:
        remove_leftovers()
        shutil.rmtree(probe.workdir)
    text = (
        json.dumps(
            {
                "anfra_image": anfra_image,
                "answers": probe.answers,
                "not_proven": ["monthly_sales_under_500_ms"]
                if os.environ.get("MB_PROBE_NO_MEASUREMENTS") == "1"
                else [],
            }
        )
        + "\n"
    )
    (DECISIONS / "probe.json").write_text(text.replace(str(probe.workdir), "<tmp>"))
    if probe.failed:
        print(
            f"the data path does not stand: {', '.join(probe.failed)}", file=sys.stderr
        )
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
