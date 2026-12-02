from pathlib import Path

import pytest

from metrics_book_runner.catalog.graph import Edge, Graph, Node
from metrics_book_runner.catalog.semantic import read_semantic


@pytest.mark.parametrize("table_name", ['"marts"."fct_orders"', "marts.fct_orders"])
@pytest.mark.parametrize("aliases", [{}, {"fct_orders": "fct_sales"}])
def test_table_spellings_give_identical_edges(
    tmp_path: Path, table_name: str, aliases: dict[str, str]
) -> None:
    folder = tmp_path / "semantic"
    folder.mkdir()
    (folder / "orders.model.aml").write_text(
        "Model orders {\n"
        f"  table_name: '{table_name}'\n"
        "  dimension id { definition: @sql {{ #SOURCE.id }} ;; }\n}"
    )
    mart = aliases.get("fct_orders", "fct_orders")
    transform = Graph(
        [
            Node(f"dbt_model:{mart}", "dbt_model", "mart", mart),
            Node(f"dbt_column:{mart}.id", "dbt_column", "mart", "id"),
        ]
    )

    graph = read_semantic(tmp_path, transform, mart_aliases=aliases)

    assert graph.edges == [
        Edge("model:orders", f"dbt_model:{mart}", "table", "reads"),
        Edge("dimension:orders.id", "model:orders", "column", "contains"),
        Edge("dimension:orders.id", f"dbt_column:{mart}.id", "column", "reads"),
    ]


@pytest.mark.parametrize(
    "table_name",
    ["marts.fct-x", "marts.fct_orders.extra", "marts.FCT_ORDERS", "marts.fct orders"],
)
def test_other_characters_do_not_create_partial_edges(
    tmp_path: Path, table_name: str
) -> None:
    folder = tmp_path / "semantic"
    folder.mkdir()
    (folder / "orders.model.aml").write_text(
        f"Model orders {{ table_name: '{table_name}' }}"
    )
    transform = Graph([Node("dbt_model:fct_orders", "dbt_model", "mart", "fct_orders")])

    assert read_semantic(tmp_path, transform).edges == []
