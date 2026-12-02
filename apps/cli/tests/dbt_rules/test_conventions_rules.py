import json
from dataclasses import replace
from pathlib import Path

import pytest
from dbt_rules_support import write_project

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.load import ExceptionRecord
from metrics_book.conventions.model import DEFAULTS
from metrics_book.dbt_rules.__main__ import main
from metrics_book.dbt_rules.modes import catalog_failures_after_build, parse_failures
from metrics_book.dbt_rules.rules import Document, catalog_failures, manifest_failures

HOUSE = replace(
    DEFAULTS,
    model_prefixes={
        "staging": ("src_",),
        "intermediate": ("prep_",),
        "marts": ("fact_", "entity_"),
    },
    boolean_prefixes=("er_", "was_"),
    date_suffix="_dato",
    timestamp_suffix="_tid",
)


def manifest(name: str = "src_orders__orders", layer: str = "staging") -> Document:
    node = dict(
        name=name,
        alias=name,
        unique_id=name,
        package_name="acme",
        resource_type="model",
        tags=[],
        contract={"enforced": True},
        columns={},
        original_file_path=f"models/orders/{layer}/{name}.sql",
        patch_path="acme://models/orders/schema.yml",
    )
    return {
        "metadata": {"project_name": "acme"},
        "nodes": {name: node},
        "unit_tests": {},
    }


@pytest.mark.parametrize("mode", ["parse", "catalog"])
@pytest.mark.parametrize(
    "field,bad,good,kind",
    [
        ("boolean_prefixes", "paid", "er_paid", "boolean"),
        ("date_suffix", "created_date", "created_dato", "date"),
        ("timestamp_suffix", "created_timestamp", "created_tid", "timestamp"),
    ],
)
def test_column_settings_and_off_in_both_modes(
    mode: str,
    field: str,
    bad: str,
    good: str,
    kind: str,
) -> None:
    parsed = manifest()
    node = next(iter(parsed["nodes"].values()))

    def failures(
        name: str, *, off: bool = False, excepted: bool = False
    ) -> list[str | None]:
        node["columns"] = {name: {"name": name, "data_type": kind}}
        conventions = (
            replace(HOUSE, off=frozenset({f"columns.{field}"})) if off else HOUSE
        )
        exceptions = Exceptions(
            (
                ExceptionRecord(
                    f"columns.{field}", "Legacy", name=f"{node['name']}.{name}"
                ),
            )
            if excepted
            else ()
        )
        if mode == "parse":
            found = manifest_failures(
                parsed,
                Path("."),
                conventions=conventions,
                house_style=True,
                exceptions=exceptions,
            )
        else:
            built = {
                "nodes": {
                    node["unique_id"]: {"columns": {name: {"name": name, "type": kind}}}
                }
            }
            found = catalog_failures(
                parsed,
                built,
                Path("."),
                conventions=conventions,
                house_style=True,
                exceptions=exceptions,
            )
        return [failure.rule_id for failure in found]

    assert failures(bad) == [f"columns.{field}"]
    assert failures(bad, off=True) == []
    assert failures(bad, excepted=True) == []
    assert failures(good) == []


@pytest.mark.parametrize(
    "layer,prefix",
    [
        ("staging", "src_"),
        ("intermediate", "prep_"),
        ("marts", "fact_"),
        ("marts", "entity_"),
    ],
)
def test_prefixes_drive_layout_and_keep_correctness_rules(
    layer: str, prefix: str
) -> None:
    parsed = manifest(prefix + "orders__orders", layer)
    found = manifest_failures(parsed, Path("."), conventions=HOUSE)
    assert not any(f.rule_id == "models.prefixes" for f in found)
    assert any("unit test" in f.message for f in found) == (layer != "staging")
    node = next(iter(parsed["nodes"].values()))
    node["contract"]["enforced"] = False
    assert any(
        "enforced contract" in f.message
        for f in manifest_failures(parsed, Path("."), conventions=HOUSE)
    ) == (layer == "marts")
    node["original_file_path"] = f"models/other/{layer}/{node['name']}.sql"
    assert any(
        "belongs in models/orders/" in f.message
        for f in manifest_failures(parsed, Path("."), conventions=HOUSE)
    )
    node["name"] = "wrong_orders__orders"
    assert any(
        f.rule_id == "models.prefixes"
        for f in manifest_failures(parsed, Path("."), conventions=HOUSE)
    )


def test_locked_sql_uses_defaults_even_when_its_yaml_is_not_locked(
    tmp_path: Path,
) -> None:
    root = tmp_path / "transform"
    root.mkdir()
    (tmp_path / "stack.yml").touch()
    parsed = manifest("stg_orders__orders")
    node = next(iter(parsed["nodes"].values()))
    node["original_file_path"] = (
        "models/templates/ecommerce/orders/staging/stg_orders__orders.sql"
    )
    node["columns"] = {"paid": {"name": "is_paid", "data_type": "boolean"}}
    locked = frozenset({"transform/" + node["original_file_path"]})
    assert manifest_failures(parsed, root, conventions=HOUSE)
    assert (
        manifest_failures(
            parsed, root, conventions=HOUSE, default_style=locked, house_style=True
        )
        == []
    )
    catalog = {
        "nodes": {
            node["unique_id"]: {
                "columns": {"paid": {"name": "is_paid", "type": "boolean"}}
            }
        }
    }
    assert catalog_failures(parsed, catalog, root, conventions=HOUSE)
    assert (
        catalog_failures(
            parsed,
            catalog,
            root,
            conventions=HOUSE,
            default_style=locked,
            house_style=True,
        )
        == []
    )
    node["original_file_path"] = node["original_file_path"].replace(
        "orders.sql", "new.sql"
    )
    assert any(
        f.rule_id == "models.prefixes"
        for f in manifest_failures(
            parsed, root, conventions=HOUSE, default_style=locked, house_style=True
        )
    )


def test_modes_and_json_output_keep_legacy_output(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    project = write_project(
        tmp_path,
        {
            "models/orders/staging/src_orders__orders.sql": "select true as paid\n",
            "models/orders/staging/schema.yml": "models:\n"
            "  - name: src_orders__orders\n"
            "    columns:\n      - {name: paid, data_type: boolean}\n",
            "models/orders/intermediate/prep_orders__clean.sql": "select 1 as id\n",
        },
    )
    assert [
        f.rule_id for f in catalog_failures_after_build(project, conventions=HOUSE)
    ] == ["columns.boolean_prefixes"]
    legacy = parse_failures(project)
    assert main([str(project)]) == 1
    assert capsys.readouterr().out == "".join(f"{f}\n" for f in legacy)
    # The parse mode under house conventions, as JSON lines: the one column finding,
    # and a layer requirement that names no rule.
    assert main([str(project)], conventions=HOUSE, house_style=True) == 1
    findings = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert [f for f in findings if f["rule_id"] is not None] == [
        {
            "file": str(project / "models/orders/staging/schema.yml"),
            "subject": "src_orders__orders.paid",
            "message": "paid is a boolean, so its name starts with er_ or was_; "
            "rename it",
            "rule_id": "columns.boolean_prefixes",
            "name": "src_orders__orders.paid",
        }
    ]
    assert {f["subject"] for f in findings} == {
        "src_orders__orders.paid",
        "prep_orders__clean",
    }


@pytest.mark.parametrize("layer", ["intermediate", "marts"])
def test_excepted_name_keeps_layer_requirements(layer: str) -> None:
    parsed = manifest("customer_orders", layer)
    node = parsed["nodes"]["customer_orders"]
    node["fqn"] = ["acme", "orders", layer, "customer_orders"]
    node["contract"]["enforced"] = False
    found = manifest_failures(
        parsed, Path("."), excepted_models=frozenset({"customer_orders"})
    )
    assert not any(f.rule_id == "models.prefixes" for f in found)
    assert any("unit test" in f.message for f in found)
    assert any("enforced contract" in f.message for f in found) == (layer == "marts")
    node["original_file_path"] = "models/customer_orders.sql"
    assert any(
        "folder" in f.message
        for f in manifest_failures(
            parsed, Path("."), excepted_models=frozenset({"customer_orders"})
        )
    )


@pytest.mark.parametrize(
    "source,fqn,layer",
    [
        (
            "models/templates/staging/core/marts/customer_orders.sql",
            ["acme", "staging", "core", "marts", "customer_orders"],
            "marts",
        ),
        (
            "models/core/intermediate/1/customer_orders.sql",
            ["acme", "1", "customer_orders"],
            "intermediate",
        ),
    ],
)
def test_excepted_checks_use_source_folders(
    source: str, fqn: list[str], layer: str
) -> None:
    parsed = manifest("customer_orders", layer)
    node = parsed["nodes"]["customer_orders"]
    node.update(original_file_path=source, fqn=fqn, contract={"enforced": False})
    found = manifest_failures(
        parsed, Path("."), excepted_models=frozenset({"customer_orders"})
    )
    assert any("unit test" in f.message for f in found)
    assert any("enforced contract" in f.message for f in found) == (layer == "marts")
    if "/templates/staging/" in source:
        assert any("template" in f.message and "layer" in f.message for f in found)


@pytest.mark.parametrize("mode", ["manifest", "catalog"])
def test_following_model_and_column_exceptions_are_unused(mode: str) -> None:
    parsed = manifest("stg_orders__orders")
    node = parsed["nodes"]["stg_orders__orders"]
    node["fqn"] = ["acme", "orders", "staging", node["name"]]
    node["columns"] = {"is_paid": {"name": "is_paid", "data_type": "boolean"}}
    exceptions = Exceptions(
        (
            ExceptionRecord("models.prefixes", "Legacy", name=node["name"]),
            ExceptionRecord(
                "columns.boolean_prefixes", "Legacy", name=f"{node['name']}.is_paid"
            ),
        )
    )
    if mode == "manifest":
        found = manifest_failures(parsed, Path("."), exceptions=exceptions)
    else:
        found = catalog_failures(
            parsed,
            {
                "nodes": {
                    node["unique_id"]: {
                        "columns": {"is_paid": {"name": "is_paid", "type": "boolean"}}
                    }
                }
            },
            Path("."),
            exceptions=exceptions,
        )
    assert found == []
    assert exceptions.matched == set()


@pytest.mark.parametrize("mode", ["manifest", "catalog"])
def test_locked_source_symlink_outside_project_uses_written_path(
    tmp_path: Path,
    mode: str,
) -> None:
    project = tmp_path / "project"
    project.mkdir()
    root = project / "transform"
    (project / "stack.yml").touch()
    parsed = manifest("stg_orders__orders")
    node = parsed["nodes"]["stg_orders__orders"]
    source = root / node["original_file_path"]
    source.parent.mkdir(parents=True)
    external = tmp_path / "outside.sql"
    external.write_text("select 1 as id\n")
    source.symlink_to(external)
    node["columns"] = {"is_paid": {"name": "is_paid", "data_type": "boolean"}}
    defaults = frozenset({"transform/" + node["original_file_path"]})
    if mode == "manifest":
        found = manifest_failures(
            parsed, root, conventions=HOUSE, default_style=defaults
        )
    else:
        catalog = {
            "nodes": {
                node["unique_id"]: {
                    "columns": {"is_paid": {"name": "is_paid", "type": "boolean"}}
                }
            }
        }
        found = catalog_failures(
            parsed, catalog, root, conventions=HOUSE, default_style=defaults
        )
    assert found == []


def test_excepted_layer_requirements_after_dbt_parse(tmp_path: Path) -> None:
    # The intermediate source folder is proved on a manifest by
    # test_excepted_checks_use_source_folders.
    source, model_path, mart = (
        "models/templates/staging/core/marts/customer_orders.sql",
        "models",
        True,
    )
    project = write_project(
        tmp_path / "transform",
        {
            source: "select 1 as id\n",
            "dbt_project.yml": "name: acme\nversion: '1.0.0'\n"
            "config-version: 2\nprofile: metrics_book\n"
            + f"model-paths: [{model_path}]\n",
        },
    )
    found = parse_failures(project, excepted_models=frozenset({"customer_orders"}))
    assert any("unit test" in f.message for f in found)
    assert any("enforced contract" in f.message for f in found) == mart


def test_model_exception_reports_removed_name_based_location_finding() -> None:
    parsed = manifest("stg_legacy__orders")
    record = ExceptionRecord("models.prefixes", "Legacy", name="stg_legacy__orders")
    exceptions = Exceptions((record,))
    assert manifest_failures(parsed, Path("."), exceptions=exceptions) == []
    assert exceptions.matched == {record}


@pytest.mark.parametrize(
    "source", ["models/core/staging/fct_core__orders.sql", "fct_core__orders.sql"]
)
@pytest.mark.parametrize("requirement", ["unit test", "enforced contract"])
def test_excepted_mart_in_staging_keeps_tests_and_contract(
    source: str, requirement: str
) -> None:
    parsed = manifest("fct_core__orders")
    node = parsed["nodes"]["fct_core__orders"]
    node.update(original_file_path=source)
    node["contract"]["enforced"] = False
    found = manifest_failures(
        parsed, Path("."), excepted_models=frozenset({node["name"]})
    )
    assert any(requirement in f.message for f in found)
    if "/" not in source:
        assert any("folder" in f.message for f in found)


@pytest.mark.parametrize("catalog", [False, True])
def test_default_models_ignore_house_exceptions(tmp_path: Path, catalog: bool) -> None:
    parsed = manifest("legacy")
    node = parsed["nodes"]["legacy"]
    node["columns"] = {"paid": {"name": "paid", "data_type": "boolean"}}
    exceptions = Exceptions(
        tuple(
            ExceptionRecord(rule, "Legacy", name=name)
            for rule, name in (
                ("models.prefixes", "legacy"),
                ("columns.boolean_prefixes", "legacy.paid"),
            )
        )
    )
    options = dict(
        default_style=frozenset({node["original_file_path"]}), exceptions=exceptions
    )
    found = (
        catalog_failures(
            parsed,
            {
                "nodes": {
                    "legacy": {"columns": {"paid": {"name": "paid", "type": "boolean"}}}
                }
            },
            tmp_path,
            **options,
        )
        if catalog
        else manifest_failures(parsed, tmp_path, **options)
    )
    assert any(f.rule_id == "columns.boolean_prefixes" for f in found)
    assert not exceptions.matched
