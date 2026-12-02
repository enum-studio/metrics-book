"""A template's metric tree: its file, and what must hold of it without any data."""

import json
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator

from metrics_book.project import ProjectError, parse_yaml
from metrics_book.semantic_rules.aml import AmlField

TREE_FILE = "metric_tree.yml"
SCHEMA_FILE = "metric_tree.schema.json"


def read_document(path: Path, schema: Any, shown: str) -> tuple[Any, list[str]]:
    """The YAML at path, and a line for each way it breaks schema."""
    try:
        document = parse_yaml(shown, path.read_text(newline=""))
    except OSError as error:
        return None, [f"{shown}: {' '.join(str(error).split())}"]
    except ProjectError as error:
        return None, [str(error)]
    errors = Draft202012Validator(schema).iter_errors(document)
    return document, sorted(f"{shown}: {e.json_path}: {e.message}" for e in errors)


def read_tree(root: Path) -> tuple[dict[str, Any] | None, list[str]]:
    """root's tree, as the schema describes it, or None and what is wrong."""
    try:
        schema = json.loads((root / SCHEMA_FILE).read_text())
    except (OSError, ValueError) as error:
        return None, [f"{SCHEMA_FILE}: {error}"]
    tree, problems = read_document(root / TREE_FILE, schema, TREE_FILE)
    return (None if problems else tree), problems


def structure_problems(
    tree: dict[str, Any], metrics: Mapping[str, AmlField]
) -> list[str]:
    """Every node a metric, no cycle, each north star a root, each driver reachable."""
    graph: dict[str, set[str]] = {}
    for edge in tree["edges"]:
        children = (c["metric"] for c in edge["children"])
        graph.setdefault(edge["parent"], set()).update(children)
    nodes = {*tree["roots"], *graph, *(c for kids in graph.values() for c in kids)}
    problems = [
        f"{TREE_FILE}: {n} is no metric of the template"
        for n in sorted(nodes - metrics.keys())
    ]
    # Take off the metrics with no children left; what stays is a cycle or above one.
    pending = {n: set(graph.get(n, ())) for n in nodes}
    while done := [n for n, kids in pending.items() if not kids]:
        for n in done:
            del pending[n]
        for kids in pending.values():
            kids.difference_update(done)
    if pending:
        cycle = ", ".join(sorted(pending))
        problems.append(f"{TREE_FILE}: a cycle runs through or below {cycle}")
    reached = set(tree["roots"])
    while more := {c for n in reached for c in graph.get(n, ())} - reached:
        reached |= more
    for name, field in sorted(metrics.items()):
        where = f"{field.path}:{field.start_line}: {name}"
        if "tier:north_star" in field.tags and name not in tree["roots"]:
            problems.append(f"{where} is a north star and no root of the tree")
        if "tier:driver" in field.tags and name not in reached:
            problems.append(f"{where} is a driver and no root leads to it")
    return problems
