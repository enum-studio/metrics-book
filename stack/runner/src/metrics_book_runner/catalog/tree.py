"""Carry optional metric equations without letting a bad file lose metrics."""

import stat
from dataclasses import replace
from os.path import lexists
from pathlib import Path

from metrics_book.project import ProjectError, parse_yaml
from metrics_book_runner.catalog.graph import Graph


def tree_content(path: Path) -> bytes:
    try:
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_size > 1024 * 1024:
            raise ProjectError(
                f"{path}: metric tree must be a regular file of at most 1 MiB"
            )
        with path.open("rb") as stream:
            content = stream.read(1024 * 1024 + 1)
        if len(content) > 1024 * 1024:
            raise ProjectError(f"{path}: metric tree exceeds 1 MiB")
        return content
    except OSError as error:
        raise ProjectError(f"{path}: cannot read metric tree") from error


def _closes_cycle(parent: str, children: list[str], links: dict[str, set[str]]) -> bool:
    pending = list(children)
    seen: set[str] = set()
    while pending:
        name = pending.pop()
        if name == parent:
            return True
        if name not in seen:
            seen.add(name)
            pending.extend(links.get(name, ()))
    return False


def _tree_files(folder: Path) -> list[Path]:
    """semantic/metric_tree.yml, then every metric_tree.yml under
    semantic/metric_tree/. A broken link is listed, so it is counted."""
    own = folder / "metric_tree.yml"
    return [
        *([own] if lexists(own) else []),
        *sorted((folder / "metric_tree").rglob("metric_tree.yml")),
    ]


def read_tree(folder: Path, graph: Graph, warnings: dict[str, int] | None) -> None:
    metrics = {
        node.name: node for node in graph.nodes.values() if node.kind == "metric"
    }
    trees: dict[str, list[dict[str, object]]] = {}
    roots: dict[str, int] = {}
    links: dict[str, set[str]] = {}
    count = 0
    for path in _tree_files(folder):
        try:
            document = parse_yaml(str(path), tree_content(path).decode("utf-8"))
        except (ProjectError, OSError, UnicodeError):
            count += 1
            continue
        if not isinstance(document, dict) or not all(
            isinstance(document.get(key), list) for key in ("roots", "edges")
        ):
            count += 1
            continue
        for root in document["roots"]:
            if isinstance(root, str) and root in metrics and root not in roots:
                roots[root] = len(roots)
            else:
                count += 1
        for edge in document["edges"]:
            if (
                not isinstance(edge, dict)
                or not isinstance(edge.get("parent"), str)
                or edge["parent"] not in metrics
                or edge.get("operator") not in ("sum", "product", "ratio", "influences")
                or not isinstance(edge.get("children"), list)
                or not edge["children"]
                or any(
                    not isinstance(child, dict)
                    or not isinstance(child.get("metric"), str)
                    or child["metric"] not in metrics
                    or type(child.get("sign", 1)) is not int
                    or child.get("sign", 1) not in (1, -1)
                    for child in edge["children"]
                )
            ):
                count += 1
                continue
            children = {}
            for child in edge["children"]:
                if child["metric"] in children:
                    count += 1
                    continue
                children[child["metric"]] = child.get("sign", 1)
            parent = edge["parent"]
            clean: dict[str, object] = {
                "operator": edge["operator"],
                "children": [
                    {"metric": metric, "sign": sign}
                    for metric, sign in children.items()
                ],
            }
            previous = trees.setdefault(parent, [])
            if (
                (edge["operator"] == "ratio" and len(children) != 2)
                or clean in previous
                or _closes_cycle(parent, list(children), links)
            ):
                count += 1
                continue
            previous.append(clean)
            links.setdefault(parent, set()).update(children)
    for name in roots.keys() | trees.keys():
        node = metrics[name]
        attrs = dict(node.attrs)
        if name in roots:
            attrs["tree_root"] = roots[name]
        if trees.get(name):
            attrs["tree"] = trees[name]
        graph.nodes[node.id] = replace(node, attrs=attrs)
    if count and warnings is not None:
        warnings["metric_tree"] = count
