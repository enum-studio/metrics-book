"""The queries the API's page read plans for a page, counted without a stack.

The API plans a page's queries (`apps/api/src/services/page-asks.ts` and
`page-plan.ts`, docs/specs/2026-12-02-page-query-planner.md) and refuses a
read over 40 of them with `page.too_many_queries`. That refusal comes only
when someone reads the page. This module follows the same rules over the
page file, so `mb check` refuses the page before it is deployed.

It counts what it can be sure of, never more: each tile and notice number
merges with others of its dataset and date field as the planner merges them (by
first screen or not), each trend metric is one query (its comparison window
merges into it when no bucket holds dates of both, or every bucket that does
lies wholly inside both), a map is one query for its first metric, one more for
that metric's comparison when the map and the page compare and the metric has a
date, and one more for its heat layer, a sparkline is one query and its
previous sparkline a second unless the page's default comparison is a prior
year less than a year back (a week bucket never holds dates of both then), an
entity page's top reads the entity in one query and its header's metrics as
tile numbers of the first block, each statement label is its own query, a table
is one query per dataset it reads and one more per dataset its Total row covers
(a Total of the shown rows, `totals: rows`, needs their keys, so the browser
reads it after the read and the read plans none of it), a profit and loss
statement's line totals merge like tile numbers and its columns are one query
per dataset and date field, and guide figures are left out. A dataset with row
rules merges only within one period on the server, a trend's comparison that
shares part of a bucket with its period is its own query, and a year to date
read in the last days of a year keeps its sparkline windows apart, so a page
can need more queries than counted here; `mb pages plan` against a running
stack gives the exact plan. `apps/api/src/services/page-plan-cases.json` holds
the cases both sides must count alike."""

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from metrics_book.project.table_splits import split_tables

MAX_PAGE_QUERIES = 40
FIRST_SCREEN_BLOCKS = 4
# A profit and loss statement shows at most this many lines, nested ones
# included (packages/charts/src/profit-and-loss.ts, STATEMENT_MAX_LINES).
STATEMENT_MAX_LINES = 40


@dataclass(frozen=True)
class MetricRef:
    dataset: str
    metric: str


@dataclass(frozen=True)
class PlannedQuery:
    """One query of the plan: its page order and the blocks it answers."""

    priority: int
    blocks: tuple[str, ...]


def plan_page(
    sections: Sequence[Mapping[str, Any]],
    *,
    ref: Callable[[object], MetricRef | None],
    date: Callable[[MetricRef], str | None],
    table_planned: Callable[[Mapping[str, Any]], bool],
    compare: str,
    entity: bool,
    header: Sequence[object] | None = None,
) -> list[PlannedQuery]:
    """The page's planned queries, top of the page first.

    `ref` names a metric's dataset (None when it names none), `date` its
    values date field (None when it has none), `table_planned` whether the
    read plans a table (a dataset holds its rows and no record key changes
    its query), `compare` the shell's default comparison, `entity` whether the
    page is for one entity, and `header` the metrics its top shows, None when
    it reads nothing there.
    """
    sparklines = sparkline_queries(compare)
    own: list[PlannedQuery] = []
    groups: dict[tuple[str, str, bool], list[tuple[int, str]]] = {}

    def scalar(metric: MetricRef, field: str, at: int, block: str) -> None:
        key = (metric.dataset, field, at < FIRST_SCREEN_BLOCKS)
        groups.setdefault(key, []).append((at, block))

    def refs(value: object) -> list[MetricRef]:
        found = [ref(each) for each in value] if isinstance(value, list) else []
        return [each for each in found if each is not None]

    priority = 0
    if header is not None:
        priority = 1
        own.append(PlannedQuery(0, ("header",)))
        for metric in refs(list(header)):
            field = date(metric)
            if field is not None:
                scalar(metric, field, 0, "header")
    for i, section in enumerate(sections):
        for j, entry in enumerate(section.get("blocks", [])):
            block = f"{i}.{j}"
            at = priority
            priority += 1
            for kind, raw in entry.items():
                inputs = raw if isinstance(raw, Mapping) else {}
                if kind == "kpi_tiles":
                    for metric in refs(inputs.get("metrics")):
                        field = date(metric)
                        if field is None:
                            continue
                        scalar(metric, field, at, block)
                        if inputs.get("sparkline") is True:
                            own.extend(
                                PlannedQuery(at, (block,)) for _ in range(sparklines)
                            )
                elif kind == "trend":
                    for index, metric in enumerate(refs(inputs.get("metrics"))):
                        if index > 0 and "draw" not in inputs:
                            continue
                        if date(metric) is None:
                            continue
                        own.append(PlannedQuery(at, (block,)))
                elif kind == "notice":
                    noticed = ref(inputs.get("metric"))
                    field = None if noticed is None else date(noticed)
                    if noticed is not None and field is not None:
                        scalar(noticed, field, at, block)
                elif kind == "waterfall":
                    for term in waterfall_terms(inputs):
                        waterfall_metric = ref(term)
                        if (
                            waterfall_metric is not None
                            and (field := date(waterfall_metric)) is not None
                        ):
                            scalar(waterfall_metric, field, at, block)
                elif kind == "profit_and_loss":
                    columns: set[tuple[str, str]] = set()
                    for metric in statement_refs(inputs.get("lines"), ref):
                        field = date(metric)
                        if field is None:
                            continue
                        scalar(metric, field, at, block)
                        columns.add((metric.dataset, field))
                    own.extend(PlannedQuery(at, (block,)) for _ in columns)
                elif kind == "table" and table_planned(split_tables(inputs)[0]):
                    # A read asks for the split its table opens on alone.
                    own.extend(
                        PlannedQuery(at, (block,))
                        for _ in range(
                            table_queries(inputs, ref, comparing=compare != "none")
                        )
                    )
                elif kind == "statement" and entity and "label" in inputs:
                    own.append(PlannedQuery(at, (block,)))
                elif kind == "map":
                    own.extend(
                        PlannedQuery(at, (block,))
                        for _ in range(
                            map_queries(inputs, ref, date, comparing=compare != "none")
                        )
                    )
    merged = [
        PlannedQuery(
            min(at for at, _ in asks),
            tuple(dict.fromkeys(block for _, block in asks)),
        )
        for asks in groups.values()
    ]
    return sorted([*own, *merged], key=lambda query: query.priority)


def map_queries(
    inputs: Mapping[str, Any],
    ref: Callable[[object], MetricRef | None],
    date: Callable[[MetricRef], str | None],
    *,
    comparing: bool,
) -> int:
    """A map's first metric over the period, and over the comparison when the
    map compares, the page compares and the metric has a date; its heat layer
    over the period, unless a script draws the map."""
    fields = ("points", "latitude", "longitude")
    count = 0
    metrics = inputs.get("metrics")
    first = ref(metrics[0]) if isinstance(metrics, list) and metrics else None
    if first is not None and all(isinstance(inputs.get(f), str) for f in fields):
        count += 1
        if inputs.get("compare") is True and comparing and date(first) is not None:
            count += 1
    heat = inputs.get("heat")
    if (
        isinstance(heat, Mapping)
        and "draw" not in inputs
        and all(isinstance(heat.get(f), str) for f in fields)
        and ref(heat_metric(heat)) is not None
    ):
        count += 1
    return count


def heat_metric(heat: Mapping[str, Any]) -> object:
    """A heat layer's metric as a block's metric reads: with its dataset when
    the heat names one and the metric does not."""
    metric = heat.get("metric")
    dataset = heat.get("dataset")
    if isinstance(metric, str) and "." not in metric and isinstance(dataset, str):
        return {"metric": metric, "dataset": dataset}
    return metric


def sparkline_queries(compare: str) -> int:
    """How many queries a tile's sparkline and its previous sparkline take.

    Both read at week grain, and the API merges two week series only where no
    week bucket can hold dates of both. A prior period ends the day before the
    period starts, so it stays apart. A prior year leaves weeks between them
    and merges, also over `last_year`, whose whole weeks are usually 51. In a
    year that holds 52 whole weeks the API plans two there.
    """
    return 2 if compare == "prior_period" else 1


def table_queries(
    inputs: Mapping[str, Any],
    ref: Callable[[object], MetricRef | None],
    *,
    comparing: bool = False,
) -> int:
    """One query per dataset a table reads, its main one included, and with
    `totals: true` one more per dataset that answers a metric column. A dataset
    with a column that shows its change reads the comparison period too, rows
    and Total. A Total of the shown rows (`totals: rows`) is read after the
    rows, outside the page read, so it adds none here."""
    columns = inputs.get("columns")
    found = [ref(each) for each in columns] if isinstance(columns, list) else []
    answering = {metric.dataset for metric in found if metric is not None}
    named = inputs.get("dataset")
    reading = answering | ({named} if isinstance(named, str) else set())
    changing = {
        metric.dataset
        for each in (columns if comparing and isinstance(columns, list) else [])
        if isinstance(each, Mapping) and "change" in each
        for metric in [ref(each)]
        if metric is not None
    }
    totals = len(answering) + len(changing) if inputs.get("totals") is True else 0
    # The dataset that decides the rows says which groups the comparison had.
    main = (
        named
        if isinstance(named, str)
        else next((metric.dataset for metric in found if metric is not None), None)
    )
    compared = changing | ({main} & answering if changing else set())
    return max(1, len(reading)) + len(compared) + totals


def waterfall_terms(inputs: Mapping[str, Any]) -> list[Any]:
    """The opening, closing and movement inputs, before or after catalog resolution."""
    terms = [inputs["count"]]
    if "start" in inputs:
        terms.append(inputs["start"])
    for step in inputs["steps"]:
        if isinstance(step, dict) and "terms" in step:
            terms.extend(step["terms"])
        elif isinstance(step, dict) and "sum" in step:
            terms.extend(step["sum"])
        else:
            terms.append(step)
    return terms


def statement_refs(
    lines: object, ref: Callable[[object], MetricRef | None]
) -> list[MetricRef]:
    """A statement's metrics, nested lines included, top to bottom."""
    found: list[MetricRef] = []
    for line in lines if isinstance(lines, list) else []:
        entry = line if isinstance(line, Mapping) else {"metric": line}
        metric = ref(entry["metric"]) if "metric" in entry else None
        if metric is not None:
            found.append(metric)
        found.extend(statement_refs(entry.get("lines"), ref))
    return found


def blocks_to_move(planned: Sequence[PlannedQuery]) -> list[str]:
    """The blocks whose queries fall past the bound, as the API names them."""
    return list(
        dict.fromkeys(
            block for query in planned[MAX_PAGE_QUERIES:] for block in query.blocks
        )
    )
