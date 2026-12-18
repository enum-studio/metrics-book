import os
import subprocess
import sys
from pathlib import Path

import pytest

from metrics_book_runner.catalog.graph import Graph, Node
from metrics_book_runner.catalog.semantic import read_semantic
from metrics_book_runner.catalog.tree import read_tree


@pytest.mark.parametrize(
    "bad",
    [
        None,
        "[",
        "roots: null\nedges: []",
        "unknown",
        pytest.param("x: " + "[" * 20_000 + "]" * 20_000, id="deep_yaml"),
        pytest.param("x: " + "1" * 5_000, id="large_integer"),
    ],
)
def test_tree_metadata_survives_bad_files_and_template_removal(
    tmp_path: Path, bad: str | None
) -> None:
    folder = tmp_path / "semantic/metric_tree/templates/shop"
    folder.mkdir(parents=True)
    (tmp_path / "semantic/sales.dataset.aml").write_text("""Dataset sales {
      metric total_sales { definition: @aql 1 ;; }
      metric number_of_orders { definition: @aql 2 ;; }
    }""")
    document = """roots: [total_sales, number_of_orders]
edges:
  - parent: total_sales
    operator: sum
    children: [{metric: number_of_orders, sign: -1}]
  - parent: total_sales
    operator: product
    children: [{metric: number_of_orders}]
"""
    path = folder / "metric_tree.yml"
    path.write_text(document)
    extra = folder.parent / "own/metric_tree.yml"
    extra.parent.mkdir()
    if bad is not None:
        extra.write_text(
            document.replace("number_of_orders", "missing") if bad == "unknown" else bad
        )
    warnings: dict[str, int] = {}
    graph = read_semantic(tmp_path, warnings=warnings)
    attrs = graph.nodes["metric:sales.total_sales"].attrs
    assert type(attrs["tree_root"]) is int
    assert attrs["tree_root"] == 0
    assert graph.nodes["metric:sales.number_of_orders"].attrs["tree_root"] == 1
    assert attrs["tree"] == [
        {"operator": "sum", "children": [{"metric": "number_of_orders", "sign": -1}]},
        {
            "operator": "product",
            "children": [{"metric": "number_of_orders", "sign": 1}],
        },
    ]
    assert warnings.get("metric_tree", 0) == (
        4 if bad == "unknown" else int(bad is not None)
    )
    assert "metric:sales.number_of_orders" in graph.nodes
    path.unlink()
    if bad is not None:
        extra.unlink()
    warnings = {}
    graph = read_semantic(tmp_path, warnings=warnings)
    assert warnings.get("metric_tree", 0) == 0
    assert all(
        "tree" not in node.attrs and "tree_root" not in node.attrs
        for node in graph.nodes.values()
    )


def test_tree_is_read_from_both_places(tmp_path: Path) -> None:
    (tmp_path / "metric_tree.yml").write_text(
        "roots: [a]\nedges: [{parent: a, operator: sum, children: [{metric: b}]}]\n"
    )
    folder = tmp_path / "metric_tree/own"
    folder.mkdir(parents=True)
    (folder / "metric_tree.yml").write_text(
        "roots: [c]\nedges: [{parent: c, operator: sum, children: [{metric: b}]}]\n"
    )
    graph = Graph(Node(name, "metric", "semantic", name) for name in "abc")
    warnings: dict[str, int] = {}
    read_tree(tmp_path, graph, warnings)
    attrs = {node.name: node.attrs for node in graph.nodes.values()}
    assert [attrs["a"]["tree_root"], attrs["c"]["tree_root"]] == [0, 1]
    assert attrs["a"]["tree"] == attrs["c"]["tree"]
    assert warnings == {}


@pytest.mark.parametrize("kind", ["fifo", "symlink", "oversize"])
def test_tree_skips_unsafe_files_within_timeout(tmp_path: Path, kind: str) -> None:
    folder = tmp_path / "metric_tree"
    folder.mkdir()
    path = folder / "metric_tree.yml"
    if kind == "fifo":
        os.mkfifo(path)
    elif kind == "symlink":
        path.symlink_to("/dev/urandom")
    else:
        path.write_text("roots: []\nedges: []\n#" + "#" * (1024 * 1024))
    subprocess.run(
        [
            sys.executable,
            "-c",
            """
import sys
from pathlib import Path
from metrics_book.project import ProjectError
from metrics_book_runner.catalog.graph import Graph
from metrics_book_runner.catalog.tree import read_tree, tree_content
warnings = {}
graph = Graph()
read_tree(Path(sys.argv[1]), graph, warnings)
assert warnings == {"metric_tree": 1}, warnings
try:
    tree_content(Path(sys.argv[1]) / "metric_tree/metric_tree.yml")
except ProjectError as error:
    assert "regular file" in str(error), error
else:
    raise AssertionError("unsafe tree was opened")
""",
            str(tmp_path),
        ],
        check=True,
        timeout=5,
    )


def test_tree_drops_cycles_duplicates_and_bad_ratios(tmp_path: Path) -> None:
    folder = tmp_path / "metric_tree"
    folder.mkdir()
    (folder / "metric_tree.yml").write_text("""roots: [c, a, c]
edges:
  - {parent: a, operator: sum, children: [{metric: b}, {metric: b}]}
  - {parent: a, operator: sum, children: [{metric: b}]}
  - {parent: b, operator: sum, children: [{metric: a}]}
  - {parent: c, operator: influences, children: [{metric: c}]}
  - {parent: b, operator: ratio, children: [{metric: c}]}
  - {parent: b, operator: ratio, children: [{metric: c}, {metric: c}]}
  - {parent: b, operator: ratio, children: [{metric: c}, {metric: d}, {metric: a}]}
  - {parent: b, operator: ratio, children: [{metric: c}, {metric: d}]}
  - {parent: c, operator: product, children: [{metric: a}]}
""")
    graph = Graph(Node(name, "metric", "semantic", name) for name in "abcd")
    warnings: dict[str, int] = {}
    read_tree(tmp_path, graph, warnings)
    assert warnings == {"metric_tree": 10}
    assert graph.nodes["c"].attrs == {"tree_root": 0}
    assert graph.nodes["a"].attrs == {
        "tree_root": 1,
        "tree": [{"operator": "sum", "children": [{"metric": "b", "sign": 1}]}],
    }
    assert graph.nodes["b"].attrs == {
        "tree": [
            {
                "operator": "ratio",
                "children": [{"metric": "c", "sign": 1}, {"metric": "d", "sign": 1}],
            }
        ]
    }
