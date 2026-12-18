"""The columns metric_values.yml names for a model's rows (`rows`), read over the
joins of each dataset: what `mb check` refuses and `mb metric columns` shows.

The api reads the same joins for each reader in metric-rows-joins.ts and
metric-rows-layout.ts, and the answer says what it left out."""

from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from metrics_book.semantic_rules.aml import AmlBlock, AmlField

# The screen shows eight columns, and the last is what each row adds.
MOST = 7
# The masks that keep equal values equal, so a list can show them (masking.ts).
HASHES = ("sha256", "sha256_number")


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

    def __str__(self) -> str:
        return (
            f"{self.source}.{self.source_field} > {self.target}.{self.target_field}"
            + ("" if self.keeps_rows else " (two-way)")
        )


@dataclass(frozen=True)
class Way:
    joins: tuple[Join, ...]
    only: bool  # whether no other way leads there

    @property
    def keeps_rows(self) -> bool:
        return all(join.keeps_rows for join in self.joins)


def joins_of(dataset: AmlBlock) -> list[Join]:
    """The dataset's active joins that find at most one row, from each side that
    does. One over several columns or a condition is none."""
    found: list[Join] = []
    for join in dataset.equality_joins():
        source, source_field, target, target_field, active, direction, relation = join
        if not active:
            continue
        keeps = direction == "one_way"
        found.append(Join(source, source_field, target, target_field, keeps))
        if relation == "-":
            found.append(Join(target, target_field, source, source_field, keeps))
    return found


def way_to(dataset: AmlBlock, source: str, target: str) -> Way | None:
    """Every join on a way from one model to another, or None without a way."""
    joins = joins_of(dataset)

    def walk(model: str, taken: tuple[Join, ...]) -> Iterator[tuple[Join, ...]]:
        if model == target:
            yield taken
            return
        seen = {source, *(join.target for join in taken)}
        for join in joins:
            if join.source == model and join.target not in seen:
                yield from walk(join.target, (*taken, join))

    ways = list(walk(source, ()))
    if not ways:
        return None
    return Way(tuple(dict.fromkeys(j for way in ways for j in way)), len(ways) == 1)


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
    its own first, with the way each dataset has there; and the models whose
    columns it cannot, each with the reason."""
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
        if not ways:
            repeats = any(related(each, model.name, owner) for each in datasets)
            reason = "rows_repeat" if repeats else "rows_unreachable"
            refused.append({"model": owner, "reason": reason})
            continue
        columns = []
        for field in owners[owner].fields:
            if field.kind != "dimension":
                continue
            at = f"{owner}.{field.name}"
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
