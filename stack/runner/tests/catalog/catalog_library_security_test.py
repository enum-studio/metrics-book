from collections.abc import Callable
from pathlib import Path
from shutil import copyfile

import pytest

from metrics_book.semantic_rules.aml import AmlReadError, read_repo
from metrics_book_runner.catalog.graph import Graph, downstream_datasets
from metrics_book_runner.catalog.library import read_library
from metrics_book_runner.catalog.reports import read_reports
from metrics_book_runner.catalog.semantic import read_semantic
from metrics_book_runner.catalog.terms import read_terms

EXAMPLE = Path(__file__).resolve().parents[4] / "examples/ecommerce"


@pytest.mark.parametrize(
    "folder,suffix,reader",
    [
        ("semantic", ".model.aml", read_semantic),
        ("terms", ".md", read_terms),
        ("semantic/apps", ".html", read_reports),
    ],
)
def test_project_cannot_supply_template_ids(
    tmp_path: Path, folder: str, suffix: str, reader: Callable[[Path], Graph]
) -> None:
    root = tmp_path / folder
    root.mkdir(parents=True)
    path = root / f"template:spoof{suffix}"
    path.write_text("")
    with pytest.raises(AmlReadError, match="template:spoof") as failure:
        reader(tmp_path)
    assert str(path) in str(failure.value)


def test_template_tags_do_not_make_project_nodes_public() -> None:
    graph = read_terms(EXAMPLE, read_reports(EXAMPLE))
    assert graph.nodes and all(not id.startswith("template:") for id in graph.nodes)
    assert not any(
        id.startswith("template:")
        for id in read_library(EXAMPLE, graph, core_checkout=EXAMPLE.parents[1]).nodes
    )


def test_only_bundled_library_can_supply_public_nodes(
    tmp_path: Path,
) -> None:
    graph = read_library(tmp_path, core_checkout=EXAMPLE.parents[1])
    assert graph.nodes and all(
        id.startswith("template:ecommerce@1/") for id in graph.nodes
    )
    assert all(n.template == "ecommerce@1" for n in graph.nodes.values())
    assert (
        "template:ecommerce@1/metric:ecommerce_sales.total_net_sales_excl_vat"
        in graph.nodes
    )


def test_partial_install_omits_existing_model_and_keeps_library_links(
    tmp_path: Path,
) -> None:
    folder = tmp_path / "semantic"
    folder.mkdir()
    source = (
        EXAMPLE
        / "semantic/models/templates/ecommerce/orders_base"
        / "fct_orders_base__order_lines.model.aml"
    )
    copyfile(source, folder / source.name)
    graph = downstream_datasets(
        read_library(tmp_path, core_checkout=EXAMPLE.parents[1])
    )
    dimension = "dimension:fct_orders_base__order_lines.net_sales_excl_vat_eur"
    assert dimension in graph.nodes
    assert f"template:ecommerce@1/{dimension}" not in graph.nodes
    assert any(
        e.child_id.startswith("template:") and e.parent_id == dimension
        for e in graph.edges
    )


def test_customised_dataset_keeps_bundled_joins_in_their_own_context(
    tmp_path: Path,
) -> None:
    from shutil import copytree

    copytree(EXAMPLE / "semantic", tmp_path / "semantic")
    dataset = next((tmp_path / "semantic").rglob("ecommerce_sales.dataset.aml"))
    metrics = "\n".join(
        f"metric {field.name} {{}}"
        for block in read_repo(dataset.parent)
        if block.name == "ecommerce_sales"
        for field in block.fields
        if field.kind == "metric" and field.name != "number_of_orders"
    )
    dataset.write_text(
        """Dataset ecommerce_sales {
      models: [fct_orders_base__orders]
      metric number_of_orders {
        definition: @aql count(fct_orders_base__orders.order_id) ;;
      }
    }""".replace("\n    }", "\n" + metrics + "\n    }")
    )
    graph = downstream_datasets(
        read_library(tmp_path, core_checkout=EXAMPLE.parents[1])
    )
    context = "template:ecommerce@1/dataset:ecommerce_sales"
    assert context in graph.nodes
    assert {
        e.parent_id
        for e in graph.edges
        if e.child_id == "dataset:ecommerce_sales" and e.edge_type == "contains"
    } == {"model:fct_orders_base__orders"}
    joins = [
        n
        for n in graph.nodes.values()
        if n.kind == "relationship"
        and n.id.startswith("template:ecommerce@1/relationship:ecommerce_sales/")
    ]
    assert joins
    assert all(n.dataset == graph.nodes[context].dataset for n in joins)
    assert graph.nodes[context].dataset != "ecommerce_sales"


@pytest.mark.parametrize("has_bundled_data", [True, False])
def test_project_local_install_ignores_spoofed_checkout_templates(
    tmp_path: Path,
    has_bundled_data: bool,
) -> None:
    import json
    import os
    import subprocess
    import sys
    from shutil import copytree, ignore_patterns

    core = EXAMPLE.parents[1]
    site = tmp_path / ".venv/lib/python3.13/site-packages"
    site.mkdir(parents=True)
    for source in (
        core / "apps/cli/src/metrics_book",
        core / "stack/runner/src/metrics_book_runner",
    ):
        copytree(
            source,
            site / source.name,
            ignore=ignore_patterns("__pycache__", ".env*", "*.key"),
        )
    packaged = site / "metrics_book/templates/library/trusted"
    spoofed = tmp_path / "templates/spoof"
    for folder, name in ((packaged, "trusted"), (spoofed, "spoof")):
        if folder == packaged and not has_bundled_data:
            continue
        (folder / "semantic").mkdir(parents=True)
        (folder / "template.yml").write_text(
            f"id: {name}\nversion: 1\ndescription: Test library\nparts:\n"
            "  - name: semantic\n    source: semantic\n    destination: semantic\n"
        )
        (folder / "semantic/private.dataset.aml").write_text(
            "Dataset private { models: [] }"
        )
    (tmp_path / "apps").mkdir()
    (tmp_path / "stack").mkdir()
    (tmp_path / "stack/compose.yml").write_text("services: {}\n")
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "import json; from pathlib import Path; "
            "from metrics_book_runner.catalog.library import read_library; "
            "print(json.dumps(list(read_library(Path.cwd()).nodes)))",
        ],
        cwd=tmp_path,
        env={**os.environ, "PYTHONPATH": str(site)},
        capture_output=True,
        text=True,
        check=False,
    )
    if has_bundled_data:
        assert result.returncode == 0, result.stderr
        assert json.loads(result.stdout) == ["template:trusted@1/dataset:private"]
    else:
        assert result.returncode != 0
        assert "install the metrics-book wheel" in result.stderr
        assert not result.stdout
