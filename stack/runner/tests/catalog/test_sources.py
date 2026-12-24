from pathlib import Path

import pytest
from catalog_support import edges_of, load_packages, write_package
from dlt.pipeline import track
from jobs.jobs_support import Runs

from metrics_book.project import Project, Schedule
from metrics_book_runner.catalog.graph import Graph
from metrics_book_runner.catalog.sources import read_sources
from metrics_book_runner.warehouses import Warehouse


def kind_ids(graph: Graph, kind: str) -> list[str]:
    return sorted(id for id, node in graph.nodes.items() if node.kind == kind)


def column_types(graph: Graph, table: str) -> dict[str, object]:
    return {
        node.name: node.attrs["dlt_type"]
        for node in graph.nodes.values()
        if node.kind == "raw_column" and node.id.startswith(f"raw_column:{table}.")
    }


def test_read_sources_gives_each_package_its_resources_tables_and_columns(
    runs: Runs, job_project: Project, warehouse: Warehouse
) -> None:
    load_packages(runs)
    # A package that has never loaded: it has a source and nothing else.
    write_package(job_project.root, "pending", "import dlt\n")

    settings = job_project.root / "pipelines/shop/pipeline.yml"
    settings.write_text(
        "frozen: One-time copy of the old shop.\ncopied_on: 2024-06-30\n"
    )

    graph = read_sources(job_project.root, warehouse)

    # The warehouse says what was ever loaded, not the run history.
    assert {
        node.name: node.attrs["loaded"]
        for node in graph.nodes.values()
        if node.kind == "source"
    } == {"fixture_orders": True, "pending": False, "shop": True}
    assert graph.nodes["source:shop"].attrs["copied_on"] == "2024-06-30"
    assert "copied_on" not in graph.nodes["source:pending"].attrs
    assert {
        id for id, node in graph.nodes.items() if node.attrs.get("frozen") is True
    } == {
        "source:shop",
        "raw_table:raw_shop.customers",
        "raw_table:raw_shop.orders",
        "raw_table:raw_shop.orders__lines",
    }
    # A file mb check would refuse marks nothing and fails nothing here.
    settings.write_text("frozen: true\n")
    ignored: list[str] = []
    unmarked = read_sources(job_project.root, warehouse, ignored=ignored)
    assert not any("frozen" in node.attrs for node in unmarked.nodes.values())
    assert ["pipelines/shop/pipeline.yml" in line for line in ignored] == [True]

    assert kind_ids(graph, "source") == [
        "source:fixture_orders",
        "source:pending",
        "source:shop",
    ]
    assert kind_ids(graph, "resource") == [
        "resource:fixture_orders.orders",
        "resource:shop.customers",
        "resource:shop.orders",
    ]
    # The child table is a table of its own; dlt's _dlt_* tables are not here.
    assert kind_ids(graph, "raw_table") == [
        "raw_table:raw_fixture_orders.orders",
        "raw_table:raw_shop.customers",
        "raw_table:raw_shop.orders",
        "raw_table:raw_shop.orders__lines",
    ]
    assert column_types(graph, "raw_shop.orders") == {
        "order_id": "text",
        "total": "double",
        "_dlt_load_id": "text",
        "_dlt_id": "text",
    }
    assert column_types(graph, "raw_shop.orders__lines") == {
        "sku": "text",
        "quantity": "bigint",
        "_dlt_parent_id": "text",
        "_dlt_list_idx": "bigint",
        "_dlt_id": "text",
    }
    assert column_types(graph, "raw_fixture_orders.orders") == {
        "order_id": "text",
        "_dlt_load_id": "text",
        "_dlt_id": "text",
    }


def test_a_source_has_only_the_schedules_that_load_it(
    runs: Runs, job_project: Project, warehouse: Warehouse
) -> None:
    load_packages(runs)
    graph = read_sources(
        job_project.root,
        warehouse,
        (
            Schedule("chain", "0 2 * * *", 60),
            Schedule("load", "5 * * * *", 60, ("shop",)),
        ),
    )

    def crons(name: str) -> tuple[object, list[str]]:
        attrs = graph.nodes[f"source:{name}"].attrs
        plans = attrs["refresh_schedules"]
        assert isinstance(plans, list)
        return attrs["schedule"], [plan["cron"] for plan in plans]

    assert crons("shop") == ("0 2 * * *, 5 * * * * UTC", ["0 2 * * *", "5 * * * *"])
    assert crons("fixture_orders") == ("0 2 * * * UTC", ["0 2 * * *"])


def test_read_sources_joins_resources_tables_and_child_tables(
    runs: Runs, job_project: Project, warehouse: Warehouse
) -> None:
    load_packages(runs)

    graph = read_sources(job_project.root, warehouse)

    edges = edges_of(graph)
    assert {
        ("resource:shop.orders", "source:shop", "contains"),
        ("raw_table:raw_shop.orders", "resource:shop.orders", "loads"),
        (
            "raw_table:raw_shop.orders__lines",
            "raw_table:raw_shop.orders",
            "child_table",
        ),
        ("raw_column:raw_shop.orders.total", "raw_table:raw_shop.orders", "contains"),
        (
            "raw_column:raw_shop.orders__lines.sku",
            "raw_table:raw_shop.orders__lines",
            "contains",
        ),
    } <= edges
    # A resource loads its own table; the child table is reached through it.
    assert not any(
        child == "raw_table:raw_shop.orders__lines" and kind == "loads"
        for child, _, kind in edges
    )
    assert {edge.level for edge in graph.edges if edge.edge_type == "child_table"} == {
        "table"
    }


def test_a_node_names_its_package_resource_table_and_column(
    runs: Runs, job_project: Project, warehouse: Warehouse
) -> None:
    load_packages(runs)

    nodes = read_sources(job_project.root, warehouse).nodes

    assert (nodes["source:shop"].layer, nodes["source:shop"].name) == ("source", "shop")
    assert nodes["resource:shop.orders"].name == "orders"
    assert nodes["raw_table:raw_shop.orders"].layer == "raw"
    assert nodes["raw_table:raw_shop.orders"].name == "orders"
    assert nodes["raw_column:raw_shop.orders.total"].name == "total"
    assert nodes["raw_column:raw_shop.orders.total"].layer == "raw"


def test_a_project_with_no_packages_has_no_sources(
    job_project: Project, warehouse: Warehouse
) -> None:
    assert read_sources(job_project.root, warehouse).nodes == {}


def test_read_sources_keeps_dlts_working_files_and_telemetry_to_itself(
    runs: Runs,
    job_project: Project,
    warehouse: Warehouse,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    load_packages(runs)
    decoy = tmp_path / "decoy"
    monkeypatch.setenv("DLT_DATA_DIR", str(decoy))
    sent: list[str] = []
    monkeypatch.setattr(
        track, "dlthub_telemetry_track", lambda category, name, props: sent.append(name)
    )

    read_sources(job_project.root, warehouse)

    # The pipelines' working files went to a directory of the call's own, not
    # to the one the environment names.
    assert not decoy.exists()
    assert sent == []


def test_reading_sources_twice_gives_the_same_graph(
    runs: Runs, job_project: Project, warehouse: Warehouse
) -> None:
    load_packages(runs)

    first = read_sources(job_project.root, warehouse)
    second = read_sources(job_project.root, warehouse)

    assert list(first.nodes.values()) == list(second.nodes.values())
    assert first.edges == second.edges


def test_resource_grain_disposition_and_primary_key() -> None:
    from metrics_book_runner.catalog.graph import Node
    from metrics_book_runner.catalog.sources import _add_tables, apply_source_docs

    source = Node("source:shop", "source", "source", "shop")
    graph = Graph([source])
    _add_tables(
        graph,
        "shop",
        [
            [
                "orders",
                None,
                "orders",
                [["id", "text", True], ["amount", "decimal", False]],
                "merge",
            ]
        ],
    )
    apply_source_docs(
        graph,
        "shop",
        {
            "owner": "@shop/data",
            "description": "Store orders.",
            "grains": {"orders": "One row per order."},
        },
    )
    assert graph.nodes["source:shop"].attrs["owner"] == "@shop/data"
    assert graph.nodes["resource:shop.orders"].attrs["write_disposition"] == "merge"
    assert graph.nodes["raw_table:raw_shop.orders"].description == "One row per order."
    assert graph.nodes["raw_column:raw_shop.orders.id"].attrs["primary_key"] is True
    assert "primary_key" not in graph.nodes["raw_column:raw_shop.orders.amount"].attrs


def test_a_table_no_row_reached_is_no_load() -> None:
    from metrics_book_runner.catalog.graph import Node
    from metrics_book_runner.catalog.sources import _add_tables

    def loaded(*seen: bool) -> object:
        graph = Graph([Node("source:shop", "source", "source", "shop")])
        tables = [
            [f"t{number}", None, "orders", [["id", "text", True]], "merge", each]
            for number, each in enumerate(seen)
        ]
        _add_tables(graph, "shop", tables)
        return graph.nodes["source:shop"].attrs["loaded"]

    assert loaded() is False
    assert loaded(False, False) is False
    assert loaded(False, True) is True


def test_a_source_is_called_by_its_name_and_the_second_of_a_name_by_its_folder() -> (
    None
):
    from metrics_book_runner.catalog.graph import Node
    from metrics_book_runner.catalog.sources import apply_source_docs

    graph = Graph(
        [Node(f"source:{it}", "source", "source", it) for it in ("ads", "shop")]
    )
    named: dict[str, str] = {}

    assert apply_source_docs(graph, "ads", {"name": " Web shop "}, named) == []
    (refused,) = apply_source_docs(
        graph, "shop", {"name": "web shop", "owner": "@acme"}, named
    )

    assert graph.nodes["source:ads"].label == "Web shop"
    assert graph.nodes["source:shop"].label is None
    assert graph.nodes["source:shop"].attrs["owner"] == "@acme"
    assert "pipelines/ads/catalog.json" in refused


def test_a_refused_key_is_left_out_and_a_long_text_is_shortened() -> None:
    from metrics_book_runner.catalog.graph import Node
    from metrics_book_runner.catalog.sources import apply_source_docs

    graph = Graph([Node("source:shop", "source", "source", "shop")])

    refused = apply_source_docs(
        graph,
        "shop",
        {"owner": 7, "description": "word " * 1000, "grains": {"a": 1, "b": "g"}},
    )

    assert refused == [
        "pipelines/shop/catalog.json: owner: is text of at most 256 characters; "
        "it is int; the run leaves out all of `owner`",
        "pipelines/shop/catalog.json: description: shown shortened, 4000 of 5000 "
        "characters",
        "pipelines/shop/catalog.json: grains.a: is text of at most 4000 characters; "
        "it is int; the run leaves out all of `grains`",
    ]
    source = graph.nodes["source:shop"]
    assert "owner" not in source.attrs
    assert source.description is not None
    assert source.description.endswith("word…")


@pytest.mark.parametrize("length", [3999, 4000, 4001, 1_000_000])
def test_a_grain_of_any_length_reaches_its_table(length: int) -> None:
    from metrics_book_runner.catalog.graph import Node
    from metrics_book_runner.catalog.sources import apply_source_docs

    graph = Graph(
        [
            Node("source:shop", "source", "source", "shop"),
            Node("raw_table:raw_shop.orders", "raw_table", "raw", "orders"),
        ]
    )

    apply_source_docs(graph, "shop", {"grains": {"orders": "g" * length}})

    shown = graph.nodes["raw_table:raw_shop.orders"].description
    assert shown is not None
    assert len(shown) == min(length, 4000)
