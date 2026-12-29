"""Every reader of warehouse.type says which question it asks: where dbt builds,
which is warehouse.type, or where anfra reads, which is always DuckDB
(docs/specs/2026-12-23-build-in-cloud-serve-duckdb.md, D1)."""

import ast
from collections.abc import Iterator
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
SOURCES = {
    "cli": "apps/cli/src/metrics_book",
    "runner": "stack/runner/src/metrics_book_runner",
}

# Why a reader may read the type or take the config, and the readers as
# file::function under the package's source.
READERS: dict[str, tuple[str, ...]] = {
    "where dbt builds: the dialect the agent evals lint": (
        "cli/agent_evals/grading.py::lint_dialect",
    ),
    "where dbt builds: `store: lake`, and whether the type can build": (
        "cli/checks/project_files.py::main",
    ),
    "where dbt builds: the dialect of sqlfluff and dbt_dialect": (
        "cli/checks/registry.py::_with_sql_dialect",
    ),
    "where dbt builds: the words an app's feed model may not use as a column": (
        "cli/app_backends/feed_models.py::_warehouse",
    ),
    "where dbt builds: the adapter whose columns and keys the rules read": (
        "cli/dbt_rules/rules.py::_warehouse",
    ),
    "where dbt builds: the jobs image's stand-in dbt profile": (
        "cli/dev/images.py::_project_layer_commands",
    ),
    "where dbt builds: the jobs image's extra": ("cli/dev/images.py::core_images",),
    "where dbt builds: refuses a type that cannot build": (
        "cli/dev/images.py::validate_project_build",
        "cli/dev/stack.py::up",
    ),
    "where dbt builds: the models compile in its dialect": (
        "cli/model_domains_catalog.py::project_warehouse",
    ),
    "parses stack.yml into the config": ("cli/project/__init__.py::parse_stack",),
    "where dbt builds: the owner credential": ("cli/secrets/manifest.py::<module>",),
    "a migration reads what stack.yml held": (
        "cli/upgrade/format_4.py::_warehouse_type",
        "cli/upgrade/format_8.py::migrate",
    ),
    "a migration rewrites stack.yml's warehouse": (
        "cli/upgrade/stack_file.py::current_warehouse",
    ),
    "where dbt builds: the adapter of the dbt artifacts": (
        "runner/catalog/dbt.py::generate_artifacts",
    ),
    "where dbt builds: a kept parse belongs to one adapter": (
        "runner/dbt_parse.py::_key",
    ),
    "where dbt builds: what a child of the build inherits": (
        "runner/warehouses/__init__.py::child_environment",
    ),
    "picks the module of the type": (
        "runner/warehouses/__init__.py::load_warehouse",
        "runner/warehouses/__init__.py::warehouse_module",
    ),
    "reads one setting of the type": (
        "runner/warehouses/__init__.py::plain_setting",
        "runner/warehouses/__init__.py::threads",
    ),
    "syncs read files DuckDB serves": (
        "runner/warehouses/__init__.py::prepare_sync_inputs",
    ),
    "refuses a setting the type does not read": (
        "runner/warehouses/__init__.py::refuse_unknown_settings",
    ),
    "refuses a type with no module": (
        "runner/warehouses/__init__.py::refuse_unknown_type",
    ),
    "a benchmark keeps the project's type": (
        "runner/warehouses/__init__.py::settings_override",
    ),
    "where dbt builds: BigQuery's settings": (
        "runner/warehouses/bigquery.py::BigQueryWarehouse.__init__",
    ),
    "where dbt builds: the daily limit of what it bills": (
        "runner/warehouses/bigquery.py::BigQueryWarehouse._driver.admit_query",
        "runner/warehouses/bigquery.py::BigQueryWarehouse.reserve_copy",
        "runner/warehouses/bigquery_pipeline.py::monitor_bigquery_child",
        "runner/warehouses/snowflake.py::SnowflakeWarehouse._driver.admit_query",
        "runner/warehouses/snowflake_pipeline.py::monitor_snowflake_child",
    ),
    "where dbt builds: dbt's profile": (
        "runner/warehouses/bigquery.py::BigQueryWarehouse.dbt_target",
        "runner/warehouses/snowflake.py::SnowflakeWarehouse.dbt_target",
    ),
    "where dbt builds: makes the build warehouse": (
        "runner/warehouses/bigquery.py::warehouse",
        "runner/warehouses/snowflake.py::warehouse",
    ),
    "where dbt builds: records what a build billed": (
        "runner/warehouses/bigquery_pipeline.py::monitor_bigquery_child.telemetry",
        "runner/warehouses/snowflake_pipeline.py::monitor_snowflake_child.telemetry",
    ),
    "the sample's own build": (
        "runner/warehouses/duckdb.py::DuckdbWarehouse.benchmark_environment",
    ),
    "the served side asks its own publish contract": (
        "runner/warehouses/duckdb.py::DuckdbWarehouse.publish",
    ),
    "DuckDB's own publish setting": ("runner/warehouses/duckdb.py::export_max_bytes",),
    "makes the warehouse that serves": ("runner/warehouses/duckdb.py::warehouse",),
    "joins the warehouse that builds with the DuckDB that serves": (
        "runner/warehouses/cloud_build.py::CloudBuildWarehouse.__init__",
        "runner/warehouses/cloud_build.py::serve_half",
    ),
    "where dbt builds: bench is refused there": (
        "runner/warehouses/snowflake.py::SnowflakeWarehouse._benchmark_refusal",
    ),
}
LISTED = {reader for group in READERS.values() for reader in group}


def _reads_type(node: ast.AST, configs: set[str], in_warehouses: bool) -> bool:
    """Whether node is warehouse.type, config.type of a WarehouseConfig, a
    warehouse's own self.type, or the same read of a parsed stack.yml."""
    if isinstance(node, ast.Attribute) and node.attr == "type":
        base = node.value
        name = base.attr if isinstance(base, ast.Attribute) else None
        if isinstance(base, ast.Name):
            name = base.id
            if name in configs or (name == "self" and in_warehouses):
                return True
        return name is not None and name.endswith("warehouse")
    if isinstance(node, ast.Subscript):
        of, key = node.value, node.slice
    elif (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "get"
        and node.args
    ):
        of, key = node.func.value, node.args[0]
    else:
        return False
    return (
        isinstance(key, ast.Constant)
        and key.value == "type"
        and "warehouse" in ast.unparse(of)
    )


def _configs(function: ast.FunctionDef | ast.AsyncFunctionDef) -> set[str]:
    """The parameters of function that are a WarehouseConfig."""
    arguments = function.args
    return {
        each.arg
        for each in (
            *arguments.posonlyargs,
            *arguments.args,
            *arguments.kwonlyargs,
            arguments.vararg,
            arguments.kwarg,
        )
        if each is not None
        and each.annotation is not None
        and "WarehouseConfig" in ast.unparse(each.annotation)
    }


def readers(source: str, path: str) -> set[str]:
    in_warehouses = "/warehouses/" in path
    found: set[str] = set()

    def visit(node: ast.AST, names: tuple[str, ...], configs: set[str]) -> None:
        if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef | ast.ClassDef):
            names = (*names, node.name)
            if not isinstance(node, ast.ClassDef):
                own = _configs(node)
                if own:
                    found.add(f"{path}::{'.'.join(names)}")
                configs = configs | own
        if _reads_type(node, configs, in_warehouses):
            found.add(f"{path}::{'.'.join(names) or '<module>'}")
        for child in ast.iter_child_nodes(node):
            visit(child, names, configs)

    visit(ast.parse(source), (), set())
    return found


def _sources() -> Iterator[tuple[str, str]]:
    for name, tree in SOURCES.items():
        for file in sorted((ROOT / tree).rglob("*.py")):
            relative = file.relative_to(ROOT / tree).as_posix()
            # assets/ and dev/shipped/ are generated copies.
            if not relative.startswith(("assets/", "dev/shipped/")):
                yield file.read_text(), f"{name}/{relative}"


def test_every_reader_of_the_warehouse_type_is_listed() -> None:
    found = set().union(*(readers(source, path) for source, path in _sources()))
    assert sorted(found - LISTED) == [], (
        "a new reader of warehouse.type chooses: where dbt builds is the type, "
        "where anfra reads is SERVING_WAREHOUSE; list it in READERS with why"
    )
    assert sorted(LISTED - found) == [], "these readers are gone"


def test_each_way_of_reading_the_type_is_found() -> None:
    source = """
def a(stack):
    return stack.warehouse.type
def b(config: WarehouseConfig):
    return 1
def c(document):
    return document["warehouse"]["type"], document["warehouse"].get("type")
class D:
    def e(self):
        return self.type
def f(node):
    return node.type, node["type"]
"""
    assert readers(source, "x/warehouses/y.py") == {
        f"x/warehouses/y.py::{name}" for name in ("a", "b", "c", "D.e")
    }
