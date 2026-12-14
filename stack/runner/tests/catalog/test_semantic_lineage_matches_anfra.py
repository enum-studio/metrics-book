import importlib.util
import json
import shutil
from collections.abc import Iterator
from pathlib import Path
from types import ModuleType

import httpx
import pytest
from testkit import anfra
from testkit.postgres import container_name as runner_container_name

from metrics_book_runner.catalog.dbt import read_dbt
from metrics_book_runner.catalog.graph import Graph
from metrics_book_runner.catalog.semantic import read_semantic

CHECKOUT = Path(__file__).resolve().parents[4]
# Rows are (metric node id, field fqn, anfra 0.14.2 omission construct).
KNOWN_ANFRA_OMISSIONS = (
    (
        "metric:ecommerce_customers.cohort_net_sales_retention_rate",
        "fct_ecommerce_high_level__cohort_months.cohort_net_sales_in_month_zero_excl_vat_eur",
        "dataset_defined_dimension_reference",
    ),
    (
        "metric:ecommerce_customers.cohort_net_sales_retention_rate",
        "fct_ecommerce_high_level__cohort_months.months_since_first_order",
        "dataset_defined_dimension_reference",
    ),
    (
        "metric:ecommerce_customers.cohort_net_sales_retention_rate",
        "fct_ecommerce_high_level__cohort_months.cohort_month_start_date",
        "dataset_defined_dimension_reference",
    ),
    (
        "metric:ecommerce_customers.number_of_active_customers",
        "dim_ecommerce_high_level__dates.calendar_month_start_date",
        "with_relationships_right_endpoint",
    ),
    (
        "metric:ecommerce_customers.number_of_active_customers",
        "dim_ecommerce_high_level__dates.calendar_date",
        "with_relationships_right_endpoint",
    ),
    (
        "metric:ecommerce_inventory.latest_share_of_variants_out_of_stock",
        "dim_products_base__variants.is_variant_for_sale",
        "model_measure_filter_on_another_model",
    ),
    (
        "metric:ecommerce_inventory.number_of_variant_days_out_of_stock",
        "dim_products_base__variants.is_variant_for_sale",
        "model_measure_filter_on_another_model",
    ),
    (
        "metric:ecommerce_inventory.total_estimated_lost_net_sales_excl_vat",
        "dim_products_base__variants.is_variant_for_sale",
        "model_measure_filter_on_another_model",
    ),
)
KNOWN_ANFRA_OMISSIONS_BY_METRIC = {
    metric_id: {
        field
        for row_metric, field, _construct in KNOWN_ANFRA_OMISSIONS
        if row_metric == metric_id
    }
    for metric_id, _field, _construct in KNOWN_ANFRA_OMISSIONS
}


def reached_fields(graph: Graph, start: str) -> set[str]:
    pending, seen = [start], set()
    while pending:
        current = pending.pop()
        if current in seen:
            continue
        seen.add(current)
        pending.extend(
            e.parent_id
            for e in graph.edges
            if e.child_id == current and e.edge_type == "uses"
        )
    return {id.removeprefix("dimension:") for id in seen if id.startswith("dimension:")}


def dev_anfra() -> ModuleType:
    script = CHECKOUT / "templates/ecommerce/semantic/scripts/dev_anfra.py"
    spec = importlib.util.spec_from_file_location("catalog_dev_anfra", script)
    assert spec and spec.loader
    dev = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(dev)
    return dev


@pytest.fixture
def anfra_server(
    subprocess: ModuleType, tmp_path: Path, template_semantic_state: Path
) -> Iterator[str]:
    dev = dev_anfra()
    state = template_semantic_state
    repo = tmp_path / "repo"
    repo.mkdir(mode=0o755)
    dev.stage(dev.SEMANTIC, repo)
    shutil.copyfile(
        state / "anfra_config/data_sources.yml", repo / ".anfra/data_sources.yml"
    )
    with anfra.server(
        dev.anfra_image(),
        repo,
        dev.mounts(state),
        runner_container_name() + "_catalog_anfra",
    ) as url:
        yield url


def test_every_template_metric_matches_real_anfra(
    anfra_server: str, template_semantic_state: Path
) -> None:
    build = template_semantic_state / "build"
    with httpx.Client(base_url=anfra_server, timeout=30, trust_env=False) as client:
        manifest = json.loads((build / "manifest.json").read_text())
        transform = read_dbt(manifest, {"nodes": {}}, Graph(), "duckdb").graph
        aliases = {
            n["alias"]: n["name"]
            for n in manifest["nodes"].values()
            if n["resource_type"] == "model"
        }
        graph = read_semantic(
            CHECKOUT / "examples/ecommerce", transform, mart_aliases=aliases
        )
        sales = reached_fields(graph, "metric:ecommerce_sales.total_net_sales_excl_vat")
        assert any(
            e.child_id == f"dimension:{field}"
            and e.parent_id
            == "dbt_column:fct_orders_base__order_lines.net_sales_excl_vat_eur"
            for field in sales
            for e in graph.edges
        )
        metrics = [n for n in graph.nodes.values() if n.kind == "metric"]
        assert len({n.dataset for n in metrics}) == 8
        dependencies = {}
        metric_ids = {metric.id for metric in metrics}
        assert set(KNOWN_ANFRA_OMISSIONS_BY_METRIC) <= metric_ids
        observed_extras = {}
        anfra_only = {}
        anfra_fields_by_metric = {}
        # core.lineage includes prefix matches and may stop at a measure.
        # Follow the exact target links, recursively, to compare reachability.
        for metric in metrics:
            pending = [f"{metric.dataset}.{metric.name}"]
            seen = set()
            fields = set()
            while pending:
                target = pending.pop()
                if target in seen:
                    continue
                seen.add(target)
                if target not in dependencies:
                    parent, child = target.rsplit(".", 1)
                    response = client.post(
                        "/api/core.lineage",
                        json={"targets": [{"parent": parent, "child": child}]},
                    )
                    response.raise_for_status()
                    (result,) = response.json()["results"]
                    assert not result.get("error"), result
                    diagram = result["diagram"]
                    nodes = {
                        node["id"]: node
                        for card in diagram["cards"]
                        for section in card.get("sections", [])
                        for node in section["nodes"]
                    }
                    roots = [
                        node
                        for node in nodes.values()
                        if node["props"]["fqn"] == target
                    ]
                    assert len(roots) == 1 or diagram["total"] == 0, (
                        target,
                        result,
                    )
                    # anfra also links a metric to its tags, and does not list them.
                    dependencies[target] = [
                        nodes[link["to"]]
                        for link in (roots[0].get("links", []) if roots else [])
                        if link["type"] == "refers"
                        and not link["to"].startswith("aml.tag:")
                    ]
                for node in dependencies[target]:
                    name = node["props"]["fqn"]
                    if node["type"] == "aml.dimension":
                        fields.add(name)
                    pending.append(name)
            actual = reached_fields(graph, metric.id)
            anfra_fields_by_metric[metric.id] = fields
            if fields - actual:
                anfra_only[metric.id] = sorted(fields - actual)
            extras = actual - fields
            if extras:
                observed_extras[metric.id] = extras

        unexpected_anfra = {
            metric_id: fields for metric_id, fields in anfra_only.items() if fields
        }
        assert unexpected_anfra == {}, (
            f"The graph is missing fields reported by anfra: {unexpected_anfra}"
        )

        stale_pins = {
            metric_id: sorted(fields & anfra_fields_by_metric[metric_id])
            for metric_id, fields in KNOWN_ANFRA_OMISSIONS_BY_METRIC.items()
            if fields & anfra_fields_by_metric[metric_id]
        }
        assert stale_pins == {}, (
            f"anfra now reports pinned omissions; remove these pins: {stale_pins}"
        )

        unexpected_extras = {
            metric_id: sorted(
                fields - KNOWN_ANFRA_OMISSIONS_BY_METRIC.get(metric_id, set())
            )
            for metric_id, fields in observed_extras.items()
            if fields - KNOWN_ANFRA_OMISSIONS_BY_METRIC.get(metric_id, set())
        }
        assert unexpected_extras == {}, (
            "The graph has fields not reported by anfra and not pinned as "
            f"known omissions: {unexpected_extras}"
        )

        missing_pinned_edges = {
            metric_id: sorted(fields - observed_extras.get(metric_id, set()))
            for metric_id, fields in KNOWN_ANFRA_OMISSIONS_BY_METRIC.items()
            if fields - observed_extras.get(metric_id, set())
        }
        assert missing_pinned_edges == {}, (
            "The graph no longer contains pinned known omissions: "
            f"{missing_pinned_edges}"
        )
