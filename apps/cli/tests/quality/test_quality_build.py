import json
from importlib import resources
from pathlib import Path
from typing import Any

import pytest
import yaml
from jsonschema import Draft202012Validator

from metrics_book.quality import score
from metrics_book.quality.build import POINTS, quality_document, quality_json

DATASET = """@tag('domain:sales')
Dataset shop {
  label: 'Shop'
  description: '''What the shop sold.'''
  data_source_name: 'serve'
  models: [fct_orders]
  relationships: []

  @tag('domain:sales.orders')
  @tag('unit:money')
  @tag('tier:driver')
  @tag('importance:critical')
  @tag('owner:sales')
  metric total_sales {
    label: 'Total sales'
    type: 'number'
    description: '''
      **Definition:** The sum of sales.
      **Question:** To see sales.
      **Formula:** Sum of net sales.
    '''
    definition: @aql 1 ;;
  }

  @tag('domain:sales.orders')
  @tag('unit:count')
  @tag('tier:diagnostic')
  metric number_of_orders {
    label: 'Number of orders'
    type: 'number'
    description: '''
      **Definition:** How many orders.
    '''
    definition: @aql 1 ;;
  }
}
"""


def node(name: str, **values: Any) -> dict[str, Any]:
    return {
        "resource_type": "model",
        "name": name,
        "package_name": "p",
        "description": "",
        "columns": {},
        "meta": {},
        "config": {"meta": {}},
        "tags": [],
        "constraints": [],
        "patch_path": "p://models/m.yml",
        "original_file_path": f"models/{name}.sql",
        "depends_on": {"nodes": []},
        **values,
    }


def dbt_test(kind: str, column: str, attached: str) -> dict[str, Any]:
    return {
        "resource_type": "test",
        "attached_node": attached,
        "column_name": column,
        "test_metadata": {"name": kind, "kwargs": {}},
        "depends_on": {"nodes": [attached]},
    }


@pytest.fixture
def manifest() -> dict[str, Any]:
    return {
        "metadata": {"project_name": "p"},
        "groups": {
            "group.p.sales": {"name": "sales", "owner": {"email": "sales@example.com"}}
        },
        "nodes": {
            "model.p.fct_orders": node(
                "fct_orders",
                description="### Description\nOne row per order.",
                columns={
                    "order_id": {"description": "The order."},
                    "customer_id": {"description": ""},
                },
                group="sales",
                depends_on={"nodes": ["source.p.raw.orders"]},
            ),
            "model.p.stg_other": node("stg_other"),
            "model.dbt_utils.helper": node("helper", package_name="dbt_utils"),
            "test.p.1": dbt_test("unique", "order_id", "model.p.fct_orders"),
            "test.p.2": dbt_test("not_null", "order_id", "model.p.fct_orders"),
        },
        "sources": {
            "source.p.raw.orders": {
                "name": "orders",
                "source_name": "raw",
                "schema": "RAW",
                "identifier": "orders",
                "package_name": "p",
                "description": "The raw orders.",
                "columns": {"id": {"description": "Key"}, "total": {}},
                "freshness": {
                    "warn_after": {"count": 26, "period": "hour"},
                    "error_after": {"count": None, "period": None},
                },
                "meta": {"domain": "ops"},
                "tags": [],
                "original_file_path": "models/sources.yml",
            }
        },
    }


@pytest.fixture
def project(tmp_path: Path) -> Path:
    folder = tmp_path / "semantic" / "datasets"
    folder.mkdir(parents=True)
    (folder / "shop.dataset.aml").write_text(DATASET)
    (tmp_path / "access").mkdir()
    (tmp_path / "access" / "domains.yml").write_text(
        "domains:\n  sales:\n    owner: sales@example.com\n"
        "  ops:\n    owner: ops@example.com\n"
    )
    return tmp_path


def by_key(document: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {r["key"]: r for r in document["resources"]}


def check(resource: dict[str, Any], name: str) -> dict[str, Any]:
    return next(c for c in resource["checks"] if c["check"] == name)


def test_every_resource_type_is_scored_out_of_one_hundred_points(
    project: Path, manifest: dict[str, Any]
) -> None:
    document = quality_document(project, manifest, build_sha="abc1234")
    resources = by_key(document)

    assert set(resources) == {
        "metric:shop.total_sales",
        "metric:shop.number_of_orders",
        "dataset:shop",
        "dbt_model:fct_orders",
        "dbt_model:stg_other",
        "raw_table:raw.orders",
    }
    for resource in resources.values():
        dimensions = {
            d: sum(c["points"] for c in resource["checks"] if c["dimension"] == d)
            for d in POINTS[resource["kind"]]
        }
        assert dimensions == POINTS[resource["kind"]], resource["key"]


def test_each_key_is_the_catalog_node_id_the_runner_writes(
    project: Path, manifest: dict[str, Any]
) -> None:
    """The runner's catalog names a metric by its dataset and a raw table by its
    schema, case-folded; the quality job joins scores to those ids."""
    keys = {
        r["kind"]: r["key"] for r in quality_document(project, manifest)["resources"]
    }

    assert keys["metric"].startswith("metric:shop.")
    assert keys["source"] == "raw_table:raw.orders"


def test_the_document_validates_against_its_schema(
    project: Path, manifest: dict[str, Any]
) -> None:
    schema = json.loads(
        (resources.files("metrics_book") / "schemas/quality.schema.json").read_text()
    )
    document = json.loads(quality_json(project, manifest, build_sha="abc1234"))
    assert list(Draft202012Validator(schema).iter_errors(document)) == []
    assert document["format"] == 1 and document["build_sha"] == "abc1234"
    broken = {**document, "resources": [{**document["resources"][0], "weight": 0}]}
    assert list(Draft202012Validator(schema).iter_errors(broken))


def test_weights_follow_importance_and_the_critical_metrics_a_node_feeds(
    project: Path, manifest: dict[str, Any]
) -> None:
    found = by_key(quality_document(project, manifest))

    assert found["metric:shop.total_sales"]["weight"] == 3
    assert found["metric:shop.number_of_orders"]["weight"] == 1
    assert found["dataset:shop"]["weight"] == 2
    # fct_orders is in the dataset the critical metric is in; its source feeds it.
    assert found["dbt_model:fct_orders"]["weight"] == 2
    assert found["raw_table:raw.orders"]["weight"] == 2
    assert found["dbt_model:stg_other"]["weight"] == 1
    assert found["metric:shop.total_sales"]["area"] == "sales"


def test_a_metric_splits_documentation_points_evenly_across_its_sections(
    project: Path, manifest: dict[str, Any]
) -> None:
    resource = by_key(quality_document(project, manifest))["metric:shop.total_sales"]
    documentation = [c for c in resource["checks"] if c["dimension"] == "documentation"]

    assert [c["points"] for c in documentation] == [7] + [6] * 8
    assert sum(c["points"] for c in documentation) == 55
    assert {c["check"]: c["earned"] for c in documentation[:4]} == {
        "definition": 1.0,
        "question": 1.0,
        "formula": 1.0,
        "decision": 0.0,
    }
    assert [c["required"] for c in documentation[:4]] == [True, True, True, False]
    # Left out and Short name are written when they help, so they cost nothing.
    assert not {"left_out", "short_name"} & {c["check"] for c in documentation}
    assert resource["template_file"] == "docs/standards/naming.md"
    assert check(resource, "owning_team")["earned"] == 1.0
    assert check(resource, "business_owner")["who"] == "app"
    assert check(resource, "tests_pass")["earned"] is None


def test_a_project_can_require_the_sections_the_score_does_not_ask_for(
    project: Path, manifest: dict[str, Any]
) -> None:
    (project / "conventions.yml").write_text(
        yaml.safe_dump(
            {
                "format": 1,
                "documentation": {
                    "metric": {
                        "sections": [
                            {"name": "Left out", "required": True},
                            {"name": "Short name", "required": True},
                        ]
                    }
                },
            }
        )
    )
    resource = by_key(quality_document(project, manifest))["metric:shop.total_sales"]

    for name in ("left_out", "short_name"):
        found = check(resource, name)
        assert (found["required"], found["earned"], found["points"]) == (True, 0.0, 5)
    documentation = [c for c in resource["checks"] if c["dimension"] == "documentation"]
    assert sum(c["points"] for c in documentation) == 55


def test_a_project_section_applies_only_to_the_tagged_metrics(
    project: Path, manifest: dict[str, Any]
) -> None:
    (project / "conventions.yml").write_text(
        yaml.safe_dump(
            {
                "format": 1,
                "documentation": {
                    "metric": {
                        "off": ["Watch out", "When it moves"],
                        "sections": [
                            {"name": "Accounting treatment", "applies_to": "unit:money"}
                        ],
                    }
                },
            }
        )
    )
    found = by_key(quality_document(project, manifest))
    money, count = (
        found["metric:shop.total_sales"],
        found["metric:shop.number_of_orders"],
    )

    added = check(money, "accounting_treatment")
    assert (added["origin"], added["earned"], added["points"]) == ("project", 0.0, 6)
    assert not [c for c in count["checks"] if c["check"] == "accounting_treatment"]
    for resource in (money, count):
        assert not [
            c
            for c in resource["checks"]
            if c["check"] in ("watch_out", "when_it_moves")
        ]
        assert (
            sum(
                c["points"]
                for c in resource["checks"]
                if c["dimension"] == "documentation"
            )
            == 55
        )
    assert money["template_file"] == "conventions.yml"
    assert found["dbt_model:fct_orders"]["template_file"] == "docs/standards/sql.md"


def test_a_mart_that_only_says_its_grain_loses_documentation_points(
    project: Path, manifest: dict[str, Any]
) -> None:
    def scored(description: str, layer: str) -> dict[str, float]:
        manifest["nodes"]["model.p.fct_orders"] |= {
            "description": description,
            "fqn": ["p", "orders_base", layer, "fct_orders"],
        }
        model = by_key(quality_document(project, manifest))["dbt_model:fct_orders"]
        checks = [c for c in model["checks"] if c["dimension"] == "documentation"]
        assert sum(c["points"] for c in checks) == 45
        return {c["check"]: c["earned"] for c in checks}

    grain = "One row per order."
    sections = ("purpose", "how_it_is_worked_out", "leaves_out", "known_limits")
    thin = scored(grain, "marts")
    assert [thin[s] for s in sections] == [0.0] * 4
    assert thin["grain"] == 1.0
    said_twice = scored(f"{grain}\n\n**Purpose:** The orders, per order.", "marts")
    assert said_twice["purpose"] == 0.0
    full = scored(
        f"{grain}\n\n**Purpose:** Daily sales, for the commercial team.\n\n"
        "**How it is worked out:**\n1. Amounts are added up.\n\n"
        "**Leaves out:** Test orders.\n\n**Known limits:** None known.",
        "marts",
    )
    assert [full[s] for s in sections] == [1.0] * 4
    assert set(sections).isdisjoint(scored(grain, "staging"))


def test_model_and_source_checks_read_the_manifest(
    project: Path, manifest: dict[str, Any]
) -> None:
    found = by_key(quality_document(project, manifest))
    model, empty = found["dbt_model:fct_orders"], found["dbt_model:stg_other"]

    assert check(model, "grain")["earned"] == 1.0
    assert check(model, "columns_described")["earned"] == 0.5
    assert check(model, "primary_key_named")["earned"] == 1.0
    assert check(model, "owning_team")["earned"] == 1.0
    assert check(model, "key_tested")["earned"] == 1.0
    # No model of this project is keyed by customer_id.
    assert check(model, "foreign_keys_tested")["earned"] == 1.0
    assert check(model, "tests_pass")["who"] == "measured"
    assert check(model, "grain")["file"] == "transform/models/m.yml"
    assert check(empty, "grain")["earned"] == 0.0
    assert check(empty, "primary_key_named")["earned"] == 0.0
    assert check(empty, "owning_team")["earned"] == 0.0
    assert check(empty, "key_tested")["earned"] == 0.0

    source = found["raw_table:raw.orders"]
    assert check(source, "description")["earned"] == 1.0
    assert check(source, "columns_described")["earned"] == 0.5
    assert check(source, "loader_and_schedule")["earned"] == 0.0
    assert check(source, "owning_team")["earned"] == 1.0
    assert check(source, "freshness_declared")["earned"] == 1.0
    assert check(source, "loaded_within_target")["earned"] is None
    assert source["label"] == "raw.orders"


def test_the_project_build_with_no_dbt_still_scores_metrics_and_datasets(
    project: Path,
) -> None:
    kinds = {r["kind"] for r in quality_document(project)["resources"]}
    assert kinds == {"metric", "dataset"}


def test_scores_roll_up_by_type_share_and_gaps_rank_by_gain(
    project: Path, manifest: dict[str, Any]
) -> None:
    document = quality_document(project, manifest)
    scored = score.resource_scores(document)
    roll = score.rollup(document, scored)

    assert set(roll["types"]) == {"metric", "model", "dataset", "source"}
    types = roll["types"]
    exact = (
        0.4 * types["metric"]["score"]
        + 0.25 * types["model"]["score"]
        + 0.2 * types["dataset"]["score"]
        + 0.15 * types["source"]["score"]
    )
    # Rounded once to the whole number the API stores, so the band agrees.
    assert isinstance(roll["project"]["score"], int)
    assert abs(roll["project"]["score"] - exact) <= 0.5
    assert roll["project"]["band"] in {"good", "fair", "poor"}

    gaps = score.gaps(document, scored)
    assert [g["gain"] for g in gaps] == sorted((g["gain"] for g in gaps), reverse=True)
    # The shop is the only dataset and its audience section is missing: 16 of
    # its 50 points, weight 2 of 2, share 0.2
    # of the five types' 1.15.
    dataset = next(g for g in gaps if g["resource"]["key"] == "shop")
    audience = next(c for c in dataset["checks"] if c["check"] == "audience")
    assert audience["missing_points"] == 16
    assert audience["gain"] == 2.78
    assert audience["who"] == "git"
    assert audience["code"] == "quality.documentation_missing"
    assert audience["rule"] and audience["suggestion"] and audience["value"]
    # Measured and app checks are never gaps locally.
    assert all(c["who"] == "git" for gap in gaps for c in gap["checks"])

    # A metric weighs 3 in a type of weight 4; the same missing section is worth
    # three times as much on it as on the plain metric.
    def gain(key: str) -> float:
        row = next(g for g in gaps if g["resource"]["key"] == key)
        return next(c["gain"] for c in row["checks"] if c["check"] == "decision")

    assert gain("shop.total_sales") == pytest.approx(
        3 * gain("shop.number_of_orders"), abs=0.02
    )


def test_a_broken_domains_file_refuses_instead_of_scoring_no_owner(
    project: Path, manifest: dict[str, Any]
) -> None:
    from metrics_book.project import ProjectError

    domains = project / "access/domains.yml"
    domains.parent.mkdir(parents=True, exist_ok=True)
    domains.write_text("domains: [unclosed\n")

    with pytest.raises(ProjectError):
        quality_document(project, manifest)
