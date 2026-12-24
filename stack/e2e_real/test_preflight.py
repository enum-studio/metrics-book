"""What keeps the paid tests safe, without an account: the refusals, the redaction, the
rule of the cleanup and the comparison.

    uv run --frozen pytest -q -n 0 stack/e2e_real/test_preflight.py"""

import json
import shutil
import subprocess
import sys
from collections.abc import Mapping
from datetime import UTC, date, datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Self
from unittest import mock
from uuid import UUID, uuid4

import pytest
import testkit
import yaml
from bigquery_support import throwaway_service_account
from cloud_build_support import Ledger
from e2e_account import DECOY_LABEL, Account
from e2e_compare import Rows, all_equal, answers_agree, close, equal
from e2e_project import set_warehouse
from e2e_redact import private_values, redacted
from google.api_core.exceptions import NotFound
from google.cloud import bigquery
from preflight import (
    APPROVAL,
    CORE_ROOT,
    CREDENTIAL,
    DEFAULT_TOTAL_BYTES,
    DROP,
    GIB,
    MOST_TOTAL_BYTES,
    SCALE,
    SETTINGS,
    STATE,
    TOTAL,
    billed_bytes,
    preflight,
    refuse_namespace,
    refuse_total_billed,
)
from test_real_account import jobs_environment, refuse_live_output

from metrics_book.output.refusal import RefusalError
from metrics_book_runner.warehouses import WarehouseRefusal
from metrics_book_runner.warehouses.bigquery import INSTALLATION_LABEL
from metrics_book_runner.warehouses.bigquery_pipeline import LABEL, BigQueryPipeline
from metrics_book_runner.warehouses.pipeline_receipts import (
    Submission,
    read_submissions,
)
from metrics_book_runner.warehouses.resource_policy import monitor_provider_child

HERE = Path(__file__).parent
PROJECT = "a-project-nobody-may-see"
SETTING = {
    "project": PROJECT,
    "location": "EU",
    "max_bytes_billed_per_query": GIB,
    "max_chain_runs_per_day": 4,
}
OURS = "22222222-2222-4222-8222-222222222222"
THEIRS = "33333333-3333-4333-8333-333333333333"


@pytest.fixture(scope="module")
def key() -> dict[str, str]:
    return {**throwaway_service_account(), "project_id": PROJECT, "client_id": "987654"}


@pytest.fixture
def environ(key: dict[str, str]) -> dict[str, str]:
    return {
        SETTINGS: json.dumps(SETTING),
        APPROVAL: "yes",
        SCALE: "0.02",
        CREDENTIAL: json.dumps(key),
    }


def refusal(environ: Mapping[str, str]) -> Any:
    with pytest.raises(RefusalError) as found:
        preflight(environ)
    (item,) = found.value.refusals
    assert PROJECT not in json.dumps([str(item)])
    return item


def test_nothing_starts_without_each_thing_a_maintainer_sets(
    environ: dict[str, str],
) -> None:
    plan = preflight(environ)
    assert (plan.total_bytes, plan.scale) == (DEFAULT_TOTAL_BYTES, 0.02)
    assert (plan.drop, plan.keep, plan.leave_out) == ((), False, ())
    for name in environ:
        without = {each: value for each, value in environ.items() if each != name}
        assert refusal(without).field == name
    for name, value in (
        (SETTINGS, "invalid"),
        (APPROVAL, "true"),
        (SCALE, "0.11"),
        (SCALE, "nan"),
        (TOTAL, "0"),
        (TOTAL, "-1"),
        (TOTAL, str(MOST_TOTAL_BYTES + 1)),
        (DROP, "staging,*"),
        (DROP, f"{PROJECT}.staging"),
    ):
        assert refusal({**environ, name: value}).field == name
    for name in ("max_bytes_billed_per_query", "max_chain_runs_per_day"):
        settings = json.dumps({**SETTING, name: 2**50})
        assert refusal({**environ, SETTINGS: settings}).field.endswith(name)
    unknown = json.dumps({**SETTING, "reader_service_account": "someone"})
    assert refusal({**environ, SETTINGS: unknown}).value == "invalid settings"


def test_the_refusals_need_no_google_client() -> None:
    completed = subprocess.run(
        [sys.executable, "-Ximporttime", str(HERE / "preflight.py"), "--json"],
        env={},
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode == 1
    assert json.loads(completed.stdout)["refusals"][0]["field"] == SETTINGS
    for client in ("google.cloud", "metrics_book_runner.warehouses"):
        assert client not in completed.stderr


def test_the_namespace_holds_only_what_a_maintainer_listed() -> None:
    # BigQuery's own hidden dataset of query results is there after any query.
    assert refuse_namespace({"_3f2a"}, ()) == []
    assert refuse_namespace({"old_marts", "_3f2a"}, ("old_marts", "gone")) == [
        "old_marts"
    ]
    with pytest.raises(RefusalError) as found:
        refuse_namespace({"old_marts", "somebody_elses"}, ("old_marts",))
    (item,) = found.value.refusals
    assert "somebody_elses" in item.rule and "old_marts" not in item.rule


def test_the_cap_on_what_is_billed() -> None:
    refuse_total_billed(DEFAULT_TOTAL_BYTES, DEFAULT_TOTAL_BYTES)
    with pytest.raises(RefusalError):
        refuse_total_billed(DEFAULT_TOTAL_BYTES + 1, DEFAULT_TOTAL_BYTES)
    rows = [
        dict(job_id="parent", parent_job_id=None, total_bytes_billed=40),
        dict(job_id="child", parent_job_id="parent", total_bytes_billed=40),
        dict(job_id="other", parent_job_id=None, total_bytes_billed=20),
    ]
    assert billed_bytes([*rows, rows[0]]) == 60
    assert billed_bytes(rows[1:]) == 60


# The account beside the core, with a client that only remembers.


class Client:
    project = PROJECT

    def __init__(self, datasets: Mapping[str, Mapping[str, str]]) -> None:
        self.held = {name: dict(labels) for name, labels in datasets.items()}
        self.jobs: list[Any] = []
        self.cancelled: list[str] = []
        self.stuck: set[str] = set()
        self.unread: set[str] = set()

    def list_datasets(self, **_: Any) -> list[Any]:
        return [SimpleNamespace(dataset_id=name) for name in self.held]

    def get_dataset(self, name: str, **_: Any) -> Any:
        if name in self.unread:
            raise TimeoutError(PROJECT)
        return SimpleNamespace(labels=self.held[name])

    def delete_dataset(self, name: str, **_: Any) -> None:
        if name in self.stuck:
            raise TimeoutError(PROJECT)
        del self.held[name]

    def list_jobs(self, *, min_creation_time: datetime, **_: Any) -> list[Any]:
        if "jobs" in self.unread:
            raise TimeoutError(PROJECT)
        return [job for job in self.jobs if job.created >= min_creation_time]

    def cancel_job(self, id: str, **_: Any) -> None:
        self.cancelled.append(id)


def job(id: str, billed: int, *, state: str = "DONE", kind: str = "query") -> Any:
    now = datetime.now(UTC)
    return SimpleNamespace(
        **dict(job_id=id, parent_job_id=None, total_bytes_billed=billed, state=state),
        **dict(created=now, started=now, ended=now, job_type=kind, query="select 1"),
        **dict(error_result=None, location="EU", statement_type="SELECT"),
    )


def test_the_cleanup_deletes_what_this_run_made_and_nothing_else() -> None:
    client = Client(
        {
            "raw_shop": {INSTALLATION_LABEL: OURS},
            "marts__0123456789ab": {INSTALLATION_LABEL: OURS, "mb_run": "true"},
            "marts__ba9876543210": {INSTALLATION_LABEL: THEIRS, "mb_run": "true"},
            "e2e_decoy": {DECOY_LABEL: OURS},
            "another_test": {DECOY_LABEL: THEIRS},
            "staging": {},
        }
    )
    account = Account(SETTING, OURS, GIB, client)
    client.jobs = [job("finished", 1), job("running", 1, state="RUNNING")]
    mine = ["e2e_decoy", "marts__0123456789ab", "raw_shop"]
    kept = account.clean_up(keep=True)
    assert (kept["kept"], len(client.held)) == (mine, 6)
    # One that cannot be deleted leaves no other behind, and is named.
    client.stuck = {"e2e_decoy"}
    done = account.clean_up(keep=False)
    assert done["dropped"] == mine[1:]
    assert done["failed"] == ["e2e_decoy (TimeoutError)"]
    assert client.held.keys() == {
        *("marts__ba9876543210", "another_test", "staging", "e2e_decoy")
    }
    assert client.cancelled == ["running", "running"]
    # Nor does a list of jobs or a label that Google does not give.
    client = Client({"raw_a": {INSTALLATION_LABEL: OURS}, "raw_b": {}})
    account = Account(SETTING, OURS, GIB, client)
    client.unread = {"jobs", "raw_b"}
    done = account.clean_up(keep=False)
    assert done["dropped"] == ["raw_a"]
    assert done["failed"] == [
        "the list of jobs (TimeoutError)",
        "raw_b, unread (TimeoutError)",
    ]


def test_the_project_is_emptied_only_of_what_was_listed() -> None:
    client = Client({"old_marts": {}, "somebody_elses": {}})
    with pytest.raises(RefusalError):
        Account(SETTING, OURS, GIB, client).start_empty(("old_marts",))
    assert len(client.held) == 2
    del client.held["somebody_elses"]
    account = Account(SETTING, OURS, GIB, client)
    assert account.start_empty(("old_marts",)) == ["old_marts"]
    assert not client.held


def test_only_this_runs_jobs_count_and_too_many_bytes_end_it() -> None:
    client = Client({})
    client.jobs = [job("before", 5 * GIB)]
    account = Account(SETTING, OURS, GIB, client)
    client.jobs += [job("mb_copy_1", 1), job("mb_copy_2", 0, kind="copy")]
    assert account.refuse_overspent() == 1
    evidence: dict[str, Any] = {}
    with pytest.raises(RefusalError), account.measured(evidence):
        client.jobs.append(job("one", GIB))
    # What was measured is kept, though the run ends.
    assert evidence["bigquery"]["billed_bytes"] == GIB
    assert evidence["bigquery"]["queries_by_dbt_and_dlt"]["jobs"] == 1


class Followed(Client):
    """BigQuery, as the core's follower of a child asks it for one job."""

    location = "EU"

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *_: object) -> None:
        pass

    def get_job(self, id: str, **_: Any) -> Any:
        found = next((job for job in self.jobs if job.job_id == id), None)
        if found is None:
            raise NotFound(id)
        return found


def test_a_child_that_loads_is_followed_and_stopped_at_the_limit() -> None:
    client, ledger, run = Followed({}), Ledger(), str(uuid4())
    ledger.policy_limit = 100

    def follow() -> Any:
        def meter(identity: UUID, _: datetime) -> BigQueryPipeline:
            return BigQueryPipeline(
                lambda: client, PROJECT, "EU", identity, 1, lambda: sent(identity)
            )

        def sent(identity: UUID) -> list[Submission]:
            return read_submissions(ledger, "bigquery", identity)

        return monitor_provider_child(ledger, "bigquery", run, meter, poll_seconds=0)

    def submit(monitor: Any, name: str, billed: int) -> None:
        query = mock.Mock(spec=bigquery.QueryJob, job_id=name, project=PROJECT)
        query.configure_mock(location="EU", state="DONE", total_bytes_billed=billed)
        query.labels = {LABEL: monitor.invocation.hex}
        client.jobs.append(query)
        assert monitor.record_submission(Submission(name, PROJECT, "EU", None))

    first = follow()
    submit(first, "one", 60)
    first.poll()
    first.finish()
    assert ledger.observed == [60]
    second = follow()
    submit(second, "two", 50)
    with pytest.raises(WarehouseRefusal) as found:
        second.poll()
    assert found.value.code == "warehouse_budget_exhausted"
    second.cancel()
    assert ledger.observed == [60, 50]
    with pytest.raises(WarehouseRefusal):
        follow()


# Nothing private is shown.


def private_parts(key: Mapping[str, str]) -> list[str]:
    lines = key["private_key"].splitlines()[1:-1]
    return [key["client_email"], key["private_key_id"], PROJECT, "987654", *lines]


def test_no_output_holds_the_key_the_project_or_the_account(
    environ: dict[str, str], key: dict[str, str]
) -> None:
    # The program's child prints too, and the program ends in a traceback.
    program = f"""
import json, os, subprocess, sys
text = os.environ[{CREDENTIAL!r}]
key = json.loads(text)
print(text, repr(key), key["private_key"], sep="\\n", flush=True)
print("https://x/projects/{PROJECT}/jobs?u=" + key["client_email"].replace("@", "%40"))
print("projects/123456789 other@elsewhere.iam.gserviceaccount.com kept", flush=True)
subprocess.run([sys.executable, "-c", "import os; print(os.environ[{CREDENTIAL!r}])"])
raise RuntimeError(key["private_key"].splitlines()[2] + " of {PROJECT}")
"""
    completed = subprocess.run(
        [sys.executable, str(HERE / "e2e_redact.py"), sys.executable, "-c", program],
        env={**environ, "PYTHONPATH": ""},
        capture_output=True,
        text=True,
        check=False,
    )
    shown = completed.stdout + completed.stderr
    leaked = [part for part in private_parts(key) if part in shown]
    # Not `not leaked`: a failure would then print the parts.
    assert len(leaked) == 0
    assert completed.returncode == 1
    assert "RuntimeError: [redacted]" in shown
    assert "projects/[redacted] [redacted] kept" in shown


def test_a_failing_test_shows_nothing_private_either(
    environ: dict[str, str], key: dict[str, str], tmp_path: Path
) -> None:
    failing = STATE / "leaking"
    failing.mkdir(exist_ok=True)
    (failing / "conftest.py").write_text((HERE / "conftest.py").read_text())
    (failing / "test_leaks.py").write_text(
        "import json, os\n"
        "def test_leaks():\n"
        f"    key = json.loads(os.environ[{CREDENTIAL!r}])\n"
        "    print(key)\n"
        f"    assert key == {PROJECT!r}\n"
    )
    program = "import sys, pytest; sys.exit(pytest.main(sys.argv[1:]))"
    completed = subprocess.run(
        [
            *(sys.executable, "-c", program, "-n", "0", "-q", "-p", "no:cacheprovider"),
            str(failing),
        ],
        cwd=CORE_ROOT,
        env={
            **environ,
            **{"PATH": "/usr/bin:/bin", "HOME": str(tmp_path)},
            "PYTHONPATH": f"{HERE}:{CORE_ROOT}/stack/testkit/src",
        },
        capture_output=True,
        text=True,
        check=False,
    )
    shown = completed.stdout + completed.stderr
    shutil.rmtree(failing)
    # The checkout's own conftest prints each failure as JSON, beside pytest's report.
    assert "1 failed" in shown and '"code": "test_failed"' in shown
    leaked = [part for part in private_parts(key) if part in shown]
    assert len(leaked) == 0
    assert "[redacted]" in shown


def test_the_evidence_is_redacted_and_git_ignores_it(
    environ: dict[str, str], key: dict[str, str]
) -> None:
    text = json.dumps({"error": key["client_email"], "project": PROJECT, "rows": 7})
    shown = redacted(text, private_values(environ))
    assert json.loads(shown) == dict(error="[redacted]", project="[redacted]", rows=7)
    ignored = subprocess.run(
        ["git", "check-ignore", "--quiet", str(STATE / "build_and_copy.json")],
        cwd=CORE_ROOT,
        check=False,
    )
    assert ignored.returncode == 0


def test_a_key_that_is_no_json_is_still_not_shown() -> None:
    text = "not json but still-a-secret\nwith-a-second-line"
    values = private_values({CREDENTIAL: text})
    assert redacted("it said with-a-second-line", values) == "it said [redacted]"


# The comparison.

COLUMNS = ("id", "day", "amount", "note")
ROW = (1, date(2026, 1, 5), Decimal("1.5000"), None)


def marts(*rows: tuple[Any, ...]) -> dict[str, Rows]:
    return {"fct_orders": Rows(COLUMNS, rows)}


def test_equal_marts_are_equal_in_any_order_and_scale() -> None:
    other = (2, None, None, "x")
    assert not all_equal(
        marts(ROW, other), marts(other, (*ROW[:2], Decimal("1.500000000"), None))
    )


@pytest.mark.parametrize(
    "changed",
    [
        (2, *ROW[1:]),
        (1, None, *ROW[2:]),
        (1, date(2026, 1, 6), *ROW[2:]),
        (*ROW[:2], Decimal("1.500000001"), None),
        (*ROW[:2], 1.5, None),
        (*ROW[:3], ""),
    ],
)
def test_one_other_value_is_a_difference(changed: tuple[Any, ...]) -> None:
    assert all_equal(marts(changed), marts(ROW))


def test_a_missing_a_doubled_and_an_unknown_mart_are_differences() -> None:
    assert all_equal(marts(), marts(ROW))
    assert all_equal(marts(ROW, ROW), marts(ROW))
    assert all_equal({}, marts(ROW)) == ["fct_orders is only in the source"]


def test_values_two_clients_write_otherwise_are_the_same() -> None:
    moment = datetime(2026, 1, 5, 12, tzinfo=UTC)
    columns = ("moment", "document", "words", "large")
    large = Decimal("-12345678901234567890.123456789")
    served = Rows(columns, [(moment, '{"b": 1, "a": [1, 2]}', ["x"], large)])
    abroad = moment.astimezone(timezone(timedelta(hours=1)))
    source = Rows(
        columns,
        [(abroad, {"a": [1, 2], "b": 1}, ("x",), large)],
        frozenset({"document"}),
    )
    assert not equal(served, source).problems
    other = Decimal("-12345678901234567890.123456788")
    nearly = Rows(columns, [(*source.rows[0][:3], other)], source.json)
    assert equal(served, nearly).problems


def test_rounding_between_the_engines_is_named_and_anything_more_refused() -> None:
    def amount(value: str) -> Rows:
        return marts((*ROW[:2], Decimal(value), None))["fct_orders"]

    near = close(amount("10.123456789"), amount("10.1235"))
    assert not near.problems and near.rounded.keys() == {"amount"}
    total = close(amount("12000000.07"), amount("12000000.0000"))
    assert not total.problems and total.rounded.keys() == {"amount"}
    assert close(amount("10.13"), amount("10.12")).problems
    assert close(amount("10"), Rows(COLUMNS, [ROW, ROW])).problems
    empty = Rows(COLUMNS, [(*ROW[:2], None, None)])
    assert close(amount("0"), empty).problems


@pytest.mark.parametrize(
    ("actual", "agrees"),
    [
        ([["2026-09-01T00:00:00Z", "a", "293064.644165754", None]], True),
        ([["2026-09-01", "a", "293064.6603", None]], True),
        # Another day, text, amount or null, a value too many, or a row too few.
        ([["2026-10-01T00:00:00Z", "a", "293064.6603", None]], False),
        ([["2026-09-01", "b", "293064.6603", None]], False),
        ([["2026-09-01", "a", "293065.6603", None]], False),
        ([["2026-09-01", "a", None, None]], False),
        ([["2026-09-01", "a", "293064.6603", "0"]], False),
        ([["2026-09-01", "a", "293064.6603", None, "1"]], False),
        ([], False),
    ],
)
def test_an_answer_is_the_recorded_one_but_for_its_last_decimals(
    actual: list[list[Any]], agrees: bool
) -> None:
    expected = [["2026-09-01", "a", "293064.6603", None]]
    columns = [{"semantic_type": "date"}, {}, {}, {}]
    share = Decimal("0.000001")
    assert answers_agree(expected, actual, columns, Decimal(0), share) is agrees


def test_only_jobs_names_the_key_and_no_file_holds_it(tmp_path: Path) -> None:
    overlay = yaml.safe_load((CORE_ROOT / "stack/dev/compose.dev.yml").read_text())
    root = tmp_path / "project"
    testkit.example(root)
    set_warehouse(root, "bigquery", SETTING)
    jobs_environment(root)
    services = yaml.safe_load((root / "compose.yml").read_text())["services"]
    named = [
        (service, data["environment"][CREDENTIAL])
        for services in (services, overlay["services"])
        for service, data in services.items()
        if CREDENTIAL in (data.get("environment") or {})
    ]
    assert named == [("jobs", None)]


@pytest.mark.parametrize(
    ("capture", "level", "live", "refused"),
    [
        ("fd", None, False, False),
        ("no", None, False, True),
        ("tee-sys", None, False, True),
        ("fd", "INFO", False, True),
        ("fd", None, True, True),
    ],
)
def test_output_that_is_shown_before_it_is_redacted_is_refused(
    capture: str, level: str | None, live: bool, refused: bool
) -> None:
    option = SimpleNamespace(capture=capture, log_cli_level=level)
    config: Any = SimpleNamespace(option=option, getini=lambda _: live)
    if refused:
        with pytest.raises(pytest.fail.Exception, match="unredacted"):
            refuse_live_output(config)
    else:
        refuse_live_output(config)
