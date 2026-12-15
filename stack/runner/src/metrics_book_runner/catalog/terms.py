"""Term documents link to the metrics and dimensions named in their frontmatter."""

from pathlib import Path

from metrics_book.project.labels import names
from metrics_book.semantic_rules.aml import AmlReadError
from metrics_book.semantic_rules.terms import read_document
from metrics_book_runner.artifacts import read_text
from metrics_book_runner.catalog.graph import Edge, Graph, GraphError, Node
from metrics_book_runner.catalog.semantic import (
    description_attrs,
    project_files,
    project_name,
    read_semantic,
)


def read_terms(project_root: Path, semantic: Graph | None = None) -> Graph:
    source = semantic if semantic is not None else read_semantic(project_root)
    graph = Graph(source.nodes.values(), source.edges)
    for path in project_files(project_root / "terms"):
        if path.suffix != ".md":
            continue
        lines = read_text(path).splitlines()
        if lines[:1] != ["---"] or "---" not in lines[1:]:
            raise AmlReadError(f"{path}: term needs YAML frontmatter")
        closing = lines.index("---", 1)
        document = read_document(path, "\n".join(lines[1:closing]))
        if problems := document.schema_problems("term"):
            raise AmlReadError(str(problems[0]))
        entry, body = document.value, "\n".join(lines[closing + 1 :]).strip()
        project_name(path, entry["name"])
        node = Node(
            f"term:{path.stem}",
            "term",
            "semantic",
            path.stem,
            label=entry["name"],
            description=body,
            template=entry.get("template"),
            attrs={
                **description_attrs(body),
                "aliases": entry["aliases"],
                "owner": entry["owner"],
                "group": entry.get("group"),
                "domain": entry.get("domain"),
                "labels": names(entry.get("labels")),
                "path": path.relative_to(project_root).as_posix(),
            },
        )
        graph.add_node(node)
        for related in entry["related"]:
            dataset, field = related.split(".")
            models = {
                e.parent_id.removeprefix("model:")
                for e in graph.edges
                if e.child_id == f"dataset:{dataset}" and e.edge_type == "contains"
            }
            targets = {f"metric:{related}"} | {
                f"dimension:{model}.{field}" for model in models
            }
            targets &= graph.nodes.keys()
            if not targets:
                raise GraphError(f"{path}: related {related} is not in the graph")
            for target in sorted(targets):
                graph.add_edge(Edge(node.id, target, "column", "related"))
    return graph
