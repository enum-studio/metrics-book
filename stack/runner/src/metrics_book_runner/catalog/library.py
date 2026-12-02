"""Only the bundled template library can create universally visible template ids."""

import shutil
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import replace
from importlib.resources import as_file, files
from pathlib import Path

from metrics_book.templates import TemplateError
from metrics_book.templates.library import load_template
from metrics_book_runner.catalog.graph import Edge, Graph, template_id
from metrics_book_runner.catalog.reports import read_reports
from metrics_book_runner.catalog.terms import read_terms


@contextmanager
def _bundled_root(core_checkout: Path | None) -> Iterator[Path]:
    bundled = files("metrics_book.templates").joinpath("library")
    if bundled.is_dir():
        with as_file(bundled) as root:
            yield root
    elif core_checkout is not None:
        # Editable installs lack wheel data. The core caller must name its root;
        # neither a project's markers nor its current directory select it.
        yield core_checkout / "templates"
    else:
        raise TemplateError(
            "install the metrics-book wheel with its bundled templates; "
            "core developers may explicitly pass core_checkout"
        )


def read_library(
    project_root: Path,
    installed: Graph | None = None,
    *,
    core_checkout: Path | None = None,
) -> Graph:
    """Merge bundled items; core_checkout is trusted development configuration,
    never a path read from a project or request. Installed package data wins.
    """
    source = (
        installed
        if installed is not None
        else read_terms(project_root, read_reports(project_root))
    )
    graph = Graph(source.nodes.values(), source.edges)
    with _bundled_root(core_checkout) as library:
        return _merge_library(graph, source, library)


def _merge_library(graph: Graph, source: Graph, library: Path) -> Graph:
    for manifest in sorted(library.glob("*/template.yml")):
        template = load_template(manifest.parent)
        with tempfile.TemporaryDirectory(prefix="mb-catalog-library-") as directory:
            # Resolve the trusted temporary root once; readers still refuse links
            # planted below it. macOS supplies /var as an alias for /private/var.
            root = Path(directory).resolve()
            for relative, path in template.files().items():
                if relative.startswith(("semantic/", "terms/")):
                    target = root / relative
                    target.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(path, target)
            bundled = read_terms(root, read_reports(root))
        missing = set(bundled.nodes) - set(source.nodes)
        contexts = {
            dataset
            for id in missing
            for dataset in (
                *bundled.nodes[id].datasets,
                *((bundled.nodes[id].dataset,) if bundled.nodes[id].dataset else ()),
            )
        }
        # A remaining bundled item must retain the bundled model membership,
        # even when the project has customised a dataset with the same name.
        included = missing | {f"dataset:{name}" for name in contexts}
        ids = {
            id: id
            if id not in included
            else template_id(template.id, str(template.version), id)
            for id in bundled.nodes
        }
        for node in bundled.nodes.values():
            if node.id in included:
                graph.add_node(
                    replace(
                        node,
                        id=ids[node.id],
                        template=f"{template.id}@{template.version}",
                        dataset=ids[f"dataset:{node.dataset}"]
                        if node.dataset
                        else None,
                        datasets=tuple(
                            ids[f"dataset:{name}"] for name in node.datasets
                        ),
                    )
                )
        for edge in bundled.edges:
            if edge.child_id in included:
                graph.add_edge(
                    Edge(
                        ids[edge.child_id],
                        ids[edge.parent_id],
                        edge.level,
                        edge.edge_type,
                    )
                )
    return graph
