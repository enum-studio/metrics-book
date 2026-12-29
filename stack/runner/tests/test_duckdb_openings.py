"""Every opening of DuckDB carries the options of `metrics_book.duckdb_open`.

They keep answers right on a DuckDB with duckdb/duckdb#29456, so an opening without
them can publish or show a wrong number with no error.
"""

import ast
import re
from pathlib import Path

import duckdb
import pytest
import yaml

from metrics_book import duckdb_open
from metrics_book.dbt_profile import duckdb_target, stand_in_target
from metrics_book_runner.warehouses import (
    anfra_limits,
    lake_catalog_child,
    lake_step,
    raw_lake_step,
    serve_tables_child,
)

ROOT = Path(__file__).resolve().parents[3]
SOURCES = ("apps/cli/src", "stack/runner/src", "stack/agent_evals", "templates")
OPENER = ROOT / "apps/cli/src/metrics_book/duckdb_open.py"
# Each runs by its path as another user and imports nothing of the project.
STANDALONE = (lake_catalog_child, lake_step, raw_lake_step, serve_tables_child)
CREDENTIALS = {"DuckDbCredentials", "DuckLakeCredentials"}
# What the source may take from the duckdb module, beside its exceptions. Most other
# names open the module's own connection, without the options and with every thread.
# extract_statements opens it too, but runs none of the statements it splits.
FROM_THE_MODULE = {
    "ColumnExpression",
    "ConstantExpression",
    "DuckDBPyConnection",
    "DuckDBPyRelation",
    "FunctionExpression",
    "StatementType",
    "Value",
    "__version__",
    "connect",
    "extract_statements",
    "sqltypes",
}


def spreads_options(call: ast.Call) -> bool:
    """Whether the call's own config ends in **OPTIONS, which nothing then undoes."""
    configs = [item.value for item in call.keywords if item.arg == "config"]
    if not configs or not isinstance(configs[0], ast.Dict) or not configs[0].keys:
        return False
    key, value = configs[0].keys[-1], configs[0].values[-1]
    return key is None and ast.unparse(value) == "OPTIONS"


def may_be_taken(name: str) -> bool:
    return name in FROM_THE_MODULE or name.endswith(("Error", "Exception"))


def is_bare(node: ast.AST, scopes: list[ast.FunctionDef]) -> bool:
    if isinstance(node, ast.ImportFrom):
        # connect under another name would not be seen below.
        return node.module == "duckdb" and any(
            item.name == "connect" or not may_be_taken(item.name) for item in node.names
        )
    if isinstance(node, ast.Attribute):
        return ast.unparse(node.value) == "duckdb" and not may_be_taken(node.attr)
    if isinstance(node, ast.Import):
        return any(name.name == "duckdb" and name.asname for name in node.names)
    if isinstance(node, ast.Constant):
        # A later `set` or `pragma` replaces the whole list, and `reset` empties it.
        text = node.value if isinstance(node.value, str) else ""
        taken_back = (
            r"\s*(set|reset|pragma)\s+((global|session)\s+)?disabled_optimizers"
        )
        return bool(re.match(taken_back, text.lower())) and (
            duckdb_open.RIGHT_ANSWERS.get("disabled_optimizers", "") not in text
        )
    if not isinstance(node, ast.Call):
        return False
    called = ast.unparse(node.func)
    if called == "duckdb.connect":
        return ":default:" in ast.unparse(node) or not spreads_options(node)
    if called.endswith(("DuckDBPyType", ".struct_type", ".map_type")):
        # A type written as text is read on the module's own connection.
        given = [
            value
            for item in node.args
            for value in (item.values if isinstance(item, ast.Dict) else [item])
        ]
        return any(isinstance(item, ast.Constant) for item in given)
    if any(
        item.arg == "destination" and ast.unparse(item.value) == "'duckdb'"
        for item in node.keywords
    ):
        return True
    if called.split(".")[-1] in {"duckdb", "DuckdbDestination", "DucklakeDestination"}:
        # A path or a string has dlt open the file with nothing set.
        given = [*node.args[:1], *(i.value for i in node.keywords if i.arg is not None)]
        return not any(
            re.search(r"credentials|connection", ast.unparse(item)) for item in given
        )
    if called.split(".")[0] in CREDENTIALS:
        line = node.lineno
        around = [s for s in scopes if s.lineno <= line <= (s.end_lineno or 0)]
        return not any("duckdb_open.OPTIONS" in ast.unparse(s) for s in around)
    return False


def bare_openings(source: str) -> list[int]:
    """The lines of source that open DuckDB without OPTIONS, have dlt do so, or take
    the options back."""
    tree = ast.parse(source)
    scopes = [node for node in ast.walk(tree) if isinstance(node, ast.FunctionDef)]
    return [
        node.lineno
        for node in ast.walk(tree)
        if is_bare(node, scopes) and isinstance(node, ast.stmt | ast.expr)
    ]


@pytest.mark.parametrize(
    ("source", "found"),
    [
        ("duckdb.connect()", [1]),
        ("duckdb.connect(path, config={'threads': 1})", [1]),
        ("duckdb.connect(config={**OPTIONS, **settings})", [1]),
        ("duckdb.connect(config={'threads': 1, **OPTIONS})", []),
        ("duckdb_open.connect(path)", []),
        ("import duckdb as other", [1]),
        ("from duckdb import connect", [1]),
        ("duckdb.sql('select 1')", [1]),
        ("duckdb.struct_type({'a': kind})", [1]),
        ("duckdb.extract_statements(text)", []),
        ("run = duckdb.sql", [1]),
        ("duckdb.default_connection()", [1]),
        ("duckdb.connect(':default:', config={**OPTIONS})", [1]),
        ("from duckdb import struct_type", [1]),
        ("from duckdb import *", [1]),
        ("from duckdb import DuckDBPyConnection", []),
        ("connection.struct_type({'a': 'VARCHAR'})", [1]),
        ("duckdb.sqltypes.DuckDBPyType('INTEGER')", [1]),
        ("connection.struct_type({'a': duckdb.sqltypes.VARCHAR})", []),
        ("run(\"set disabled_optimizers = 'join_order'\")", [1]),
        ("run(\"set disabled_optimizers = 'statistics_propagation,x'\")", []),
        ("run(\"pragma disabled_optimizers='join_order'\")", [1]),
        ("run('reset disabled_optimizers')", [1]),
        ("dlt.pipeline(destination='duckdb')", [1]),
        ("dlt.destinations.duckdb(str(path))", [1]),
        ("dlt.destinations.duckdb(path)", [1]),
        ("dlt.destinations.duckdb(credentials=connection)", []),
        ("def load():\n    DuckDbCredentials(path)", [2]),
        (
            "def load():\n    held = DuckDbCredentials(path)\n"
            "    held.global_config = dict(duckdb_open.OPTIONS)",
            [],
        ),
    ],
)
def test_the_scan_finds_a_bare_opening(source: str, found: list[int]) -> None:
    assert bare_openings(source) == found


def test_every_opening_in_the_source_carries_the_options() -> None:
    files = [
        path
        for folder in SOURCES
        for path in sorted((ROOT / folder).rglob("*.py"))
        if path != OPENER and not {"tests", "node_modules"} & set(path.parts)
    ]
    texts = {path: path.read_text() for path in files}
    assert sum("duckdb_open.connect(" in text for text in texts.values()) > 10
    assert [
        f"{path.relative_to(ROOT)}:{line}"
        for path, text in texts.items()
        for line in bare_openings(text)
    ] == []


def test_the_standalone_children_hold_the_same_options() -> None:
    for child in STANDALONE:
        assert child.OPTIONS == duckdb_open.OPTIONS, child.__name__


def test_a_connection_keeps_the_options_whatever_its_caller_sets(
    tmp_path: Path,
) -> None:
    path = str(tmp_path / "some.duckdb")
    duckdb_open.connect(path).close()
    others = dict.fromkeys(duckdb_open.OPTIONS, "")
    with duckdb_open.connect(path, read_only=True, config=others) as connection:
        for name, value in duckdb_open.OPTIONS.items():
            query = "select current_setting(?)"
            assert connection.execute(query, [name]).fetchone() == (value,)
            assert connection.cursor().execute(query, [name]).fetchone() == (value,)


def test_dbt_and_anfra_open_with_the_options(tmp_path: Path) -> None:
    dockerfile = (ROOT / "stack/project/jobs.Dockerfile").read_text()
    [parsed] = [line for line in dockerfile.splitlines() if "type: duckdb" in line]
    for name, value in duckdb_open.OPTIONS.items():
        for target in (duckdb_target(tmp_path / "b.duckdb"), stand_in_target("duckdb")):
            options = target["config_options"]
            assert isinstance(options, dict)
            assert options[name] == value
        assert f"{name}: {str(value).lower()}" in parsed
    for name, value in duckdb_open.RIGHT_ANSWERS.items():
        assert f"&{name}={value}" in anfra_limits.OPENED
    # Compose replaces a running anfra when the label changes, and DuckDB refuses a
    # file that is still open with other options.
    services = yaml.safe_load((ROOT / "stack/compose.yml").read_text())["services"]
    assert services["anfra"]["labels"]["io.metricsbook.duckdb_options"] == ",".join(
        f"{name}={value}" for name, value in duckdb_open.RIGHT_ANSWERS.items()
    )


# Written out, not built from the constants: these are in manifests on real hosts.
@pytest.mark.parametrize(
    "opened",
    [
        "?access_mode=read_only",
        "?access_mode=read_only&disabled_optimizers=statistics_propagation",
    ],
)
def test_a_manifest_of_an_older_core_still_reads(opened: str) -> None:
    """Until the next start or publish writes the options of this one into it."""
    limits = (
        "&memory_limit=512MiB&temp_directory=/tmp/anfra_scratch/a-run"
        "&max_temp_directory_size=5120MiB"
    )
    assert anfra_limits.split(f"/data/x.duckdb{opened}") == ("/data/x.duckdb", None)
    path = f"/data/x.duckdb{opened}{limits}"
    assert anfra_limits.split(path) == ("/data/x.duckdb", "a-run")
    written = anfra_limits.options("next", path)
    assert written == anfra_limits.OPENED + limits.replace("a-run", "next")


TABLES = """
create table facts as
    select (i % 3)::integer as k, (i % 7)::bigint as x from range(50000) as t(i);
create table days as
    select * from (values (0, date '2026-01-01'), (1, date '2026-02-01')) as v(k, day);
"""
# Right on every version: 0 + 1 + ... + 6 sums to 21 in every seven rows, so each
# of the three groups sums to about 50,000, and the join matches no day.
ASKED = """
select f.k from facts as f
left join (select * from days where day >= date '2030-01-01') as d on d.k = f.k
group by f.k having sum(f.x) > 1000 order by f.k
"""


def test_the_options_give_the_right_answer_and_are_still_needed(
    tmp_path: Path,
) -> None:
    path = str(tmp_path / "facts.duckdb")
    with duckdb.connect(path) as connection:
        connection.execute(TABLES)
    with duckdb_open.connect(path, read_only=True) as connection:
        assert connection.execute(ASKED).fetchall() == [(0,), (1,), (2,)]
    with duckdb.connect(path, read_only=True) as connection:
        bare = connection.execute(ASKED).fetchall()
    assert bare == [], (
        "This DuckDB answers right without the options (duckdb/duckdb#29456 is "
        "fixed): empty RIGHT_ANSWERS in metrics_book.duckdb_open."
    )
