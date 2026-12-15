from pathlib import Path

from metrics_book_runner.catalog.terms import read_terms

EXAMPLE = Path(__file__).resolve().parents[4] / "examples/ecommerce"


def test_term_files_link_to_metrics_and_dimensions() -> None:
    graph = read_terms(EXAMPLE)
    node = graph.nodes["term:cohort"]
    assert node.label == "Cohort"
    assert node.attrs["aliases"] == ["Customer cohort", "Acquisition cohort"]
    parents = {e.parent_id for e in graph.edges if e.child_id == node.id}
    assert "metric:ecommerce_customers.cohort_retention_rate" in parents
    assert (
        "dimension:fct_orders_base__customer_months.months_since_first_order" in parents
    )
    assert all(e.edge_type == "related" for e in graph.edges if e.child_id == node.id)


def test_term_groups_reach_the_catalog() -> None:
    graph = read_terms(EXAMPLE)
    assert graph.nodes["term:cohort"].attrs["group"] == "customers"
    assert graph.nodes["term:contribution_margin_ladder"].attrs["group"] == "profit"


def test_a_terms_folder_reaches_the_catalog_from_its_file_or_its_dimension() -> None:
    nodes = read_terms(EXAMPLE).nodes
    channel = nodes["dimension:fct_orders_base__orders.channel"]
    assert nodes["term:cohort"].attrs["domain"] == "customers.retention"
    assert channel.attrs["domain"] == "marketing.acquisition"
    assert nodes["term:metric_naming_pattern"].attrs["domain"] is None


def test_example_explains_metric_name_patterns() -> None:
    node = read_terms(EXAMPLE).nodes["term:metric_naming_pattern"]
    assert node.attrs["group"] == "name_patterns"
    assert node.template == "ecommerce@1"
    assert node.description is not None
    assert "kind, subject, qualifier, VAT basis and currency" in node.description
