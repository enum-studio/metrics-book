"""The queries the API's page read plans for a page, counted without a stack.

The API plans a page's queries (`apps/api/src/services/page-asks.ts` and
`page-plan.ts`, docs/specs/2026-12-02-page-query-planner.md) and refuses a
read over 40 of them with `page.too_many_queries`. That refusal comes only
when someone reads the page. This module follows the same rules over the
page file, so `mb check` refuses the page before it is deployed.

It counts what it can be sure of, never more: each tile and notice number merges with
others of its dataset and date field as the planner merges them (by first screen or
not), a trend reads its first metric, or every metric when a script draws it, each as
one query (its comparison window merges into it when no bucket holds dates of both,
or every bucket that does lies wholly inside both; a weekly trend's prior period can
share a week with its period, so it is a second query unless the default period is
one to date), a map is one query for its first metric, one more for that metric's
comparison when the map and the page compare and the metric has a date, and one more
for its heat layer, a sparkline is one query and its previous sparkline a second
unless the page's default comparison is a prior year less than a year back (a week
bucket never holds dates of both then), an entity page's top reads the entity in one
query and its header's metrics as tile numbers of the first block, each statement
label is its own query, a table is one query per dataset it reads and one more per
dataset its Total row covers (a Total of the shown rows, `totals: rows`, needs their
keys, so the browser reads it after the read and the read plans none of it), a profit
and loss statement's line totals merge like tile numbers and its columns are one
query per dataset and date field, and a pivot is one query for the cells of its first
metric and three more for its totals. A dataset with row rules merges only within one
period, so there every number, sparkline and trend reads its comparison in a query of
its own. The complete days of a running period are not counted, as the read's bound does
not count them. Guide figures are left out, a long monthly trend can share a part month
with its comparison, a weekly trend over a period to date can share a week with the
period before in its last days, or on its first, when it covers the whole one before, as
can a monthly one that a short period opens by week, and a year to date read in the last
days of a year keeps its sparkline windows apart, so a page can need more queries than
counted here. `mb check` therefore warns from `WARN_PAGE_QUERIES` up, and `mb pages
plan` against a running stack gives the exact plan.
`apps/api/src/services/page-plan-cases.json` holds the cases both sides must count
alike."""

from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from metrics_book.project.table_splits import split_tables

MAX_PAGE_QUERIES = 40
# From this many counted queries up, what the count leaves out can pass the bound.
WARN_PAGE_QUERIES = 32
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
    image: bool = False,
    ruled: Collection[str] = frozenset(),
    period: str = "month_to_date",
) -> list[PlannedQuery]:
    """The page's planned queries, top of the page first.

    `ref` names a metric's dataset (None when it names none), `date` its
    values date field (None when it has none), `table_planned` whether the
    read plans a table (a dataset holds its rows and no record key changes
    its query), `compare` the shell's default comparison, `entity` whether the
    page is for one entity, `header` the metrics its top shows, None when it
    reads nothing there, `image` whether it shows a picture, `ruled` the
    datasets with row rules, and `period` the shell's default period.
    """
    comparing = compare != "none"
    own: list[PlannedQuery] = []
    groups: dict[tuple[str, str, bool, str | None], list[tuple[int, str]]] = {}

    def scalar(
        metric: MetricRef, field: str, at: int, block: str, *periods: str
    ) -> None:
        """One number over each of these periods, which row rules keep apart."""
        apart = periods if metric.dataset in ruled else (None,)
        for period in apart:
            key = (metric.dataset, field, at < FIRST_SCREEN_BLOCKS, period)
            groups.setdefault(key, []).append((at, block))

    def both(compares: bool = True) -> tuple[str, ...]:
        return ("current", "comparison") if compares and comparing else ("current",)

    def refs(value: object) -> list[MetricRef]:
        found = [ref(each) for each in value] if isinstance(value, list) else []
        return [each for each in found if each is not None]

    priority = 0
    if header is not None:
        priority = 1
        own.append(PlannedQuery(0, ("header",)))
        if image:
            blocks = sum(len(section.get("blocks", [])) for section in sections)
            own.append(PlannedQuery(blocks + 1, ("header",)))
        for metric in refs(list(header)):
            field = date(metric)
            if field is not None:
                scalar(metric, field, 0, "header", "current")
    for i, section in enumerate(sections):
        for j, entry in enumerate(section.get("blocks", [])):
            block = f"{i}.{j}"
            at = priority
            priority += 1
            for kind, raw in entry.items():
                inputs = raw if isinstance(raw, Mapping) else {}
                if kind == "kpi_tiles" and inputs.get("period") is False:
                    # Every date: one query a tile, with no date bound.
                    own.extend(
                        PlannedQuery(at, (block,)) for _ in refs(inputs.get("metrics"))
                    )
                elif kind == "kpi_tiles":
                    for metric in refs(inputs.get("metrics")):
                        field = date(metric)
                        if field is None:
                            continue
                        scalar(metric, field, at, block, *both())
                        if inputs.get("sparkline") is True:
                            count = sparkline_queries(
                                compare, ruled=metric.dataset in ruled
                            )
                            own.extend(PlannedQuery(at, (block,)) for _ in range(count))
                elif kind == "trend":
                    for index, metric in enumerate(refs(inputs.get("metrics"))):
                        if index > 0 and "draw" not in inputs:
                            continue
                        if date(metric) is None:
                            continue
                        count = trend_queries(
                            inputs, compare, period, ruled=metric.dataset in ruled
                        )
                        own.extend(PlannedQuery(at, (block,)) for _ in range(count))
                elif kind == "notice":
                    noticed = ref(inputs.get("metric"))
                    field = None if noticed is None else date(noticed)
                    if noticed is not None and field is not None:
                        scalar(noticed, field, at, block, "current")
                elif kind == "waterfall":
                    for term, days in waterfall_reads(inputs, compare, period):
                        waterfall_metric = ref(term)
                        if (
                            waterfall_metric is not None
                            and (field := date(waterfall_metric)) is not None
                        ):
                            scalar(waterfall_metric, field, at, block, *days)
                elif kind == "profit_and_loss":
                    columns: set[tuple[str, str]] = set()
                    for metric in statement_refs(inputs.get("lines"), ref):
                        field = date(metric)
                        if field is None:
                            continue
                        compares = inputs.get("compare") is not False
                        scalar(metric, field, at, block, *both(compares))
                        columns.add((metric.dataset, field))
                    own.extend(PlannedQuery(at, (block,)) for _ in columns)
                elif kind == "table" and table_planned(split_tables(inputs)[0]):
                    # A read asks for the split its table opens on alone.
                    own.extend(
                        PlannedQuery(at, (block,))
                        for _ in range(table_queries(inputs, ref, comparing=comparing))
                    )
                elif kind == "statement" and entity and "label" in inputs:
                    own.append(PlannedQuery(at, (block,)))
                elif kind == "map":
                    own.extend(
                        PlannedQuery(at, (block,))
                        for _ in range(
                            map_queries(inputs, ref, date, comparing=comparing)
                        )
                    )
                elif kind == "pivot":
                    own.extend(
                        PlannedQuery(at, (block,)) for _ in range(pivot_queries(inputs))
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


def sparkline_queries(compare: str, *, ruled: bool = False) -> int:
    """How many queries a tile's sparkline and its previous sparkline take.

    Both read at week grain, and the API merges two week series only where no
    week bucket can hold dates of both. A prior period ends the day before the
    period starts, so it stays apart. A prior year leaves weeks between them
    and merges, also over `last_year`, whose whole weeks are usually 51. In a
    year that holds 52 whole weeks the API plans two there. Over a dataset with
    row rules no two windows merge.
    """
    if compare == "none":
        return 1
    return 2 if ruled or compare == "prior_period" else 1


def trend_queries(
    inputs: Mapping[str, Any], compare: str, period: str, *, ruled: bool
) -> int:
    """How many queries one of a trend's metrics takes: its line, and its
    comparison line when no query can answer both. Row rules keep them apart.
    So does a weekly line whose comparison ends in the days before it starts,
    where one week could hold days of both: the period before, or the year
    before for a window of 52 weeks or more. A period to date without a window
    mostly ends its comparison weeks earlier, so it counts one there, and can
    need one more in its last days, or on its first, when it covers the period
    before."""
    if compare == "none" or inputs.get("compare") is False:
        return 1
    window = inputs.get("window")
    before = compare == "prior_period" and (
        window is not None or not period.endswith("_to_date")
    )
    shares_a_week = inputs.get("grain") == "week" and (
        before or (isinstance(window, int) and window >= 52)
    )
    return 2 if ruled or shares_a_week else 1


def pivot_queries(inputs: Mapping[str, Any]) -> int:
    """The cells of the metric a pivot opens on, and with totals on each row's,
    each column's and the overall total."""
    if not inputs.get("metrics"):
        return 0
    return 4 if inputs.get("totals") is True else 1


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


def waterfall_reads(
    inputs: Mapping[str, Any], compare: str, period: str
) -> list[tuple[Any, tuple[str, ...]]]:
    """Each input with the days it is read over: the opening and the closing
    each on one day, the movements over the whole period
    (packages/charts/src/waterfall.ts, waterfallRequests)."""
    count = inputs["count"]
    movements = waterfall_terms({"count": count, "steps": inputs["steps"]})[1:]
    periods = ["current"]
    if compare != "none" and inputs.get("compare") is not False:
        periods.append("comparison")
    reads: list[tuple[Any, tuple[str, ...]]] = []
    # A period of one day opens, closes and moves on that day.
    one_day = period in ("today", "yesterday")
    for over in periods:
        # Without a start the opening is the count on the day before, which can
        # be the day the period before closes on.
        opening = f"{over}:first" if "start" in inputs else f"{over}:before"
        closing = f"{over}:last"
        if over == "comparison" and compare == "prior_period":
            closing = "current:before"
        if one_day:
            opening = over if "start" in inputs else opening
            closing = over
            if opening == "current:before" and compare == "prior_period":
                opening = "comparison"
        reads.append((inputs.get("start", count), (opening,)))
        reads.append((count, (closing,)))
        reads.extend((term, (over,)) for term in movements)
    return reads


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
    """The blocks whose queries fall past the bound, as the API names them. The
    top's picture is read last and stands on every tab: it cannot move."""
    movable = [
        query for query in planned if query.priority == 0 or query.blocks != ("header",)
    ]
    bound = MAX_PAGE_QUERIES - (len(planned) - len(movable))
    return list(
        dict.fromkeys(block for query in movable[bound:] for block in query.blocks)
    )
