"""The columns metric_values.yml names for a model's rows (`rows`), read over the
joins of each dataset: what `mb check` refuses and `mb metric columns` shows.

The api reads the same joins for each reader in metric-rows-joins.ts and
metric-rows-layout.ts, and the answer says what it left out."""

import re
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from metrics_book.semantic_rules.aml import AmlBlock, AmlField
from metrics_book.semantic_rules.tagged_fields import Reference, references
from metrics_book.semantic_rules.unique_source import rows_read, switched_joins

# The screen shows eight columns, and the last is what each row adds.
MOST = 7
# The masks that keep equal values equal, so a list can show them (masking.ts).
HASHES = ("sha256", "sha256_number")
# What a definition holds that names nothing, in @aql and in @sql.
AQL_SKIPPED = re.compile(r"'''.*?'''|'(?:[^'\\]|\\.)*'|/\*.*?\*/|//[^\n]*", re.DOTALL)
SQL_SKIPPED = re.compile(r"'(?:[^'\\]|\\.)*'|/\*.*?\*/|--[^\n]*", re.DOTALL)
# A name, and no function, label of an argument, date or column of #SOURCE.
NAME = re.compile(
    r"(?<![\w.#@])[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*(?![\w.]|\s*(?:\(|:(?!:)))"
)


@dataclass(frozen=True)
class Join:
    """One join from a row to the one row it finds in another model."""

    source: str
    source_field: str
    target: str
    target_field: str
    # anfra writes a two-way join as an INNER JOIN, which drops a row that finds
    # nothing, and a one_way one as a LEFT JOIN.
    keeps_rows: bool
    # How it is written, where that is not with > or -. The catalog does not say
    # whether such a join is active, so it may always be one more way.
    other: str = ""
    # The name of an interval join (many_to_many) that joins the two models of a
    # join on the way.
    interval: str = ""

    def __str__(self) -> str:
        if self.interval:
            return f"{self.interval} (many_to_many)"
        if self.other:
            return self.other
        return (
            f"{self.source}.{self.source_field} > {self.target}.{self.target_field}"
            + ("" if self.keeps_rows else " (two-way)")
        )


@dataclass(frozen=True)
class Way:
    joins: tuple[Join, ...]
    only: bool  # whether no other way leads there
    # Whether two ways lead there without the interval joins beside them.
    several: bool = False

    @property
    def keeps_rows(self) -> bool:
        return all(join.keeps_rows for join in self.joins)


def joins_of(dataset: AmlBlock, *, composite: bool = False) -> list[Join]:
    """The dataset's active joins that find at most one row, from each side that
    does. One over several columns is none, unless asked for: anfra may still
    take it. One on a condition never is."""
    found: list[Join] = []
    for join in dataset.relationships if composite else dataset.equality_joins():
        if join[6] not in (">", "-"):
            continue
        source, source_field, target, target_field, active, direction, relation = join
        if not active:
            continue
        keeps = direction == "one_way"
        found.append(Join(source, source_field, target, target_field, keeps))
        if relation == "-":
            found.append(Join(target, target_field, source, source_field, keeps))
    return found


def _unsure(join: Sequence[str], operator: str) -> list[Join]:
    """A join that may be in force, or not, from each of its sides."""
    one, one_field, two, two_field = join
    written = f"{one}.{one_field} {operator} {two}.{two_field}"
    return [
        Join(one, one_field, two, two_field, keeps_rows=True, other=written),
        Join(two, two_field, one, one_field, keeps_rows=True, other=written),
    ]


def switches(
    blocks: Sequence[AmlBlock], dataset: AmlBlock, definition: str | None
) -> list[Join] | None:
    """The joins a metric sets for itself (with_relationships), here or in what it
    is built on, or None where one of them cannot be read."""
    found: list[Join] = []
    for text in _texts(blocks, dataset, definition, dimensions=True):
        joins = switched_joins(text)
        if joins is None:
            return None
        found += [each for join in joins for each in _unsure(join, ">")]
    return found


def _intervals_beside(dataset: AmlBlock, steps: Sequence[Join]) -> list[Join]:
    """The active interval joins (many_to_many) between the two models of a step.
    anfra ranks a way over an interval join below every way without one, but of one
    and a join of the same two models it takes the first written
    (test_rows_ways_against_anfra.py)."""
    names = {detail.index: detail.name for detail in dataset.join_details}
    pairs = {frozenset((step.source, step.target)) for step in steps}
    return [
        Join(one, one_field, two, two_field, keeps_rows=True, interval=names[index])
        for index, (one, one_field, two, two_field, active, _, operator) in enumerate(
            dataset.relationships
        )
        if active and operator == "many_to_many" and frozenset((one, two)) in pairs
    ]


def way_to(
    dataset: AmlBlock, source: str, target: str, switched: Sequence[Join] = ()
) -> Way | None:
    """Every join on a way from one model to another, or None without a way.
    `switched` are joins a metric sets for itself, so that a way over one may not
    be the dataset's."""

    def walk(
        joins: list[Join], model: str, taken: tuple[Join, ...] = ()
    ) -> Iterator[tuple[Join, ...]]:
        if model == target:
            yield taken
            return
        seen = {source, *(join.target for join in taken)}
        for join in joins:
            if join.source == model and join.target not in seen:
                yield from walk(joins, join.target, (*taken, join))

    if not any(walk(joins_of(dataset), source)):
        return Way((), only=True) if source == target else None
    # A second way counts over any join, as the api counts them.
    every = [
        *joins_of(dataset, composite=True),
        *(
            each
            for join in dataset.relationships
            if join[6] not in (">", "-", "many_to_many")
            for each in _unsure(join[:4], join[6])
        ),
        *switched,
    ]
    ways = list(walk(every, source))
    steps = tuple(dict.fromkeys(join for way in ways for join in way))
    beside = _intervals_beside(dataset, steps)
    several = len(ways) > 1
    return Way((*steps, *beside), not several and not beside, several)


def way_from_counted(
    dataset: AmlBlock, counted: Join, target: str, switched: Sequence[Join] = ()
) -> Way | None:
    """The one way from the rows of a distinct count to a column of what they
    count, or None. Only a way through the counted field tells of the thing
    counted: an order's own country is not its customer's."""
    if target == counted.source:
        return None
    way = way_to(dataset, counted.source, target, switched)
    return way if way and way.only and counted in way.joins else None


def names_read(definition: str) -> list[str]:
    """Every name a dimension's definition reads, outside texts and comments, as
    `model.field` or bare. A bare word of SQL outside {{ }} is a column of the
    table. The api reads the same names (metric-rows-plan.ts), and both are held to
    tests/metric_values/names.json."""
    sql = "{{" in definition
    text = (SQL_SKIPPED if sql else AQL_SKIPPED).sub(" ", definition)
    text = re.sub(r'"(\w+(?:\.\w+)*)"', r"\1", text)
    inside = re.findall(r"\{\{(.*?)\}\}", text, re.DOTALL)
    within = " ".join(inside) if sql else text
    return list(
        dict.fromkeys(
            [
                *(name for name in NAME.findall(text) if "." in name),
                *NAME.findall(within),
            ]
        )
    )


@dataclass(frozen=True)
class Unsure:
    """What keeps a dimension worked out from elsewhere out of a list: a model it
    reads, with the ways there from `start`, or a metric or another model's
    measure, without."""

    read: str
    start: str = ""
    way: Way | None = None


@dataclass(frozen=True)
class Reads:
    """Over what a list would take a dimension's definition."""

    joins: tuple[Join, ...] = ()
    unsure: tuple[Unsure, ...] = ()


def reads_of(
    blocks: Sequence[AmlBlock], dataset: AmlBlock, source: str, column: AmlField
) -> Reads:
    """The joins from the rows of `source` to the other models a dimension is
    worked out from, and what is not sure of them. One way alone may lead to such a
    model, from the rows and from the dimension's own model both. Rows that are
    added up for it may lead to its own model instead. No way tells the rows of a
    metric or of another model's measure. The api decides the same
    (metric-rows-layout.ts)."""
    models = {model.lower(): model for model in dataset.models}
    written = {
        (field.kind == "measure", f"{owner}.{field.name}".lower()): field
        for block in blocks
        if block.name in dataset.models or block is dataset
        for field in block.fields
        if field.kind != "metric"
        and (owner := field.model or block.name) in dataset.models
    }
    metrics = {f.name.lower() for f in dataset.fields if f.kind == "metric"}
    owner = column.model or column.owner
    read, seen = set[str](), set[tuple[bool, str]]()
    unsure: list[Unsure] = []
    waiting = [column]
    while waiting:
        field = waiting.pop()
        home = (field.model or field.owner).lower()
        definition = field.definition or ""
        for name in names_read(definition):
            own = f"{home}.{name}".lower()
            wanted = [
                (measure, each)
                for measure in (False, True)
                for each in (name.lower(), own)
                # A measure of another model is as a metric is.
                if not measure or each.partition(".")[0] == home
            ]
            at = next((each for each in wanted if each in written), None)
            if name.lower() in metrics and not ("{{" in definition and at):
                unsure.append(Unsure(name))
            elif at is None:
                if "." in name:
                    unsure.append(Unsure(name))
            elif at not in seen:
                seen.add(at)
                read.add(models[at[1].partition(".")[0]])
                waiting.append(written[at])
    joins: list[Join] = []
    for model in sorted(read - {owner}):
        there = way_to(dataset, source, model)
        on = way_to(dataset, owner, model)
        back = way_to(dataset, model, owner)
        if there and there.only and on and on.only:
            joins += [*there.joins, *on.joins]
        elif not (back and back.only):
            start, way = (owner, on) if not (on and on.only) else (source, there)
            unsure.append(Unsure(model, start, way or Way((), only=False)))
    return Reads(tuple(dict.fromkeys(joins)), tuple(dict.fromkeys(unsure)))


def _texts(
    blocks: Sequence[AmlBlock],
    dataset: AmlBlock,
    definition: str | None,
    read: Callable[[str], str] = str,
    *,
    dimensions: bool = False,
) -> Iterator[str]:
    """A definition and those of the metrics and measures it is built on, each as
    `read` leaves it, and where asked of the dimensions too."""
    metrics = {f.name.lower(): f for f in dataset.fields if f.kind == "metric"}
    measures = {
        f"{block.name}.{field.name}".lower(): field
        for block in blocks
        if block.kind == "model" and block.name in dataset.models
        for field in block.fields
        if dimensions or field.kind != "dimension"
    }
    if dimensions:
        measures |= {
            f"{f.model}.{f.name}".lower(): f for f in dataset.fields if f.model
        }
    waiting, seen = [definition or ""], set[str]()
    while waiting:
        text = read(waiting.pop())
        yield text
        for reference in references(text):
            name = reference.name.lower()
            field = metrics.get(name) or measures.get(name)
            if field is not None and name not in seen:
                seen.add(name)
                waiting.append(field.definition or "")


def read_by(
    blocks: Sequence[AmlBlock],
    dataset: AmlBlock,
    definition: str | None,
    read: Callable[[str], str] = str,
) -> Iterator[tuple[str, Reference]]:
    """Every model.field a definition names, through the metrics and measures it
    is built on."""
    models = {model.lower() for model in dataset.models}
    for text in _texts(blocks, dataset, definition, read):
        for reference in references(text):
            name = reference.name.lower()
            if "." in name:
                yield name, reference
            elif name in models:
                yield f"{name}.", reference


def counted_joins(
    blocks: Sequence[AmlBlock],
    dataset: AmlBlock,
    model: AmlBlock,
    metrics: Sequence[AmlField] | None = None,
) -> list[Join]:
    """The joins to a model's key from a field that a metric of the dataset
    counts, or one of `metrics`. The rows of such a count may be the things
    counted, which are the model's, though the list reads them from the rows that
    name them."""
    key = key_of(model)
    if key is None:
        return []
    counted = {
        name
        for metric in (dataset.fields if metrics is None else metrics)
        if metric.kind == "metric"
        for name, reference in read_by(blocks, dataset, metric.definition)
        if reference.counted
    }
    return [
        join
        for join in joins_of(dataset)
        if (join.target, join.target_field) == (model.name, key.name)
        and f"{join.source}.{join.source_field}".lower() in counted
    ]


def rows_of_metric(blocks: Sequence[AmlBlock], metric: str) -> set[str]:
    """Every model a metric's lists could be of: those whose values it reads, and
    those a field it reads points at. One it only filters by is none."""
    name, _, short = metric.partition(".")
    dataset = next((b for b in blocks if b.kind == "dataset" and b.name == name), None)
    if dataset is None:
        return set()
    field = next(
        (f for f in dataset.fields if f.kind == "metric" and f.name == short), None
    )
    if field is None:
        return set()
    read = {each for each, _ in read_by(blocks, dataset, field.definition, rows_read)}
    models = {each.partition(".")[0] for each in read}
    return {model for model in dataset.models if model.lower() in models} | {
        join.target
        for join in joins_of(dataset)
        if f"{join.source}.{join.source_field}".lower() in read
    }


def left_out_of_metrics(
    blocks: Sequence[AmlBlock], dataset: AmlBlock, model: AmlBlock, owner: str
) -> list[str]:
    """The dataset's metrics that list rows of a model without the columns of
    `owner` their dataset leads to, as each sets a join that may lead there too."""
    found = []
    for metric in dataset.fields:
        if metric.kind != "metric":
            continue
        switched = switches(blocks, dataset, metric.definition)
        if switched == []:
            continue
        name = f"{dataset.name}.{metric.name}"
        ways = [
            (way_from_counted(dataset, join, owner), join)
            for join in counted_joins(blocks, dataset, model, [metric])
        ]
        lost = any(
            way and not (switched and way_from_counted(dataset, join, owner, switched))
            for way, join in ways
        )
        if owner != model.name and model.name in rows_of_metric(blocks, name):
            way = way_to(dataset, model.name, owner)
            under = switched and way_to(dataset, model.name, owner, switched)
            lost |= bool(way and way.only and not (under and under.only))
        if lost:
            found.append(name)
    return found


def related(dataset: AmlBlock, source: str, target: str) -> bool:
    """Whether the dataset joins two models at all, whichever way."""
    reached = {source}
    while True:
        more = {
            end
            for join in dataset.relationships
            if join[4] and {join[0], join[2]} & reached
            for end in (join[0], join[2])
        } - reached
        if not more:
            return target in reached
        reached |= more


def key_of(model: AmlBlock) -> AmlField | None:
    """The one dimension that names a row of the model."""
    keys = [f for f in model.fields if f.kind == "dimension" and f.primary_key]
    return keys[0] if len(keys) == 1 else None


def holding(blocks: Sequence[AmlBlock], model: str) -> list[AmlBlock]:
    """The datasets that hold a model, by name."""
    return sorted(
        (b for b in blocks if b.kind == "dataset" and model in b.models),
        key=lambda block: block.name,
    )


def chosen_rows(document: dict[str, Any]) -> dict[str, list[str]]:
    rows = document.get("rows")
    return rows if isinstance(rows, dict) else {}


def metric_rows(document: dict[str, Any]) -> dict[str, dict[str, list[str]]]:
    """The columns a metric's own lists show in place of their model's."""
    return {
        metric: chosen_rows(settings)
        for metric, settings in sorted((document.get("metrics") or {}).items())
        if isinstance(settings, dict) and chosen_rows(settings)
    }


@dataclass(frozen=True)
class Chosen:
    """One list of columns, as the file names it."""

    setting: str
    model: str
    columns: list[str]
    # The metric that chooses them, as dataset.metric, or None for every metric.
    metric: str | None = None

    @property
    def dataset(self) -> str | None:
        return None if self.metric is None else self.metric.partition(".")[0]

    def datasets(self, blocks: Sequence[AmlBlock]) -> list[AmlBlock]:
        return [
            each
            for each in holding(blocks, self.model)
            if self.dataset in (None, each.name)
        ]


def every_choice(document: dict[str, Any]) -> list[Chosen]:
    """Each model's choice, then each metric's."""
    return [
        *(
            Chosen(f"rows.{model}", model, columns)
            for model, columns in sorted(chosen_rows(document).items())
        ),
        *(
            Chosen(
                f"metrics.{metric}.rows.{model}",
                model,
                columns,
                metric,
            )
            for metric, rows in metric_rows(document).items()
            for model, columns in sorted(rows.items())
        ),
    ]


def chosen_by_metric(document: dict[str, Any], model: str) -> dict[str, list[str]]:
    return {
        metric: rows[model]
        for metric, rows in metric_rows(document).items()
        if model in rows
    }


def lists(
    blocks: Sequence[AmlBlock], document: dict[str, Any]
) -> list[dict[str, object]]:
    """Every model whose rows a list can show, with what is chosen for it."""
    chosen = chosen_rows(document)
    return [
        {
            "model": block.name,
            "key": f"{block.name}.{key.name}",
            "datasets": [each.name for each in datasets],
            "chosen": chosen.get(block.name),
            "chosen_by_metric": chosen_by_metric(document, block.name),
        }
        for block in sorted(blocks, key=lambda block: block.name)
        if block.kind == "model"
        and (key := key_of(block)) is not None
        and (datasets := holding(blocks, block.name))
    ]


def choices(
    blocks: Sequence[AmlBlock],
    document: dict[str, Any],
    model: AmlBlock,
    tags_of: Callable[[str], set[str]],
    masks: Mapping[str, str],
) -> tuple[list[dict[str, object]], list[dict[str, object]]]:
    """The columns a list of a model's rows can take, by the model they are of and
    its own first, with the way each dataset has there; and the models and columns
    it cannot, each with the reason."""
    chosen = chosen_rows(document).get(model.name, [])
    datasets = holding(blocks, model.name)
    owners = {block.name: block for block in blocks if block.kind == "model"}
    others = {name for dataset in datasets for name in dataset.models} & set(owners)
    possible: list[dict[str, object]] = []
    refused: list[dict[str, object]] = []
    for owner in [model.name, *sorted(others - {model.name})]:
        ways = [
            (dataset, way)
            for dataset in datasets
            if (way := way_to(dataset, model.name, owner)) is not None
        ]
        if not any(way.only for _, way in ways):
            repeats = any(related(each, model.name, owner) for each in datasets)
            reason = (
                "unreachable_field"
                if ways
                else "rows_repeat"
                if repeats
                else "rows_unreachable"
            )
            refused.append({"model": owner, "reason": reason})
            continue
        columns = []
        for field in owners[owner].fields:
            if field.kind != "dimension":
                continue
            at = f"{owner}.{field.name}"
            refusing = [
                dataset.name
                for dataset, way in ways
                if way.only and reads_of(blocks, dataset, model.name, field).unsure
            ]
            if len(refusing) == sum(way.only for _, way in ways):
                refused.append(
                    {"model": owner, "column": at, "reason": "worked_out_unsure"}
                )
                continue
            tags = sorted(tags_of(at))
            hashed = all(masks[tag] in HASHES for tag in tags)
            columns.append(
                {
                    "column": at,
                    "label": field.label,
                    "type": field.type,
                    "chosen": chosen.index(at) + 1 if at in chosen else None,
                    "tags": [{"tag": tag, "mask": masks[tag]} for tag in tags],
                    "without_the_tag": (
                        "shown" if not tags else "hash" if hashed else "left_out"
                    ),
                    # The datasets where mb check refuses it, as what it is worked
                    # out from is reached over no one way.
                    "refused_in": refusing,
                    # The counted fields whose lists leave it out for that alone.
                    "left_out_of_counts": [
                        f"{join.source}.{join.source_field}"
                        for dataset, _ in ways
                        if dataset.name not in refusing
                        for join in counted_joins(blocks, dataset, model)
                        if way_from_counted(dataset, join, owner)
                        and reads_of(blocks, dataset, join.source, field).unsure
                    ],
                }
            )
        possible.append(
            {
                "model": owner,
                "datasets": [
                    {
                        "dataset": dataset.name,
                        "joins": [str(join) for join in way.joins],
                        "keeps_rows": way.keeps_rows,
                        # With a second way mb check refuses the column here.
                        "only_way": way.only,
                        # The counted fields whose lists of this model, as the
                        # things counted, cannot show the column.
                        "left_out_of_counts": [
                            f"{join.source}.{join.source_field}"
                            for join in counted_joins(blocks, dataset, model)
                            if way_from_counted(dataset, join, owner) is None
                        ],
                        # The metrics whose own joins may lead to another row of
                        # this model, so their lists leave the column out.
                        "left_out_of_metrics": left_out_of_metrics(
                            blocks, dataset, model, owner
                        ),
                        # A list under a row rule takes only a column whose model
                        # leads to the one the rule reads.
                        "row_rules_leave_it_out": owner != model.name
                        and not all(
                            way_to(dataset, owner, field.partition(".")[0])
                            for field, _ in dataset.row_rules
                        ),
                    }
                    for dataset, way in ways
                ],
                "columns": columns,
            }
        )
    return possible, refused
