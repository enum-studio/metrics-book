"""The fix round for the quality score: ids, conventions, gains and order."""

from pathlib import Path
from typing import Any

import pytest

from metrics_book.commands import quality as command
from metrics_book.quality import score
from metrics_book.quality.build import labelled, quality_document
from metrics_book.quality.templates import Documentation, parse_documentation
from metrics_book_runner.catalog import graph

AML = """@tag('domain:sales')
Model fct_orders {{
  type: 'table'
  description: '''One row per order.'''
  data_source_name: 'serve'
  table_name: 'marts.fct_orders'

  dimension order_id {{
    type: 'text'
    {key}
    definition: @sql {{{{ #SOURCE.order_id }}}};;
  }}
}}

{dataset_tags}Dataset shop {{
  label: 'Shop'
  description: '''What the shop sold.'''
  data_source_name: 'serve'
  models: [fct_orders]
  relationships: []

  @tag('tier:{tier}')
  @tag('importance:{importance}')
  metric total_sales {{
    label: 'Total sales'
    type: 'number'
    description: '''**Definition:** x'''
    definition: @aql 1 ;;
  }}
}}
"""


def project(
    tmp_path: Path,
    *,
    key: str = "",
    tier: str = "driver",
    importance: str = "medium",
    dataset_tags: str = "",
) -> Path:
    folder = tmp_path / "semantic" / "datasets"
    folder.mkdir(parents=True)
    (tmp_path / "access").mkdir()
    (tmp_path / "access" / "domains.yml").write_text(
        "domains:\n  sales:\n    owner: sales@example.com\n"
        "  ops:\n    owner: ops@example.com\n"
    )
    (folder / "shop.dataset.aml").write_text(
        AML.format(key=key, tier=tier, importance=importance, dataset_tags=dataset_tags)
    )
    return tmp_path


def model(name: str, **values: Any) -> dict[str, Any]:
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


def source(**values: Any) -> dict[str, Any]:
    return {
        "name": "orders",
        "source_name": "shop",
        "schema": "raw_shop",
        "identifier": "orders",
        "package_name": "p",
        "description": "Orders.",
        "columns": {},
        "freshness": {},
        "meta": {},
        "tags": [],
        "original_file_path": "models/sources.yml",
        **values,
    }


def by_key(document: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {r["key"]: r for r in document["resources"]}


def earned(resource: dict[str, Any], name: str) -> float | None:
    found: float | None = next(
        c["earned"] for c in resource["checks"] if c["check"] == name
    )
    return found


def key_named(root: Path, manifest: dict[str, Any]) -> float | None:
    found = by_key(quality_document(root, manifest))["dbt_model:fct_orders"]
    return earned(found, "primary_key_named")


def test_every_kind_has_the_id_the_runner_catalog_writes(tmp_path: Path) -> None:
    root = project(tmp_path)
    manifest = {
        "metadata": {"project_name": "p"},
        "nodes": {"model.p.fct_orders": model("fct_orders")},
        "sources": {"source.p.shop.orders": source(schema="Raw_Shop")},
    }
    keys = by_key(quality_document(root, manifest))

    assert set(keys) == {
        graph.metric_id("shop", "total_sales"),
        graph.dataset_id("shop"),
        graph.dbt_model_id("fct_orders"),
        graph.raw_table_id("raw_shop", "orders"),
    }
    assert score.bare_key(graph.metric_id("shop", "total_sales")) == "shop.total_sales"


@pytest.mark.parametrize(
    ("tier", "importance", "weight"),
    [
        ("driver", "high", 2),
        ("guardrail", "medium", 2),
        ("north_star", "medium", 3),
        ("driver", "critical", 3),
        ("diagnostic", "low", 1),
    ],
)
def test_a_metric_weighs_by_importance_and_tier(
    tmp_path: Path, tier: str, importance: str, weight: int
) -> None:
    root = project(tmp_path, tier=tier, importance=importance)
    found = by_key(quality_document(root))

    assert found["metric:shop.total_sales"]["weight"] == weight
    assert found["dataset:shop"]["weight"] == 2


def test_a_primary_key_is_named_by_the_aml_a_constraint_or_one_tested_column(
    tmp_path: Path,
) -> None:
    named = project(tmp_path / "a", key="primary_key: true")
    plain = project(tmp_path / "b")
    manifest: dict[str, Any] = {
        "metadata": {"project_name": "p"},
        "nodes": {
            "model.p.fct_orders": model("fct_orders", meta={"primary_key": "order_id"})
        },
    }
    assert key_named(named, manifest) == 1.0
    # meta.primary_key is not a convention.
    assert key_named(plain, manifest) == 0.0
    constrained = {
        "metadata": {"project_name": "p"},
        "nodes": {
            "model.p.fct_orders": model(
                "fct_orders", constraints=[{"type": "primary_key"}]
            )
        },
    }
    assert key_named(plain, constrained) == 1.0
    tested = {
        "metadata": {"project_name": "p"},
        "nodes": {
            "model.p.fct_orders": model("fct_orders"),
            **{
                f"test.p.{kind}": {
                    "resource_type": "test",
                    "attached_node": "model.p.fct_orders",
                    "column_name": "order_id",
                    "test_metadata": {"name": kind, "kwargs": {}},
                    "depends_on": {"nodes": []},
                }
                for kind in ("unique", "not_null")
            },
        },
    }
    assert key_named(plain, tested) == 1.0


def test_a_model_is_owned_through_its_group_and_a_source_through_its_domain(
    tmp_path: Path,
) -> None:
    root = project(tmp_path)
    manifest = {
        "metadata": {"project_name": "p"},
        "groups": {
            "group.p.sales": {"name": "sales", "owner": {"email": "a@example.com"}},
            "group.p.nobody": {"name": "nobody", "owner": {}},
        },
        "nodes": {
            "model.p.fct_orders": model("fct_orders", group="sales"),
            "model.p.a": model("a", group="nobody"),
            "model.p.b": model(
                "b", tags=["owner:sales"], meta={"owner": "sales", "group": "sales"}
            ),
        },
        "sources": {
            "source.p.shop.orders": source(meta={"domain": "ops"}),
            "source.p.shop.tagged": source(
                name="tagged", identifier="tagged", meta={"owner": "ops"}
            ),
            "source.p.shop.unknown": source(
                name="unknown", identifier="unknown", meta={"domain": "nowhere"}
            ),
        },
    }
    found = by_key(quality_document(root, manifest))

    assert earned(found["dbt_model:fct_orders"], "owning_team") == 1.0
    assert earned(found["dbt_model:a"], "owning_team") == 0.0
    assert earned(found["dbt_model:b"], "owning_team") == 0.0
    assert earned(found["raw_table:raw_shop.orders"], "owning_team") == 1.0
    # meta.owner and the owner tag are no convention; an undeclared domain owns nothing.
    assert earned(found["raw_table:raw_shop.tagged"], "owning_team") == 0.0
    assert earned(found["raw_table:raw_shop.unknown"], "owning_team") == 0.0


def test_a_source_has_a_schedule_when_its_pipeline_readme_has_the_section(
    tmp_path: Path,
) -> None:
    root = project(tmp_path)
    folder = root / "pipelines" / "shop"
    folder.mkdir(parents=True)
    (folder / "README.md").write_text("# shop\n\n## Schedule\nHourly, in the chain.\n")
    manifest = {
        "metadata": {"project_name": "p"},
        "sources": {
            "source.p.shop.orders": source(),
            "source.p.other.x": source(name="x", identifier="x", schema="raw_other"),
        },
    }
    found = by_key(quality_document(root, manifest))
    assert earned(found["raw_table:raw_shop.orders"], "loader_and_schedule") == 1.0
    assert earned(found["raw_table:raw_other.x"], "loader_and_schedule") == 0.0

    (folder / "README.md").write_text(
        "# shop\n\n## Schedule\n\n## Known quirks\nNone.\n"
    )
    found = by_key(quality_document(root, manifest))
    assert earned(found["raw_table:raw_shop.orders"], "loader_and_schedule") == 0.0


def test_a_dataset_is_owned_by_the_owner_of_its_domain(tmp_path: Path) -> None:
    def owning(name: str, tags: str) -> float | None:
        document = quality_document(project(tmp_path / name, dataset_tags=tags))
        return earned(by_key(document)["dataset:shop"], "owning_team")

    assert owning("plain", "") == 0.0
    assert owning("owner_tag", "@tag('owner:sales')\n") == 0.0
    assert owning("undeclared", "@tag('domain:nowhere')\n") == 0.0
    assert owning("declared", "@tag('domain:sales')\n") == 1.0


def test_local_and_remote_rank_the_same_gaps_in_the_same_order(
    tmp_path: Path,
) -> None:
    root = project(tmp_path)
    manifest = {
        "metadata": {"project_name": "p"},
        "nodes": {"model.p.fct_orders": model("fct_orders")},
        "sources": {"source.p.shop.orders": source()},
    }
    document = quality_document(root, manifest)
    local = score.gaps(document, score.resource_scores(document))
    assert local
    # The API's reply is the same list: bare keys, kinds, gain then kind then key.
    for gap in local:
        assert ":" not in gap["resource"]["key"]
        assert gap["resource"]["kind"] in ("metric", "model", "dataset", "source")
    order = [(-g["gain"], g["resource"]["kind"], g["resource"]["key"]) for g in local]
    assert order == sorted(order)
    # Fed back through the remote path, nothing is reordered or rekeyed.
    again = [command._enrich(dict(g)) for g in local]
    assert [(g["resource"]["kind"], g["resource"]["key"]) for g in again] == [
        (g["resource"]["kind"], g["resource"]["key"]) for g in local
    ]
    assert [c["suggestion"] for g in again for c in g["checks"]] == [
        c["suggestion"] for g in local for c in g["checks"]
    ]


def test_a_gain_does_not_divide_by_the_shares_of_the_types_present(
    tmp_path: Path,
) -> None:
    # Only a metric and a dataset exist; the API still divides by all five shares.
    document = quality_document(project(tmp_path))
    scored = score.resource_scores(document)
    metric = next(
        g for g in score.gaps(document, scored) if g["resource"]["kind"] == "metric"
    )
    # One metric holds the whole type weight, so a missing point is worth its share.
    assert metric["checks"][0]["gain"] == pytest.approx(
        metric["checks"][0]["missing_points"] * 0.4 / 1.15, abs=0.01
    )


def test_gaps_tie_by_kind_then_key(tmp_path: Path) -> None:
    document = {
        "shares": {"metric": 0.4, "model": 0.25, "dataset": 0.2, "source": 0.15},
        "bands": {"good": 80, "fair": 50},
        "resources": [
            {
                "kind": kind,
                "key": f"{prefix}:{key}",
                "label": key,
                "area": None,
                "weight": 1,
                "checks": [
                    {
                        "dimension": "documentation",
                        "check": "description",
                        "points": 10,
                        "earned": 0.0,
                        "who": "git",
                        "file": "f",
                        "detail": "",
                    }
                ],
            }
            for kind, prefix, key in (
                ("model", "dbt_model", "b"),
                ("model", "dbt_model", "a"),
                ("metric", "metric", "z"),
            )
        ],
    }
    document["shares"] = {"metric": 0.25, "model": 0.25, "dataset": 0.2, "source": 0.15}
    found = score.gaps(document, score.resource_scores(document))
    assert [(g["resource"]["kind"], g["resource"]["key"]) for g in found] == [
        ("metric", "z"),
        ("model", "a"),
        ("model", "b"),
    ]


def test_a_section_the_project_adds_is_asked_for_in_the_form_that_is_credited() -> None:
    _, suggestion = score.fix_for(
        "dataset", {"check": "audience", "dimension": "documentation", "file": "d.aml"}
    )
    assert suggestion.startswith("Write a **Who it is for:** line in the description")
    assert labelled("**Who it is for:** the board", "Who it is for")


def test_a_gap_field_names_the_file_and_never_a_bare_key() -> None:
    resource = {"kind": "metric", "key": "shop.total_sales"}
    owned = score.gap_check(
        resource,
        {
            "dimension": "ownership",
            "check": "business_owner",
            "who": "app",
            "file": None,
        },
        1,
    )
    filed = score.gap_check(
        resource,
        {
            "dimension": "documentation",
            "check": "formula",
            "who": "git",
            "file": "a.aml",
        },
        1,
    )
    assert filed["field"] == "a.aml:formula"
    assert owned["field"] == "metric shop.total_sales:business_owner"


def test_the_three_refusals_that_had_no_suggestion_now_have_one() -> None:
    found: list[tuple[str, str]] = []

    def problem(
        field: str,
        value: object,
        rule: str,
        suggestion: str = "Remove this entry.",
        code: str = "",
    ) -> None:
        found.append((field, suggestion))

    def mapping(value: object, where: str) -> dict[str, object]:
        assert isinstance(value, dict)
        return value

    parse_documentation(
        {
            "metric": {
                "off": "Watch out",
                "sections": [{"name": "Accounting", "required": "yes"}],
            },
            "model": {"sections": "Grain"},
        },
        problem,
        mapping,
    )
    assert found
    assert all(s != "Remove this entry." for _, s in found)


def test_off_and_sections_compare_names_without_case() -> None:
    refused: list[str] = []

    def problem(field: str, value: object, rule: str, *rest: object) -> None:
        refused.append(field)

    def mapping(value: object, where: str) -> dict[str, object]:
        assert isinstance(value, dict)
        return value

    documentation = parse_documentation(
        {"metric": {"off": ["Watch out"], "sections": [{"name": "watch OUT"}]}},
        problem,
        mapping,
    )
    assert refused == ["documentation.metric.sections[0].name"]
    assert isinstance(documentation, Documentation)


def _document(checks: list[tuple[float, float]]) -> dict[str, Any]:
    return {
        "shares": {"metric": 0.4, "model": 0.25, "dataset": 0.2, "source": 0.15},
        "bands": {"good": 80, "fair": 50},
        "resources": [
            {
                "kind": "dataset",
                "key": "dataset:shop",
                "label": "shop",
                "area": None,
                "weight": 1,
                "checks": [
                    {
                        "dimension": "documentation",
                        "check": f"c{i}",
                        "points": points,
                        "earned": earned_,
                        "who": "git",
                    }
                    for i, (points, earned_) in enumerate(checks)
                ],
            }
        ],
    }


def test_a_resource_score_is_a_whole_number_as_the_api_stores_it() -> None:
    # 67.5 rounds half up, as the runner's whole() does, and stays an int.
    document = _document([(135, 1.0), (65, 0.0)])
    (row,) = score.resource_scores(document)
    assert row["score"] == 68 and isinstance(row["score"], int)


def test_a_gain_sums_the_missing_points_unrounded() -> None:
    # Thirty checks each miss 0.004 points, which rounds to 0 one by one. Their
    # exact sum, 0.12 points at the dataset's 0.2 share, is a gain of 0.02.
    document = _document([(0.004, 0.0)] * 30 + [(99.88, 1.0)])
    (gap,) = score.gaps(document, score.resource_scores(document))
    assert {c["missing_points"] for c in gap["checks"]} == {0.0}
    assert gap["gain"] == 0.02


def test_the_owner_suggestion_never_points_at_groups_yml() -> None:
    check = {"dimension": "ownership", "check": "owning_team"}
    for kind in ("dataset", "model", "source"):
        _, suggestion = score.fix_for(kind, check)
        assert "_groups.yml" not in suggestion
        assert "access/domains.yml" in suggestion
    assert score.fix_for("model", check)[1].startswith(
        "Set +group: <domain> in dbt_project.yml"
    )
