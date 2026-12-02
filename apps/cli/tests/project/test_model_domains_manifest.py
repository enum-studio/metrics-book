"""The exposure check and the build stage on a manifest dbt itself wrote, from the
stack/testkit restricted_domains fixture (docs/specs/2026-11-29-access-by-domain.md,
decisions 3 and 5)."""

import json
import shutil
from pathlib import Path
from typing import Any

import pytest
from testkit.cache import CHECKOUT

from metrics_book.assets import ASSETS
from metrics_book.checks.domains import check_root, dbt_manifest, domain_findings
from metrics_book.model_domains_catalog import (
    MANIFEST,
    ExposedError,
    model_domains_catalog,
)
from metrics_book.output import codes
from metrics_book.project.model_domains import (
    resolve_table,
    restricted_by_node,
    restricted_of,
)

FIXTURE = CHECKOUT / "stack/testkit/fixtures/restricted_domains"
SALES = "semantic/sales.dataset.aml"


def _copy(target: Path) -> Path:
    """The fixture, with the policies mb init copies, which enforce a restriction."""
    shutil.copytree(FIXTURE, target)
    shutil.copytree(ASSETS / "project/access/policies", target / "access/policies")
    return target


@pytest.fixture(scope="module")
def parsed(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, dict[str, Any]]:
    root = _copy(tmp_path_factory.mktemp("domains") / "project")
    return root, dict(dbt_manifest(root / "transform"))


@pytest.fixture
def project(
    tmp_path: Path, parsed: tuple[Path, dict[str, Any]]
) -> tuple[Path, dict[str, Any]]:
    root = _copy(tmp_path / "project")
    return root, parsed[1]


def _expose(root: Path, *models: tuple[str, str | None]) -> None:
    """The sales dataset exposes these AML models, each (name, table_name)."""
    for name, table_name in models:
        table = f"  table_name: '{table_name}'\n" if table_name else ""
        (root / f"semantic/{name}.model.aml").write_text(
            f"Model {name} {{\n  type: 'table'\n  data_source_name: 'serve'\n{table}"
            "  dimension id {\n    label: 'Id'\n    type: 'text'\n"
            "    primary_key: true\n    definition: @sql {{ #SOURCE.id }};;\n  }\n}\n"
        )
    names = ", ".join(["orders", *(name for name, _ in models)])
    path = root / SALES
    path.write_text(path.read_text().replace("models: [orders]", f"models: [{names}]"))


def _codes(findings: list[dict[str, object]]) -> list[tuple[object, object]]:
    return sorted((each["code"], each["field"]) for each in findings)


def test_restriction_travels_through_a_folder_group_a_model_group_and_a_source(
    parsed: tuple[Path, dict[str, Any]],
) -> None:
    nodes = restricted_by_node(parsed[1], {"people"})

    assert nodes["dbt_model:fct_pay"] == ["people"]  # folder +group
    assert nodes["dbt_model:fct_bonus"] == ["people"]  # config(group=...)
    assert nodes["dbt_model:stg_salaries"] == ["people"]  # ephemeral, source
    assert nodes["dbt_model:fct_cost"] == ["people"]  # built on fct_pay
    # The table's own `sales` never lifts its source's restriction.
    assert nodes["raw_table:hr.salaries"] == ["people"]
    assert nodes["dbt_model:fct_orders"] == []
    assert nodes["raw_table:shop.orders"] == []


@pytest.mark.parametrize(
    ("table_name", "expected"),
    [
        ("marts.pay_lines", ["dbt_model:fct_pay"]),
        ('"marts"."pay_lines"', ["dbt_model:fct_pay"]),
        ("MARTS.Pay_Lines", ["dbt_model:fct_pay"]),
        ("marts.fct_pay", ["dbt_model:fct_pay"]),
        ("warehouse.marts.fct_cost", ["dbt_model:fct_cost"]),
        ("hr.salaries", ["raw_table:hr.salaries"]),
        ('"HR"."SALARIES__items"', ["raw_table:hr.salaries"]),
        ("marts.nothing", []),
        ("fct_pay", []),
        ("select * from hr.salaries", []),
    ],
)
def test_a_table_name_resolves_the_way_the_runner_reads_it(
    parsed: tuple[Path, dict[str, Any]], table_name: str, expected: list[str]
) -> None:
    assert resolve_table(parsed[1], table_name) == expected


def test_a_child_table_follows_its_parent_in_the_map(
    parsed: tuple[Path, dict[str, Any]],
) -> None:
    nodes = restricted_by_node(parsed[1], {"people"})

    assert restricted_of(nodes, "raw_table:HR.Salaries") == ["people"]
    assert restricted_of(nodes, "raw_table:hr.salaries__items__tags") == ["people"]
    assert restricted_of(nodes, "raw_table:hr.unknown") is None


@pytest.mark.parametrize(
    "table_name",
    ["marts.pay_lines", '"marts"."fct_cost"', "MARTS.FCT_PAY", "hr.salaries"],
)
def test_a_dataset_exposing_a_restricted_model_by_any_spelling_is_refused(
    project: tuple[Path, dict[str, Any]], table_name: str
) -> None:
    root, manifest = project
    _expose(root, ("leak", table_name))

    assert _codes(check_root(root, manifest)) == [
        (codes.DOMAINS_RESTRICTED_EXPOSED, "dataset sales:models")
    ]


@pytest.mark.parametrize(
    ("model", "table_name"),
    [
        ("query_model", None),  # a query model names no table
        ("typo", "marts.fct_paay"),
        ("raw", "hr.nothing"),
    ],
)
def test_a_dataset_model_that_resolves_to_no_node_is_refused(
    project: tuple[Path, dict[str, Any]], model: str, table_name: str | None
) -> None:
    root, manifest = project
    _expose(root, (model, table_name))

    found = check_root(root, manifest)

    assert _codes(found) == [
        (codes.DOMAINS_UNRESOLVED_MODEL, f"dataset sales:models:{model}")
    ]
    assert found[0]["value"] == table_name
    assert "people" in str(found[0]["rule"])
    # The suggestion, applied: table_name names the dbt model that is the mart.
    path = root / f"semantic/{model}.model.aml"
    text = path.read_text()
    if table_name is None:
        text = text.replace("  type: 'table'\n", "  type: 'table'\n  table_name: 'x'\n")
        table_name = "x"
    path.write_text(text.replace(f"'{table_name}'", "'marts.fct_orders'"))
    assert check_root(root, manifest) == []


def test_a_dataset_model_no_block_declares_is_refused(
    project: tuple[Path, dict[str, Any]],
) -> None:
    root, manifest = project
    path = root / SALES
    path.write_text(path.read_text().replace("[orders]", "[orders, ghost]"))

    assert _codes(check_root(root, manifest)) == [
        (codes.DOMAINS_UNRESOLVED_MODEL, "dataset sales:models:ghost")
    ]


def test_the_dataset_in_the_restricted_domain_exposes_it_and_passes(
    project: tuple[Path, dict[str, Any]],
) -> None:
    root, manifest = project
    _expose(root, ("pay", "marts.pay_lines"), ("query_model", None))
    path = root / SALES
    path.write_text(path.read_text().replace("domain:sales", "domain:people"))

    # The only restricted domain is the dataset's own: nothing can leak.
    assert check_root(root, manifest) == []


def test_the_build_fails_on_what_the_check_refuses(
    project: tuple[Path, dict[str, Any]],
) -> None:
    root, manifest = project
    (root / MANIFEST).parent.mkdir(parents=True, exist_ok=True)
    (root / MANIFEST).write_text(json.dumps(manifest))
    assert model_domains_catalog(root)["nodes"]["dbt_model:fct_cost"] == ["people"]  # type: ignore[index]

    _expose(root, ("leak", '"MARTS"."PAY_LINES"'), ("query_model", None))
    with pytest.raises(ExposedError) as raised:
        model_domains_catalog(root)

    assert sorted(each.code for each in raised.value.problems) == [
        codes.DOMAINS_RESTRICTED_EXPOSED,
        codes.DOMAINS_UNRESOLVED_MODEL,
    ]
    assert _codes(check_root(root, manifest)) == sorted(
        (each.code, each.field) for each in raised.value.problems
    )


def test_a_model_reading_a_restricted_table_by_name_is_refused_by_check_and_build(
    tmp_path: Path,
) -> None:
    root = _copy(tmp_path / "project")
    (root / "transform/models/sales/fct_leak.sql").write_text(
        "-- reads hr.salaries in a comment, which is fine\n"
        "select * from {{ source('shop', 'orders') }}\n"
        'join "HR".salaries using (id)\n'
    )
    manifest = dict(dbt_manifest(root / "transform"))

    found = [
        each
        for each in check_root(root, manifest)
        if each["code"] == codes.DOMAINS_LITERAL_RESTRICTED_READ
    ]

    assert [(each["field"], each["value"]) for each in found] == [
        ("dbt_model:fct_leak", '"HR".salaries')
    ]
    assert found[0]["suggestion"] == (
        "Read it through {{ source('hr', 'salaries') }} instead of its literal name."
    )
    assert str(found[0]["file"]).endswith("transform/models/sales/fct_leak.sql")
    # The suggestion, applied: the read goes through source() and travels, so
    # fct_leak carries people, which no dataset exposes.
    leak = root / "transform/models/sales/fct_leak.sql"
    fixed = leak.read_text().replace('"HR".salaries', "{{ source('hr', 'salaries') }}")
    leak.write_text(fixed)
    fixed_manifest = dict(dbt_manifest(root / "transform"))
    assert check_root(root, fixed_manifest) == []
    assert restricted_by_node(fixed_manifest, {"people"})["dbt_model:fct_leak"] == [
        "people"
    ]
    leak.write_text(fixed.replace("{{ source('hr', 'salaries') }}", '"HR".salaries'))
    (root / MANIFEST).parent.mkdir(parents=True, exist_ok=True)
    (root / MANIFEST).write_text(json.dumps(manifest))
    with pytest.raises(ExposedError) as raised:
        model_domains_catalog(root)
    assert [each.code for each in raised.value.problems] == [
        codes.DOMAINS_LITERAL_RESTRICTED_READ
    ]


def test_a_restricted_project_dbt_cannot_parse_fails_the_check(tmp_path: Path) -> None:
    root = _copy(tmp_path / "project")
    (root / "transform/models/sales/broken.sql").write_text("select {{ nope(\n")

    refusals, _ = domain_findings(root)

    assert [each["code"] for each in refusals] == [codes.DOMAINS_MANIFEST_UNAVAILABLE]
    assert refusals[0]["value"]
    assert "dbt compile failed" in str(refusals[0]["rule"])
    # The suggestion: fix dbt's error. Then the check passes.
    (root / "transform/models/sales/broken.sql").write_text(
        "select * from {{ source('shop', 'orders') }}\n"
    )
    assert domain_findings(root)[0] == []


# Reads dbt records no `depends_on` edge for, each in a sales model. The compiled
# SQL shows every one (security review M2).
LEAKS = {
    "leak_concat": "select * from {{ 'hr' ~ '.salaries' }}\n",
    "leak_macro": "select * from {{ pay_relation() }}\n",
    "leak_var": "select * from {{ var('pay_table', 'hr.salaries') }}\n",
    "leak_execute": (
        "select * from {% if execute %}{{ source('hr', 'salaries') }}"
        "{% else %}{{ source('shop', 'orders') }}{% endif %}\n"
    ),
}


def _leaky(root: Path) -> Path:
    for name, sql in LEAKS.items():
        (root / f"transform/models/sales/{name}.sql").write_text(sql)
    (root / "transform/macros").mkdir()
    (root / "transform/macros/pay_relation.sql").write_text(
        "{% macro pay_relation() %}hr.salaries{% endmacro %}\n"
    )
    return root


@pytest.fixture(scope="module")
def leaky(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, dict[str, Any]]:
    root = _leaky(_copy(tmp_path_factory.mktemp("leaky") / "project"))
    return root, dict(dbt_manifest(root / "transform"))


def test_execute_source_is_missing_from_depends_on_but_not_from_compiled_sql(
    leaky: tuple[Path, dict[str, Any]],
) -> None:
    node = leaky[1]["nodes"]["model.restricted_domains.leak_execute"]

    assert node["depends_on"]["nodes"] == ["source.restricted_domains.shop.orders"]
    assert '"hr"."salaries"' in node["compiled_code"]


@pytest.mark.parametrize("model", sorted(LEAKS))
def test_a_relation_built_in_jinja_carries_its_restriction(
    leaky: tuple[Path, dict[str, Any]], model: str
) -> None:
    nodes = restricted_by_node(leaky[1], {"people"})

    assert nodes[f"dbt_model:{model}"] == ["people"]


@pytest.mark.parametrize("model", sorted(LEAKS))
def test_a_sales_dataset_exposing_a_jinja_read_is_refused_by_check_and_build(
    tmp_path: Path, leaky: tuple[Path, dict[str, Any]], model: str
) -> None:
    root = _leaky(_copy(tmp_path / "project"))
    _expose(root, ("leak", f"marts.{model}"))

    assert _codes(check_root(root, leaky[1])) == [
        (codes.DOMAINS_RESTRICTED_EXPOSED, "dataset sales:models")
    ]
    if model == "leak_execute":
        # The api build compiles too: the stage refuses it with mb check skipped.
        with pytest.raises(ExposedError) as raised:
            model_domains_catalog(root, compile=True)
        assert [each.code for each in raised.value.problems] == [
            codes.DOMAINS_RESTRICTED_EXPOSED
        ]
    # The suggestion: move the dataset into people. Then it passes.
    path = root / SALES
    path.write_text(path.read_text().replace("domain:sales", "domain:people"))
    assert check_root(root, leaky[1]) == []


def test_a_compiled_read_of_no_node_is_refused_by_check_and_build(
    tmp_path: Path,
) -> None:
    root = _copy(tmp_path / "project")
    leak = root / "transform/models/sales/leak_unknown.sql"
    leak.write_text("select * from {{ 'secret' ~ '.thing' }}\n")
    manifest = dict(dbt_manifest(root / "transform"))

    [found] = check_root(root, manifest)

    assert found["code"] == codes.DOMAINS_UNRESOLVED_RELATION
    assert found["field"] == "dbt_model:leak_unknown:compiled_code"
    assert found["value"] == "secret.thing"
    assert str(found["file"]).endswith("transform/models/sales/leak_unknown.sql")
    assert "source(" in str(found["suggestion"])
    with pytest.raises(ExposedError) as raised:
        model_domains_catalog(root, compile=True)
    assert [each.code for each in raised.value.problems] == [
        codes.DOMAINS_UNRESOLVED_RELATION
    ]
    # The suggestion: read it through source(), declaring the table if raw.
    leak.write_text("select * from {{ source('shop', 'orders') }}\n")
    assert check_root(root, dict(dbt_manifest(root / "transform"))) == []
    assert model_domains_catalog(root, compile=True)["nodes"]


def _fragment(root: Path, sql: str) -> Path:
    path = root / "semantic/orders.model.aml"
    path.write_text(
        path.read_text().replace(
            "  dimension id {",
            "  dimension top_pay {\n    label: 'Top pay'\n    type: 'number'\n"
            f"    definition: @sql {sql};;\n  }}\n  dimension id {{",
        )
    )
    return path


@pytest.mark.parametrize(
    "relation", ["marts.pay_lines", '"MARTS"."FCT_COST"', "hr.salaries"]
)
def test_an_aml_sql_fragment_reading_a_restricted_relation_is_refused(
    project: tuple[Path, dict[str, Any]], relation: str
) -> None:
    root, manifest = project
    sql = f"(select max(amount) from {relation} where id = {{{{ #SOURCE.id }}}})"
    path = _fragment(root, sql)

    [found] = check_root(root, manifest)

    assert found["code"] == codes.DOMAINS_RESTRICTED_EXPOSED
    assert found["field"] == "semantic/orders.model.aml:model orders:@sql"
    assert "people" in str(found["rule"])
    (root / MANIFEST).parent.mkdir(parents=True, exist_ok=True)
    (root / MANIFEST).write_text(json.dumps(manifest))
    with pytest.raises(ExposedError) as raised:
        model_domains_catalog(root)
    assert [each.code for each in raised.value.problems] == [
        codes.DOMAINS_RESTRICTED_EXPOSED
    ]
    # The suggestion: remove the relation from the fragment.
    path.write_text(path.read_text().replace(sql, "{{ #SOURCE.id }}"))
    assert check_root(root, manifest) == []


def test_an_aml_sql_fragment_reading_no_node_is_refused(
    project: tuple[Path, dict[str, Any]],
) -> None:
    root, manifest = project
    sql = "(select count(*) from secret.thing)"
    path = _fragment(root, sql)

    [found] = check_root(root, manifest)

    assert found["code"] == codes.DOMAINS_UNRESOLVED_RELATION
    assert found["value"] == "secret.thing"
    assert found["field"] == "semantic/orders.model.aml:model orders:@sql"
    # The suggestion: read only the model's own columns. Then it passes.
    path.write_text(path.read_text().replace(sql, "{{ #SOURCE.id }}"))
    assert check_root(root, manifest) == []


def test_an_aml_sql_fragment_in_the_datasets_own_domain_passes(
    project: tuple[Path, dict[str, Any]],
) -> None:
    root, manifest = project
    _fragment(root, "(select max(amount) from marts.pay_lines)")
    path = root / SALES
    path.write_text(path.read_text().replace("domain:sales", "domain:people"))

    assert check_root(root, manifest) == []
