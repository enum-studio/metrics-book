"""Phase 7 through the listening API, native monitors and real serial workers."""

import importlib
import json
import sys
import time
from collections.abc import Callable, Iterable, Iterator
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
import yaml
from e2e_support import (
    CORE_ROOT,
    E2eStack,
    check_clean_copy,
    commit_project,
    e2e_name,
    group_key,
    group_stack,
    local,
)
from monitoring_timing import render_test_monitoring, use_test_monitoring
from test_end_to_end import PARQUET_SUMS, served_views

sys.path.insert(0, str(CORE_ROOT / "stack/monitoring/tests"))
monitoring = importlib.import_module("test_monitoring_end_to_end")
MONITORING_TESTS = (
    "test_native_profile_scrapes_real_key_and_public_health",
    "test_measured_budget_failure_reaches_cli_and_native_receiver",
    "test_http_healthy_exporter_without_selected_samples_fails",
    "test_native_missing_scrape_deadline_and_restart_alerts",
)
for name in MONITORING_TESTS:
    globals()[name] = getattr(monitoring, name)
# These declarations keep wiring proofs on DuckDB and warehouse operations on both.
TEST_WAREHOUSES = {
    "test_measured_budget_failure_reaches_cli_and_native_receiver": ("duckdb",),
    "test_http_healthy_exporter_without_selected_samples_fails": ("duckdb",),
    "test_native_profile_scrapes_real_key_and_public_health": ("duckdb",),
    "test_native_missing_scrape_deadline_and_restart_alerts": ("duckdb",),
    "test_existing_named_volumes_are_repaired_before_rendering": ("duckdb",),
    "test_ops_leaves_preserve_causes_and_refuse_viewers": ("duckdb", "postgres"),
    # The backup reads only metrics_book as backup_reader, so a postgres stack
    # adds nothing: backup_security_test proves the warehouse is refused.
    "test_encrypted_backups_restore_exact_counts_and_schedule_selects_latest": (
        "duckdb",
    ),
    "test_thirty_day_sql_and_backup_retention_use_real_artifacts": ("duckdb",),
    "test_removed_template_prunes_only_proven_unused_objects": ("duckdb", "postgres"),
}

RECEIVER = """
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
events = []
path = Path('/tmp/events.json')
path.write_text('[]')
class Receiver(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != '/synthetic_phase_7_receiver_credential':
            self.send_error(403)
            return
        events.append(json.loads(self.rfile.read(int(self.headers['Content-Length']))))
        path.write_text(json.dumps(events))
        self.send_response(200)
        self.end_headers()
    def log_message(self, *args):
        return
HTTPServer(('0.0.0.0', 8765), Receiver).serve_forever()
"""
# The project checks whose result depends on the warehouse: its type, its SQL
# dialect or its drops file.
WAREHOUSE_CHECKS = (
    "project_files",
    "cerbos_compile",
    "anfra_validate",
    "dbt_dialect",
    "sqlfluff_lint",
    "sync_definitions",
)
RELATIONS = (
    "select table_schema, table_name from information_schema.tables "
    "where table_schema in ('raw_sample_ecommerce', 'staging', 'intermediate')"
)


def prepare(root: Path) -> None:
    (root / "perf/budgets.yml").write_text(
        "format: 1\nbudgets:\n  - name: measured_memory\n"
        "    measure: step_peak_rss_bytes\n    maximum: 1\n    selector: '*'\n"
    )
    config = root / "stack.yml"
    # Preview queries would add unrelated evidence to the operation reports.
    config.write_text(
        config.read_text().replace(
            "schedules: []",
            "schedules:\n  - job: noop\n    cron: '* * * * *'\n    max_wait_seconds: 5",
        )
        + "\nreports:\n  previews: false\n"
    )
    receiver = root / ".metrics_book/state/dev/receiver.env"
    receiver.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    # Alertmanager takes plain http only to host.docker.internal, so the
    # receiver answers to that name on alertmanager's egress network.
    receiver.write_text(
        "ALERT_WEBHOOK_URL=http://host.docker.internal:8765/"
        "synthetic_phase_7_receiver_credential\n"
    )
    receiver.chmod(0o600)
    compose_file = root / "compose.yml"
    compose = yaml.safe_load(compose_file.read_text())
    # Boundary cases change committed budgets while keeping the measured run's SHA.
    compose["services"]["api"]["volumes"].append("./perf:/project/perf:ro")
    for name, command, networks, environment in (
        (
            "phase_7_receiver",
            ["python", "-c", RECEIVER],
            {"monitoring_egress": {"aliases": ["host.docker.internal"]}},
            {},
        ),
        (
            "phase_7_probe",
            ["python", "-c", "import time; time.sleep(86400)"],
            ["monitoring"],
            {
                "MONITORING_API_KEY": "${MONITORING_API_KEY:-}",
                "VICTORIAMETRICS_PASSWORD": "${VICTORIAMETRICS_PASSWORD}",
            },
        ),
    ):
        compose["services"][name] = {
            **compose["x-hardened"],
            "image": "${MB_JOBS_IMAGE}",
            "entrypoint": command,
            # The folder is e2e_name's: checkout, worker and group.
            "container_name": f"{root.parent.name}_{root.name}_{name}",
            "profiles": ["restarts_only"],
            "networks": networks,
            "environment": environment,
            "user": "1000:1000",
            "mem_limit": "96m",
            "cpus": "0.25",
            "pids_limit": 32,
            "healthcheck": {
                "test": ["CMD", "python", "-c", "import os; os.kill(1, 0)"],
                "interval": "5s",
            },
        }
    use_test_monitoring(compose)
    compose_file.write_text(yaml.safe_dump(compose, sort_keys=False))
    local(root, "fmt")
    render_test_monitoring(root)
    commit_project(root)


def sign_in(stack: E2eStack) -> None:
    admin = stack.signed_in_client("dev@metrics-book.test")
    for email, roles in (
        ("refused", ["viewer"]),
        ("plans", ["ops_reader", "sales_viewer"]),
    ):
        created = admin.post(
            "/api/v1/admin/access/changes",
            json={
                "kind": "create",
                "email": f"{email}@metrics-book.test",
                "provider": "dev",
                "roles": roles,
                "attributes": {},
            },
        )
        assert created.status_code == 200
    for email, identity in (
        ("dev", "admin"),
        ("refused", "refused"),
        ("plans", "plans"),
    ):
        # Plans only polls requests; five grants fit the device-code limit.
        stack.login(f"{email}@metrics-book.test", identity, write=identity != "plans")


def needs_initial_chain(selected: Iterable[str]) -> bool:
    # Explicit node selection can omit diagnostics, which normally builds first.
    return "test_ops_leaves_preserve_causes_and_refuse_viewers" not in selected


@pytest.fixture(scope="module")
def phase_7(
    request: pytest.FixtureRequest,
    record_testsuite_property: Callable[[str, object], None],
) -> Iterator[E2eStack]:
    started = time.monotonic()
    stack = group_stack(request)
    # Prune asks no CLI command.
    if stack.group != "ops_prune":
        sign_in(stack)
    selected = (
        item.name.split("[")[0]
        for item in request.session.items
        if group_key(item) == (stack.group, stack.warehouse)
    )
    if needs_initial_chain(selected):
        first = stack.run_job("chain")
        assert first.status == "passed", first.error
    yield stack
    record_testsuite_property(
        f"phase_7_{request.param}_seconds", time.monotonic() - started
    )


@pytest.fixture(autouse=True)
def fresh_inventory(phase_7: E2eStack, request: pytest.FixtureRequest) -> None:
    # Operations collect where needed; native monitors need current host samples.
    if request.node.originalname in MONITORING_TESTS:
        phase_7.collect_host()


def question(stack: E2eStack) -> tuple[str, str]:
    answer = stack.signed_in_client("dev@metrics-book.test").post(
        "/api/v1/query",
        json={
            "dataset": "ecommerce_sales",
            "aql": "explore { measures { number_of_orders } }",
            "limit": 10,
        },
    )
    assert answer.status_code == 200
    body = answer.json()
    return body["result"]["records"][0][0], body["request_id"]


def completed(stack: E2eStack, *arguments: str, fresh_grant: bool = True) -> Any:
    # Rollback consumes its grant; diagnostics can use the fixture's unused grant.
    if fresh_grant:
        stack.approve_write()
    code, result = stack.cli(*arguments, "--wait", "300")
    for _ in range(3):
        if not result["refusals"] or result["refusals"][0]["code"] != "ops.pending":
            break
        code, result = stack.cli(
            "request", result["data"]["request_id"], "--watch", "--wait", "300"
        )
    assert code == 0, (
        result["refusals"],
        stack.sql(
            "jobs_rw",
            "metrics_book",
            "select run.error, run_step.name, run_step.log_tail from run "
            "join job_request on job_request.run_id=run.id "
            "left join run_step on run_step.run_id=run.id and run_step.status='failed' "
            "where job_request.id=%s",
            ((result.get("data") or {}).get("request_id"),),
        ),
    )
    assert result["data"]["status"] == "passed"
    return result["data"]


def assert_refused(stack: E2eStack, arguments: tuple[str, ...]) -> None:
    code, result = stack.cli(*arguments, identity="refused")
    assert code == 1 and result["http_status"] == 403
    assert result["api_error"] == "forbidden"
    assert [(r["code"], r["field"]) for r in result["refusals"]] == [
        ("remote.forbidden", "permission")
    ]


def test_ops_leaves_preserve_causes_and_refuse_viewers(phase_7: E2eStack) -> None:
    stack = phase_7
    # A fresh stack has only a scheduling marker. Record a real source load
    # on this revision before comparing the next deployment's chain to it.
    baseline = stack.run_job("load", trigger="deploy")
    assert baseline.status == "passed", baseline.error
    stack.refresh()
    deployed = stack.run_job("chain", trigger="deploy")
    assert deployed.status == "passed", deployed.error
    number, query_id = question(stack)
    assert int(number) > 0
    run_id = stack.served_run()
    sha = stack.sql(
        "jobs_rw", "metrics_book", "select git_sha from run where id=%s", (run_id,)
    )[0]["git_sha"]
    try:
        stack.collect_host(suid_dumpable=2, core_pattern="|/usr/share/apport/apport %p")
        for arguments in (
            ("doctor",),
            ("top",),
            ("run", run_id),
            ("queries", "--slow"),
            ("diff", sha),
            ("audit",),
        ):
            code, result = stack.cli(*arguments)
            assert code == (1 if arguments[0] == "doctor" else 0), result["refusals"]
            if arguments[0] == "doctor":
                (failure,) = [
                    c
                    for c in result["data"]["checks"]
                    if c["field"] == "measured_memory"
                ]
                assert failure["code"] == "budget_limit" and not failure["passed"]
                assert failure["evidence"] == "measured" and failure["value"] > 1
                # measured_memory already fails the doctor, so check the cause too.
                (crash_dumps,) = [
                    c for c in result["data"]["checks"] if c["field"] == "crash_dumps"
                ]
                assert crash_dumps["passed"] is False
                assert crash_dumps["evidence"] == "measured"
                assert crash_dumps["value"] == "core_pattern=handler,suid_dumpable=2"
            assert_refused(stack, arguments)
        _, queries = stack.cli("queries")
        assert any(
            item["values"].get("query_request_id") == query_id
            and item["values"]["compiled_sql"]
            for item in queries["data"]["items"]
            if item["kind"] == "sql"
        )
        _, report = stack.cli("run", run_id)
        steps = {row["name"]: row for row in stack.steps(run_id)}
        items = report["data"]["items"]
        assert any(item["kind"] in {"dbt_model", "dlt_resource"} for item in items)
        for item in items:
            step = steps[item["name"]]
            if item["kind"] == "records_orphans":
                assert step["kind"] == "ops"
                assert item["values"]["status"] == step["status"]
                assert isinstance(json.loads(item["values"]["detail"])["types"], dict)
            else:
                assert item["kind"] == step["kind"]
                assert int(item["values"]["wall_ms"]) == step["wall_ms"]
                assert item["values"]["git_sha"] == sha
        plan = completed(stack, "explain", "query:" + query_id, fresh_grant=False)
        assert plan["result"]["items"]
        assert stack.cli("request", plan["request_id"], identity="plans")[0] == 0
        admin = stack.signed_in_client("dev@metrics-book.test")
        assignments = admin.get("/api/v1/admin/access/assignments")
        assert assignments.status_code == 200
        assignment = next(
            item
            for item in assignments.json()["assignments"]
            if item["email"] == "plans@metrics-book.test"
        )
        changed = admin.post(
            "/api/v1/admin/access/changes",
            json={
                "kind": "update",
                "id": assignment["id"],
                "revision": assignment["revision"],
                "roles": ["ops_reader"],
                "attributes": assignment["attributes"],
            },
        )
        assert changed.status_code == 200
        try:
            hidden = stack.cli("request", plan["request_id"], identity="plans")
            missing = stack.cli(
                "request", "50f0d235-7495-4000-8000-000000000002", identity="plans"
            )
            assert hidden[0] == missing[0] == 1
            assert hidden[1]["refusals"] == missing[1]["refusals"]
        finally:
            restored = admin.post(
                "/api/v1/admin/access/changes",
                json={
                    "kind": "update",
                    "id": assignment["id"],
                    "revision": changed.json()["assignment"]["revision"],
                    "roles": assignment["roles"],
                    "attributes": assignment["attributes"],
                },
            )
            assert restored.status_code == 200
    finally:
        stack.collect_host()
    code, disk = stack.cli("disk", "--wait", "300")
    assert code == 0, disk["refusals"]
    assert disk["data"]["items"] and all(
        check["passed"] for check in disk["data"]["checks"]
    )
    disk_request = disk["job_request_id"]
    code, request = stack.cli("request", disk_request)
    assert code == 0 and request["data"]["status"] == "passed"
    for refused_arguments in (
        ("explain", "query:" + query_id),
        ("disk",),
        ("bench", "--scale", "0.01"),
        ("rollback", "--expect", run_id),
        ("restore-test", "latest"),
        ("request", disk_request),
        ("check",),
    ):
        assert_refused(stack, refused_arguments)


def test_encrypted_backups_restore_exact_counts_and_schedule_selects_latest(
    phase_7: E2eStack,
) -> None:
    stack = phase_7
    backup = stack.run_job("backup", trigger="schedule")
    assert backup.status == "passed", backup.error
    inspect = """
import json, os
from metrics_book_runner.backup import backup_root, resolve_backup
archive = resolve_backup(backup_root(os.environ['BACKUP_URI']), 'latest')
print(json.dumps({'id': archive.id, 'counts': dict(archive.sentinels),
    'encrypted': archive.ciphertext.read_bytes().startswith(b'age-encryption.org/v1')}))
"""
    first = stack.jobs_python(inspect, worker=True)
    assert first["counts"]
    assert first["encrypted"] and all(value > 0 for value in first["counts"].values())
    second = stack.run_job("backup", trigger="schedule")
    assert second.status == "passed", second.error
    latest = stack.jobs_python(inspect, worker=True)
    assert latest["counts"]
    assert latest["id"] != first["id"] and latest["encrypted"]
    manual = completed(stack, "restore-test", first["id"])
    assert all(
        manual["result"]["items"][0]["values"][key] == value
        for key, value in first["counts"].items()
    )
    restored = stack.run_job("restore_test", trigger="schedule")
    assert restored.status == "passed", restored.error
    (result,) = [
        step["detail"]["result"]
        for step in stack.steps(restored.id)
        if step["name"] == "result"
    ]
    assert result["items"][0]["name"] == latest["id"]
    assert all(
        result["items"][0]["values"][key] == value
        for key, value in latest["counts"].items()
    )


def test_thirty_day_sql_and_backup_retention_use_real_artifacts(
    phase_7: E2eStack,
) -> None:
    stack = phase_7
    _, expired_query = question(stack)
    _, retained_query = question(stack)
    stack.sql(
        "migrator",
        "metrics_book",
        "update query_execution set at=now()-interval '31 days' where request_id=$1",
        (expired_query,),
    )
    aliases = stack.jobs_python(
        """
import json, os, shutil, uuid
from datetime import UTC, datetime, timedelta
from metrics_book_runner.backup import backup_root, resolve_backup
root = backup_root(os.environ['BACKUP_URI'])
source = resolve_backup(root, 'latest')
metadata = json.loads((root / (source.id + '.json')).read_text())
# The backup job writes 0600; prune's check on this stack holds every member to it.
os.umask(0o077)
created_ids = []
for days in (31, 29, 1, 2, 3, 4, 5, 6, 7):
    created = datetime.now(UTC) - timedelta(days=days)
    identifier = created.strftime('%Y%m%dT%H%M%SZ-') + str(uuid.uuid4())
    shutil.copyfile(source.ciphertext, root / (identifier + '.dump.age'))
    sidecar = {**metadata, 'id': identifier, 'created_at': created.isoformat()}
    (root / (identifier + '.json')).write_text(json.dumps(sidecar))
    (root / (identifier + '.complete')).touch()
    created_ids.append(identifier)
print(json.dumps(created_ids[:2]))
""",
        worker=True,
    )
    expired, kept = aliases
    retention = stack.run_job("retention", trigger="schedule")
    assert retention.status == "passed", retention.error
    rows = stack.sql(
        "jobs_rw",
        "metrics_book",
        "select request_id from query_execution where request_id in (%s,%s)",
        (expired_query, retained_query),
    )
    assert rows == [{"request_id": retained_query}]
    backup = stack.run_job("backup", trigger="schedule")
    assert backup.status == "passed", backup.error
    assert stack.jobs_python(
        """
import json, os, sys
from metrics_book_runner.backup import backup_root, resolve_backup
root = backup_root(os.environ['BACKUP_URI'])
gone = all(not (root / (sys.argv[1] + suffix)).exists()
    for suffix in ('.dump.age', '.json', '.complete'))
print(json.dumps(gone and resolve_backup(root, sys.argv[2]).id == sys.argv[2]))
""",
        expired,
        kept,
        worker=True,
    )


def named_store_observations(stack: E2eStack) -> list[dict[str, object]]:
    # Simulate volumes from before the handoff, then use the real root handoff.
    # The worker already gave the marts root to 1001, so root (CHOWN) returns it
    # to 1000 first; the restart must upgrade it again (secure_shared_stores).
    stack.compose(
        "exec",
        "-T",
        "--user",
        "0:0",
        "jobs",
        "python",
        "-I",
        "-c",
        "import os; os.chown('/data/marts', 1000, 1000)",
    )
    change = """
from pathlib import Path
for path in ('/data/marts', '/data/build'):
    Path(path).chmod(0o2775)
"""
    stack.compose(
        "exec", "-T", "--user", "1000:1000", "jobs", "python", "-I", "-c", change
    )
    stack.compose("restart", "jobs")
    inspect = """
import json
from pathlib import Path
print(json.dumps([[s.st_mode & 0o7777, s.st_uid, s.st_gid]
                  for s in map(Path.stat, map(Path, ('/data/marts', '/data/build')))]))
"""
    handed_off = [[0o2750, 1001, 1000], [0o2770, 1000, 1000]]
    deadline = time.monotonic() + 30
    while True:
        modes = stack.jobs_python(inspect)
        if modes == handed_off or time.monotonic() >= deadline:
            break
        time.sleep(0.1)
    assert modes == handed_off, modes
    probe = Path(__file__).with_name("preview_store_probe.py").read_text()
    # This exec starts at root with compose's exact capabilities, then uses the
    # worker identity drop and its real child_command/render_command functions.
    wrapper = """
import os, subprocess, sys
from metrics_book_runner.identity import worker_command
result = subprocess.run(
    worker_command([sys.executable, '-I', '-c', sys.stdin.read()]),
    env={'PATH': os.defpath}, check=True, capture_output=True, text=True,
)
print(result.stdout)
"""
    result: list[dict[str, object]] = json.loads(
        stack.compose("exec", "-T", "jobs", "python", "-I", "-c", wrapper, stdin=probe)
    )
    assert result == [
        {"uid": 1000, "gid": 1000, "files": [5, 5]},
        {"uid": 1001, "gid": 1000, "files": [5, 5]},
        {"uid": 1002, "gid": 1002, "files": [13, 13]},
    ], result
    # serve_init uses the same uid as the first reader above. Run the real
    # service again and query anfra, rather than infer that both still work.
    stack.compose(
        "run",
        "--rm",
        "--no-deps",
        "--name",
        e2e_name(stack.group, stack.warehouse, "preview_serve_init"),
        "serve_init",
    )
    assert stack.anfra("show", {})["status"] == 200
    backup = stack.run_job("backup")
    assert (backup.status, backup.error) == ("passed", None)
    return result


def test_existing_named_volumes_are_repaired_before_rendering(
    phase_7: E2eStack,
) -> None:
    assert named_store_observations(phase_7)[-1] == {
        "uid": 1002,
        "gid": 1002,
        "files": [13, 13],
    }
    phase_7.compose("start", "--wait", "jobs")


def test_removed_template_prunes_only_proven_unused_objects(phase_7: E2eStack) -> None:
    prune_template(phase_7)


def prune_template(stack: E2eStack) -> None:
    before = {tuple(row) for row in stack.warehouse_sql(RELATIONS)}
    assert any(row[0] == "raw_sample_ecommerce" for row in before)
    stack.warehouse_sql("create schema operator")
    stack.warehouse_sql("create table operator.retained (id integer)")
    stack.warehouse_sql("insert into operator.retained values (73)")
    stack.warehouse_sql(
        "create view operator.untagged_view as select id from operator.retained"
    )
    stack.warehouse_sql("create table staging.operator_retained (id integer)")
    retained_run = stack.served_run()
    retained_counts = served_views(stack)
    assert retained_counts and retained_counts["fct_orders_base__order_lines"] > 0
    retained_rows = stack.jobs_python(PARQUET_SUMS)
    assert retained_rows and any(Decimal(value) > 0 for value in retained_rows.values())
    removal = local(stack.root, "templates", "remove", "ecommerce")
    assert removal["removed"]
    drops = stack.root / "warehouse_drops.yml"
    assert drops.is_file()
    commit_project(stack.root)
    # The template-removal lifecycle case runs the full check on DuckDB; on
    # Postgres only the checks that read the warehouse type or its dialect.
    if stack.warehouse == "postgres":
        only = [arg for name in WAREHOUSE_CHECKS for arg in ("--only", name)]
        checked = check_clean_copy(stack.root, "--all", *only)
        assert checked["ok"], checked
        assert set(WAREHOUSE_CHECKS) <= {c["name"] for c in checked["checks"]}
    assert {tuple(row) for row in stack.warehouse_sql(RELATIONS)} == before | {
        ("staging", "operator_retained")
    }
    # prune_security_test.test_chain_waits_then_drops_only_listed_objects proves
    # failed builds preserve the pending objects on both warehouses.
    stack.refresh()
    # prune_security_test.test_prune_refuses_without_evidence covers the
    # catalog-failure guard on both warehouses without a second template build.
    # A person starts this one through the API, with their one-hour grant.
    stack.approve_write()
    code, started = stack.cli("refresh", "--wait", "1500")
    assert code == 0, started["refusals"]
    (asked,) = stack.sql(
        "jobs_rw",
        "metrics_book",
        "select args, trigger, run_id::text as run_id from job_request where id = %s",
        (started["data"]["request_id"],),
    )
    assert (asked["args"], asked["trigger"]) == ({}, "manual")
    passed_run = str(asked["run_id"])
    stack.chain_runs.add(passed_run)
    assert stack.served_run() == passed_run
    empty_counts = served_views(stack)
    assert not any(empty_counts.values())
    remaining = stack.warehouse_sql(RELATIONS)
    assert remaining == [["staging", "operator_retained"]]
    assert stack.warehouse_sql("select * from operator.retained") == [[73]]
    assert stack.warehouse_sql("select * from operator.untagged_view") == [[73]]
    # On duckdb the marts live in the lake, not in the build file the warehouse
    # session opens: the build file keeps the layers and the operator's schema.
    kept = {"staging", "intermediate", "operator"}
    assert {
        row[0]
        for row in stack.warehouse_sql(
            "select schema_name from information_schema.schemata"
        )
    } >= (kept | {"marts"} if stack.warehouse == "postgres" else kept)
    rolled = stack.run_job("rollback")
    assert (rolled.status, rolled.error) == ("passed", None)
    (step,) = [s for s in stack.steps(rolled.id) if s["kind"] == "rollback"]
    assert (stack.served_run(), step["detail"]["run_id"]) == (
        retained_run,
        retained_run,
    )
    restored_counts = served_views(stack)
    assert restored_counts == retained_counts
    assert restored_counts != empty_counts
    assert stack.jobs_python(PARQUET_SUMS) == retained_rows
    if stack.warehouse == "postgres":
        # anfra reads the views, not served_run: they must read the first run.
        schema = f"marts__{retained_run.replace('-', '')[:12]}"
        definitions = stack.sql(
            "warehouse",
            "warehouse",
            "select definition from pg_views where schemaname = 'marts'",
        )
        assert definitions
        assert [row for row in definitions if schema not in row["definition"]] == []
        removed_schema = f"marts__{passed_run.replace('-', '')[:12]}"
        assert all(removed_schema not in row["definition"] for row in definitions)
    backup = stack.run_job("backup")
    assert (backup.status, backup.error) == ("passed", None)
    check = """\
from pathlib import Path
from metrics_book_runner.backup import resolve_backup
root = Path('/data/backups')
assert (root.stat().st_uid, root.stat().st_mode & 0o777) == (1001, 0o700)
archive = resolve_backup(root, 'latest')
members = [p for p in root.iterdir() if p.name.startswith(archive.id)]
assert len(members) == 3
assert {p.name.removeprefix(archive.id) for p in members} == {
    '.dump.age', '.json', '.complete'}
assert all((p.stat().st_uid, p.stat().st_mode & 0o777) == (1001, 0o600)
           for p in root.iterdir())
"""
    stack.compose("exec", "-T", "--user", "1001:1000", "jobs", "python", "-c", check)
    if stack.warehouse == "duckdb":
        shared = """\
import os, yaml
from pathlib import Path
config = Path.from_uri(os.environ['ANFRA_CONFIG_URI'])
source = yaml.safe_load((config / 'data_sources.yml').read_text())
served = Path(source['data_sources']['serve']['connection']['path'].split('?')[0])
run = served.parents[1]
assert run.parent == Path.from_uri(os.environ['MARTS_URI']).resolve()
parquet = list(run.rglob('*.parquet'))
assert parquet
step = os.getuid() == 1000
# The Parquet, and the tables made from it that anfra opens.
for path in (served, *parquet):
    assert (path.stat().st_uid, path.stat().st_mode & 0o7777) == (1001, 0o640)
    if not step:
        os.close(os.open(path, os.O_RDWR))
        continue
    try:
        os.close(os.open(path, os.O_RDWR))
    except PermissionError:
        continue
    raise AssertionError(f"a step can write {path}")
# The generation and the marts root are the worker's alone: a step can neither
# create nor link there, and the sealed lake copy is closed to it entirely.
lake = run / '.lake.ducklake'
assert (lake.stat().st_uid, lake.stat().st_mode & 0o7777) == (1001, 0o600)
for folder in (run, run.parent, served.parent, *{path.parent for path in parquet}):
    assert (folder.stat().st_uid, folder.stat().st_mode & 0o7777) == (1001, 0o2750)
    if not step:
        continue
    for attempt in (
        lambda: os.close(os.open(folder / 'step-wrote', os.O_CREAT | os.O_WRONLY)),
        lambda: os.link(parquet[0], folder / 'step-linked'),
        lambda: os.mkdir(folder / 'step-made'),
    ):
        try:
            attempt()
        except PermissionError:
            continue
        raise AssertionError(f"a step can create in {folder}")
if step:
    try:
        os.close(os.open(lake, os.O_RDONLY))
    except PermissionError:
        pass
    else:
        raise AssertionError("a step can read the sealed lake copy")
else:
    os.close(os.open(lake, os.O_RDWR))
"""
        # Publish copies the Parquet as the worker's, 0640, into folders only the
        # worker writes: a step can no longer write, create or link there.
        for uid in ("1000", "1001"):
            stack.compose(
                "exec", "-T", "--user", f"{uid}:1000", "jobs", "python", "-c", shared
            )
        # Parquet is shared; what anfra trusts is the worker's alone.
        protected = """\
import os
from pathlib import Path
root = Path('/data/anfra_config')
catalogs = list(root.glob('serve-*.duckdb'))
assert catalogs
targets = [root / 'data_sources.yml', root / 'served.json', *catalogs]
assert (root.stat().st_uid, root.stat().st_gid) == (1001, 1000)
assert root.stat().st_mode & 0o7777 == 0o750
for path in targets:
    try:
        os.close(os.open(path, os.O_RDWR))
    except PermissionError:
        continue
    raise AssertionError(f"a step can write {path}")
"""
        stack.compose(
            "exec", "-T", "--user", "1000:1000", "jobs", "python", "-c", protected
        )
