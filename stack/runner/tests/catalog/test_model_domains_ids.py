"""The shared restricted-domains module names nodes as the catalog graph does."""

from metrics_book.project.model_domains import model_node_id, raw_table_node_id
from metrics_book_runner.catalog.graph import dbt_model_id, raw_table_id


def test_node_ids_equal_the_graphs() -> None:
    assert model_node_id("fct_pay") == dbt_model_id("fct_pay")
    assert raw_table_node_id("hr", "salaries") == raw_table_id("hr", "salaries")
