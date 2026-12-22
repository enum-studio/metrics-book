from pathlib import Path

import pytest
import yaml

from metrics_book_runner.catalog.semantic import read_semantic

DEFAULT_VALUES = {
    "matures_after_days": 0,
    "date": None,
    "periods": ["7d", "28d", "90d", "12m"],
    "period": "90d",
    "compare": "last_year",
    "grain": "auto",
    "breakdowns": {},
    "breakdown": "none",
}


@pytest.fixture
def project_root(tmp_path: Path) -> Path:
    folder = tmp_path / "semantic"
    folder.mkdir()
    (folder / "sales.dataset.aml").write_text("""Dataset sales {
      metric total_sales { definition: @aql 1 ;; }
      metric number_of_orders { definition: @aql 2 ;; }
    }""")
    return tmp_path


def test_missing_values_file_uses_spec_defaults(project_root: Path) -> None:
    graph = read_semantic(project_root)
    assert {node.name for node in graph.nodes.values() if node.kind == "metric"} == {
        "total_sales",
        "number_of_orders",
    }
    for node in graph.nodes.values():
        if node.kind == "metric":
            assert node.attrs["values"] == DEFAULT_VALUES
        else:
            assert "values" not in node.attrs


@pytest.mark.parametrize("selection", [None, [], ["country"]])
def test_values_resolve_key_by_key(
    project_root: Path, selection: list[str] | None
) -> None:
    override = {
        "grain": "day",
        "period": "7d",
        "breakdown": "none",
        "matures_after_days": 14,
    }
    if selection is not None:
        override["breakdowns"] = selection
    document = {
        "defaults": {"date": "orders.created_on", "compare": "previous_period"},
        "datasets": {
            "sales": {
                "date": "orders.paid_on",
                "periods": ["7d", "90d"],
                "breakdowns": {
                    "country": "orders.country",
                    "channel": "orders.channel",
                },
                "breakdown": "country",
                "grain": "week",
            }
        },
        "metrics": {"sales.total_sales": override},
    }
    (project_root / "semantic/metric_values.yml").write_text(yaml.safe_dump(document))
    graph = read_semantic(project_root)
    values = graph.nodes["metric:sales.total_sales"].attrs["values"]
    assert values == {
        "matures_after_days": 14,
        "date": "orders.paid_on",
        "periods": ["7d", "90d"],
        "period": "7d",
        "compare": "previous_period",
        "grain": "day",
        "breakdown": "none",
        "breakdowns": {
            name: document["datasets"]["sales"]["breakdowns"][name]
            for name in (selection if selection is not None else ["country", "channel"])
        },
    }
    inherited = graph.nodes["metric:sales.number_of_orders"].attrs["values"]
    assert inherited == {
        **values,
        "matures_after_days": 0,
        "period": "90d",
        "grain": "week",
        "breakdown": "country",
        "breakdowns": {"country": "orders.country", "channel": "orders.channel"},
    }


@pytest.mark.parametrize(
    ("document", "expected"),
    [
        ("[", DEFAULT_VALUES),
        ("[]", DEFAULT_VALUES),
        ("defaults: null", DEFAULT_VALUES),
        ("datasets: []", DEFAULT_VALUES),
        ("metrics: null", DEFAULT_VALUES),
        ("defaults: {grain: nonsense}", DEFAULT_VALUES),
        ("datasets: {missing: {}}", DEFAULT_VALUES),
        ("metrics: {sales.missing: {}}", DEFAULT_VALUES),
        ("metrics: {sales.total_sales: {periods: []}}", DEFAULT_VALUES),
        ("metrics: {sales.total_sales: {breakdowns: [unknown]}}", None),
        ("metrics: {sales.total_sales: {period: 1d}}", None),
        ("metrics: {sales.total_sales: {breakdown: unknown}}", None),
    ],
)
def test_bad_values_entries_warn_without_losing_metrics(
    project_root: Path, document: str, expected: dict[str, object] | None
) -> None:
    (project_root / "semantic/metric_values.yml").write_text(document)
    warnings: dict[str, int] = {}
    graph = read_semantic(project_root, warnings=warnings)
    assert warnings == {"metric_values": 1}
    assert "metric:sales.total_sales" in graph.nodes
    attrs = graph.nodes["metric:sales.total_sales"].attrs
    if expected is None:
        assert "values" not in attrs
    else:
        assert attrs["values"] == expected
    assert (
        graph.nodes["metric:sales.number_of_orders"].attrs["values"] == DEFAULT_VALUES
    )


@pytest.mark.parametrize(
    ("document", "periods", "period"),
    [
        ("datasets: {sales: {periods: [7d, 28d]}}", ["7d", "28d"], "7d"),
        ("defaults: {periods: [12m]}", ["12m"], "12m"),
        # The pages' own keys: the sync has no use for them and must not warn.
        (
            "{defaults: {periods: [12m]}, value_order: {orders.channel: [web]}, "
            "value_tones: {orders.channel: {web: fine}}}",
            ["12m"],
            "12m",
        ),
    ],
)
def test_values_implicit_period_is_offered(
    project_root: Path, document: str, periods: list[str], period: str
) -> None:
    (project_root / "semantic/metric_values.yml").write_text(document)
    warnings: dict[str, int] = {}
    graph = read_semantic(project_root, warnings=warnings)
    assert warnings == {"metric_values": 0}
    for key in ("total_sales", "number_of_orders"):
        assert graph.nodes[f"metric:sales.{key}"].attrs["values"] == {
            **DEFAULT_VALUES,
            "periods": periods,
            "period": period,
        }
