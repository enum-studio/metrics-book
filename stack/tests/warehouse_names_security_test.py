import json
import re
from pathlib import Path
from uuid import uuid4

import pytest

from metrics_book_runner import warehouses
from metrics_book_runner.sync_destination import _stage_refusal
from metrics_book_runner.warehouses.duckdb import DuckdbWarehouse

ROOT = Path(__file__).resolve().parents[2]
ALLOWLIST = (
    "apps/cli/src/metrics_book/schemas/stack.schema.json",
    "apps/cli/src/metrics_book/secrets/core.yml",
    "apps/cli/src/metrics_book/project/warehouse_traits.yml",
    "apps/cli/src/metrics_book/dbt_rules/dialect.py",
    "apps/cli/src/metrics_book/dbt_rules/dialect_functions/bigquery.txt",
    "apps/cli/src/metrics_book/dbt_rules/dialect_functions/snowflake.txt",
    "apps/cli/src/metrics_book/anfra_check/dialect.py",
    "stack/project/jobs.Dockerfile",
    "apps/cli/src/metrics_book/dev/shipped/project/jobs.Dockerfile",
    # These bundled standards document the portable forms and the storage
    # layout for each warehouse.
    "apps/cli/src/metrics_book/assets/standards/sql.md",
    "apps/cli/src/metrics_book/assets/standards/performance.md",
    # dbt_project_evaluator's own per-adapter column types, which a project's
    # dbt_project.yml must set; vars cannot call dbt's type macros.
    "apps/cli/src/metrics_book/assets/project/transform_dbt_project.yml",
)
# Core dbt macro files that carry one SQL body per warehouse through
# adapter.dispatch (docs/decisions/infra_boundaries.md, "Portable dbt macros
# dispatch per warehouse"). Only the dispatch macro definitions are removed
# before the name search, and the type-comparison scan reads the whole file.
DISPATCH_MACRO_FILES = ("apps/cli/src/metrics_book/assets/project/json_values.sql",)
DISPATCH_MACRO_DEFINITION = re.compile(
    rb"{%[-+]?\s*macro\s+(?:bigquery|snowflake|duckdb|postgres)__\w+"
)
# Files exempt from the bigquery and snowflake name search only. The
# type-comparison scan still reads them, so their pinned lines below bite.
NAME_SEARCH_ALLOWLIST = ("apps/cli/src/metrics_book/dbt_profile.py",)
# Narrow exceptions for comparisons against "duckdb" or "postgres", each pinned
# to the exact text of the lines it may match, so a new switch in the same file
# is still caught. Each is a real rule 11 gap reported for follow-up.
TYPE_COMPARISON_ALLOWLIST = {
    # The dbt profile writer's own --warehouse choice picks which profile to write.
    "apps/cli/src/metrics_book/dbt_profile.py": (
        'if arguments.warehouse == "duckdb":',
    ),
    # A dbt pre-hook macro that runs only where dbt's adapter is DuckDB.
    "apps/cli/src/metrics_book/assets/project/profiling.sql": (
        '{%- if target.type == "duckdb"',
    ),
    # The agent eval harness ships only a DuckDB fixture.
    "apps/cli/src/metrics_book/agent_evals/grading.py": (
        'if stack.warehouse.type != "duckdb":',
    ),
    # mb check's dbt rules read a project's dbt models for the adapter they are
    # built with: on duckdb a mart is a DuckLake table, so `sorted_by` orders it,
    # `partition_by` is not its key, and only `table` or `incremental` serve.
    # The CLI holds no warehouse connection and cannot import the runner's
    # warehouses package.
    "apps/cli/src/metrics_book/dbt_rules/rules.py": (
        'or (adapter == "duckdb" and node.get("config", {}).get("sorted_by"))',
        'if adapter == "duckdb":',
        'adapter != "duckdb"',
    ),
    # The format 3 to 4 migration rewrites a project's files: the first two
    # lines are the exact format 3 template text it replaces, the third picks
    # the DuckLake key rename for a project built on duckdb. The old text is
    # spelled in pieces so test_external_marts_gone does not match this file.
    "apps/cli/src/metrics_book/upgrade/format_4.py": (
        "- rewrites the exact value `\"{{ 'external'"
        + " if target.type == 'duckdb' else",
        "EXTERNAL = \"{{ 'external'" + " if target.type == 'duckdb' else 'table' }}\"",
        'duckdb = _warehouse_type(root) == "duckdb"',
    ),
}
TYPE_COMPARISON = re.compile(
    rb"""(?:type|warehouse|kind|adapter)\w*(?:\s*\([^()\n]*\))?\s*(?:==|!=|\bnot\s+in\b|\bin\b)\s*[(\[{]?\s*["'](?:duckdb|postgres)["']"""
    rb"""|["'](?:duckdb|postgres)["']\s*(?:==|!=|\bnot\s+in\b|\bin\b)""",
    re.IGNORECASE,
)
# A generated copy of warehouses/publish_materialization.json, kept equal by
# sync_assets.py --check and the test below, read generically by the CLI. It is exempt
# only while its bytes equal that source. The second check is
# apps/cli/tests/init/test_assets.py::test_every_asset_equals_its_source_in_the_core.
COPY = "apps/cli/src/metrics_book/assets/publish_materialization.json"
COPY_SOURCE = (
    "stack/runner/src/metrics_book_runner/warehouses/publish_materialization.json"
)


@pytest.mark.parametrize("materialization", [None, "table", "external"])
def test_sync_support_uses_the_runner_publish_contract(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, materialization: str | None
) -> None:
    contract = tmp_path / "publish_materialization.json"
    contract.write_text(
        json.dumps({"future": materialization, "duckdb": "unsupported"})
    )
    monkeypatch.setattr(warehouses, "__file__", str(tmp_path / "__init__.py"))
    warehouse = DuckdbWarehouse(build_path=tmp_path / "build", marts=tmp_path)
    with pytest.raises(warehouses.WarehouseRefusal) as caught:
        warehouses.require_sync_supported(warehouse)
    assert caught.value.code == "sync_warehouse_unsupported"
    warehouse.type = "future"
    warehouses.require_sync_supported(warehouse)


@pytest.mark.parametrize(
    "content,error_type",
    [
        (None, "FileNotFoundError"),
        ("{", "JSONDecodeError"),
        ("[]", "ValueError"),
        ("null", "ValueError"),
        ('{"duckdb": "unknown"}', "ValueError"),
        ('{"duckdb": []}', "ValueError"),
        ('{"duckdb": {}}', "ValueError"),
        ('{"duckdb": true}', "ValueError"),
        ('{"duckdb": 1}', "ValueError"),
        ('{"duckdb": "external", "future": "unknown"}', "ValueError"),
        (r'"\xff"', "JSONDecodeError"),
    ],
)
def test_bad_publish_contract_refuses_cleanly(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    content: str | None,
    error_type: str,
) -> None:
    if content is not None:
        (tmp_path / "publish_materialization.json").write_text(content)
    monkeypatch.setattr(warehouses, "__file__", str(tmp_path / "__init__.py"))
    warehouse = DuckdbWarehouse(build_path=tmp_path / "build", marts=tmp_path)
    with pytest.raises(warehouses.WarehouseRefusal) as caught:
        warehouses.require_sync_supported(warehouse)
    staged = _stage_refusal(caught.value)
    assert staged.code == caught.value.code == "sync.unavailable"
    assert staged.field == caught.value.field == "publish_materialization.json"
    assert staged.value == caught.value.value == error_type
    assert (
        staged.suggestion
        == caught.value.suggestion
        == ("Reinstall the pinned core with its shipped publish contract.")
    )
    assert "Remove the sync" not in staged.suggestion


@pytest.mark.parametrize("content", [None, "{", "[]", "{}", '{"duckdb": []}'])
def test_publish_validates_contract_before_store_writes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, content: str | None
) -> None:
    if content is not None:
        (tmp_path / "publish_materialization.json").write_text(content)
    monkeypatch.setattr(warehouses, "__file__", str(tmp_path / "__init__.py"))
    monkeypatch.setattr(warehouses.duckdb, "__file__", str(tmp_path / "duckdb.py"))
    warehouse = DuckdbWarehouse(build_path=tmp_path / "build", marts=tmp_path / "marts")
    before = set(tmp_path.rglob("*"))
    with pytest.raises(warehouses.WarehouseRefusal) as caught:
        warehouse.publish(str(uuid4()), empty=True, export_models=())
    assert (caught.value.code, caught.value.field) == (
        "project.unusable",
        "publish_materialization.json",
    )
    with pytest.raises(warehouses.WarehouseRefusal) as contract:
        warehouses.publish_contract(warehouse.type, code="project.unusable")
    assert contract.value.code == caught.value.code
    for attribute in ("field", "value", "rule", "suggestion"):
        assert getattr(caught.value, attribute) == getattr(contract.value, attribute)
    assert set(tmp_path.rglob("*")) == before


def warehouse_name_hits(root: Path) -> list[str]:
    hits = []
    areas = ["stack/runner/src", "apps/api/src", "apps/cli/src"]
    if (root / "apps/web").exists():
        areas.append("apps/web/src")
    for area in areas:
        source = root / area
        assert source.is_dir(), f"Missing source area: {area}"
        for path in sorted(source.rglob("*")):
            relative = path.relative_to(root).as_posix()
            if (
                not path.is_file()
                or path.suffix == ".pyc"
                or relative.startswith(
                    "stack/runner/src/metrics_book_runner/warehouses/"
                )
                or relative in ALLOWLIST
                or (
                    relative == COPY
                    and path.read_bytes() == (root / COPY_SOURCE).read_bytes()
                )
            ):
                continue
            content = path.read_bytes()
            searched = (
                DISPATCH_MACRO_DEFINITION.sub(b"", content)
                if relative in DISPATCH_MACRO_FILES
                else content
            )
            names_found = relative not in NAME_SEARCH_ALLOWLIST and re.search(
                rb"bigquery|snowflake", searched, re.IGNORECASE
            )
            if names_found or any(
                line_of(content, match.start())
                not in TYPE_COMPARISON_ALLOWLIST.get(relative, ())
                for match in TYPE_COMPARISON.finditer(content)
            ):
                hits.append(relative)
    return hits


def line_of(content: bytes, offset: int) -> str:
    """The stripped text of the line holding offset."""
    start = content.rfind(b"\n", 0, offset) + 1
    end = content.find(b"\n", offset)
    return content[start : None if end < 0 else end].decode(errors="replace").strip()


def test_warehouse_names_stay_inside_the_boundary() -> None:
    assert warehouse_name_hits(ROOT) == []


@pytest.mark.parametrize(
    "payload",
    [
        "BigQuery",
        "SNOWFLAKE",
        "WAREHOUSE_BIGQUERY_CREDENTIALS_JSON",
        "snowflake_driver",
    ],
)
def test_guard_finds_names_in_each_source_tree(tmp_path: Path, payload: str) -> None:
    for area in ("stack/runner/src", "apps/api/src", "apps/web/src", "apps/cli/src"):
        path = tmp_path / area / "nested" / "deeper" / "leak.py"
        path.parent.mkdir(parents=True)
        path.write_text(payload)
    assert len(warehouse_name_hits(tmp_path)) == 4


@pytest.mark.parametrize(
    "missing", ["stack/runner/src", "apps/api/src", "apps/web/src", "apps/cli/src"]
)
def test_missing_scan_area_is_a_failure(tmp_path: Path, missing: str) -> None:
    (tmp_path / missing).parent.mkdir(parents=True, exist_ok=True)
    for area in ("stack/runner/src", "apps/api/src", "apps/web/src", "apps/cli/src"):
        if area != missing:
            (tmp_path / area).mkdir(parents=True)
    with pytest.raises(AssertionError, match="Missing source area"):
        warehouse_name_hits(tmp_path)


def test_web_is_optional_until_its_app_exists(tmp_path: Path) -> None:
    for area in ("stack/runner/src", "apps/api/src", "apps/cli/src"):
        (tmp_path / area).mkdir(parents=True)
    assert warehouse_name_hits(tmp_path) == []
    (tmp_path / "apps/web").mkdir()
    with pytest.raises(AssertionError, match="Missing source area: apps/web/src"):
        warehouse_name_hits(tmp_path)


def test_exemptions_do_not_cover_siblings(tmp_path: Path) -> None:
    for area in ("stack/runner/src", "apps/api/src", "apps/web/src", "apps/cli/src"):
        (tmp_path / area).mkdir(parents=True)
    paths = [
        "apps/cli/src/metrics_book/assets/standards/nested/leak.py",
        "apps/cli/src/metrics_book/dbt_rules/dialect_functions/nested/leak.py",
    ]
    for relative in paths:
        path = tmp_path / relative
        path.parent.mkdir(parents=True)
        path.write_text("bigquery snowflake")
    assert warehouse_name_hits(tmp_path) == paths


def test_generated_copy_is_exempt_only_while_equal_to_its_source(
    tmp_path: Path,
) -> None:
    for area in ("stack/runner/src", "apps/api/src", "apps/web/src", "apps/cli/src"):
        (tmp_path / area).mkdir(parents=True)
    source = tmp_path / COPY_SOURCE
    source.parent.mkdir(parents=True, exist_ok=True)
    source.write_text('{"bigquery": "unsupported"}')
    copy = tmp_path / COPY
    copy.parent.mkdir(parents=True)
    copy.write_text('{"bigquery": "unsupported"}')
    sibling = copy.with_name("other.json")
    assert warehouse_name_hits(tmp_path) == []
    copy.write_text('{"bigquery": "supported"}')
    sibling.write_text('{"bigquery": "unsupported"}')
    assert warehouse_name_hits(tmp_path) == [
        sibling.relative_to(tmp_path).as_posix(),
        COPY,
    ]


@pytest.mark.parametrize(
    "payload",
    [
        'if warehouse.type == "postgres":',
        "if project.stack.warehouse.type != 'duckdb':",
        'if kind in ("duckdb", "x"):',
        'if "postgres" == name:',
        "if adapter.type() == 'postgres':",
        "if 'duckdb' in target.type:",
        "if 'postgres' not in target.type:",
        'if adapter == "duckdb":',
        'or (adapter != "postgres" and sorted_by)',
        'duckdb = _warehouse_type(root) == "duckdb"',
    ],
)
def test_guard_finds_type_comparisons(tmp_path: Path, payload: str) -> None:
    for area in ("stack/runner/src", "apps/api/src", "apps/web/src", "apps/cli/src"):
        (tmp_path / area).mkdir(parents=True)
    leak = tmp_path / "apps/cli/src/leak.py"
    leak.write_text(payload)
    assert warehouse_name_hits(tmp_path) == ["apps/cli/src/leak.py"]


def test_an_exempt_file_is_exempt_only_on_its_pinned_line(tmp_path: Path) -> None:
    for area in ("stack/runner/src", "apps/api/src", "apps/web/src", "apps/cli/src"):
        (tmp_path / area).mkdir(parents=True)
    relative = "apps/cli/src/metrics_book/agent_evals/grading.py"
    (line,) = TYPE_COMPARISON_ALLOWLIST[relative]
    path = tmp_path / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"    {line}\n        pass\n")
    assert warehouse_name_hits(tmp_path) == []
    path.write_text(f"    {line}\n    if warehouse.type == 'postgres':\n")
    assert warehouse_name_hits(tmp_path) == [relative]


@pytest.mark.parametrize("relative", sorted(TYPE_COMPARISON_ALLOWLIST))
def test_each_pinned_exemption_still_names_a_line_of_its_file(relative: str) -> None:
    lines = {line.strip() for line in (ROOT / relative).read_text().splitlines()}
    for pinned in TYPE_COMPARISON_ALLOWLIST[relative]:
        # A pin that no longer names a comparison, or a line of its file, is dead.
        assert pinned in lines
        assert TYPE_COMPARISON.search(pinned.encode())


def test_a_name_search_exempt_file_still_gets_the_type_comparison_scan(
    tmp_path: Path,
) -> None:
    for area in ("stack/runner/src", "apps/api/src", "apps/web/src", "apps/cli/src"):
        (tmp_path / area).mkdir(parents=True)
    relative = NAME_SEARCH_ALLOWLIST[0]
    (line,) = TYPE_COMPARISON_ALLOWLIST[relative]
    path = tmp_path / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"    {line}\n    kind = 'bigquery'\n")
    assert warehouse_name_hits(tmp_path) == []
    path.write_text(f"    {line}\n    if warehouse.type == 'postgres':\n")
    assert warehouse_name_hits(tmp_path) == [relative]


@pytest.mark.parametrize(
    "added",
    [
        "{% if target.type == 'snowflake' %}x{% endif %}",
        "{% if adapter.type() == 'postgres' %}x{% endif %}",
        "{% if target.type == 'duckdb' %}x{% endif %}",
        "{% set note = 'snowflake' %}",
        "{% macro helper_for_snowflake() %}{% endmacro %}",
    ],
)
def test_a_dispatch_macro_file_is_exempt_only_for_dispatch_macro_names(
    tmp_path: Path, added: str
) -> None:
    # docs/decisions/infra_boundaries.md: portable dbt macros dispatch per
    # warehouse. Their macro names are the boundary; a switch or any other
    # warehouse name in the file is still a hit.
    for area in ("stack/runner/src", "apps/api/src", "apps/web/src", "apps/cli/src"):
        (tmp_path / area).mkdir(parents=True)
    relative = DISPATCH_MACRO_FILES[0]
    shipped = (ROOT / relative).read_text()
    path = tmp_path / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(shipped)
    assert warehouse_name_hits(tmp_path) == []
    path.write_text(f"{shipped}\n{added}\n")
    assert warehouse_name_hits(tmp_path) == [relative]
