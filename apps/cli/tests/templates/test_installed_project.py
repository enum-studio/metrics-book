"""The installed template is part of the project's own dbt project, as if the
organisation had written it. dbt fetches the locked Git packages, so these need the
network once per project."""

import json
import shutil
from pathlib import Path
from typing import Any

import duckdb
import pytest
import testkit
from templates_support import install, run_templates, snapshot

from metrics_book import lake
from metrics_book.checks.changes import all_files
from metrics_book.dbt_rules.harness import Harness, dev_harness

TAG = "template:ecommerce"
ORGS_MART = "select 1 as customer_id\n"


def test_example_remove_then_install_restores_every_file(
    repo_root: Path, tmp_path: Path
) -> None:
    example = Path("examples/ecommerce")
    project = tmp_path / "example"
    for source in all_files(repo_root, within=(example,)):
        # Change checks include deletions; this fixture copies the current tree.
        if not (repo_root / source).is_file():
            continue
        target = project / source.relative_to(example)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(repo_root / source, target)
    before = snapshot(project)
    package_lock = "transform/package-lock.yml"
    assert package_lock in before

    removed = run_templates("remove", project)
    assert removed.exit_code == 0, removed.output
    added = install(project)

    assert added.exit_code == 0, added.output
    after = snapshot(project)
    assert package_lock in after
    assert after == before


@pytest.fixture(scope="module")
def project(tmp_path_factory: pytest.TempPathFactory, hub_packages: Path) -> Path:
    made = testkit.project(tmp_path_factory.mktemp("installed") / "acme")
    install(made)
    shutil.copytree(hub_packages / "dbt_packages", made / "transform/dbt_packages")
    shutil.copy2(hub_packages / "package-lock.yml", made / "transform/package-lock.yml")
    mart = made / "transform/models/marts/fct_acme_orders.sql"
    mart.parent.mkdir(parents=True)
    mart.write_text(ORGS_MART)
    return made


def parsed(harness: Harness) -> dict[str, Any]:
    harness.dbt("parse")
    manifest: dict[str, Any] = json.loads(
        (harness.target / "manifest.json").read_text()
    )
    return manifest


@pytest.fixture(scope="module")
def project_manifest(project: Path) -> dict[str, Any]:
    with dev_harness(project / "transform") as harness:
        return parsed(harness)


def test_the_templates_models_belong_to_the_project_not_to_a_package(
    project_manifest: dict[str, Any],
) -> None:
    manifest = project_manifest
    nodes = manifest["nodes"].values()
    models = [node for node in nodes if node["resource_type"] == "model"]
    from_template = [
        node for node in models if "/templates/ecommerce/" in node["original_file_path"]
    ]
    assert from_template
    assert {node["package_name"] for node in from_template} == {"acme"}
    assert all(node["unique_id"].startswith("model.acme.") for node in from_template)
    assert "model.acme.fct_orders_base__orders" in manifest["nodes"]
    assert not any("tpl_" in unique_id for unique_id in manifest["nodes"])
    assert {node["package_name"] for node in models} == {
        "acme",
        "dbt_project_evaluator",
    }


def test_every_copied_node_carries_the_template_tag_and_the_organisations_none(
    project_manifest: dict[str, Any],
) -> None:
    manifest = project_manifest
    resources = [
        *manifest["nodes"].values(),
        *manifest["sources"].values(),
        *manifest["unit_tests"].values(),
    ]
    own = [
        resource
        for resource in resources
        if resource["package_name"] == "acme" and resource["resource_type"] != "seed"
    ]
    copied = [r for r in own if "/templates/ecommerce/" in r["original_file_path"]]
    organisations = [r for r in own if r not in copied]
    kinds = {resource["resource_type"] for resource in copied}
    assert kinds >= {"model", "test", "source", "unit_test"}
    untagged = [r["unique_id"] for r in copied if TAG not in _tags(r)]
    assert untagged == []
    assert [r["unique_id"] for r in organisations] == ["model.acme.fct_acme_orders"]
    assert all(TAG not in _tags(r) for r in organisations)


def _tags(resource: dict[str, Any]) -> list[str]:
    tags: list[str] = resource.get("tags") or resource["config"].get("tags") or []
    return tags


def test_default_install_records_all_eighteen_contract_fills(tmp_path: Path) -> None:
    from templates_support import lock_edits

    contracts = {
        "conversion_rates_base": ["rates"],
        "customers_base": ["customers"],
        "inventory_base": ["inventory_snapshots", "stock_receipts"],
        "marketing_base": ["ad_spend"],
        "orders_base": [
            "orders",
            "order_discount_codes",
            "order_lines",
            "refunds",
            "refund_lines",
            "returns",
            "fulfillments",
        ],
        "planning_base": ["budget"],
        "products_base": ["products", "variants"],
        "service_base": ["complaints"],
        "stores_base": ["store_visits"],
        "web_analytics_base": ["web_sessions"],
    }
    project = testkit.project(tmp_path / "acme")
    result = install(project)
    assert result.exit_code == 0, result.output
    fills_file = project / "transform/macros/staging_adapters.sql"
    assert fills_file.is_file()
    fills = fills_file.read_text()
    expected = {
        f"fill:stg_{package}__{entity}=stg_{package}__sample_ecommerce_"
        + {
            "order_discount_codes": "discount_codes",
            "inventory_snapshots": "snapshots",
            "web_sessions": "sessions",
        }.get(entity, entity)
        for package, entities in contracts.items()
        for entity in entities
    }
    # The template's own fill: published budget records fill the budget contract
    # beside the sample data (template.yml fills:).
    expected.add("fill:stg_planning_base__budget=stg_planning_base__records_budget")
    edits = lock_edits(project)
    assert edits is not None
    assert {edit for edit in edits if edit.startswith("fill:")} == expected
    fillers: dict[str, list[str]] = {}
    for edit in expected:
        contract, filler = edit.removeprefix("fill:").split("=")
        fillers.setdefault(contract, []).append(filler)
    for contract, names in fillers.items():
        listed = ", ".join(f'"{name}"' for name in sorted(names))
        assert f'"{contract}": [{listed}]' in fills


# One sample load serves both: the fillers read the raw columns it creates, and
# the orders_base build lands in the project's layer schemas.
def test_raw_columns_match_filler_reads_and_models_build_in_layer_schemas(
    project: Path,
) -> None:
    import yaml
    from sqlglot import exp
    from sqlglot.lineage import lineage

    with dev_harness(project / "transform") as harness:
        harness.load_sample_rows()
        harness.dbt("compile", "--select", "stg_*__sample_ecommerce_*")
        manifest = json.loads((harness.target / "manifest.json").read_text())
        with duckdb.connect(str(harness.database), read_only=True) as db:
            rows = db.execute(
                "select table_name, column_name, data_type "
                "from information_schema.columns "
                "where table_schema = ?",
                ["raw_sample_ecommerce"],
            ).fetchall()
        build = harness.dbt(
            "build",
            "--select",
            "path:models/templates/ecommerce/base_packages/orders_base",
        )
        with duckdb.connect(str(harness.database), read_only=True) as connection:
            schemas = {
                name
                for (name,) in connection.sql(
                    "select schema_name from information_schema.schemata"
                ).fetchall()
            }
        # Marts are tables of the lake beside the build file, never of the file.
        with lake.connect(harness.lake, read_only=True) as connection:
            marts = {
                name
                for (name,) in connection.execute(
                    "select table_name from information_schema.tables "
                    "where table_catalog = ? and table_schema = ?",
                    [lake.ALIAS, lake.SCHEMA],
                ).fetchall()
            }

    # Without the project's own indirect_selection flag, this build also runs the
    # tests between packages, which need models it left out, and fails.
    assert "fct_orders_base__order_lines" in build.stdout
    assert "ERROR=0" in build.stdout
    assert {"staging", "intermediate"} <= schemas
    assert "marts" not in schemas
    assert "fct_orders_base__order_lines" in marts
    assert not {name for name in schemas if name.startswith("tpl_")}
    raw: dict[str, dict[str, str]] = {}
    for table, column, data_type in rows:
        raw.setdefault(table, {})[column] = data_type
    reads: dict[str, set[str]] = {}
    for node in manifest["nodes"].values():
        if (
            node["resource_type"] != "model"
            or "__sample_ecommerce_" not in node["name"]
        ):
            continue
        for tree in lineage(
            None,
            node["compiled_code"],
            schema={"raw_sample_ecommerce": raw},
            dialect="duckdb",
        ).values():
            for leaf in tree.walk():
                if not leaf.downstream and isinstance(leaf.expression, exp.Table):
                    reads.setdefault(leaf.expression.name, set()).add(
                        leaf.name.rsplit(".", 1)[1]
                    )
    source = (
        project
        / "transform/models/templates/ecommerce/sources/sample_ecommerce/sources.yml"
    )
    tables = yaml.safe_load(source.read_text())["sources"][0]["tables"]
    assert len(reads) == len(tables) == 16
    for table in tables:
        columns = {column["name"]: column for column in table["columns"]}
        assert columns.keys() == reads[table["name"]]
        for name, column in columns.items():
            assert column["description"]
            assert exp.DataType.build(column["data_type"], dialect="duckdb") == (
                exp.DataType.build(raw[table["name"]][name], dialect="duckdb")
            )
            # Only the invented customer email identifies a person: customer_id
            # is a surrogate key and country_code is shared by many.
            meta = column.get("meta", {})
            assert "pii" not in meta, name
            tagged = meta.get("policy_tags") == ["pii"]
            assert tagged == ((table["name"], name) == ("customers", "email")), name


def test_shipped_empty_contracts_and_adapter_ids_build(tmp_path: Path) -> None:
    from metrics_book.dbt_rules.contracts import contract_models
    from metrics_book.templates.fills import FILLS, render_fills

    root = testkit.project(tmp_path / "empty")
    assert install(root).exit_code == 0
    (root / FILLS).write_text(render_fills({}))
    model = root / "transform/models/stg_probe__keys.sql"
    model.write_text(
        "select {{ adapter_id('a', 'id') }} as a, {{ adapter_id('b', 'id') }} as b "
        "from (values ('1'), (null)) as ids(id)\n"
    )
    with dev_harness(root / "transform") as harness:
        contracts = contract_models(parsed(harness))
        assert len(contracts) == 18
        harness.dbt(
            "build",
            "--select",
            " ".join([*contracts, "stg_probe__keys"]),
            "--indirect-selection",
            "cautious",
        )
        with duckdb.connect(str(harness.database), read_only=True) as db:
            for node in contracts.values():
                assert db.execute(
                    "select count(*) from query_table(?)",
                    [node["schema"] + "." + node["alias"]],
                ).fetchall() == [(0,)]
            assert db.sql(
                "select * from main.stg_probe__keys order by a nulls last"
            ).fetchall() == [("a:1", "b:1"), (None, None)]


def test_core_consumers_do_not_name_sample_fillers(repo_root: Path) -> None:
    transform = repo_root / "templates/ecommerce/transform"
    consumers = [
        path
        for path in (transform / "models").rglob("*")
        if path.is_file()
        and (
            path.stem.startswith(("int_", "fct_", "dim_"))
            or path.parent.name in {"intermediate", "marts"}
        )
    ]
    consumers.extend((transform / "tests").rglob("*.sql"))
    assert consumers
    assert [
        str(path.relative_to(transform))
        for path in consumers
        if "__sample_ecommerce_" in path.read_text()
    ] == []
