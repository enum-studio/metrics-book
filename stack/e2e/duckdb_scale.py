"""Measure DuckDB with the sample chain or a multiplied transform tail.

Multiply runs transform, publish, catalog and prune; it excludes load and the
Pages record_orphans and report_previews hooks. Restart timing measures an
existing stack, not complete end-to-end startup. Stop at the first break. If
10 GB breaks, schedule at most two smaller bracket runs; do not raise limits.
"""

import argparse
import inspect
import json
import math
import os
import subprocess
import sys
import tempfile
import time
import uuid
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import duckdb
import httpx
import yaml

sys.path.extend(
    [
        str(Path(__file__).resolve().parents[2]),
        str(Path(__file__).resolve().parents[1] / "testkit/src"),
    ]
)
from e2e_support import (
    CORE_ROOT,
    CommandError,
    E2eStack,
    dev_up,
    docker_endpoint,
    make_project,
    run,
    stack_port,
)

TRANSFORM_TAIL = ("transform", "publish", "catalog", "prune")
INCOMPLETE = ("driver_error", "diagnostics_error", "cleanup_error", "interrupted")


def completed(report: dict[str, Any]) -> bool:
    return report.get("complete") is True and not any(
        key in report for key in ("break", *INCOMPLETE)
    )


def workload(mode: str) -> dict[str, Any]:
    return {
        "mode": mode,
        "candidate": "current chain" if mode == "sample" else "transform tail",
        "candidate_steps": ["chain"] if mode == "sample" else list(TRANSFORM_TAIL),
        "excluded_hooks": []
        if mode == "sample"
        else ["load", "record_orphans", "report_previews"],
        "startup_measurement": "restart existing containers and wait for a query",
        "complete_end_to_end_startup": False,
        "stop_at_first_break": True,
        "maximum_smaller_bracket_runs": 2,
        "bracket_policy_enforcement": "operator-managed; this command runs one size",
    }


class ContainerGenerationError(RuntimeError):
    pass


def failure_summary(error: BaseException) -> dict[str, str | int]:
    """Diagnostics retain categories and measurements, never child output."""
    if isinstance(error, ContainerGenerationError):
        return {"code": "container_generation_changed"}
    if isinstance(error, httpx.HTTPStatusError):
        return {"code": "http_refused", "status": error.response.status_code}
    if isinstance(error, subprocess.TimeoutExpired):
        return {"code": "command_timeout"}
    if isinstance(error, CommandError):
        return {"code": "command_failed"}
    if isinstance(error, OSError):
        return {"code": "filesystem_error"}
    if isinstance(error, httpx.HTTPError):
        return {"code": "http_error"}
    if isinstance(error, (KeyError, TypeError, ValueError)):
        return {"code": "invalid_data"}
    return {"code": "driver_error"}


def same_source(report: dict[str, Any], sha: str, mode: str) -> bool:
    return report.get("source_sha") == sha and report.get("workload") == workload(mode)


def multiply(
    connection: duckdb.DuckDBPyConnection, copies: int, keys: dict[str, Any]
) -> dict[str, Any]:
    from psycopg import sql

    connection.execute("create table if not exists scale_driver (result json)")
    saved = connection.execute("select result from scale_driver").fetchone()
    if saved:
        result: dict[str, Any] = json.loads(saved[0])
        if result["copies"] != copies:
            raise RuntimeError("raw tables already multiplied with another factor")
        return result
    started = time.monotonic()
    tables = connection.execute(
        "select table_name from information_schema.tables "
        "where table_schema = ? and table_type = 'BASE TABLE' order by table_name",
        ["raw_sample_ecommerce"],
    ).fetchall()
    # Entity ids and dlt's row ids move with each copy. Other ids, such as
    # location_id, name a fixed list that dbt tests with accepted_values.
    rewritten = {"_dlt_id", "_dlt_parent_id", "_dlt_root_id"} | {
        key for key in keys.values() if isinstance(key, str) and key.endswith("_id")
    }
    copied, unchanged, offset = {}, [], 1
    for (table,) in tables:
        key = keys.get(table.split("__")[0], ())
        key = (key,) if isinstance(key, str) else key
        if not rewritten & set(key):
            unchanged.append(table)
            continue
        columns = connection.execute(
            "select column_name, data_type from information_schema.columns "
            "where table_schema = ? and table_name = ? order by ordinal_position",
            ["raw_sample_ecommerce", table],
        ).fetchall()
        copied[table] = columns
        for column, kind in columns:
            if column in rewritten and "INT" in kind:
                maximum = connection.execute(
                    sql.SQL("select coalesce(max(abs({}::hugeint)), 0) from {}")
                    .format(
                        sql.Identifier(column),
                        sql.Identifier("raw_sample_ecommerce", table),
                    )
                    .as_string()
                ).fetchone()
                assert maximum is not None
                offset = max(offset, 2 * int(maximum[0]) + 1)
    result = dict(
        copies=copies,
        integer_offset=offset,
        rewritten=sorted(rewritten),
        copied=list(copied),
        unchanged=unchanged,
    )
    connection.execute("begin transaction")
    try:
        for table, columns in copied.items():
            expressions = []
            for column, kind in columns:
                identifier = sql.Identifier(column)
                expression = "{}"
                if column in rewritten:
                    expression = (
                        "{} + copy_number * $offset"
                        if "INT" in kind
                        else "{} || '~' || copy_number"
                    )
                elif kind == "JSON":
                    # A list loaded as JSON holds text ids too, such as a refund
                    # line's order_line_id: each moves with its copy as above.
                    expression = (
                        "cast(regexp_replace(cast({} as varchar), "
                        f"""'"({"|".join(sorted(rewritten))})":"([^"]*)"', """
                        """'"\\1":"\\2~' || copy_number || '"', 'g') as json)"""
                    )
                expressions.append(sql.SQL(expression).format(identifier))
            statement = sql.SQL(
                "insert into {} select {} from {}, "
                "range(1, $copies) copies(copy_number)"
            ).format(
                sql.Identifier("raw_sample_ecommerce", table),
                sql.SQL(", ").join(expressions),
                sql.Identifier("raw_sample_ecommerce", table),
            )
            connection.execute(
                statement.as_string(),
                {"copies": copies, "offset": offset}
                if any(c in rewritten and "INT" in t for c, t in columns)
                else {"copies": copies},
            )
        result["wall_ms"] = (time.monotonic() - started) * 1000
        connection.execute("insert into scale_driver values (?)", [json.dumps(result)])
        connection.execute("commit")
    except BaseException:
        connection.execute("rollback")
        raise
    connection.execute("checkpoint")
    return result


def first_break(
    steps: list[dict[str, Any]], limit: int, run_passed: bool = False
) -> dict[str, Any]:
    for step in steps:
        peak = step.get("peak_rss_bytes") or 0
        code = step.get("exit_code")
        kind, cap, value = "", None, None
        if code in (-9, 137) and peak >= limit * 0.9:
            kind, cap, value = "memory_kill", limit, peak
        elif (step.get("wall_ms") or 0) > 86_400_000:
            kind, cap, value = "step_deadline", 86_400_000, step["wall_ms"]
        elif step.get("disk_full"):
            kind, cap, value = "disk_full", 0, 0
        elif step["status"] == "failed" and not run_passed:
            # A passing run may hold a failed optional step, such as a preview.
            kind = "refusal" if step.get("code") else "failed_chain"
            cap, value = 0, code
        if kind:
            return dict(
                kind=kind, step=step["name"], cap=cap, value=value, exit_code=code
            )
    return {}


def percentile(values: list[float], fraction: float) -> float:
    return sorted(values)[math.ceil(len(values) * fraction) - 1]


def save(output: Path, report: dict[str, Any]) -> None:
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=output.parent, delete=False
    ) as stream:
        temporary = Path(stream.name)
        try:
            json.dump(report, stream, indent=2, allow_nan=False)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        except BaseException:
            temporary.unlink()
            raise
    try:
        temporary.replace(output)
    except BaseException:
        temporary.unlink(missing_ok=True)
        raise


def checkpoint(
    output: Path, report: dict[str, Any], name: str, action: Callable[[], Any]
) -> Any:
    if name not in report:
        report["active_phase"] = name
        save(output, report)
        started = time.monotonic()
        try:
            report[name] = action()
        finally:
            report.setdefault("phase_wall_ms", {})[name] = (
                time.monotonic() - started
            ) * 1000
            save(output, report)
    return report[name]


CGROUP = """
import json
from pathlib import Path
root = Path('/sys/fs/cgroup')
result = {name: (root/name).read_text() if (root/name).exists() else None
          for name in ('memory.peak', 'io.stat', 'memory.events')}
result['peak_bytes'] = int(result['memory.peak']) if result['memory.peak'] else None
result['oom_kills'] = sum(int(line.split()[1])
    for line in (result['memory.events'] or '').splitlines()
    if line.startswith('oom_kill '))
result['io_write_bytes'] = sum(int(field.split('=')[1])
    for line in (result['io.stat'] or '').splitlines()
    for field in line.split() if field.startswith('wbytes='))
print(json.dumps(result))
"""
SCALE_REQUEST = """
import json, os, sys
import psycopg
from metrics_book.project import load_project
from metrics_book_runner import records
from metrics_book_runner.jobs import locate_job

job, correlation, expected = sys.argv[1:]
locate_job(job, load_project().root)
with psycopg.connect(os.environ["DATABASE_URL"]) as connection:
    # A retry can overlap a command whose client disappeared during commit.
    # Read after acquiring the lock so the retry sees the first insert.
    connection.execute("select pg_advisory_xact_lock(hashtext(%s))", (correlation,))
    rows = connection.execute(
        "select id from job_request where requested_by=%s and job=%s",
        (correlation, job),
    ).fetchall()
    if len(rows) > 1:
        raise RuntimeError("scale request correlation is ambiguous")
    request_id = str(rows[0][0]) if rows else records.request_job(
        connection, job, {"expected_run_id": expected} if expected else {},
        by=correlation, trigger="manual",
    )
print(json.dumps(request_id))
"""
STORAGE = """
import json, shutil, duckdb
from pathlib import Path
from metrics_book.project import load_project
from metrics_book_runner.warehouses import load_warehouse
warehouse = load_warehouse(load_project().stack.warehouse)
parts = warehouse.storage().parts
current = warehouse.current_run()
result = {'build_bytes': warehouse.benchmark_size_bytes(), 'raw_bytes': 0,
    'published_run': current,
    'marts_bytes': sum(p.bytes for p in parts
                       if p.kind == 'run' and p.name == current),
    'serving_bytes': sum(p.bytes for p in parts if p.kind == 'serve'
                         and Path(p.name).stem == 'serve-' + str(current)),
    'all_marts_bytes': sum(p.bytes for p in parts if p.kind == 'run'),
    'lake_bytes': sum(p.bytes for p in parts if p.kind == 'lake'),
    'all_serving_bytes': sum(p.bytes for p in parts if p.kind == 'serve'),
    'disk_free_bytes': shutil.disk_usage(warehouse.build_path.parent).free}
blocks = set()
if warehouse.build_path.exists():
    with duckdb.connect(str(warehouse.build_path), read_only=True) as connection:
        (block_size,) = connection.execute(
            'select block_size from pragma_database_size()').fetchone()
        tables = connection.execute(
            'select table_name from information_schema.tables '
            'where table_schema = ?', ['raw_sample_ecommerce']).fetchall()
        for (table,) in tables:
            rows = connection.execute(
                'select block_id, additional_block_ids from pragma_storage_info(?)',
                ['raw_sample_ecommerce.' + table]).fetchall()
            for block, additional in rows:
                blocks.update(b for b in [block, *(additional or [])]
                              if b is not None and b >= 0)
        result['raw_bytes'] = len(blocks) * block_size
print(json.dumps(result))
"""
MULTIPLY = """
import json, sys, time, duckdb
from metrics_book.project import load_project
from metrics_book_runner.warehouses import load_warehouse
sys.path.insert(0, str(load_project().root / "pipelines"))
from sample_ecommerce import PRIMARY_KEYS
warehouse = load_warehouse(load_project().stack.warehouse)
warehouse.refuse_unsafe_build_file()
limits = {'memory_limit': warehouse.dbt_memory_limit()}
with duckdb.connect(str(warehouse.build_path), config=limits) as connection:
    result = multiply(connection, int(sys.argv[1]), PRIMARY_KEYS)
print(json.dumps(result))
"""
NORMAL = "explore { measures { total_net_sales_excl_vat } }"
MONTH = "dim_ecommerce_high_level__dates.calendar_date | month()"
QUERY_TIMEOUT_SECONDS = 30


def query(stack: E2eStack, dataset: str = "ecommerce_sales", aql: str = NORMAL) -> Any:
    response = stack.signed_in_client("dev@metrics-book.test").post(
        "/api/v1/query",
        json={"dataset": dataset, "aql": aql},
        timeout=QUERY_TIMEOUT_SECONDS,
    )
    response.raise_for_status()
    return response.json()["result"]["records"]


def chain(
    stack: E2eStack, output: Path, report: dict[str, Any], phase: str, job: str
) -> dict[str, Any]:
    generation = report["jobs_generation"]
    require_generation(stack, generation)
    held: dict[str, Any] = report.setdefault(phase + "_progress", {})
    held["memory_limit_bytes"] = report["memory_limit_bytes"]
    if "request_correlation" not in held and "request_id" not in held:
        before = stack.jobs_python(CGROUP, worker=True)
        validate_counters(before, ("oom_kills", "io_write_bytes"))
        held.update(
            request_correlation=f"e2e-scale:{uuid.uuid4().hex}",
            expected_run=stack.served_run() if job == "rollback" else "",
            container_before=before,
            jobs_generation=generation,
        )
        save(output, report)
    if held.get("jobs_generation") != generation:
        raise ContainerGenerationError
    if "container_before" not in held:
        raise RuntimeError("scale request has no recorded container baseline")
    if "request_id" not in held:
        request_id = stack.jobs_python(
            SCALE_REQUEST,
            job,
            held["request_correlation"],
            held["expected_run"],
            worker=True,
        )
        if not isinstance(request_id, str) or not request_id:
            raise ValueError("invalid scale request ID")
        held["request_id"] = request_id
        save(output, report)
    while True:
        (row,) = stack.sql(
            "jobs_rw",
            "metrics_book",
            "select r.id, r.status, "
            "extract(epoch from coalesce(r.finished_at, now())-"
            "coalesce(r.started_at, q.requested_at))*1000 "
            "as wall_ms, coalesce(r.error like '%%No space left%%', false) "
            "as disk_full from job_request q left join run r on r.id=q.run_id "
            "where q.id=%s",
            (held["request_id"],),
        )
        steps = (
            stack.sql(
                "jobs_rw",
                "metrics_book",
                "select name, kind, status, wall_ms, cpu_ms, peak_rss_bytes, "
                "detail->>'exit_code' as exit_code, "
                "case when detail ? 'code' then 'refused' end as code, "
                "coalesce(status='failed' and log_tail like "
                "'%%Out of Memory Error:%%', false) as memory_refused "
                "from run_step where run_id=%s order by id",
                (row["id"],),
            )
            if row["id"]
            else []
        )
        for step in steps:
            step["exit_code"] = (
                int(step["exit_code"]) if step["exit_code"] is not None else None
            )
        row["wall_ms"] = float(row["wall_ms"]) if row["wall_ms"] else None
        held.update(row, steps=steps)
        broken = first_break(
            steps, report["memory_limit_bytes"], row["status"] != "failed"
        )
        if row["disk_full"]:
            broken = dict(kind="disk_full", step=job, cap=0, value=0)
        if (
            row["wall_ms"]
            and float(row["wall_ms"])
            - sum(
                step["wall_ms"]
                for step in steps
                if step["kind"]
                in ("dlt_pipeline", "dbt_build", "publish", "catalog", "prune")
            )
            > 86_400_000
        ):
            broken = dict(
                kind="step_deadline",
                step=job,
                cap=86_400_000,
                value=float(row["wall_ms"]),
            )
        if row["status"] in ("failed", "skipped") and not broken:
            broken = dict(kind="failed_chain", step=job, cap=None, value=row["status"])
        if broken:
            report["break"] = broken
        save(output, report)
        if row["status"] in ("passed", "failed", "skipped") or (
            broken.get("kind") == "step_deadline"
        ):
            after = stack.jobs_python(CGROUP, worker=True)
            validate_counters(after, ("oom_kills", "io_write_bytes"))
            require_generation(stack, generation)
            held["container_after"] = after
            held["io_write_bytes"] = (
                held["container_after"]["io_write_bytes"]
                - held["container_before"]["io_write_bytes"]
            )
            return held
        time.sleep(2)


def latencies(
    stack: E2eStack, output: Path, report: dict[str, Any]
) -> list[dict[str, Any]]:
    goldens = (
        CORE_ROOT / "templates/ecommerce/semantic/golden_queries/ecommerce_sales.yml"
    )
    shapes = [
        dict(
            question="net sales by month",
            dataset="ecommerce_sales",
            aql="explore { measures { total_net_sales_excl_vat } dimensions { "
            + MONTH
            + " } }",
        ),
        dict(
            question="net sales filtered with two breakdowns",
            dataset="ecommerce_sales",
            aql="explore { measures { total_net_sales_excl_vat } dimensions { "
            + MONTH
            + ", fct_orders_base__orders.sales_channel } filters { "
            "fct_orders_base__orders.sales_channel == 'web' } }",
        ),
        *yaml.safe_load(goldens.read_text())[:5],
    ]
    report["query_interval_seconds"] = 1.1
    results: list[dict[str, Any]] = report.setdefault("query_progress", [])
    for shape in shapes[len(results) :]:
        report["active_phase"] = shape["question"]
        timings = []
        for _ in range(20):
            started = time.monotonic()
            try:
                query(stack, shape["dataset"], shape["aql"])
            except httpx.TimeoutException:
                report["break"] = dict(
                    kind="query_budget",
                    step=shape["question"],
                    cap=800,
                    value=QUERY_TIMEOUT_SECONDS * 1000,
                )
                save(output, report)
                return results
            timings.append((time.monotonic() - started) * 1000)
            # Keep below the API's 60 requests per minute without timing idle time.
            time.sleep(1.1)
        result = dict(
            name=shape["question"],
            aql=shape["aql"],
            milliseconds=timings,
            p50_ms=percentile(timings, 0.5),
            p95_ms=percentile(timings, 0.95),
        )
        result["passed"] = result["p95_ms"] <= 800
        results.append(result)
        if not result["passed"]:
            report["break"] = dict(
                kind="query_budget",
                step=shape["question"],
                cap=800,
                value=result["p95_ms"],
            )
        save(output, report)
        if "break" in report:
            break
    return results


def prepare(root: Path) -> None:
    (root / "jobs/scale_transform.py").write_text(
        "from metrics_book_runner.jobs import find_job\n"
        f"JOBS = {TRANSFORM_TAIL!r}\n"
        "def run(context):\n    for name in JOBS:\n"
        "        find_job(name, context.project.root)(context)\n"
    )


def validate_counters(values: Any, names: tuple[str, ...]) -> None:
    if not isinstance(values, dict) or any(
        type(values.get(name)) is not int or values[name] < 0 for name in names
    ):
        raise ValueError("invalid diagnostic counter")


def jobs_generation(stack: E2eStack, *, allow_stopped: bool = False) -> str:
    service = stack.services().get("jobs")
    if service is None:
        raise ContainerGenerationError
    jobs = service["ID"]
    running, started = run(
        [
            "docker",
            "inspect",
            "--format",
            "{{.State.Running}} {{.State.StartedAt}}",
            jobs,
        ],
        timeout=30,
    ).split()
    if running != "true" and not (allow_stopped and running == "false"):
        raise ContainerGenerationError
    return f"{jobs} {started}"


def require_generation(
    stack: E2eStack, generation: str, *, allow_stopped: bool = False
) -> None:
    if jobs_generation(stack, allow_stopped=allow_stopped) != generation:
        raise ContainerGenerationError


def final_diagnostics(stack: E2eStack, report: dict[str, Any]) -> dict[str, Any]:
    generation = report["jobs_generation"]
    require_generation(stack, generation)
    transport = httpx.HTTPTransport(uds=docker_endpoint().removeprefix("unix://"))
    with httpx.Client(
        transport=transport, base_url="http://docker", timeout=60
    ) as client:
        response = client.get("/system/df")
        response.raise_for_status()
        volumes = response.json()["Volumes"]
    if not isinstance(volumes, list):
        raise ValueError("invalid volume inventory")
    owned = []
    for volume in volumes:
        if not isinstance(volume, dict):
            raise ValueError("invalid volume record")
        labels = volume["Labels"]
        if labels is not None and not isinstance(labels, dict):
            raise ValueError("invalid volume labels")
        if labels and labels.get("com.docker.compose.project") == stack.project_name:
            validate_counters(volume["UsageData"], ("Size",))
            if not isinstance(volume["Name"], str) or not volume["Name"]:
                raise ValueError("invalid volume name")
            owned.append({"name": volume["Name"], "bytes": volume["UsageData"]["Size"]})
    if not owned:
        raise ValueError("no volumes found for the measured stack")
    evidence: dict[str, Any] = {"volumes": owned}
    final_cgroup = stack.jobs_python(CGROUP, worker=True)
    validate_counters(final_cgroup, ("oom_kills", "peak_bytes", "io_write_bytes"))
    evidence["final_cgroup"] = final_cgroup
    active = report.get("active_phase", "setup")
    before = (
        report.get("multiply_before")
        if active == "multiply"
        else report.get(active + "_progress", {}).get("container_before")
    )
    if before and final_cgroup["oom_kills"] > before["oom_kills"]:
        broken = evidence["break"] = dict(report.get("break", {}))
        broken.update(
            kind="memory_kill",
            step=broken.get("step", active),
            cap=report["memory_limit_bytes"],
            value=final_cgroup["peak_bytes"],
        )
    storage = stack.jobs_python(STORAGE, worker=True)
    validate_counters(
        storage,
        (
            "build_bytes",
            "raw_bytes",
            "marts_bytes",
            "serving_bytes",
            "all_marts_bytes",
            "lake_bytes",
            "all_serving_bytes",
            "disk_free_bytes",
        ),
    )
    if storage["published_run"] is not None and not isinstance(
        storage["published_run"], str
    ):
        raise ValueError("invalid published run")
    evidence["final_storage"] = storage

    require_generation(stack, generation)
    evidence["final_diagnostics_generation"] = generation
    return evidence


def measure_phases(
    stack: E2eStack,
    root: Path,
    output: Path,
    report: dict[str, Any],
    mode: str,
    target_gb: float | None,
) -> None:
    if "jobs_generation" not in report:
        dev_up(root)
        generation = jobs_generation(stack)
        jobs = generation.split()[0]
        limit = int(
            run(
                ["docker", "inspect", "--format", "{{.HostConfig.Memory}}", jobs],
                timeout=30,
            )
        )
        require_generation(stack, generation)
        report.update(jobs_generation=generation, memory_limit_bytes=limit)
        save(output, report)
    else:
        generation = report["jobs_generation"]
        require_generation(stack, generation)
        jobs = generation.split()[0]

    def phase(name: str, action: Callable[[], Any]) -> Any:
        if "break" in report:
            return None
        return checkpoint(output, report, name, action)

    phase("base", lambda: chain(stack, output, report, "base", "chain"))
    phase("base_storage", lambda: stack.jobs_python(STORAGE, worker=True))
    phase("previous_number", lambda: query(stack))
    phase("previous_run", stack.served_run)
    if mode == "multiply" and "break" not in report:
        # A resume finds its own candidate run in the lane.
        if "multiply" not in report and stack.sql(
            "jobs_rw", "metrics_book", "select id from run where status='running'"
        ):
            raise RuntimeError("multiplication requires an idle jobs lane")
        assert target_gb is not None
        target = math.ceil(target_gb * 1_000_000_000)
        storage = phase(
            "pre_multiply_storage",
            lambda: stack.jobs_python(STORAGE, worker=True),
        )
        if storage["disk_free_bytes"] < 3 * target:
            report["break"] = dict(
                kind="disk_room",
                step="multiply",
                cap=3 * target,
                value=storage["disk_free_bytes"],
            )
        copies = max(1, math.ceil(target / report["base_storage"]["build_bytes"]))
        phase("multiply_before", lambda: stack.jobs_python(CGROUP, worker=True))
        phase(
            "multiply",
            lambda: json.loads(
                run(
                    [
                        "docker",
                        "exec",
                        "-i",
                        jobs,
                        "python",
                        "-m",
                        "metrics_book_runner.identity",
                        "python",
                        "-",
                        str(copies),
                    ],
                    stdin="from __future__ import annotations\nimport json, time\n"
                    + inspect.getsource(multiply)
                    + MULTIPLY,
                    timeout=86_400,
                )
            ),
        )
    job = "scale_transform" if mode == "multiply" else "chain"
    phase("candidate", lambda: chain(stack, output, report, "candidate", job))
    phase("candidate_storage", lambda: stack.jobs_python(STORAGE, worker=True))
    phase("queries", lambda: latencies(stack, output, report))

    def restart() -> float:
        previous = report["jobs_generation"]
        require_generation(stack, previous)
        started = time.monotonic()
        stack.compose("restart")
        generation = jobs_generation(stack)
        if generation == previous or generation.split()[0] != jobs:
            raise ContainerGenerationError
        while time.monotonic() - started < 300:
            try:
                query(stack)
                require_generation(stack, generation)
                report["jobs_generation"] = generation
                return (time.monotonic() - started) * 1000
            except (httpx.TransportError, httpx.HTTPStatusError):
                time.sleep(0.5)
        raise TimeoutError("first_start")

    phase("first_start_ms", restart)
    phase("rollback", lambda: chain(stack, output, report, "rollback", "rollback"))
    phase("rollback_number", lambda: query(stack))
    phase("rollback_run", stack.served_run)
    if "rollback_number" in report and (
        report["rollback_number"] != report["previous_number"]
        or report["rollback_run"] != report["previous_run"]
    ):
        report["break"] = dict(
            kind="rollback_number",
            step="rollback",
            cap=report["previous_number"],
            value=report["rollback_number"],
        )
    report["work_complete"] = True


def measure() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=("sample", "multiply"), required=True)
    parser.add_argument("--scale", type=float, default=1)
    parser.add_argument("--target-gb", type=float)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument(
        "--stack-from", type=Path, help="Reuse the stack recorded by a sample run"
    )
    args = parser.parse_args()
    output = args.output.resolve()
    state = CORE_ROOT / ".metrics_book/state"
    if any(
        not path.resolve().is_relative_to(state)
        for path in (output, args.stack_from)
        if path is not None
    ):
        parser.error("report paths must be inside this worktree's .metrics_book/state")
    if (
        not math.isfinite(args.scale)
        or args.scale <= 0
        or (args.mode == "multiply") != (args.target_gb is not None)
        or (
            args.target_gb is not None
            and (not math.isfinite(args.target_gb) or args.target_gb <= 0)
        )
    ):
        parser.error("use a positive scale and --target-gb only with multiply")
    settings = dict(mode=args.mode, scale=args.scale, target_gb=args.target_gb)
    report: dict[str, Any] = (
        json.loads(output.read_text()) if output.exists() else dict(settings=settings)
    )
    if report["settings"] != settings:
        parser.error("resume requires the same mode, scale and target")
    source_sha = run(["git", "rev-parse", "HEAD"], cwd=CORE_ROOT).strip()
    if run(
        ["git", "status", "--porcelain", "--untracked-files=normal"], cwd=CORE_ROOT
    ).strip():
        parser.error("measurements require a clean checkout without untracked source")
    if output.exists() and not same_source(report, source_sha, args.mode):
        parser.error("resume requires the same source SHA and recorded workload")
    if completed(report) or ("break" in report and report.get("cleanup_complete")):
        print(json.dumps({"output": str(output), "break": report.get("break")}))
        raise SystemExit(1 if "break" in report else 0)
    report["workload"] = workload(args.mode)
    for key in INCOMPLETE:
        report.pop(key, None)
    report["complete"] = False
    if "root" not in report:
        report.update(
            when=datetime.now(UTC).isoformat(),
            machine=os.uname().nodename,
            platform=sys.platform,
            source_sha=source_sha,
            caveat="A Mac under Docker is not the server. "
            "Memory caps carry over; disk and CPU do not.",
            run_id=uuid.uuid4().hex,
            port=stack_port(),
        )
        os.environ["MB_TEST_DOCKER_RUN_ID"] = report["run_id"]
        os.environ["MB_E2E_RUN_ID"] = report["run_id"]
        if args.stack_from:
            previous = json.loads(args.stack_from.read_text())
            if (
                not same_source(previous, source_sha, "sample")
                or previous["settings"]["mode"] != "sample"
                or previous["settings"]["scale"] != args.scale
                or not completed(previous)
                or previous.get("base", {}).get("status") != "passed"
            ):
                parser.error(
                    "--stack-from needs a complete sample run at the same scale, "
                    "source SHA and workload"
                )
            shared = ("root", "port", "run_id", "base", "base_storage")
            report.update({name: previous[name] for name in shared})
        else:
            output.parent.mkdir(parents=True, exist_ok=True)
            parent = Path(tempfile.mkdtemp(prefix="stack_", dir=output.parent))
            report["root"] = str(make_project(parent, "duckdb", prepare=prepare))
        save(output, report)
    os.environ.update(
        MB_TEST_DOCKER_RUN_ID=report["run_id"],
        MB_E2E_RUN_ID=report["run_id"],
        MB_DEV_PORT=str(report["port"]),
        SOURCES__SAMPLE_ECOMMERCE__SCALE=str(args.scale),
    )
    root = Path(report["root"]).resolve()
    if not root.is_relative_to(state):
        parser.error("the recorded stack root must be inside this worktree's state")
    stack = None
    try:
        if report.get("cleanup_complete") is not True:
            stack = E2eStack(root, "duckdb", output.parent)
            report["compose_project"] = stack.project_name
            if "break" not in report and report.get("work_complete") is not True:
                measure_phases(stack, root, output, report, args.mode, args.target_gb)

    except KeyboardInterrupt:
        report["interrupted"] = report.get("active_phase", "setup")
        raise
    except httpx.HTTPStatusError as error:
        report["break"] = dict(
            kind="refusal",
            step=report.get("active_phase", "setup"),
            cap=200,
            value=error.response.status_code,
            diagnostic=failure_summary(error),
        )
    except Exception as error:
        active = report.get("active_phase", "setup")
        if isinstance(error, subprocess.TimeoutExpired) and error.timeout == 86_400:
            report["break"] = dict(
                kind="step_deadline", step="multiply", cap=86_400_000, value=86_400_000
            )
        else:
            report["driver_error"] = dict(
                phase=active, diagnostic=failure_summary(error)
            )
    finally:
        try:
            if stack is not None:
                stack.close_clients()
        except Exception as error:
            report["cleanup_error"] = failure_summary(error)
        except KeyboardInterrupt:
            report["interrupted"] = "cleanup"
            raise
        finally:
            save(output, report)

    if stack is not None and not any(key in report for key in INCOMPLETE):
        if "final_diagnostics_generation" not in report:
            try:
                evidence = final_diagnostics(stack, report)
                # Stopping the container ends access to its cgroup counters.
                save(output, {**report, **evidence})
                report.update(evidence)
            except Exception as error:
                report["diagnostics_error"] = failure_summary(error)
            except KeyboardInterrupt:
                report["interrupted"] = "final_diagnostics"
                save(output, report)
                raise

        if "diagnostics_error" not in report:
            try:
                require_generation(
                    stack, report["final_diagnostics_generation"], allow_stopped=True
                )
                stack.compose("stop")
                report["cleanup_complete"] = True
            except Exception as error:
                report["cleanup_error"] = failure_summary(error)
            except KeyboardInterrupt:
                report["interrupted"] = "cleanup"
                save(output, report)
                raise
        save(output, report)

    if report.get("cleanup_complete") is True and not any(
        key in report for key in ("break", *INCOMPLETE)
    ):
        report = {**report, "complete": True}
        save(output, report)
    print(
        json.dumps(
            {
                "output": str(output),
                "break": report.get("break"),
                "driver_error": report.get("driver_error"),
                "diagnostics_error": report.get("diagnostics_error"),
                "cleanup_error": report.get("cleanup_error"),
            }
        )
    )
    if not completed(report):
        raise SystemExit(1)


def main() -> None:
    try:
        measure()
    except Exception as error:
        # Setup precedes the per-run checkpoint. Neither its child output nor
        # malformed historical evidence may escape through a traceback.
        print(json.dumps({"driver_error": failure_summary(error)}))
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
