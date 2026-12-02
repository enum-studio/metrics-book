"""Martin's paid, disposable-account run. Collect this module only in core QA."""

import json
import os
import sys
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from decimal import Decimal
from typing import Any

import httpx
import yaml
from e2e_support import CORE_ROOT, E2eStack, run
from preflight import guarded_script, refuse_total_billed
from testkit.names import checkout_id, label

from metrics_book.semantic_rules.golden import read_golden
from metrics_book.template_semantics.check import close

WAREHOUSE = """
import json, os, sys, tempfile, time
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urlsplit
from metrics_book.project import load_project
from metrics_book_runner.warehouses import (
    load_warehouse,
    warehouse_module,
    SERVED_SCHEMA,
)
from metrics_book_runner.warehouses.run_schemas import run_schema
config = load_project().stack.warehouse
warehouse = load_warehouse(config)
module = warehouse_module(config)
action = sys.argv[1]
since = datetime.fromtimestamp(float(sys.argv[2]), UTC)
if config.type == "bigquery":
    from google.api_core.exceptions import Forbidden, BadRequest
    owner = warehouse._driver(module.OWNER_VARIABLE)
    reader = warehouse._driver(module.READER_VARIABLE)
    reader.client.default_query_job_config = module.bigquery.QueryJobConfig(
        use_query_cache=False
    )
    def schemas():
        return sorted(owner.list_datasets(include_all=True))
    def execute(statement):
        refuse_total_billed(spend())
        return owner.query(statement)
    def spend():
        jobs = list(owner.client.list_jobs(
            all_users=True, min_creation_time=since, retry=None, timeout=5))
        completed = [job for job in jobs if job.state == 'DONE']
        for job in jobs:
            if getattr(job, 'statement_type', None) == 'SCRIPT' and job.state != 'DONE':
                completed.extend(owner.client.list_jobs(
                    parent_job=job.job_id, state_filter='done', retry=None, timeout=5))
        return billed_bytes([{
            'job_id': job.job_id, 'parent_job_id': job.parent_job_id,
            'total_bytes_billed': getattr(job, 'total_bytes_billed', 0) or 0,
        } for job in completed])
else:
    from snowflake.connector.errors import ProgrammingError
    owner = warehouse.driver_for(
        warehouse.owner_user, warehouse.owner_role, module.OWNER_VARIABLE
    )
    if action != 'cleanup':
        rows = owner.show('SHOW WAREHOUSES LIKE %s', (warehouse.warehouse,))
        measured = next((row for row in rows
                         if row['name'].upper() == warehouse.warehouse.upper()), {})
        name = measured.get('resource_monitor')
        monitors = owner.show('SHOW RESOURCE MONITORS LIKE %s', (name,)) if name else []
        monitor = next((row for row in monitors
                        if row['name'].upper() == str(name).upper()), {})
        refuse_snowflake_spend(measured, monitor)
    reader = warehouse.driver_for(
        warehouse.reader_user, warehouse.reader_role, module.READER_VARIABLE
    )
    def schemas():
        return sorted(
            row["name"].lower()
            for row in owner.show("SHOW SCHEMAS")
            if row["name"] not in ("PUBLIC", "INFORMATION_SCHEMA")
        )
    def execute(statement):
        return owner.execute(statement)
if (config.type == 'bigquery'
    and action not in ('guard', 'cleanup', 'budget', 'stop', 'ready')):
    refuse_total_billed(spend())
if action == "guard":
    refuse_namespace(schemas())
    answer = []
elif action == 'budget':
    answer = spend()
elif action == "cleanup":
    if config.type == 'bigquery':
        reader_email = warehouse._login(module.READER_VARIABLE)['client_email']
        for state in ('pending', 'running'):
            for job in owner.client.list_jobs(
                all_users=True, min_creation_time=since, state_filter=state):
                client = (reader.client if job.user_email == reader_email
                          else owner.client)
                client.cancel_job(job.job_id, location=job.location)
    answer = schemas()
    for schema in (() if sys.argv[3] == "keep" else answer):
        if config.type == "bigquery":
            owner.delete_dataset(schema)
        else:
            owner.execute("DROP SCHEMA IDENTIFIER(%s) CASCADE", (schema,))
elif action == "current":
    answer = warehouse.current_run()
elif action == "reader":
    served = warehouse.served_marts()
    assert served and served.marts
    answer = {}
    for schema in (
        SERVED_SCHEMA,
        "raw_sample_ecommerce",
        "staging",
        "intermediate",
        run_schema(sys.argv[3]),
    ):
        if config.type == "bigquery":
            tables = owner.list_tables(schema)
            assert tables, schema
            names = served.marts if schema == SERVED_SCHEMA else (tables[0].name,)
            def read(name):
                refuse_total_billed(spend())
                return reader.query(module.cloud_sql.bigquery_read(schema, name))
            denied = (Forbidden,)
        else:
            tables = owner.show(
                "SHOW TABLES IN SCHEMA IDENTIFIER(%s)", (schema.upper(),)
            )
            tables += owner.show(
                "SHOW VIEWS IN SCHEMA IDENTIFIER(%s)", (schema.upper(),)
            )
            assert tables, schema
            names = served.marts if schema == SERVED_SCHEMA else (tables[0]["name"],)
            def read(name):
                return reader.execute(
                    "SELECT * FROM IDENTIFIER(%s) LIMIT 1",
                    (schema.upper() + "." + name.upper(),),
                )
            denied = (ProgrammingError,)
        outcomes = []
        for name in names:
            try:
                read(name)
            except denied as error:
                if config.type != "bigquery":
                    assert error.sqlstate == "42501" or error.errno == 2003
                outcomes.append("denied")
            else:
                outcomes.append("read")
        answer[schema] = outcomes
elif action in ("scratch", "dependency", "remove_dependency"):
    if action == "scratch":
        import dlt
        with tempfile.TemporaryDirectory() as directory:
            pipeline = dlt.pipeline(
                pipeline_name="e2e_probe",
                pipelines_dir=directory,
                destination=warehouse.dlt_destination(),
                dataset_name="raw_e2e_probe",
            )
            pipeline.run([{"id": 1}], table_name="unused", write_disposition="replace")
    elif action == "dependency":
        execute(
            "CREATE VIEW staging.e2e_dependency AS SELECT * FROM raw_e2e_probe.unused"
        )
    else:
        execute("DROP VIEW staging.e2e_dependency")
    answer = True
elif action == "cap":
    statement = (
        "SELECT SUM(LENGTH(content)) FROM `bigquery-public-data.github_repos.contents`"
    )
    dry = reader.client.query(
        statement,
        job_config=module.bigquery.QueryJobConfig(dry_run=True, use_query_cache=False),
        timeout=reader.job_timeout_seconds,
        retry=reader.retry,
        job_retry=None,
    )
    estimated = dry.total_bytes_processed
    assert estimated > warehouse.maximum_bytes_billed
    try:
        reader.query(statement)
    except BadRequest as error:
        assert "bytes billed" in error.message.lower()
        answer = {"refused": True, "estimated_bytes": estimated}
    else:
        raise AssertionError("Query above the byte cap was accepted")
elif action == "narrow":
    from metrics_book_runner.warehouses import replace_file
    path = (
        Path(urlsplit(os.environ["ANFRA_CONFIG_URI"]).path)
        / "gateway/outbound_hosts.json"
    )
    hosts = json.loads(path.read_text())
    replace_file(
        path, json.dumps([host for host in hosts if host != "www.googleapis.com"])
    )
    answer = {"removed": "www.googleapis.com", "hosts": json.loads(path.read_text())}
elif action == "billed":
    from metrics_book_runner.warehouses import refuse_unless_run_id
    refuse_unless_run_id(sys.argv[3])
    path = Path(urlsplit(os.environ["BUILD_ARTIFACTS_URI"]).path) / (
        sys.argv[3] + ".json"
    )
    results = json.loads(path.read_text())["run_results"]["results"]
    answer = [
        {
            "model": row["unique_id"],
            "adapter_response": {
                key: value
                for key, value in row["adapter_response"].items()
                if key in ("bytes_billed", "bytes_processed", "query_id", "job_id")
            },
        }
        for row in results
    ]
elif action == "flip":
    jobs = [job for job in owner.client.list_jobs(
        min_creation_time=datetime.fromtimestamp(float(sys.argv[3]), UTC))
        if getattr(job, 'ddl_target_table', None)
        and job.ddl_target_table.dataset_id == SERVED_SCHEMA
        and job.statement_type == 'CREATE_VIEW']
    assert jobs and all(job.started and job.ended for job in jobs)
    elapsed = max(job.ended for job in jobs) - min(job.started for job in jobs)
    answer = dict(view_jobs=len(jobs), duration_ms=round(elapsed.total_seconds()*1000))
elif action in ("snapshot", "observe", "stop", "ready"):
    from concurrent.futures import ThreadPoolExecutor
    marker = Path(tempfile.gettempdir()) / "mb_real_readers_stop"
    statement = (
        "SELECT (SELECT SUM(net_sales_excl_vat_eur) "
        "FROM marts.fct_orders_base__order_lines), "
        "(SELECT COUNT(*) FROM marts.fct_orders_base__orders)"
    )
    def snapshot():
        refuse_total_billed(spend())
        return [str(value) for value in reader.query(statement)[0]]
    def watch(index):
        samples = []
        while not marker.exists():
            samples.append(snapshot())
            marker.with_name("mb_real_reader_" + str(index)).touch()
            time.sleep(1)
        samples.append(snapshot())
        return samples
    if action == "snapshot":
        answer = snapshot()
    elif action == "observe":
        with ThreadPoolExecutor(max_workers=2) as workers:
            answer = list(workers.map(watch, (0, 1)))
    elif action == "ready":
        answer = all(
            marker.with_name("mb_real_reader_" + str(i)).exists() for i in (0, 1)
        )
    else:
        marker.touch()
        answer = True
else:
    raise ValueError(action)
print(json.dumps(answer))
"""

# CLI credentials stay on the disposable container's tmpfs.
CLI = """
import json, subprocess, sys
import httpx
from metrics_book.remote.device import begin_login, poll_login
from metrics_book.remote.store import (
    login_lock,
    write_login,
    write_write_token,
    WriteToken,
)
origin = sys.argv[1]
with httpx.Client(base_url=origin, headers={"Origin": origin}, timeout=60) as client:
    def post(path, **kwargs):
        response = client.post(path, **kwargs)
        response.raise_for_status()
    post("/api/auth/dev/sign-in", json={"email": "dev@metrics-book.test"})
    for write in (False, True):
        challenge = begin_login(origin, scopes="ops:write" if write else None)
        post("/device", data={"user_code": challenge.user_code})
        post("/device", data={"user_code": challenge.user_code, "decision": "approve"})
        token = poll_login(origin, challenge, refreshable=not write)
        with login_lock(origin):
            if write:
                grant = WriteToken(token.access_token, token.expires_at, token.scope)
                write_write_token(origin, grant)
            else:
                write_login(origin, token)
command = ["mb", "ops", *sys.argv[2:], "--url", origin, "--wait", "300", "--json"]
completed = subprocess.run(command, capture_output=True, text=True, check=False)
print(json.dumps(dict(exit_code=completed.returncode,
                      document=json.loads(completed.stdout))))
"""


def ops(stack: E2eStack, *arguments: str) -> dict[str, Any]:
    options = [
        "--rm",
        "--interactive",
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--memory=256m",
        "--cpus=0.5",
        "--pids-limit=64",
        "--tmpfs",
        "/nonexistent:size=1m,uid=1000,gid=1000,mode=0700",
        "--tmpfs",
        "/tmp:size=64m,mode=1777",
        "--entrypoint",
        "python",
    ]
    return json.loads(
        run(
            [
                "docker",
                "run",
                *options,
                "--name",
                label("mb_p12", checkout_id(CORE_ROOT), "cli"),
                "--network",
                "container:" + stack.services()["api"]["ID"],
                stack.jobs_image,
                "-",
                stack.url,
                *arguments,
            ],
            stdin=CLI,
        )
    )


def golden_answer(client: httpx.Client, entry: dict[str, Any]) -> dict[str, Any]:
    try:
        query = {name: entry[name] for name in ("dataset", "aql")}
        response = client.post("/api/v1/query", json={**query, "limit": 1000})
        rows = (
            response.json()["result"]["records"] if response.status_code == 200 else []
        )
        passed = (
            response.status_code == 200
            and not response.json()["has_more"]
            and len(rows) == len(entry["expected"])
            and all(
                close(want, got, Decimal(str(entry.get("tolerance", 0))))
                for want, got in zip(entry["expected"], rows, strict=True)
            )
        )
        return {
            "question": entry["question"],
            "passed": passed,
            "actual": rows,
            "expected": entry["expected"],
            "status": response.status_code,
        }
    except (httpx.HTTPError, ValueError) as error:
        return {
            "question": entry["question"],
            "passed": False,
            "error": type(error).__name__,
        }


def test_real_account(stack: E2eStack) -> None:
    evidence: dict[str, Any] = {
        "warehouse": stack.warehouse,
        "results": {},
        "durations_ms": {},
        "started_at": datetime.now(UTC).isoformat(),
        "status": "failed",
    }
    results = evidence["results"]
    output = CORE_ROOT / ".metrics_book/state/e2e_real" / (stack.warehouse + ".json")
    output.parent.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    settings = yaml.safe_load((stack.root / "compose.yml").read_text())
    billing_since = float(
        settings["services"]["jobs"]["environment"]["MB_E2E_BILLING_SINCE"]
    )
    protected = guarded_script(WAREHOUSE)
    halted = False

    def warehouse_call(action: str, *arguments: str) -> Any:
        return stack.jobs_python(protected, action, str(billing_since), *arguments)

    def budget() -> None:
        nonlocal halted
        if stack.warehouse == "bigquery":
            try:
                total = warehouse_call("budget")
                evidence["total_bytes_billed"] = max(
                    evidence.get("total_bytes_billed", 0), total
                )
                refuse_total_billed(evidence["total_bytes_billed"])
            except BaseException:
                halted = True
                stack.compose("stop", "jobs", "anfra")
                raise

    def budgeted[T](call: Callable[[], T]) -> T:
        budget()
        with ThreadPoolExecutor(max_workers=1) as workers:
            pending = workers.submit(call)
            while not pending.done():
                budget()
                time.sleep(1)
            budget()
            return pending.result()

    try:
        first = budgeted(lambda: stack.run_job("chain"))
        results["first_chain"] = first.status
        assert first.status == "passed", first.error
        evidence["durations_ms"]["first_chain"] = round(first.wall_seconds * 1000)
        with httpx.Client(
            base_url=stack.url, headers={"Origin": stack.url}, timeout=60
        ) as client:
            assert (
                client.post(
                    "/api/auth/dev/sign-in", json={"email": "dev@metrics-book.test"}
                ).status_code
                == 200
            )
            if stack.warehouse == "bigquery":
                results["narrow_gateway"] = warehouse_call("narrow")
            golden, problems = read_golden(CORE_ROOT / "templates/ecommerce/semantic")
            assert golden and not problems, problems
            answers = []
            for entry in golden:
                budget()
                answers.append(golden_answer(client, entry))
                budget()
                time.sleep(1.1)  # Stay below the API's 60 queries per minute.
            results["golden_queries"] = answers
            probe = {
                "dataset": "ecommerce_sales",
                "aql": "explore { measures { total_net_sales_excl_vat } }",
            }
            first_answer = budgeted(
                lambda: client.post("/api/v1/query", json=probe)
            ).json()["result"]["records"]
            compose_path = stack.root / "compose.yml"
            compose = yaml.safe_load(compose_path.read_text())
            compose["services"]["jobs"]["environment"][
                "SOURCES__SAMPLE_ECOMMERCE__SEED"
            ] = "43"
            compose_path.write_text(yaml.safe_dump(compose, sort_keys=False))
            stack.compose("up", "-d", "--no-deps", "--force-recreate", "jobs")
            before = (
                warehouse_call("snapshot") if stack.warehouse == "bigquery" else None
            )
            with ThreadPoolExecutor(max_workers=1) as workers:
                observers = (
                    workers.submit(warehouse_call, "observe") if before else None
                )
                try:
                    if observers:
                        deadline = time.monotonic() + 60
                        while not warehouse_call("ready"):
                            assert time.monotonic() < deadline, "Readers did not start"
                            time.sleep(1)
                    second_started = time.time()
                    second = budgeted(lambda: stack.run_job("chain"))
                finally:
                    if observers and not halted:
                        warehouse_call("stop")
                samples = observers.result(timeout=120) if observers else None
            results["second_chain"] = second.status
            assert second.status == "passed", second.error
            evidence["durations_ms"]["second_chain"] = round(second.wall_seconds * 1000)
            results["current_run"] = warehouse_call("current") == second.id
            results["reader"] = warehouse_call("reader", second.id)
            evidence["run_results.json"] = {
                run.id: warehouse_call("billed", run.id) for run in (first, second)
            }
            if samples:
                after = warehouse_call("snapshot")
                results["publish_window"] = {
                    "readers": samples,
                    "mixed_runs": any(
                        sample not in (before, after)
                        for reader in samples
                        for sample in reader
                    ),
                }
                results["publish_window"]["flip"] = warehouse_call(
                    "flip", str(second_started)
                )
                results["publish_window"]["distinct_answers"] = before != after
                results["publish_window"]["sample_counts"] = [
                    len(reader) for reader in samples
                ]
                assert before != after and all(samples)
                results["byte_cap"] = warehouse_call("cap")
            second_answer = budgeted(
                lambda: client.post("/api/v1/query", json=probe)
            ).json()["result"]["records"]
            results["rollback"] = budgeted(
                lambda: ops(stack, "rollback", "--expect", second.id)
            )
            results["rollback_target"] = warehouse_call("current") == first.id
            restored = budgeted(
                lambda: client.post("/api/v1/query", json=probe)
            ).json()["result"]["records"]
            results["answer_changed"] = (
                restored == first_answer and restored != second_answer
            )
            results["stale_rollback"] = budgeted(
                lambda: ops(stack, "rollback", "--expect", second.id)
            )
            results["benchmark"] = budgeted(
                lambda: ops(stack, "bench", "--scale", "0.1")
            )
        warehouse_call("scratch")
        warehouse_call("dependency")
        blocked = budgeted(lambda: stack.run_job("prune"))
        results["prune_blocked"] = stack.steps(blocked.id)
        warehouse_call("remove_dependency")
        pruned = budgeted(lambda: stack.run_job("prune"))
        results["prune_applied"] = stack.steps(pruned.id)
        results["prune_runs"] = [blocked.status, pruned.status]
        assert results["prune_runs"] == ["passed", "passed"]
        assert all(answer["passed"] for answer in answers), [
            answer for answer in answers if not answer["passed"]
        ]
        assert (
            results["current_run"]
            and results["rollback_target"]
            and results["answer_changed"]
        )
        assert results["rollback"]["exit_code"] == 0
        for name, code in (
            ("stale_rollback", "rollback_run_changed"),
            ("benchmark", "benchmark_warehouse_bills"),
        ):
            assert results[name]["exit_code"] == 1
            assert code in json.dumps(results[name]["document"])
        for schema, outcomes in results["reader"].items():
            assert set(outcomes) == ({"read"} if schema == "marts" else {"denied"})
        assert any(
            step["detail"].get("outcome") == "applied"
            for step in results["prune_applied"]
        )
        assert "prune_dependent" in json.dumps(results["prune_blocked"])
        evidence["status"] = "passed"
    finally:
        try:
            logs = stack.compose(
                "logs", "--no-color", "--no-log-prefix", "warehouse_gateway"
            )
            evidence["denied_gateway_hosts"] = [
                entry
                for line in logs.splitlines()
                if line.startswith("{")
                and (entry := json.loads(line)).get("decision") == "denied"
            ]
        finally:
            try:
                stack.compose("stop", "jobs", "anfra")
                keep = os.environ.get("MB_E2E_KEEP") == "1"
                results["schemas_retained" if keep else "schemas_dropped"] = json.loads(
                    stack.compose(
                        "run",
                        "--rm",
                        "--no-deps",
                        "--name",
                        label("mb_p12", checkout_id(CORE_ROOT), "cleanup"),
                        "--entrypoint",
                        "python",
                        "jobs",
                        "-",
                        "cleanup",
                        str(billing_since),
                        "keep" if keep else "drop",
                        stdin=protected,
                    )
                )
            finally:
                if sys.exc_info()[0] is not None:
                    evidence["status"] = "failed"
                evidence["durations_ms"]["total"] = round(
                    (time.monotonic() - started) * 1000
                )
                output.write_text(json.dumps(evidence, indent=2) + "\n")
