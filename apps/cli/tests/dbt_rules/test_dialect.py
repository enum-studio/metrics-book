import io
import json
import shutil
from contextlib import redirect_stdout
from pathlib import Path

import pytest
from dbt_rules_support import write_project

from metrics_book.dbt_rules.dialect import (
    main,
    project_refusals,
    sql_refusals,
    table_name_refusals,
)
from metrics_book.output.refusal import Refusal

DIALECTS = ("bigquery", "snowflake")
SAMPLES = {
    "strftime": "select strftime(order_date, '%Y') from orders",
    "list_value": "select list_value(1, 2)",
    "list_aggregate": "select list_aggregate(items, 'sum') from orders",
    "epoch_ms": "select epoch_ms(123)",
    "read_parquet": "select * from read_parquet('orders.parquet')",
    "try_cast": "select try_cast(value as integer) from orders",
    "exclude": "select * exclude (order_id) from orders",
    "colon_cast": "select order_id::integer from orders",
    "ilike": "select order_id from orders where status ilike 'open'",
    "count_if": "select count_if(is_open) from orders",
    "bool_and": "select bool_and(is_open) from orders",
    "qualify": "select order_id, row_number() over (order by order_id) as n "
    "from orders qualify n = 1",
    "any_value": "select any_value(order_id) from orders",
}
ALWAYS_REFUSED = {
    "strftime",
    "list_value",
    "list_aggregate",
    "epoch_ms",
    "read_parquet",
    "bool_and",
}


# The whole example project compiles in one dbt child. On a busy machine that
# can take longer than the product's 60 second bound, which would turn every
# dialect finding into dbt_child_timeout; the bound itself is proven below.
COMPILE_SECONDS = "900"


def run_dialect(root: Path, dialect: str) -> list[Refusal]:
    output = io.StringIO()
    with redirect_stdout(output):
        assert (
            main(
                [
                    "--json",
                    "--dialect",
                    dialect,
                    "--timeout-seconds",
                    COMPILE_SECONDS,
                    str(root / "transform"),
                    str(root / "transform/models/probe_strftime.sql"),
                ]
            )
            == 1
        )
    document = json.loads(output.getvalue())
    return [Refusal(**item) for item in document["refusals"]]


def write_probes(root: Path) -> None:
    for name, sql in SAMPLES.items():
        (root / f"transform/models/probe_{name}.sql").write_text(sql)
    tests = root / "transform/tests"
    tests.mkdir(exist_ok=True)
    (tests / "probe_function.sql").write_text(SAMPLES["strftime"])
    (root / "semantic").mkdir(exist_ok=True)
    (root / "semantic/probe.aml").write_text(
        "Model probe_bad { table_name: 'other.orders' }\n"
        "Model probe_good { table_name: 'marts.orders' }"
    )


@pytest.fixture(scope="module", params=DIALECTS)
def compiled(
    request: pytest.FixtureRequest, tmp_path_factory: pytest.TempPathFactory
) -> tuple[str, list[Refusal]]:
    # The whole example project with the probes added, one compile per dialect:
    # bigquery refuses the most, and snowflake is the only one that compiles the
    # example's snowflake__ macros.
    root = tmp_path_factory.mktemp(f"ecommerce_{request.param}")
    source = Path(__file__).resolve().parents[4] / "examples/ecommerce"
    shutil.copytree(
        source / "transform",
        root / "transform",
        ignore=shutil.ignore_patterns("target", "logs"),
    )
    shutil.copytree(source / "semantic", root / "semantic")
    write_probes(root)
    return request.param, run_dialect(root, request.param)


def test_strftime_is_refused_with_its_file(compiled: tuple[str, list[Refusal]]) -> None:
    _, refusals = compiled
    found = [
        item
        for item in refusals
        if item.field.endswith("probe_strftime.sql:probe_strftime")
    ]
    assert any(
        item.code == "dialect_function" and item.value == "STRFTIME" for item in found
    )


def test_compiled_samples(compiled: tuple[str, list[Refusal]]) -> None:
    # One item per dialect, not per sample, keeps the compile on one worker.
    dialect, refusals = compiled
    wrong: dict[str, list[Refusal]] = {}
    for name in SAMPLES:
        found = [
            item
            for item in refusals
            if item.field.endswith(f"probe_{name}.sql:probe_{name}")
        ]
        refused = name in ALWAYS_REFUSED or (
            dialect == "bigquery" and name not in {"qualify", "any_value"}
        )
        if bool(found) != refused:
            wrong[name] = found
        assert all(item.rule and item.suggestion for item in found), name
    assert wrong == {}


def test_ecommerce_raises_no_refusal_beyond_the_probes(
    compiled: tuple[str, list[Refusal]],
) -> None:
    _, refusals = compiled
    unexpected = [item for item in refusals if "probe_" not in item.field]
    assert not unexpected, "\n".join(str(item) for item in unexpected)


def test_singular_tests_are_compiled(compiled: tuple[str, list[Refusal]]) -> None:
    _, refusals = compiled
    assert any(
        "tests/probe_function.sql" in item.field and item.code == "dialect_function"
        for item in refusals
    )


@pytest.mark.parametrize("dialect", DIALECTS)
@pytest.mark.parametrize(
    "sql",
    [
        "select created_at at time zone 'UTC' from orders",
        "select cast(value as double precision) from orders",
        "select cast(value as varchar) from orders",
        "select * from 'orders.parquet'",
        "select * from orders join 'other.parquet' on true",
        "select date_trunc('month', order_date) from orders",
        "select cast(amount as decimal(18, 4)) from orders",
    ],
)
def test_syntax(sql: str, dialect: str) -> None:
    refusals = sql_refusals(sql, dialect, "models/orders.sql:orders")
    assert bool(refusals) == (dialect == "bigquery" or "at time zone" in sql)


@pytest.mark.parametrize("dialect", DIALECTS)
def test_tokens_and_parse_errors(dialect: str) -> None:
    assert not sql_refusals(
        "with orders(id) as (select 1) "
        "select id, 'strftime(x)' from orders -- strftime(x)\n",
        dialect,
        "orders",
    )
    assert not sql_refusals("select custom.my_function(1)", dialect, "orders")
    assert not sql_refusals(
        "select 1 where true and (false or true)", dialect, "orders"
    )
    assert not sql_refusals(
        "select id from orders where not exists (select 1 from orders as o)",
        dialect,
        "orders",
    )
    assert sql_refusals("select (", dialect, "orders")[0].code == "dialect_parse"
    assert "bool_and_of" in str(
        sql_refusals(SAMPLES["bool_and"], dialect, "orders")[0].suggestion
    )


def test_a_dialect_with_no_vendor_function_list_is_silent(
    capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    assert main(["--dialect", "duckdb", str(tmp_path)]) == 0
    assert capsys.readouterr().out == ""


def test_json_and_table_names(compiled: tuple[str, list[Refusal]]) -> None:
    _, refusals = compiled
    found = [item for item in refusals if item.code == "dialect_table_name"]
    assert len(found) == 1
    assert found[0].value == "other.orders"
    assert found[0].field.endswith("probe.aml:probe_bad")


def test_table_names_read_relationships_across_the_semantic_folder(
    tmp_path: Path,
) -> None:
    semantic = tmp_path / "semantic"
    semantic.mkdir()
    (semantic / "order_rate.relationship.aml").write_text(
        "Relationship order_rate {\n  type: 'many_to_one'\n"
        "  from: r(orders.rate_id)\n  to: r(rates.rate_id)\n}\n"
    )
    (semantic / "orders.model.aml").write_text(
        "Model orders {\n  type: 'table'\n  table_name: 'raw.orders'\n}\n"
    )
    (semantic / "sales.dataset.aml").write_text(
        "Dataset sales {\n  models: [orders, rates]\n"
        "  relationships: [relationship(order_rate, true)]\n}\n"
    )

    [refusal] = table_name_refusals(semantic, "duckdb")

    assert refusal.code == "dialect_table_name"
    assert refusal.field == f"{semantic / 'orders.model.aml'}:orders"
    assert refusal.value == "raw.orders"


def test_missing_adapter(tmp_path: Path) -> None:
    refusal = project_refusals(tmp_path, "uninstalled_adapter")[0]
    assert refusal.code == "dialect_adapter_missing"
    assert refusal.suggestion == "uv tool install 'metrics-book[uninstalled_adapter]'"


@pytest.mark.parametrize("parent_exits", [False, True])
def test_harness_timeout_refuses_and_ends_descendants(
    tmp_path: Path, parent_exits: bool
) -> None:
    import sys
    import time

    import psutil

    from metrics_book.dbt_rules.harness import Harness, HarnessTimeoutError

    marker = tmp_path / "child_pid"
    child = "import time; time.sleep(30)"
    parent = (
        "import subprocess, sys, time; from pathlib import Path; "
        "child = subprocess.Popen([sys.executable, '-c', sys.argv[2]]); "
        "Path(sys.argv[1]).write_text(str(child.pid))"
    )
    if not parent_exits:
        parent += "; time.sleep(30)"
    harness = Harness(tmp_path, tmp_path, {}, timeout_seconds=1)
    with pytest.raises(HarnessTimeoutError) as raised:
        harness.run([sys.executable, "-c", parent, str(marker), child], what="lint")
    assert raised.value.refusal.code == "dbt_child_timeout"
    assert raised.value.refusal.value == 1
    child_pid = int(marker.read_text())
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline:
        # Dead but not reaped is ended. A runner test that started a step on this
        # pytest worker made the worker adopt orphans, and it reaps none.
        try:
            if psutil.Process(child_pid).status() == psutil.STATUS_ZOMBIE:
                break
        except psutil.NoSuchProcess:
            break
        time.sleep(0.02)
    else:
        pytest.fail("The timed-out child left its descendant running")


def test_lint_timeout_is_a_json_refusal(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:

    from metrics_book.checks.tools import CONFIG
    from metrics_book.dbt_rules.lint import main as lint

    project = write_project(tmp_path, {"models/orders.sql": "select 1 as order_id"})
    assert (
        lint(
            [
                "--config",
                f"{CONFIG}/sqlfluff.cfg",
                "--dialect",
                "bigquery",
                "--timeout-seconds",
                "0.01",
                "--json",
                str(project),
            ]
        )
        == 1
    )
    refusal = json.loads(capsys.readouterr().out)["refusals"][0]
    assert refusal["code"] == "dbt_child_timeout"
    assert refusal["value"] == 0.01
    assert refusal["field"] and refusal["rule"] and refusal["suggestion"]


@pytest.mark.parametrize("dialect", DIALECTS)
def test_compiled_lint_renders_with_its_adapter_and_keeps_rules_and_paths(
    dialect: str,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:

    from metrics_book.checks.tools import CONFIG
    from metrics_book.dbt_rules.lint import main as lint

    # The adapter renders offline: a proxy that answers nothing is never reached.
    for name in ("HTTPS_PROXY", "HTTP_PROXY"):
        monkeypatch.setenv(name, "http://127.0.0.1:9")
    monkeypatch.setenv("NO_PROXY", "")
    config = tmp_path / "lint.cfg"
    config.write_text(
        (CONFIG / "sqlfluff.cfg")
        .read_text()
        .replace("rules = AL01", "rules = LT01, CP01, JJ01, AL01")
        + "\n[sqlfluff:rules:capitalisation.keywords]\ncapitalisation_policy = upper\n"
    )
    project = write_project(
        tmp_path / "project",
        {
            "models/good.sql": "{{projected()}}",
            "macros/projected.sql": "{% macro projected() %}"
            "SeLeCt   1 as order_id{% endmacro %}",
            "models/bad.sql": "select 1 as order_id where 1 <> 2",
            "models/unsupplied.sql": "select 1 as order_id where 2 <> 3",
            "tests/singular.sql": "select 1 as order_id where 3 <> 4",
            # Compiles only under the dialect's own adapter, so a wrong adapter
            # fails the compile and nothing is linted.
            "models/adapter.sql": "{% if target.type not in "
            "['bigquery', 'snowflake'] %}"
            "{{ exceptions.raise_compiler_error('Wrong adapter') }}{% endif %}\n"
            "select 1 as order_id\n",
        },
    )
    assert (
        lint(
            [
                "--config",
                str(config),
                "--dialect",
                dialect,
                str(project / "models/good.sql"),
                str(project / "models/bad.sql"),
                str(project / "tests/singular.sql"),
            ]
        )
        == 1
    )
    output = capsys.readouterr().out
    assert "CV01" in output and str(project / "models/bad.sql") in output
    assert str(project / "tests/singular.sql") in output
    # Every node of the project is linted, supplied or not (lint.py header).
    assert str(project / "models/unsupplied.sql") in output
    assert "Wrong adapter" not in output and "compile error" not in output
    assert str(project / "models/adapter.sql") not in output
    assert all(code not in output for code in ("LT01", "CP01", "JJ01"))


@pytest.mark.parametrize("seconds", ["0", "-1", "nan", "inf"])
def test_lint_timeout_must_be_finite_and_positive(seconds: str, tmp_path: Path) -> None:
    from metrics_book.dbt_rules.lint import main as lint

    with pytest.raises(SystemExit) as raised:
        lint(
            [
                "--config",
                str(tmp_path),
                "--dialect",
                "duckdb",
                "--timeout-seconds",
                seconds,
                str(tmp_path),
            ]
        )
    assert raised.value.code == 2


@pytest.mark.parametrize("seconds", ["0", "-1", "nan", "inf"])
def test_dialect_timeout_must_be_finite_and_positive(
    seconds: str, tmp_path: Path
) -> None:
    with pytest.raises(SystemExit) as raised:
        main(["--dialect", "bigquery", "--timeout-seconds", seconds, str(tmp_path)])
    assert raised.value.code == 2


def test_dialect_bounds_each_child_at_60_seconds_by_default(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.dbt_rules import dialect

    write_project(tmp_path, {})
    bounds: list[float] = []

    def refusals(project: Path, name: str, timeout_seconds: float) -> list[Refusal]:
        bounds.append(timeout_seconds)
        return []

    monkeypatch.setattr(dialect, "project_refusals", refusals)
    assert main(["--dialect", "bigquery", str(tmp_path)]) == 0
    assert bounds == [60.0]


def test_dialect_timeout_bounds_the_real_dbt_child(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = write_project(tmp_path, {"models/orders.sql": "select 1 as order_id"})
    assert (
        main(
            [
                "--json",
                "--dialect",
                "bigquery",
                "--timeout-seconds",
                "0.01",
                str(project),
            ]
        )
        == 1
    )
    refusal = json.loads(capsys.readouterr().out)["refusals"][0]
    assert refusal["code"] == "dbt_child_timeout"
    assert refusal["value"] == 0.01
