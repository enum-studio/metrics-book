"""A restricted domain's data never reaches another domain's dataset through a
read the resolver cannot follow (docs/specs/2026-11-29-access-by-domain.md,
decisions 3 and 5; security rechecks of phases 1 and 2, M1).

Every probe here is refused by `mb check` (`check_root`) and by the api build
stage (`model_domains_catalog`), which share one resolver
(`project/sql_reads.py`): a table function that reads a relation by name, one
that runs SQL from a string, a file reader, and an unqualified name that only a
CTE of another scope shadows. The harmless table functions, a CTE in its own
scope and a lateral subquery over an outer alias pass, and so does the example
project with a restricted domain.
"""

import json
import shutil
from pathlib import Path
from typing import Any

import pytest
from testkit.cache import CHECKOUT

from metrics_book.assets import ASSETS
from metrics_book.checks.domains import (
    ManifestUnavailableError,
    check_root,
    dbt_manifest,
)
from metrics_book.image_dbt import compile_inputs, compiled_models
from metrics_book.model_domains_catalog import (
    COMPILED_FILE,
    MANIFEST,
    ExposedError,
    model_domains_catalog,
)
from metrics_book.output import codes
from metrics_book.project.model_domains import restricted_by_node
from metrics_book.project.sql_reads import (
    HARMLESS_TABLE_FUNCTIONS,
    READS_PATH,
    RUNS_SQL,
    TABLE_FUNCTION,
    sql_reads,
)

FIXTURE = CHECKOUT / "stack/testkit/fixtures/restricted_domains"
EXAMPLE = CHECKOUT / "examples/ecommerce"
SALES = "semantic/sales.dataset.aml"
ORDERS = "semantic/orders.model.aml"
FRAGMENT_FIELD = "semantic/orders.model.aml:model orders:@sql"


def _copy(target: Path) -> Path:
    """The fixture, with the policies mb init copies, which enforce a restriction."""
    shutil.copytree(FIXTURE, target)
    shutil.copytree(ASSETS / "project/access/policies", target / "access/policies")
    return target


def _compile_and_decide(root: Path, state: Path) -> dict[str, object]:
    """The two builds: the jobs image compiles the models, the api image decides."""
    record = compiled_models(root, compile_inputs(root))
    compiled = state / COMPILED_FILE
    compiled.write_text(json.dumps(record))
    return model_domains_catalog(root, compiled=compiled)


def _codes(findings: list[dict[str, object]]) -> set[tuple[object, object, object]]:
    return {(each["code"], each["field"], each["value"]) for each in findings}


def _build(root: Path, manifest: dict[str, Any]) -> list[tuple[str, str, object]]:
    """What the build stage refuses on this manifest, sorted."""
    (root / MANIFEST).parent.mkdir(parents=True, exist_ok=True)
    (root / MANIFEST).write_text(json.dumps(manifest))
    with pytest.raises(ExposedError) as raised:
        model_domains_catalog(root)
    return sorted((each.code, each.field, each.value) for each in raised.value.problems)


# The resolver itself, on both warehouses' dialects.
@pytest.mark.parametrize("dialect", ["duckdb", "postgres"])
@pytest.mark.parametrize(
    ("sql", "function", "refused"),
    [
        ("select * from query_table('marts.pay_lines')", "query_table", RUNS_SQL),
        ("select * from query_table('h' || 'r.salaries')", "query_table", RUNS_SQL),
        ("select * from query('select * from hr.salaries')", "query", RUNS_SQL),
        (
            "select (select max(amount) from query_table('marts.pay_lines'))",
            "query_table",
            RUNS_SQL,
        ),
        ("select query_to_xml('select 1', true, false, '')", "query_to_xml", RUNS_SQL),
        (
            "select table_to_xml('marts.pay_lines', true, false, '')",
            "table_to_xml",
            RUNS_SQL,
        ),
        ("select cursor_to_xml('c', 10, true, false, '')", "cursor_to_xml", RUNS_SQL),
        ("select * from read_parquet('/data/pay.parquet')", "read_parquet", READS_PATH),
        ("select * from read_csv_auto('/data/pay.csv')", "read_csv_auto", READS_PATH),
        ("select * from parquet_scan('/data/pay')", "parquet_scan", TABLE_FUNCTION),
        ("select * from dblink('db', 'select 1') as t(a int)", "dblink", RUNS_SQL),
        (
            "select * from crosstab('select 1', 'select 2') as t(a text, b int)",
            "crosstab",
            RUNS_SQL,
        ),
        (
            "select * from connectby('marts.pay_lines', 'id', 'parent', '1', 0)"
            " as t(k text, p text, l int)",
            "connectby",
            RUNS_SQL,
        ),
    ],
)
def test_a_function_that_reads_what_the_resolver_cannot_see_is_refused(
    dialect: str, sql: str, function: str, refused: str
) -> None:
    reads = sql_reads(sql, dialect)

    assert reads is not None
    assert [(each.function, each.refused) for each in reads] == [(function, refused)]


@pytest.mark.parametrize("dialect", ["duckdb", "postgres"])
@pytest.mark.parametrize(
    "sql",
    [
        # A CTE named after the relation, defined after the CTE that reads it.
        "with a as (select * from pay_lines), pay_lines as (select 1) select * from a",
        # A CTE that reads a relation of its own name.
        "with pay_lines as (select * from pay_lines) select * from pay_lines",
        # A CTE of a sibling subquery does not shadow this scope's name.
        "select (with pay_lines as (select 1) select 1) "
        "+ (select max(amount) from pay_lines)",
    ],
)
def test_an_unqualified_name_a_cte_of_another_scope_shadows_is_a_relation(
    dialect: str, sql: str
) -> None:
    reads = sql_reads(sql, dialect)

    assert reads is not None
    assert [(each.function, each.name) for each in reads] == [(None, "pay_lines")]


@pytest.mark.parametrize("dialect", ["duckdb", "postgres"])
@pytest.mark.parametrize(
    "sql",
    [
        "select * from range(3)",
        "select * from generate_series(1, 3)",
        "select * from unnest(array[1, 2]) as u(v)",
        "select unnest(array[1, 2]) as v",
        "select * from main.orders as o, lateral (select o.id * 2 as doubled) as l",
        "select * from main.orders as o cross join lateral unnest(o.items) as u(v)",
        "with pay as (select * from main.orders) select * from pay",
        "with recursive n(i) as (select 1 union all select i + 1 from n where i < 3) "
        "select * from n",
    ],
)
def test_harmless_functions_own_scope_ctes_and_lateral_subqueries_are_not_refused(
    dialect: str, sql: str
) -> None:
    reads = sql_reads(sql, dialect)

    assert reads is not None
    assert [each for each in reads if each.refused] == []
    assert {each.schema for each in reads if each.function is None} <= {"main"}
    assert {each.function for each in reads if each.function} <= (
        HARMLESS_TABLE_FUNCTIONS
    )


# Sales models that read people's pay through what dbt records no edge for and
# the resolver cannot follow. Each is refused as an unresolved relation.
PROBES = {
    "probe_query_table": "select * from query_table('marts.pay_lines')\n",
    "probe_query_table_concat": "select * from query_table('h' || 'r.salaries')\n",
    "probe_query_table_jinja": (
        'select * from query_table({{ "\'main" ~ ".pay_lines\'" }})\n'
    ),
    "probe_query": "select * from query('select * from ' || 'main.pay_lines')\n",
    "probe_read_parquet": (
        "select * from read_parquet('/data/marts/pay_lines.parquet')\n"
    ),
    "probe_cte_sibling": (
        "with a as (select * from pay_lines), pay_lines as (select 1 as amount)\n"
        "select * from a\n"
    ),
    "probe_cte_self": (
        "with pay_lines as (select * from pay_lines) select * from pay_lines\n"
    ),
}
# Sales models that read nothing restricted: none is refused.
HARMLESS = {
    "ok_range": "select * from range(3)\n",
    "ok_series": "select * from generate_series(1, 3)\n",
    "ok_unnest": "select unnest([1, 2]) as v\n",
    "ok_lateral": (
        "select o.*, l.doubled from {{ ref('fct_orders') }} as o,\n"
        "lateral (select o.id * 2 as doubled) as l\n"
    ),
    "ok_cte": (
        "with orders as (select * from {{ source('shop', 'orders') }})\n"
        "select * from orders\n"
    ),
}


def _probed(root: Path) -> Path:
    for name, sql in {**PROBES, **HARMLESS}.items():
        (root / f"transform/models/sales/{name}.sql").write_text(sql)
    return root


@pytest.fixture(scope="module")
def probed(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, dict[str, Any]]:
    root = _probed(_copy(tmp_path_factory.mktemp("probed") / "project"))
    return root, dict(dbt_manifest(root / "transform"))


def test_every_probe_model_is_refused_by_check_and_build(
    probed: tuple[Path, dict[str, Any]], tmp_path: Path
) -> None:
    root, manifest = probed

    found = check_root(root, manifest)

    unresolved = {
        str(each["field"]).removesuffix(":compiled_code")
        for each in found
        if each["code"] == codes.DOMAINS_UNRESOLVED_RELATION
    }
    assert unresolved == {f"dbt_model:{name}" for name in PROBES}
    assert not [
        each
        for each in found
        if any(str(each["field"]).startswith(f"dbt_model:{name}") for name in HARMLESS)
    ]
    # The build compiles the project itself and refuses exactly the same.
    with pytest.raises(ExposedError) as raised:
        _compile_and_decide(root, tmp_path)
    assert sorted((each.code, each.field) for each in raised.value.problems) == sorted(
        (each["code"], each["field"]) for each in found
    )


@pytest.mark.parametrize("name", sorted(PROBES))
def test_a_refused_probe_names_the_function_or_relation_and_a_passing_fix(
    probed: tuple[Path, dict[str, Any]], name: str
) -> None:
    root, manifest = probed
    [found] = [
        each
        for each in check_root(root, manifest)
        if each["field"] == f"dbt_model:{name}:compiled_code"
    ]

    assert found["code"] == codes.DOMAINS_UNRESOLVED_RELATION
    assert str(found["file"]).endswith(f"transform/models/sales/{name}.sql")
    assert "ref(" in str(found["suggestion"]) or "source(" in str(found["suggestion"])
    if name.startswith("probe_cte"):
        assert found["value"] == "pay_lines"
    else:
        assert "(" in str(found["value"])


def test_the_fixed_probe_reads_through_ref_and_carries_the_restriction(
    tmp_path: Path,
) -> None:
    """The suggestion, applied: the read goes through ref(), so it travels and a
    sales dataset that exposes it is refused, until the dataset moves."""
    root = _copy(tmp_path / "project")
    model = root / "transform/models/sales/probe_query_table.sql"
    model.write_text("select * from {{ ref('fct_pay') }}\n")
    manifest = dict(dbt_manifest(root / "transform"))

    assert check_root(root, manifest) == []
    assert restricted_by_node(manifest, {"people"})["dbt_model:probe_query_table"] == [
        "people"
    ]


def _fragments(root: Path, *sqls: str) -> Path:
    """Dimensions of the served orders model, one per @sql fragment."""
    path = root / ORDERS
    dimensions = "".join(
        f"  dimension probe_{index} {{\n    label: 'Probe {index}'\n"
        f"    type: 'number'\n    definition: @sql {sql};;\n  }}\n"
        for index, sql in enumerate(sqls)
    )
    path.write_text(
        path.read_text().replace("  dimension id {", f"{dimensions}  dimension id {{")
    )
    return path


@pytest.fixture(scope="module")
def parsed(tmp_path_factory: pytest.TempPathFactory) -> dict[str, Any]:
    root = _copy(tmp_path_factory.mktemp("fragments") / "project")
    return dict(dbt_manifest(root / "transform"))


# AML @sql fragments of a sales model that read people's pay. anfra runs each
# inside the sales dataset's queries, on a connection that reads every mart.
U = codes.DOMAINS_UNRESOLVED_RELATION
FRAGMENTS = {
    # The function is refused, and the restricted mart its string names too.
    "(select max(amount) from query_table('marts.pay_lines'))": [
        (U, "QUERY_TABLE('marts.pay_lines')"),
        (codes.DOMAINS_RESTRICTED_EXPOSED, "marts.pay_lines"),
    ],
    "(select max(amount) from query_table('h' || 'r.salaries'))": [
        (U, "QUERY_TABLE('h' || 'r.salaries')")
    ],
    "(select max(amount) from query('select amount from ' || 'x'))": [
        (U, "QUERY('select amount from ' || 'x')")
    ],
    "(with pay_lines as (select 1 as amount) select max(amount) from pay_lines)"
    " + (select max(amount) from pay_lines)": [(U, "pay_lines")],
    "(select max(amount) from read_parquet('/data/pay.parquet'))": [
        (U, "READ_PARQUET('/data/pay.parquet')")
    ],
}
EXPECTED = sorted(
    (code, FRAGMENT_FIELD, value) for each in FRAGMENTS.values() for code, value in each
)


def test_every_aml_fragment_probe_is_refused_by_check_and_build(
    tmp_path: Path, parsed: dict[str, Any]
) -> None:
    root = _copy(tmp_path / "project")
    path = _fragments(root, *FRAGMENTS)

    found = check_root(root, parsed)

    assert sorted(_codes(found)) == EXPECTED
    assert _build(root, parsed) == EXPECTED
    # The suggestion: read only the model's own columns. Then it passes.
    text = path.read_text()
    for sql in FRAGMENTS:
        text = text.replace(sql, "{{ #SOURCE.id }}")
    path.write_text(text)
    assert check_root(root, parsed) == []


@pytest.mark.parametrize(
    ("sql", "value"),
    [
        # A restricted mart named in a string a function reads.
        ("query_table('marts.pay_lines')", "marts.pay_lines"),
        ("(select count(*) from query('select * from hr.salaries'))", "hr.salaries"),
    ],
)
def test_a_fragment_naming_a_restricted_relation_in_a_string_is_exposed(
    tmp_path: Path, parsed: dict[str, Any], sql: str, value: str
) -> None:
    root = _copy(tmp_path / "project")
    _fragments(root, sql)

    found = check_root(root, parsed)

    assert (codes.DOMAINS_RESTRICTED_EXPOSED, FRAGMENT_FIELD, value) in _codes(found)
    assert any("people" in str(each["rule"]) for each in found)


@pytest.mark.parametrize(
    "sql",
    [
        "query_to_xml('select amount from marts.pay_lines', true, false, '')",
        "table_to_xml('marts.pay_lines', true, false, '')",
        "cursor_to_xml('pay', 10, true, false, '')",
    ],
)
def test_postgres_xml_readers_in_a_fragment_are_refused(
    tmp_path: Path, parsed: dict[str, Any], sql: str
) -> None:
    root = _copy(tmp_path / "project")
    _fragments(root, f"length({sql}::text)")
    manifest = {
        **parsed,
        "metadata": {**parsed["metadata"], "adapter_type": "postgres"},
    }

    found = check_root(root, manifest)

    assert codes.DOMAINS_UNRESOLVED_RELATION in {each["code"] for each in found}
    assert any(
        "runs SQL or reads a table named in a string" in str(each["rule"])
        for each in found
    )


def test_a_fragment_that_does_not_parse_is_refused_until_it_does(
    tmp_path: Path, parsed: dict[str, Any]
) -> None:
    root = _copy(tmp_path / "project")
    path = _fragments(root, "(select max(amount from")

    [found] = check_root(root, parsed)

    assert found["code"] == codes.DOMAINS_UNRESOLVED_RELATION
    assert found["field"] == FRAGMENT_FIELD
    assert "does not parse" in str(found["rule"])
    # The suggestion: an expression over the model's own columns.
    path.write_text(
        path.read_text().replace("(select max(amount from", "{{ #SOURCE.id }}")
    )
    assert check_root(root, parsed) == []


def test_compiled_sql_that_does_not_parse_is_refused_by_check_and_build(
    tmp_path: Path,
) -> None:
    root = _copy(tmp_path / "project")
    model = root / "transform/models/sales/unparsed.sql"
    model.write_text("select * from {{ source('shop', 'orders') }} where ((\n")
    manifest = dict(dbt_manifest(root / "transform"))

    [found] = check_root(root, manifest)

    assert found["code"] == codes.DOMAINS_UNRESOLVED_RELATION
    assert found["field"] == "dbt_model:unparsed:compiled_code"
    assert found["value"] == "unparsed"
    assert _build(root, manifest) == [
        (
            codes.DOMAINS_UNRESOLVED_RELATION,
            "dbt_model:unparsed:compiled_code",
            "unparsed",
        )
    ]
    # The suggestion: plain SQL that reads through source(). Then it passes.
    model.write_text("select * from {{ source('shop', 'orders') }}\n")
    assert check_root(root, dict(dbt_manifest(root / "transform"))) == []


def test_the_example_project_with_a_restricted_domain_has_no_false_refusal(
    tmp_path: Path,
) -> None:
    """Every model and @sql fragment of the template resolves: setting finance
    restricted refuses nothing the template itself does."""
    root = tmp_path / "project"
    shutil.copytree(
        EXAMPLE, root, ignore=shutil.ignore_patterns("target", "dbt_packages", "logs")
    )
    domains = root / "access/domains.yml"
    domains.write_text(
        domains.read_text().replace(
            "  finance:\n    owner: data@example.com\n",
            "  finance:\n    owner: data@example.com\n    restricted: true\n",
        )
    )
    assert "restricted: true" in domains.read_text()
    manifest = dict(dbt_manifest(root / "transform"))

    found = check_root(root, manifest)

    assert [
        each
        for each in found
        if each["code"]
        in {codes.DOMAINS_UNRESOLVED_RELATION, codes.DOMAINS_LITERAL_RESTRICTED_READ}
    ] == []
    assert (
        sum(
            1
            for node in manifest["nodes"].values()
            if isinstance(node.get("compiled_code"), str)
        )
        > 100
    )


# Copies of the boundary proofs in test_model_domains_manifest.py, kept here so
# the security-test rule protects them.

# Reads dbt records no `depends_on` edge for, each in a sales model. The compiled
# SQL shows every one.
LEAKS = {
    "leak_concat": "select * from {{ 'hr' ~ '.salaries' }}\n",
    "leak_macro": "select * from {{ pay_relation() }}\n",
    "leak_var": "select * from {{ var('pay_table', 'hr.salaries') }}\n",
    "leak_execute": (
        "select * from {% if execute %}{{ source('hr', 'salaries') }}"
        "{% else %}{{ source('shop', 'orders') }}{% endif %}\n"
    ),
    # Read on a later run alone: the first build's SQL never names it.
    "incremental_leak": (
        "{{ config(materialized='incremental') }}\n"
        "select * from {{ source('shop', 'orders') }}\n"
        "{% if is_incremental() %}\n"
        "union all select * from {{ pay_relation() }}\n"
        "{% endif %}\n"
    ),
    # A project's own `should_full_refresh` can still run this branch.
    "incremental_full_refresh_leak": (
        "{{ config(materialized='incremental', full_refresh=true) }}\n"
        "select * from {{ source('shop', 'orders') }}\n"
        "{% if is_incremental() %}\n"
        "union all select * from {{ pay_relation() }}\n"
        "{% endif %}\n"
    ),
    "incremental_macro_leak": (
        "{{ config(materialized='incremental') }}\n"
        "select * from {{ source('shop', 'orders') }}\n"
        "{{ later_pay() }}\n"
    ),
}


def _leaky(root: Path) -> Path:
    for name, sql in LEAKS.items():
        (root / f"transform/models/sales/{name}.sql").write_text(sql)
    (root / "transform/macros").mkdir()
    (root / "transform/macros/pay_relation.sql").write_text(
        "{% macro pay_relation() %}hr.salaries{% endmacro %}\n"
        "{% macro later_pay() %}{% if is_incremental() %}"
        "union all select * from {{ pay_relation() }}{% endif %}{% endmacro %}\n"
    )
    return root


@pytest.fixture(scope="module")
def leaky(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, dict[str, Any]]:
    root = _leaky(_copy(tmp_path_factory.mktemp("leaky") / "project"))
    return root, dict(dbt_manifest(root / "transform"))


@pytest.mark.parametrize("model", sorted(LEAKS))
def test_a_sales_dataset_exposing_a_jinja_read_is_refused(
    tmp_path: Path, leaky: tuple[Path, dict[str, Any]], model: str
) -> None:
    assert restricted_by_node(leaky[1], {"people"})[f"dbt_model:{model}"] == ["people"]
    root = _leaky(_copy(tmp_path / "project"))
    (root / "semantic/leak.model.aml").write_text(
        f"Model leak {{\n  type: 'table'\n  data_source_name: 'serve'\n"
        f"  table_name: 'marts.{model}'\n}}\n"
    )
    path = root / SALES
    path.write_text(
        path.read_text().replace("models: [orders]", "models: [orders, leak]")
    )

    assert {(each["code"], each["field"]) for each in check_root(root, leaky[1])} == {
        (codes.DOMAINS_RESTRICTED_EXPOSED, "dataset sales:models")
    }
    assert [code for code, _, _ in _build(root, leaky[1])] == [
        codes.DOMAINS_RESTRICTED_EXPOSED
    ]
    # The suggestion: move the dataset into people. Then it passes.
    path.write_text(path.read_text().replace("domain:sales", "domain:people"))
    assert check_root(root, leaky[1]) == []


# Each hides a restricted read behind a lookup `is_incremental()` does not make.
LOOKUPS = {
    "table_lookup": (
        "select * from {{ source('shop', 'orders') }}\n"
        "{% if load_relation(ref('fct_orders')) is not none %}\n"
        "union all select * from {{ 'hr' ~ '.salaries' }}\n"
        "{% endif %}\n"
    ),
    "incremental_lookup": (
        "{{ config(materialized='incremental') }}\n"
        "select * from {{ source('shop', 'orders') }}\n"
        "{% if is_incremental() %}"
        "{% if adapter.get_relation(this.database, 'none', 'none') is none %}\n"
        "union all select * from {{ 'hr' ~ '.salaries' }}\n"
        "{% endif %}{% endif %}\n"
    ),
}


@pytest.mark.parametrize("model", sorted(LOOKUPS))
def test_a_model_with_another_relation_lookup_is_still_refused(
    tmp_path: Path, model: str
) -> None:
    root = _copy(tmp_path / "project")
    (root / f"transform/models/sales/{model}.sql").write_text(LOOKUPS[model])

    with pytest.raises(ManifestUnavailableError, match="connection never acquired"):
        dbt_manifest(root / "transform")


def test_a_model_reading_a_restricted_table_by_name_is_refused_by_check_and_build(
    tmp_path: Path,
) -> None:
    root = _copy(tmp_path / "project")
    (root / "transform/models/sales/fct_leak.sql").write_text(
        "select * from {{ source('shop', 'orders') }}\n"
        'join "HR".salaries using (id)\n'
    )
    manifest = dict(dbt_manifest(root / "transform"))

    found = [
        (each["code"], each["field"], each["value"])
        for each in check_root(root, manifest)
        if each["code"] == codes.DOMAINS_LITERAL_RESTRICTED_READ
    ]

    assert found == [
        (codes.DOMAINS_LITERAL_RESTRICTED_READ, "dbt_model:fct_leak", '"HR".salaries')
    ]
    assert (
        codes.DOMAINS_LITERAL_RESTRICTED_READ,
        "dbt_model:fct_leak",
        '"HR".salaries',
    ) in _build(root, manifest)


@pytest.mark.parametrize(
    "relation", ["marts.pay_lines", '"MARTS"."FCT_COST"', "hr.salaries"]
)
def test_an_aml_fragment_reading_a_restricted_relation_is_refused_by_check_and_build(
    tmp_path: Path, parsed: dict[str, Any], relation: str
) -> None:
    root = _copy(tmp_path / "project")
    sql = f"(select max(amount) from {relation} where id = {{{{ #SOURCE.id }}}})"
    path = _fragments(root, sql)

    [found] = check_root(root, parsed)

    assert found["code"] == codes.DOMAINS_RESTRICTED_EXPOSED
    assert found["field"] == FRAGMENT_FIELD
    assert "people" in str(found["rule"])
    assert [code for code, _, _ in _build(root, parsed)] == [
        codes.DOMAINS_RESTRICTED_EXPOSED
    ]
    # The suggestion: remove the relation from the fragment.
    path.write_text(path.read_text().replace(sql, "{{ #SOURCE.id }}"))
    assert check_root(root, parsed) == []


# Postgres functions that run SQL from a string, in a scalar position where no
# table node shows (security recheck of fix round 2, M1). crosstab2 is from the
# trusted tablefunc extension (security recheck of fix round 3, L1).
POSTGRES_RUNNERS = {
    "crosstab2": "(crosstab2('select name, ''x'', amount from marts.' || 'pay_lines'))",
    "ts_stat": "(ts_stat('select to_tsvector(a::text) from marts.' || 'pay_lines'))",
    "ts_rewrite": "ts_rewrite('a'::tsquery, 'select t, s from marts.' || 'pay_lines')",
}


@pytest.mark.parametrize("name", sorted(POSTGRES_RUNNERS))
@pytest.mark.parametrize("position", ["scalar", "from"])
def test_postgres_functions_that_run_sql_are_refused_in_any_position(
    name: str, position: str
) -> None:
    call = POSTGRES_RUNNERS[name]
    sql = f"select {call}" if position == "scalar" else f"select * from {call}"

    reads = sql_reads(sql, "postgres")

    assert reads is not None
    assert [(each.function, each.refused) for each in reads] == [(name, RUNS_SQL)]


def test_a_crosstab2_field_read_in_a_scalar_position_is_refused() -> None:
    """The security recheck's probe, which returned a restricted row's value."""
    sql = (
        "select (crosstab2('select name, ''x'', amount from hr.' || 'pay')).category_1"
    )

    reads = sql_reads(sql, "postgres")

    assert reads is not None
    assert [(each.function, each.refused) for each in reads] == [
        ("crosstab2", RUNS_SQL)
    ]


@pytest.mark.parametrize("name", sorted(POSTGRES_RUNNERS))
def test_a_dbt_model_and_a_fragment_that_run_sql_from_a_string_are_refused_on_postgres(
    tmp_path: Path, name: str
) -> None:
    root = _copy(tmp_path / "project")
    call = POSTGRES_RUNNERS[name]
    model = root / "transform/models/sales/probe_pg_runner.sql"
    model.write_text(f"select {call} as w\n")
    manifest = dict(dbt_manifest(root / "transform"))
    manifest["metadata"] = {**manifest["metadata"], "adapter_type": "postgres"}
    _fragments(root, f"(select max(w) from (select {call} as w) as s)")

    found = check_root(root, manifest)

    unresolved = {str(each["field"]) for each in found if each["code"] == U}
    assert unresolved == {"dbt_model:probe_pg_runner:compiled_code", FRAGMENT_FIELD}
    assert _build(root, manifest) == sorted(
        (each["code"], each["field"], each["value"]) for each in found
    )
    # The suggestion: read through ref(). Then the model passes.
    model.write_text("select * from {{ ref('fct_pay') }}\n")
    fixed = dict(dbt_manifest(root / "transform"))
    fixed["metadata"] = {**fixed["metadata"], "adapter_type": "postgres"}
    assert not [
        each
        for each in check_root(root, fixed)
        if str(each["field"]).startswith("dbt_model:probe_pg_runner")
    ]


@pytest.mark.parametrize("dialect", ["duckdb", "postgres"])
@pytest.mark.parametrize(
    "sql",
    [
        "select * from marts.range(1)",
        "select * from main.generate_series(1, 3)",
        "select * from marts.unnest(array[1, 2]) as u(v)",
        "select * from cat.marts.range(1)",
    ],
)
def test_a_schema_qualified_harmless_function_name_is_refused(
    dialect: str, sql: str
) -> None:
    """A user macro of that name in the marts file can shadow the built-in."""
    reads = sql_reads(sql, dialect)

    assert reads is not None
    assert [each.refused for each in reads] == [TABLE_FUNCTION]


@pytest.mark.parametrize(
    ("sql", "dialect", "relations"),
    [
        # Postgres folds an unquoted CTE name to lower case, so this reads the
        # real table "FCT_PAY"; and a quoted CTE name matches only the same case.
        ('with FCT_PAY as (select 1) select * from "FCT_PAY"', "postgres", ["fct_pay"]),
        ('with "FCT_PAY" as (select 1) select * from fct_pay', "postgres", ["fct_pay"]),
        ('with "FCT_PAY" as (select 1) select * from "FCT_PAY"', "postgres", []),
        ("with FCT_PAY as (select 1) select * from fct_pay", "postgres", []),
        # DuckDB ignores case, quoted or not, so a CTE matches in any case.
        ("with Pay as (select 1) select * from pay", "duckdb", []),
        ('with Pay as (select 1) select * from "PAY"', "duckdb", []),
        # A CTE used as the source of a semi or anti join is no relation.
        (
            "with b as (select 1 as i) select * from marts.a semi join b on a.i = b.i",
            "duckdb",
            ["a"],
        ),
        (
            "with b as (select 1 as i) select * from marts.a anti join b on a.i = b.i",
            "duckdb",
            ["a"],
        ),
    ],
)
def test_a_cte_matches_a_name_as_the_warehouse_matches_it(
    sql: str, dialect: str, relations: list[str]
) -> None:
    reads = sql_reads(sql, dialect)

    assert reads is not None
    assert [each.name for each in reads] == relations
