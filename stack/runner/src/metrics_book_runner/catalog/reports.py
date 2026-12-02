"""Report metadata is display data; the api's reports.json decides access."""

from pathlib import Path

from metrics_book.anfra_check.reports import declarations
from metrics_book.report_catalog import report_catalog
from metrics_book.semantic_rules.aml import AmlReadError, read_repo
from metrics_book_runner.artifacts import read_text
from metrics_book_runner.catalog.graph import Edge, Graph, Level, Node
from metrics_book_runner.catalog.semantic import (
    References,
    project_files,
    project_name,
    read_semantic,
)


def read_reports(project_root: Path, semantic: Graph | None = None) -> Graph:
    source = semantic if semantic is not None else read_semantic(project_root)
    graph = Graph(source.nodes.values(), source.edges)
    apps = project_root / "semantic/apps"
    project_files(apps)
    folder = project_root / "semantic"
    references = References(
        read_repo(folder, read_text=read_text) if folder.is_dir() else ()
    )
    for entry in report_catalog(project_root, read_text=read_text):
        relative = str(entry["path"])
        path = apps / relative
        project_name(path, relative)
        found, problems = declarations(read_text(path))
        if problems:
            raise AmlReadError(f"{path}:{problems[0].line}: {problems[0].message}")
        node = Node(
            f"report:{relative}",
            "report",
            "report",
            relative,
            label=str(entry["label"]),
            description=str(entry["description"]),
            attrs=entry,
            datasets=tuple(sorted({declaration.dataset for declaration in found})),
            template=str(entry["template"]) if entry["template"] else None,
        )
        graph.add_node(node)
        parents: set[str] = set()
        for declaration in found:
            project_name(path, declaration.dataset)
            parents.add(f"dataset:{declaration.dataset}")
            parents |= references.scan(declaration.text, declaration.dataset)
        for parent in sorted(parents):
            level: Level = "table" if parent.startswith("dataset:") else "column"
            graph.add_edge(Edge(node.id, parent, level, "uses"))
    return graph
