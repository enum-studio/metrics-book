"""Words for search, with the first marts and at most three source roots."""

from collections import deque
from collections.abc import Mapping, Sequence

from metrics_book.project.labels import TEXT_MAX, Label
from metrics_book.semantic_rules.links import METRIC_LINK
from metrics_book.text import cut
from metrics_book_runner.catalog.graph import Graph, Node

# The characters of a summary the api shows in a list.
SUMMARY_LIMIT = 240
# The UTF-8 bytes of a node's search text, and of its description in it.
# Postgres refuses a tsvector past 1 MiB, which fails the whole sync; this
# keeps one well under it, words of many parts included. The description is cut
# first, so the names that follow it stay searchable.
SEARCH_BYTES = 200_000
SEARCH_DESCRIPTION_BYTES = 100_000


def lineage_parents(graph: Graph) -> dict[str, list[str]]:
    parents: dict[str, list[str]] = {}
    for edge in graph.edges:
        if edge.edge_type not in {
            "contains",
            "related",
            "joins",
            "built_from",
            "mentions",
        }:
            parents.setdefault(edge.child_id, []).append(edge.parent_id)
    return parents


def label_text(node: Node, declared: Mapping[str, Label]) -> str | None:
    """`Labels: shopify (Data from the Shopify store.), ...`, so a search for a
    label's name or its words finds what carries it. None without labels."""
    labels = node.attrs.get("labels")
    if not isinstance(labels, list) or not labels:
        return None
    return "Labels: " + ", ".join(
        f"{name} ({cut(declared[name].description, TEXT_MAX)})"
        if name in declared
        else str(name)
        for name in labels
    )


def search_text(
    graph: Graph,
    node: Node,
    parents: Mapping[str, Sequence[str]] | None = None,
    declared: Mapping[str, Label] | None = None,
) -> str:
    aliases = node.attrs.get("aliases", [])
    lines = [node.label or node.name]
    if (text := label_text(node, declared or {})) is not None:
        lines.append(text)
    labels = {
        linked.name: linked.label or linked.name
        for id in graph.mentions.get(node.id, ())
        for linked in [graph.nodes[id]]
        if linked.dataset == node.dataset
    }
    # The api gives a dimension one dataset declares by its summary alone, so a
    # search finds it by nothing more (isOneDatasetsDimension in the api).
    short = (
        node.kind == "dimension" and node.attrs.get("defined_in_dataset") is not False
    )
    if text := str(node.attrs.get("summary") or "") if short else node.description:
        shown = METRIC_LINK.sub(
            lambda match: labels.get(match[1], "another metric"), text
        )
        lines.append(
            shown[:SUMMARY_LIMIT]
            if short
            else cut(shown, SEARCH_DESCRIPTION_BYTES, in_bytes=True)
        )
    alias_text = ", ".join(str(a) for a in aliases) if isinstance(aliases, list) else ""
    lines.append(
        "Aliases: "
        + METRIC_LINK.sub(
            lambda match: labels.get(match[1], "another metric"), alias_text or "none"
        )
    )
    upstream = parents if parents is not None else lineage_parents(graph)
    queue = deque(upstream.get(node.id, ()))
    seen = {node.id}
    template = node.id.startswith("template:")
    datasets = set(node.datasets)
    marts: list[str] = []
    roots: list[str] = []
    while queue:
        id = queue.popleft()
        if id in seen:
            continue
        seen.add(id)
        parent = graph.nodes[id]
        # The summary is served with this node's visibility, not its parents'.
        if template:
            if not id.startswith("template:"):
                continue
        elif not datasets.issubset(parent.datasets):
            continue
        name = id.split("/", 1)[-1].split(":", 1)[1]
        if parent.layer == "mart" and len(marts) < 3:
            marts.append(name)
        if parent.kind in {"raw_column", "raw_table"}:
            if len(roots) < 3:
                dataset, field = name.split(".", 1)
                roots.append(f"{dataset.removeprefix('raw_')} {field}")
        else:
            queue.extend(upstream.get(id, ()))
    if marts or roots:
        lines.append(", ".join(f"from {name}" for name in [*marts, *roots]))
    return cut("\n".join(lines), SEARCH_BYTES, in_bytes=True)
