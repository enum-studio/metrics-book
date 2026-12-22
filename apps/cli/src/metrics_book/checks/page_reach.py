"""The page reach check: whether what narrows a page's figures reaches them.

A filter with no path to a metric changes nothing: the figure is still the total
of everything, and the page would show it as if it were filtered. The same holds
for the rows of a table, where every row then repeats one total. anfra compiles
both without an error, so no other check meets them.

anfra is asked, never a second copy of its rule: a filter reaches a metric when
the metric compiles to different SQL with `field == null` and `field != null`.
The api's own rule (`filterReaches` in apps/api/src/services/query.ts) is proved
against that same question.

Different SQL is not enough where two tables share only a calendar: the filter
then picks days, and the figure is everyone's total on them. That is read from
the SQL (`picked_days.py`) and refused as a filter that does not reach.

A block that means it says so under `ignores`, by metric and by filter. The page
marks the figure all the same: the reader still has to know.
"""

import argparse
import json
import re
import sys
import tempfile
from collections.abc import Collection, Iterator, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from difflib import get_close_matches
from pathlib import Path
from typing import Any, Literal

import yaml

from metrics_book.anfra_check.check import anfra_image, stage
from metrics_book.anfra_check.container import (
    AnfraCheckError,
    require_image,
    run_anfra,
    serving,
    stop_on_sigterm,
)
from metrics_book.checks.picked_days import only_picks_days
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError
from metrics_book.project.metric_values import FILE as METRIC_VALUES_FILE
from metrics_book.project.metric_values import metric_date, read_metric_values
from metrics_book.project.pages import load_pages
from metrics_book.semantic_roots import semantic_root_of
from metrics_book.semantic_rules.aml import AmlReadError, read_repo
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.terms import read_document

# The blocks that read figures under the page's filters.
READING_BLOCKS = frozenset(
    {
        "custom",
        "kpi_tiles",
        "map",
        "notice",
        "pivot",
        "profit_and_loss",
        "table",
        "trend",
        "waterfall",
    }
)
# Compiles at once: each is one short process beside one server.
COMPILES = 8

Reach = Literal["reaches", "misses", "days", "refused"]


@dataclass(frozen=True)
class Pair:
    """One question for anfra: does a filter on field reach the metric?"""

    dataset: str
    metric: str
    field: str


@dataclass(frozen=True)
class Need:
    """A figure of a page that must follow something of the page."""

    page: str
    at: tuple[str | int, ...]
    pair: Pair
    kind: Literal["filter", "rows", "period"]
    # What `ignores` calls it: the filter's name, the entity's or the field.
    name: str
    # The sub page that lists the filter, where the header is its parent's.
    tab: str | None = None


def metric_refs(value: object) -> Iterator[tuple[str, str]]:
    """Each (dataset, metric) a compiled block reads, not those it only names
    in a hint or a script's list of words."""
    if isinstance(value, list):
        for each in value:
            yield from metric_refs(each)
    elif isinstance(value, dict):
        if isinstance(value.get("metric"), str) and isinstance(
            value.get("dataset"), str
        ):
            yield value["dataset"], value["metric"]
            return
        for key, each in value.items():
            if key != "hint_metrics":
                yield from metric_refs(each)


def tables_of(inputs: Mapping[str, Any]) -> list[Mapping[str, Any]]:
    """The table once for each split it offers. A drawn table's `metrics` are
    named for their words alone (listed-for-words.ts)."""
    table = {k: v for k, v in inputs.items() if k not in ("metrics", "splits")}
    return [{**table, **split} for split in inputs.get("splits", [])] or [table]


def block_needs(
    kind: str, inputs: Mapping[str, Any], values: dict[str, Any]
) -> Iterator[tuple[tuple[str, str], tuple[str, str] | None]]:
    """Each metric a block reads, first alone and then with each field that
    splits it ("rows") or dates it ("period")."""
    if kind == "map" and isinstance(heat := inputs.get("heat"), dict):
        # The heat lies under the points with places of its own.
        yield from block_needs("map", heat, values)
        inputs = {k: v for k, v in inputs.items() if k != "heat"}
    for each in tables_of(inputs) if kind == "table" else [inputs]:
        refs = list(dict.fromkeys(metric_refs(each)))
        split = []
        if kind == "table":
            split = [each.get("rows")]
        elif kind == "pivot":
            split = [each.get("rows"), each.get("columns")]
        elif kind == "map":
            split = [each.get("points")]
        for ref in refs:
            yield ref, None
            for field in split:
                if isinstance(field, str) and "." in field:
                    yield ref, ("rows", field)
        # A table and a pivot read each dataset by the date of its first
        # metric, which the others must follow too. Their own is checked with
        # metric_values.yml.
        if kind not in ("table", "pivot") or each.get("period") is False:
            continue
        first: dict[str, str | None] = {}
        for dataset, metric in refs:
            own = metric_date(values, dataset, metric)
            date = first.setdefault(dataset, own)
            if date is not None and date != own:
                yield (dataset, metric), ("period", date)


def needs_of(catalog: Mapping[str, Any], values: dict[str, Any]) -> list[Need]:
    """What every figure of the compiled pages must follow."""
    dimensions = {
        entry["name"]: entry["dimension"]
        for entry in catalog["shell"]["filters"]
        if "dimension" in entry
    }
    found: list[Need] = []
    for page in catalog["pages"]:
        scope = [
            (name, dimensions[name]) for name in page["filters"] if name in dimensions
        ]
        if page["dimension"] is not None:
            scope.append((page["parameter"], page["dimension"]))
        read: list[tuple[tuple[str | int, ...], str, Mapping[str, Any]]] = []
        if "header" in page:
            facts = [fact for fact in page["header"]["facts"] if "metric" in fact]
            read.append((("header",), "header", {"facts": facts}))
        for i, section in enumerate(page["sections"]):
            for j, entry in enumerate(section["blocks"]):
                kind, inputs = next(iter(entry.items()))
                if kind in READING_BLOCKS:
                    read.append((("sections", i, "blocks", j, kind), kind, inputs))
        for at, kind, inputs in read:
            # A sub page shows its parent's header, under its own filters: the
            # parent's file is the one to change.
            parent = page["parent"] if kind == "header" else None
            owner, tab = (parent, page["path"]) if parent else (page["path"], None)
            for (dataset, metric), split in block_needs(kind, inputs, values):
                if split is None:
                    found += [
                        Need(
                            owner,
                            at,
                            Pair(dataset, metric, field),
                            "filter",
                            name,
                            tab,
                        )
                        for name, field in scope
                    ]
                    continue
                by, field = split
                found.append(
                    Need(
                        owner,
                        at,
                        Pair(dataset, metric, field),
                        "period" if by == "period" else "rows",
                        "period" if by == "period" else field,
                    )
                )
    # What the parent misses itself is said once, not again for each sub page.
    once: dict[Need, Need] = {}
    for need in sorted(found, key=lambda need: need.tab is not None):
        once.setdefault(replace(need, tab=None), need)
    return list(once.values())


def sql_of(answer: str) -> str:
    """The SQL alone of what `anfra query compile` prints. The rest repeats the
    question and says when it was asked, so it differs each time."""
    try:
        sql = yaml.safe_load(answer)["sql"]
    except (yaml.YAMLError, TypeError, KeyError) as error:
        raise AnfraCheckError(f"anfra compile printed no sql: {answer}") from error
    # A comment may repeat the question too.
    return re.sub(r"(?m)^\s*--.*$", "", str(sql))


def ask(container: str, pair: Pair, dates: Collection[str]) -> Reach:
    """anfra's own answer: a filter that reaches the metric changes its SQL, and
    not by picking days alone."""
    compiled = []
    for test in ("== null", "!= null"):
        answer = run_anfra(
            container,
            "query",
            "compile",
            "--dataset",
            pair.dataset,
            f"explore {{ measures {{ {pair.metric} }} "
            f"filters {{ {pair.field} {test} }} }}",
        )
        if "valid: false" in answer.stderr:
            return "refused"
        if answer.returncode:
            raise AnfraCheckError(
                f"anfra compile exited {answer.returncode}: {answer.stderr}"
            )
        compiled.append(sql_of(answer.stdout))
    unset, given = compiled
    if unset == given:
        return "misses"
    return "days" if only_picks_days(unset, given, pair.field, dates) else "reaches"


def reaches(root: Path, pairs: Sequence[Pair]) -> dict[Pair, Reach]:
    if not pairs:
        return {}
    dates = {
        f"{field.model or field.owner}.{field.name}"
        for block in read_repo(root)
        for field in block.fields
        if field.kind == "dimension" and field.type in ("date", "datetime")
    }
    image = anfra_image(root)
    require_image(image)
    with tempfile.TemporaryDirectory(prefix="page-reach-") as folder:
        repo = Path(folder) / "repo"
        stage(root, repo)
        with (
            serving(image, repo) as container,
            ThreadPoolExecutor(max_workers=COMPILES) as pool,
        ):
            answers = pool.map(lambda pair: ask(container, pair, dates), pairs)
            return dict(zip(pairs, answers, strict=True))


def declared(inputs: object) -> dict[str, list[str]]:
    own = inputs.get("ignores") if isinstance(inputs, dict) else None
    return own if isinstance(own, dict) else {}


def check_root(root: Path) -> list[Problem]:
    home = root.parent
    if not (home / "pages").is_dir():
        return []
    try:
        catalog = json.loads(page_catalog_json(home))
        documents = {page.path: page.document for page in load_pages(home)}
        values = read_metric_values(root)
    except (ProjectError, RefusalError):
        # A page or setting that does not compile is semantic_rules' to refuse.
        return []
    needs = [need for need in needs_of(catalog, values) if need.page in documents]
    answers = reaches(root, list(dict.fromkeys(need.pair for need in needs)))
    found: list[Problem] = []

    def refuse(
        page: str,
        at: tuple[str | int, ...],
        code: str,
        value: object,
        rule: str,
        suggestion: str,
    ) -> None:
        path = home / "pages" / f"{page}.yml"
        found.append(
            replace(
                read_document(path, path.read_text()).problem(at, rule),
                code=code,
                value=value,
                rule=rule,
                suggestion=suggestion,
            )
        )

    by_block: dict[tuple[str, tuple[str | int, ...]], list[Need]] = {}
    for need in needs:
        by_block.setdefault((need.page, need.at), []).append(need)
    for (page, at), block in by_block.items():
        inputs: Any = documents[page]
        for part in at:
            inputs = inputs[int(part)] if isinstance(inputs, list) else inputs[part]
        meant = declared(inputs)
        missed: set[tuple[str, str]] = set()
        for need in block:
            pair, answer = need.pair, answers[need.pair]
            if answer == "reaches":
                continue
            missed.add((pair.metric, need.name))
            # A drawn block's script decides what it asks of each metric it
            # lists; any other block sends the query that anfra refuses.
            if need.name in meant.get(pair.metric, []) and (
                answer != "refused" or at[-1] == "custom"
            ):
                continue
            code, rule, suggestion = words_for(need, answer)
            refuse(page, at, code, pair.metric, rule, suggestion)
        names = sorted({(need.pair.metric, need.name) for need in block})
        for metric, listed in meant.items():
            for name in listed:
                if (metric, name) in missed:
                    continue
                known = [own for each, own in names if each == metric]
                near = get_close_matches(name, known, n=1)
                refuse(
                    page,
                    (*at, "ignores", metric),
                    codes.PAGES_IGNORES_UNUSED,
                    name,
                    f"ignores names what does not reach a metric; {metric} "
                    + (
                        f"follows {name}"
                        if name in known
                        else f"has no {name} to follow in this block"
                    ),
                    f"Write {near[0]}"
                    if near and name not in known
                    else f"Remove {name} from ignores.{metric}",
                )
    return found


def words_for(need: Need, answer: Reach) -> tuple[str, str, str]:
    """The code, rule and suggestion for a figure that does not follow."""
    pair = need.pair
    model = pair.field.split(".")[0]
    where = "header" if need.at == ("header",) else str(need.at[-1])
    meant = f"write ignores: {{{pair.metric}: [{need.name}]}} on the {where}"
    if need.kind == "rows":
        code = codes.PAGES_ROWS_UNREACHED
        rule = (
            f"{pair.metric} does not split by {pair.field}, so every row of this "
            f"{where} shows the same total"
        )
        move = "Move it to a kpi_tiles block"
    elif need.kind == "period":
        code = codes.PAGES_FILTER_UNREACHED
        rule = (
            f"This {where} reads {pair.dataset} for the period through "
            f"{pair.field}, which does not reach {pair.metric}"
        )
        move = f"Move {pair.metric} to a block of its own"
    else:
        code = codes.PAGES_FILTER_UNREACHED
        page = f"The sub page {need.tab}" if need.tab else "The page"
        rule = (
            f"{page} is filtered by {need.name} ({pair.field}), which does not "
            f"reach {pair.metric}, so it shows the total of everything"
        )
        move = (
            f"Remove {need.name} from the sub page"
            if need.tab
            else f"Move it to a page without {need.name}"
        )
    if answer == "refused":
        rule = f"anfra refuses {pair.metric} by {need.name} ({pair.field})"
        return (
            code,
            rule,
            f"{move}, or add {model} and its join to {pair.dataset}"
            + (
                f". If the script asks for it another way, {meant}"
                if where == "custom"
                else ""
            ),
        )
    if answer == "days":
        rule = (
            f"{need.name} ({pair.field}) reaches {pair.metric} only through the "
            f"calendar: it picks the days on which {model} has a row, and the "
            f"figure is the total of everything on those days"
        )
    return (
        code,
        rule,
        f"{move}, or join {model} to what {pair.metric} counts in {pair.dataset}. "
        f"If it is meant to, {meant}: the page then still marks the figure",
    )


def is_page_reach_input(path: Path) -> bool:
    root = semantic_root_of(path)
    if root is None:
        return False
    if path == root.parent / "shell.yml" or path.is_relative_to(root.parent / "pages"):
        return path.suffix == ".yml"
    return path.suffix == ".aml" or path == root / METRIC_VALUES_FILE


register(
    Check(
        "page_reach",
        "semantic",
        words("{python} -m metrics_book.checks.page_reach {files}"),
        is_page_reach_input,
        needs_docker=True,
    )
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("paths", nargs="+", type=Path)
    paths = parser.parse_args().paths
    stop_on_sigterm()
    roots = dict.fromkeys(root for path in paths if (root := semantic_root_of(path)))
    try:
        found = [problem for root in roots for problem in check_root(root)]
    except (AnfraCheckError, AmlReadError, ProjectError, OSError) as error:
        print(error)
        return 1
    for problem in found:
        print(
            json.dumps(
                {
                    "file": str(problem.path),
                    "line": problem.line,
                    "what": problem.what,
                    "code": problem.code,
                    "field": problem.field,
                    "value": problem.value,
                    "rule": problem.rule,
                    "suggestion": problem.suggestion,
                }
            )
        )
    return int(bool(found))


if __name__ == "__main__":
    sys.exit(main())
