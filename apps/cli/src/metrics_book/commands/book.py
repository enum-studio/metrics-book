"""The Metrics Book: the guides of the shell's book group, and what they cover."""

from collections.abc import Mapping
from pathlib import Path

import typer

from metrics_book.commands import JsonOption, project_unusable
from metrics_book.output import codes
from metrics_book.output.result import Result, emit, refusing
from metrics_book.page_plan import waterfall_terms
from metrics_book.project import ProjectError, find_root, parse_yaml
from metrics_book.project.pages import load_pages, load_shell
from metrics_book.semantic_rules.aml import AmlField, read_repo
from metrics_book.semantic_rules.rules import IMPORTANCE, metric_links, tags_of

app = typer.Typer(
    help=(
        "The Metrics Book is the shell.yml group marked book: true. Its guides "
        "teach the business within the reading-time budget that mb check holds "
        "(pages.book_too_long, pages.area_too_long)."
    ),
    no_args_is_help=True,
)
CODES = (codes.PROJECT_UNUSABLE, codes.REPOSITORY_NOT_FOUND)


def _root() -> Path:
    try:
        return find_root()
    except ProjectError as error:
        raise project_unusable(error) from error


def named_metrics(value: object) -> set[str]:
    """Metric names a block's inputs give, as a `metric` or `metrics` entry, and
    the ones a prose text links as [[name]]. A dataset prefix is dropped, and a
    custom block's settings are its script's own words."""
    found: set[str] = set()
    if isinstance(value, dict):
        for key, item in value.items():
            if key == "text" and isinstance(item, str):
                found |= metric_links(item)
            elif key == "metric" and isinstance(item, str):
                found.add(item)
            elif key in ("metrics", "columns") and isinstance(item, list):
                found |= {name for name in item if isinstance(name, str)}
                found |= named_metrics(item)
            elif key == "waterfall" and isinstance(item, dict):
                for term in waterfall_terms(item):
                    found.add(term["metric"] if isinstance(term, dict) else term)
            elif key == "settings":
                continue
            else:
                found |= named_metrics(item)
    elif isinstance(value, list):
        for item in value:
            found |= named_metrics(item)
    return {name.rsplit(".", 1)[-1] for name in found}


def tree_edges(semantic: Path) -> dict[tuple[str, str], list[tuple[str, int]]]:
    """Children and their signs by (parent, operator), from every metric_tree.yml
    of the project, in the order written."""
    edges: dict[tuple[str, str], list[tuple[str, int]]] = {}
    for path in sorted(semantic.rglob("metric_tree.yml")) if semantic.is_dir() else ():
        relative = path.relative_to(semantic.parent).as_posix()
        tree = parse_yaml(relative, path.read_text(newline="")) or {}
        try:
            for edge in tree.get("edges", []):
                key = (str(edge["parent"]), str(edge["operator"]))
                edges.setdefault(key, []).extend(
                    (str(child["metric"]), int(child.get("sign", 1)))
                    for child in edge["children"]
                )
        except (AttributeError, KeyError, TypeError, ValueError) as error:
            raise ProjectError(
                f"{relative}: every edge needs parent, operator and children "
                f"with a metric ({error})"
            ) from error
    return edges


def _bridge_lines(
    metric: str, edges: Mapping[tuple[str, str], list[tuple[str, int]]]
) -> set[str]:
    """What a bridge draws, as the API walks it: the sum's terms as lines, and
    the first positive term opened into its own sum, down the tree."""
    found: set[str] = set()
    seen = {metric}
    current: str | None = metric
    while current is not None:
        children = edges.get((current, "sum"), [])
        found |= {child for child, _sign in children}
        current = next(
            (child for child, sign in children if sign > 0 and child not in seen),
            None,
        )
        if current is not None:
            seen.add(current)
    return found


def shown_metrics(
    value: object, edges: Mapping[tuple[str, str], list[tuple[str, int]]]
) -> set[str]:
    """Metrics the equation, bridge and drivers blocks of a page render for their
    input metric, expanded through the tree as those blocks render: an equation
    shows the metric and the terms of its sum, a bridge the metric, its sum's
    terms and the first positive term opened down the tree, drivers the metric,
    its product terms and its influences."""
    found: set[str] = set()
    if isinstance(value, dict):
        for name, inputs in value.items():
            if name in ("equation", "bridge", "drivers") and isinstance(inputs, dict):
                metric = str(inputs.get("metric", "")).rsplit(".", 1)[-1]
                found.add(metric)
                if name == "equation":
                    found |= {child for child, _ in edges.get((metric, "sum"), ())}
                elif name == "drivers":
                    for operator in ("product", "influences"):
                        terms = edges.get((metric, operator), ())
                        found |= {child for child, _ in terms}
                else:
                    found |= _bridge_lines(metric, edges)
            else:
                found |= shown_metrics(inputs, edges)
    elif isinstance(value, list):
        for item in value:
            found |= shown_metrics(item, edges)
    return found


def _importance(field: AmlField) -> str:
    return next(iter(tags_of(field, "importance:")), "none")


def _area(field: AmlField) -> str:
    return next(
        (tag.split(".")[0] for tag in tags_of(field, "domain:")),
        "none",
    )


@app.command()
@refusing("book coverage", CODES)
def coverage(json_output: JsonOption = False) -> None:
    """List the metrics no guide of the book names, by area, most important first.

    A guide names a metric through a block input (metric, metrics, columns) or a
    [[metric]] link in prose. An equation, bridge or drivers block also names
    every metric it shows: the terms of an equation's sum, a bridge's terms and
    the first positive term it opens down the tree, the product terms and
    influences of drivers, expanded through the metric_tree.yml edges. Cards of
    a metrics or areas block depend on tags and are not counted. Metrics tagged
    role:building_block and plan_ metrics are left out: no guide is expected to
    explain them. Areas are the first part of a metric's domain: tag, in
    alphabetical order. Without a group marked book: true in shell.yml, every
    metric is unnamed. It reports and exits 0: an uncovered metric is a gap to
    fill, not a refusal.

    Example: mb book coverage --json
    """
    root = _root()
    try:
        shell = load_shell(root)
        pages = {page.path: page for page in load_pages(root)}
    except ProjectError as error:
        raise project_unusable(error) from error
    group = next((g for g in shell.get("groups", []) if g.get("book")), None)
    guides = [
        entry if isinstance(entry, str) else entry["page"]
        for entry in (group["pages"] if group else [])
        if isinstance(entry, str) or "page" in entry
    ]
    guides = [name for name in guides if name in pages]
    named: set[str] = set()
    for name in guides:
        named |= named_metrics(pages[name].document["sections"])
    semantic = root / "semantic"
    try:
        edges = tree_edges(semantic)
    except ProjectError as error:
        raise project_unusable(error) from error
    for name in guides:
        named |= shown_metrics(pages[name].document["sections"], edges)
    metrics = [
        field
        for block in (read_repo(semantic) if semantic.is_dir() else ())
        for field in block.fields
        if field.kind == "metric"
        and "role:building_block" not in field.tags
        and not field.name.startswith("plan_")
    ]
    rank = {name: place for place, name in enumerate((*IMPORTANCE, "none"))}
    rows: dict[str, list[dict[str, str]]] = {}
    for field in sorted(metrics, key=lambda f: (rank.get(_importance(f), 9), f.name)):
        if field.name not in named:
            rows.setdefault(_area(field), []).append(
                {"metric": field.name, "importance": _importance(field)}
            )
    areas = [{"area": area, "metrics": rows[area]} for area in sorted(rows)]
    unnamed = sum(len(each) for each in rows.values())
    lines = [
        line
        for area in sorted(rows)
        for line in (
            area,
            *(f"  {m['importance']}  {m['metric']}" for m in rows[area]),
        )
    ]
    emit(
        "book coverage",
        Result(
            details={
                "book_group": group["name"] if group else None,
                "guides": guides,
                "metrics": len(metrics),
                "named": len(metrics) - unnamed,
                "unnamed": unnamed,
                "areas": areas,
                **(
                    {}
                    if group
                    else {"suggestion": "Set book: true on one group in shell.yml"}
                ),
            }
        ),
        json_output=json_output,
        text="\n".join(
            [f"{unnamed} of {len(metrics)} metrics are in no guide", *lines]
        ),
    )
