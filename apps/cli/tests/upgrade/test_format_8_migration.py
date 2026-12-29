"""mb upgrade from project format 7 to 8: no file changes but stack.yml, and each
place that DuckDB 2 may read in another way is listed for the agent."""

import json
from pathlib import Path

import pytest
import testkit
from typer.testing import CliRunner
from upgrade_support import CORE, commit, snapshot

from metrics_book.cli import app
from metrics_book.commands import upgrade
from metrics_book.upgrade.format_8 import (
    ARROW,
    CLIENT,
    MATCH,
    NAME,
    NOTICE,
    TRANSACTION,
    TRY,
    ZERO,
    describe,
    field_places,
    migrate,
    python_places,
    sql_places,
    transform_places,
)

MODEL = "transform/models/marts/fct_shares.sql"
FIELD = "semantic/models/shares.model.aml"
PIPELINE = "pipelines/shop/pipeline.py"


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    project = testkit.project(tmp_path / "project", "acme")
    monkeypatch.chdir(project)
    monkeypatch.setattr(upgrade, "real_check", lambda _: (0, "{}"))
    for file, text in {
        MODEL: "select\n  sold // days as share\nfrom {{ ref('fct_sales') }}\n",
        FIELD: "Model shares {\n  dimension a {\n"
        "    definition: @sql {{ #SOURCE.a }} % {{ #SOURCE.b }};;\n  }\n}\n",
        PIPELINE: "import duckdb\n\nrows = duckdb.connect().execute('x').arrow()\n",
    }.items():
        path = project / file
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    return project


@pytest.mark.parametrize(
    ("sql", "found"),
    [
        ("select a // b", f"`//` {ZERO}"),
        ("select a % (b - c)", f"`%` {ZERO}"),
        ("select a // 0", f"`//` {ZERO}"),
        ("select divide(a, coalesce(b, 0))", f"`divide()` {ZERO}"),
        ("select MOD(f(a, 7), b)", f"`MOD()` {ZERO}"),
        ("select mod(a, 100 - b)", f"`mod()` {ZERO}"),
        ("select divide(a, nullif(b, 0) - 1)", f"`divide()` {ZERO}"),
        ("select try( ln(a))", f"`try()` {TRY}"),
        ("select try(round(1 / sqrt(a), 2))", f"`try()` {TRY}"),
        ("select a ~ 'part'", f"`~` {MATCH}"),
        ("select a ~ '^one|two$'", f"`~` {MATCH}"),
        ("select a !~ pattern", f"`!~` {MATCH}"),
        ("select list_transform(l, x -> x + 1)", f"`->` {ARROW}"),
        ("select list_reduce(l, (x, y) -> x + y)", f"`->` {ARROW}"),
    ],
)
def test_sql_that_duckdb_2_reads_in_another_way_is_found(sql: str, found: str) -> None:
    assert list(sql_places(f"-- a % b\n{sql}")) == [(2, found)]


@pytest.mark.parametrize(
    "sql",
    [
        "select a // 100, a % 7, mod(a, 10), divide(a, 0.5)",
        "select a // nullif(b, 0), mod(a, nullif(f(b), 0) )",
        "select ln(a), try(cast(a as int)) + sqrt(b)",
        "select a ~ '^whole$', a ~ '^(?:one|two)$', a ~~ 'like%', a not like '%b%'",
        "select payload -> 'a', payload ->> 'b', f(payload -> 'c'), f(payload -> 0)",
        "select list_transform(l, lambda x: x + 1)",
        "{% if a % b %}{# a // b #}{{ x ~ y }}{% endif %}",
        "/* a // b */ select 'a % b', \"a % b\" from t",
    ],
)
def test_sql_that_means_the_same_is_left_out(sql: str) -> None:
    assert list(sql_places(sql)) == []


def test_a_macro_that_replaces_the_adapters_is_found() -> None:
    old = "(temporary, relation, compiled_code)"
    text = (
        f"\n{{% macro duckdb__create_table_as{old} -%}}\n{{% endmacro %}}\n"
        f"{{%- macro store_relation(\n    plugin\n) %}}{{% endmacro %}}\n"
        f"{{% macro my_create_table_as{old} %}}{{% endmacro %}}\n"
        "{% macro py_write_table(relation, table_options=none) %}{% endmacro %}\n"
        f"{{% macro duckdb__py_write_table{old} %}}{{% endmacro %}}\n"
        f"{{%+ macro create_table_as{old} +%}}{{% endmacro %}}\n"
    )
    found = dict(transform_places(text))
    assert sorted(found) == [2, 4, 10]
    assert "`duckdb__create_table_as`" in found[2]
    assert "table_options=none" in found[2]
    assert "wrote_sentinel=false" in found[4]


def test_only_the_sql_of_a_field_is_read() -> None:
    text = (
        "// 5 % 0\nModel shares {\n  description: 'a % b, https://example.com'\n"
        "  dimension a {\n    definition: @sql\n      s3_price({{ #SOURCE.a }})\n"
        "      + my_s3_price(1);;\n  }\n}\n"
    )
    assert list(field_places(text)) == [(6, f"`s3_price()` {NAME}")]


def test_calls_that_duckdbs_python_package_lost_are_found() -> None:
    text = (
        "import dlt, duckdb\n"
        "connection = duckdb.connect()\n"
        "one = connection.sql('select 1').fetchone()\n"
        "kept = connection.execute('select 1').fetchone()\n"
        "table = connection.execute('select 1').fetch_arrow_table()\n"
        "with dlt.current.pipeline().sql_client() as client:\n"
        "    pass\n"
        "batches = connection.execute('select 1').arrow()\n"
        "frame = connection.execute('select 1').pl()\n"
        "some = connection.query('select 1').fetchmany(2)\n"
        "fine = connection.sql('select 1').arrow(), duckdb.arrow(table)\n"
    )
    found = dict(python_places(text))
    assert sorted(found) == [3, 5, 6, 8, 9, 10]
    assert "connection.execute(...).fetchall()" in found[3]
    assert "to_arrow_table()" in found[5]
    assert found[6] == f"`sql_client()` {CLIENT}"
    assert "to_arrow_reader()" in found[8]
    # Another package's calls, and those of the module itself.
    for other in ("table = frame.arrow()\n", "service.query(x).execute()\n"):
        assert list(python_places(other)) == []
    module = "import duckdb as db\nkept = db.arrow(table)\ngone = db.arrow()\n"
    assert [line for line, _ in python_places(module)] == [3]


def test_a_transaction_of_a_pipeline_is_found() -> None:
    text = (
        "import duckdb\n"
        "connection.begin()\n"
        "connection.execute('BEGIN transaction')\n"
        "connection.query('begin')\n"
        # dlt rolls its own back, as it did before.
        "with client.begin_transaction(): pass\n"
        "connection.execute('select beginning from t')\n"
    )
    found = dict(python_places(text))
    assert sorted(found) == [2, 3, 4]
    assert all(TRANSACTION in reason for reason in found.values())
    assert list(python_places("session.begin()\n")) == []


def test_a_file_that_cannot_be_read_is_named(root: Path) -> None:
    (root / PIPELINE).write_text("def (")
    (root / MODEL).write_bytes("select a // b -- \xe6".encode("latin-1"))
    (root / FIELD).write_bytes(b"\xef\xbb\xbf" + (root / FIELD).read_bytes())
    report = migrate(root)
    assert report["files_unreadable"] == [MODEL, PIPELINE]
    assert f"look at {MODEL} yourself: it could not be read" in describe(report)
    places = report["places_to_check"]
    assert isinstance(places, list)
    assert FIELD in {each["file"] for each in places}


@pytest.mark.parametrize("builds", ["duckdb", "bigquery"])
def test_nothing_changes_but_the_format(root: Path, builds: str) -> None:
    stack = root / "stack.yml"
    text = stack.read_text()
    assert "type: duckdb" in text
    stack.write_text(
        text.replace("type: duckdb", f"type: {builds}").replace(
            "format: 8", "format: 7"
        )
    )
    before = snapshot(root)

    report = migrate(root)

    after = snapshot(root)
    assert "format: 8" in stack.read_text()
    assert {file for file in after if after[file] != before.get(file)} == {"stack.yml"}
    places = report["places_to_check"]
    assert isinstance(places, list)
    # A cloud warehouse runs its own SQL; DuckDB serves the fields all the same.
    ours = [each["file"] for each in places if each["file"] in (MODEL, FIELD, PIPELINE)]
    assert ours == ([MODEL] if builds == "duckdb" else []) + [FIELD, PIPELINE]
    [field] = [each for each in places if each["file"] == FIELD]
    assert field["line"] == 3
    assert field["found"] == "definition: @sql {{ #SOURCE.a }} % {{ #SOURCE.b }};;"
    lines = describe(report)
    assert f"look at {FIELD}:3: `%` {ZERO}: {field['found']}" in lines
    assert lines[-1] == NOTICE


def test_mb_upgrade_lists_the_places(root: Path) -> None:
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace("format: 8", "format: 7"))
    commit(root)
    result = CliRunner().invoke(app, ["upgrade", CORE, "--json"])
    assert result.exit_code == 0, result.output
    [migrated] = json.loads(result.output)["migrated"]
    assert migrated["from_format"] == 7
    assert MODEL in {each["file"] for each in migrated["places_to_check"]}
    assert migrated["notice"] == NOTICE
