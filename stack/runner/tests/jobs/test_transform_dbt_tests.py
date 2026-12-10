"""record_tests: one dbt_test_result row per test attached to one model, from
the run_results.json and manifest.json of a real dbt build of the fixture
project, and 90 days of them kept."""

import json
import shutil
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

import psycopg
import pytest
from jobs_support import Runs, set_net_sales
from runner_support import SECRET_VALUE
from testkit.postgres import Database

from metrics_book_runner.artifacts import ArtifactError
from metrics_book_runner.context import JobContext, StepFailed, StepResult
from metrics_book_runner.jobs import transform

# On top of the fixture's one singular test on fct_orders: generic tests on
# both models, one that warns, a singular test that errors with the secret in
# its message, one that reads both models, and a test on a source, which errors
# because nothing loaded it.
SCHEMA = """
version: 2
sources:
  - name: shop
    schema: raw_shop
    tables:
      - name: orders
        columns:
          - name: order_id
            data_tests: [not_null]
models:
  - name: stg_orders
    columns:
      - name: order_id
        data_tests: [unique, not_null]
  - name: fct_orders
    columns:
      - name: order_id
        data_tests:
          - relationships:
              arguments:
                to: ref('stg_orders')
                field: order_id
          - accepted_values:
              arguments:
                values: ["o1"]
              config:
                severity: warn
"""
# The warehouse names the value it could not convert in its error message. In
# the filter, so no optimizer drops the cast; on fct_orders, so no failure
# upstream skips the other tests.
ERRORS = (
    'select order_id from {{{{ ref("fct_orders") }}}} '
    "where cast('{secret}{padding}' as integer) > 0"
)
BOTH_MODELS = """
select f.order_id
from {{ ref("fct_orders") }} as f
left join {{ ref("stg_orders") }} as s on s.order_id = f.order_id
where s.order_id is null
"""


class KeptTarget(JobContext):
    """Copies dbt's target/ out of the run's directory before transform
    removes it, whether the build passed or not."""

    kept = Path()

    def run_watched_step(
        self,
        name: str,
        kind: str,
        argv: Sequence[str],
        env: Mapping[str, str] | None = None,
        **options: Any,
    ) -> StepResult:
        try:
            return super().run_watched_step(name, kind, argv, env, **options)
        finally:
            if "--target-path" in argv:
                target = Path(argv[argv.index("--target-path") + 1])
                shutil.copytree(target, self.kept, dirs_exist_ok=True)


def write_tests(runs: Runs) -> None:
    transform_dir = runs.project.root / "transform"
    (transform_dir / "models" / "marts" / "tests.yml").write_text(SCHEMA)
    tests = transform_dir / "tests"
    (tests / "assert_fct_orders_converts.sql").write_text(
        ERRORS.format(secret=SECRET_VALUE, padding="x" * 600)
    )
    (tests / "assert_fct_orders_in_stg_orders.sql").write_text(BOTH_MODELS)


def build(runs: Runs, kept: Path) -> str:
    """A transform run of the fixture with the tests above; the net sales
    test fails, so dbt build fails after recording."""
    write_tests(runs)
    set_net_sales(runs.project, "-1")
    started = runs.start("transform")
    context = KeptTarget(
        connection=started.connection,
        run_id=started.run_id,
        project=started.project,
        warehouse=started.warehouse,
        git_sha=started.git_sha,
        args=started.args,
        secret_values=started.secret_values,
    )
    context.kept = kept
    with pytest.raises(StepFailed, match="dbt build exited with code 1"):
        transform.run(context)
    return context.run_id


def results(database: Database, run_id: str) -> dict[str, tuple[object, ...]]:
    """The run's results by test name, read as the api reads them."""
    with psycopg.connect(database.url("api_rw")) as connection:
        rows = connection.execute(
            "select test_id, model_id, status, failures, message, execution_ms "
            "from dbt_test_result where run_id = %s",
            (run_id,),
        ).fetchall()
    return {row[0].split(".")[2]: row[1:] for row in rows}


def test_transform_records_each_test_attached_to_one_model(
    runs: Runs, database: Database, tmp_path: Path
) -> None:
    run_id = build(runs, tmp_path / "target")

    recorded = results(database, run_id)
    by_test = {name: (model, status) for name, (model, status, *_) in recorded.items()}
    assert by_test == {
        "unique_stg_orders_order_id": ("dbt_model:stg_orders", "pass"),
        "not_null_stg_orders_order_id": ("dbt_model:stg_orders", "pass"),
        "relationships_fct_orders_order_id__order_id__ref_stg_orders_": (
            "dbt_model:fct_orders",
            "pass",
        ),
        "accepted_values_fct_orders_order_id__o1": ("dbt_model:fct_orders", "warn"),
        "assert_fct_orders_net_sales_not_negative": ("dbt_model:fct_orders", "fail"),
        "assert_fct_orders_converts": ("dbt_model:fct_orders", "error"),
    }
    # The source test and the test of both models ran, and are not recorded.
    run_results = json.loads((tmp_path / "target" / "run_results.json").read_text())
    ran = {result["unique_id"].split(".")[2] for result in run_results["results"]}
    assert {
        "source_not_null_shop_orders_order_id",
        "assert_fct_orders_in_stg_orders",
    } <= ran
    assert recorded["accepted_values_fct_orders_order_id__o1"][2] == 1
    assert recorded["assert_fct_orders_net_sales_not_negative"][2] == 2
    assert recorded["unique_stg_orders_order_id"][2] == 0
    assert all(
        isinstance(execution_ms, int) and execution_ms >= 0
        for *_, execution_ms in recorded.values()
    )
    # A warn and a fail keep dbt's fixed message. The error's database message
    # quotes a value from the query, so nothing of it is stored.
    assert recorded["accepted_values_fct_orders_order_id__o1"][3] == (
        "Got 1 result, configured to warn if != 0"
    )
    assert recorded["assert_fct_orders_net_sales_not_negative"][3] == (
        "Got 2 results, configured to fail if != 0"
    )
    assert recorded["assert_fct_orders_converts"][3] is None
    assert recorded["unique_stg_orders_order_id"][3] is None


def identity(text: str) -> str:
    return text


FIXED_FAIL = "Got 37 results, configured to fail if != 0"
FIXED_WARN = "Got 1 result, configured to warn if >10"


@pytest.mark.parametrize(
    ("status", "message", "stored"),
    [
        ("fail", FIXED_FAIL, FIXED_FAIL),
        ("warn", FIXED_WARN, FIXED_WARN),
        ("error", "Conversion Error: Could not convert 'alice@example.com'", None),
        ("fail", "Database Error: value 'alice@example.com' is not valid", None),
        ("fail", FIXED_FAIL + " for 'alice@example.com'", None),
        ("warn", FIXED_FAIL, None),
        ("skipped", FIXED_FAIL, None),
        ("pass", None, None),
    ],
)
def test_only_dbt_fixed_message_for_a_fail_or_warn_is_kept(
    status: str, message: str | None, stored: str | None
) -> None:
    assert transform.stored_message(status, message, identity) == stored


def test_a_nul_or_lone_surrogate_never_reaches_the_insert() -> None:
    assert (
        transform.stored_message(
            "fail", "Got 2 results,\x00 configured to fail if != 0\ud800", identity
        )
        == "Got 2 results, configured to fail if != 0"
    )
    assert transform.stored_message("error", "bad\x00\udfff", identity) is None


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_status_dbt_does_not_give_a_test_is_refused(
    runs: Runs, database: Database, tmp_path: Path
) -> None:
    build(runs, tmp_path / "target")
    target = tmp_path / "target"
    run_results = json.loads((target / "run_results.json").read_text())
    for result in run_results["results"]:
        if result["unique_id"].startswith("test."):
            result["status"] = "passed"
    (target / "run_results.json").write_text(json.dumps(run_results))
    context = runs.start("transform")

    with pytest.raises(ArtifactError, match="test status 'passed'"):
        transform.record_tests(context, tmp_path)

    assert results(database, context.run_id) == {}


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_results_older_than_90_days_go_except_each_tests_newest(
    runs: Runs, database: Database, tmp_path: Path
) -> None:
    first = build(runs, tmp_path / "target")
    built = sorted(results(database, first))
    renamed = "test.runner_fixture.renamed.1"
    with psycopg.connect(database.url("migrator"), autocommit=True) as owner:
        owner.execute(
            "update dbt_test_result set recorded_at = now() - interval '100 days' "
            "where run_id = %s",
            (first,),
        )
        older = runs.start("transform").run_id
        recent = runs.start("transform").run_id
        # A test the project no longer builds: two old results, and a recent
        # result of another.
        owner.execute(
            "insert into dbt_test_result (run_id, test_id, model_id, status, "
            "execution_ms, recorded_at) values "
            "(%s, %s, 'dbt_model:fct_orders', 'pass', 1, now() - interval '120 days'), "
            "(%s, %s, 'dbt_model:fct_orders', 'fail', 1, now() - interval '110 days'), "
            "(%s, 'test.runner_fixture.other.2', 'dbt_model:fct_orders', 'fail', 1, "
            "now() - interval '20 days')",
            (older, renamed, first, renamed, recent),
        )
    context = runs.start("transform")

    transform.record_tests(context, tmp_path)

    with psycopg.connect(database.url("api_rw")) as connection:
        kept = connection.execute(
            "select run_id::text, test_id from dbt_test_result "
            "order by recorded_at, test_id"
        ).fetchall()
    # Each test built again lost its old result; the test no longer built
    # keeps its newest; a result inside 90 days stays.
    assert kept[:2] == [(first, renamed), (recent, "test.runner_fixture.other.2")]
    assert [run for run, _ in kept[2:]] == [context.run_id] * 6
    assert sorted(test_id.split(".")[2] for _, test_id in kept[2:]) == built


@pytest.mark.parametrize("job_project", ["duckdb"], indirect=True)
def test_a_bench_run_records_no_results(
    runs: Runs, database: Database, tmp_path: Path
) -> None:
    """A bench run's results would be the newest, which retention keeps, and
    the api never shows them."""
    build(runs, tmp_path / "target")
    started = runs.start("transform")
    bench = JobContext(
        connection=started.connection,
        run_id=started.run_id,
        project=started.project,
        warehouse=started.warehouse,
        git_sha=started.git_sha,
        args=started.args,
        secret_values=started.secret_values,
        benchmark_environment={},
    )

    transform.record_tests(bench, tmp_path)

    assert results(database, bench.run_id) == {}
