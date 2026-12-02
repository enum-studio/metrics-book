from pathlib import Path

import pytest
import testkit
from testkit.reports import install_reports

from metrics_book.report_catalog import report_catalog
from metrics_book_runner.catalog.reports import read_reports


@pytest.fixture
def legacy_reports(tmp_path: Path) -> Path:
    root = testkit.project(tmp_path / "shop", template="ecommerce")
    install_reports(root)
    return root


def test_eight_reports_preserve_display_audience_and_read_dependencies(
    legacy_reports: Path,
) -> None:
    graph = read_reports(legacy_reports)
    reports = [n for n in graph.nodes.values() if n.kind == "report"]
    assert len(reports) == 8
    for entry in report_catalog(legacy_reports):
        report = graph.nodes[f"report:{entry['path']}"]
        assert report.attrs["audience"] == entry["audience"]
        parents = {e.parent_id for e in graph.edges if e.child_id == report.id}
        assert {f"dataset:{d}" for d in entry["datasets"]} <= parents
        assert {f"metric:{m}" for m in entry["metrics"]} <= parents
        assert any(p.startswith("dimension:") for p in parents)


def test_declared_report_membership_survives_and_controls_visibility(
    legacy_reports: Path,
) -> None:
    from metrics_book_runner.catalog.graph import downstream_datasets

    graph = downstream_datasets(read_reports(legacy_reports))
    entries = report_catalog(legacy_reports)
    assert len(entries) == 8
    for entry in entries:
        report = graph.nodes[f"report:{entry['path']}"]
        assert set(report.datasets) == set(entry["datasets"])
        assert set(report.datasets).intersection(entry["datasets"])
        assert not set(report.datasets).intersection({"unrelated_private_dataset"})


@pytest.mark.parametrize("separator", [":", " /* output label */ :", " // label\n:"])
@pytest.mark.parametrize(
    "block,expression,dependency",
    [
        (
            "measures",
            "count(fct_orders_base__orders.order_id)",
            "dimension:fct_orders_base__orders.order_id",
        ),
        ("measures", "number_of_orders", "metric:ecommerce_sales.number_of_orders"),
        (
            "measures",
            "total_net_sales_excl_vat",
            "metric:ecommerce_sales.total_net_sales_excl_vat",
        ),
        (
            "dimensions",
            "fct_orders_base__orders.order_id",
            "dimension:fct_orders_base__orders.order_id",
        ),
    ],
)
def test_report_aliases_are_not_expression_dependencies(
    tmp_path: Path, block: str, separator: str, expression: str, dependency: str
) -> None:
    semantic = tmp_path / "semantic"
    apps = semantic / "apps"
    apps.mkdir(parents=True)
    (semantic / "sales.dataset.aml").write_text("""Model fct_orders_base__orders {
      dimension order_id {}
    }
    Dataset ecommerce_sales {
      models: [fct_orders_base__orders]
      metric total_net_sales_excl_vat { definition: @aql 1 ;; }
      metric number_of_orders {
        definition: @aql count(fct_orders_base__orders.order_id) ;;
      }
    }""")
    (apps / "_meta.yaml").write_text("""apps:
  aliases.html:
    name: Aliased query
    audience: [all]
    owner: data@example.com
""")
    (apps / "aliases.html").write_text(
        "app.createQuery('aliased', { dataset: 'ecommerce_sales', aql: `explore { "
        f"{block} {{ total_net_sales_excl_vat{separator} {expression} }} "
        "}` });"
    )
    graph = read_reports(tmp_path)
    assert {
        edge.parent_id
        for edge in graph.edges
        if edge.child_id == "report:aliases.html" and edge.edge_type == "uses"
    } == {"dataset:ecommerce_sales", dependency}


@pytest.mark.parametrize(
    "metadata",
    [
        "",
        "    icon: chart-line\n    tags: [sales]\n    endorsed: true\n",
    ],
)
def test_report_attrs_read_the_head_and_host_metadata(
    tmp_path: Path, metadata: str
) -> None:
    apps = tmp_path / "semantic/apps"
    apps.mkdir(parents=True)
    (apps / "_meta.yaml").write_text(
        "apps:\n  sales.html:\n    audience: [viewer]\n"
        "    owner: data@example.com\n" + metadata
    )
    (apps / "sales.html").write_text(
        "<!doctype html><!-- Old comment --><head>"
        '<META content="Sales &amp; orders." NAME="description">'
        + (
            '<meta content="https://example.com/sales.png" property="og:image">'
            if metadata
            else ""
        )
        + '</head><body><meta name="description" content="Ignore"></body>'
    )
    report = read_reports(tmp_path).nodes["report:sales.html"]
    assert report.description == report.attrs["description"] == "Sales & orders."
    assert report.attrs["og_image"] == (
        "https://example.com/sales.png" if metadata else None
    )
    assert report.attrs["icon"] == ("chart-line" if metadata else None)
    assert report.attrs["tags"] == (["sales"] if metadata else [])
    assert report.attrs["endorsed"] == bool(metadata)
    assert report.attrs["metrics"] == []
