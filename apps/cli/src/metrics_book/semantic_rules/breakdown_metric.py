"""A warning for a metric that is another metric cut by a field.

`share_of_places_used_on_weekdays` is `share_of_places_used` where the day type
is weekday, and `number_of_visitors_by_gender` is `number_of_visitors` read by
gender. Both are queries of one metric, not metrics (docs/standards/naming.md,
Breakdowns are not metrics). The check reads two certain signs and no more:

- the definition is another metric of the dataset with one filter added, the
  same on every value it reads, that keeps single values of one field. A ratio
  that filters its numerator alone is another calculation and passes.
- the name ends in `_by_` and a dimension of the dataset's models.

A slice built on a measure of its own (`case when`) passes unseen.
"""

import re
from collections import Counter
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.output import codes
from metrics_book.semantic_rules.aml import TOKEN, AmlBlock, AmlField
from metrics_book.semantic_rules.rules import Problem

RULE = (
    "A metric is one calculation. A breakdown of it is the same metric queried by "
    "a field, never a metric of its own"
)
FIELD = re.compile(r"[A-Za-z_]\w*(?:\.\w+)+")
# `<model>.<field> == <literal>` or `<model>.<field> in [<literals>]`, the tokens
# joined by spaces.
ONE_FIELD = re.compile(
    r"(?P<field>[A-Za-z_]\w*(?:\.\w+)+) (?:= = (?:'[^']*'|\"[^\"]*\"|\w+)|in \[ .* \])"
)


@dataclass(frozen=True)
class Reading:
    """A metric's definition with its filters taken off."""

    rest: tuple[str, ...]
    filters: Counter[str]
    # Each where's receiver ends at this offset in rest, before the next operand.
    filter_ends: tuple[tuple[int, str], ...]
    # The filters piped onto the whole definition, so onto every value it reads.
    whole: frozenset[str]


def breakdown_metric_warnings(
    root: Path,
    blocks: Sequence[AmlBlock],
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> Iterator[Problem]:
    """A metric that another metric and a field already answer. A warning: `mb
    check` shows it and still passes."""
    dimensions: dict[str, list[str]] = {}
    for block in blocks:
        for field in block.fields:
            if field.kind == "dimension":
                model = field.model or block.name
                dimensions.setdefault(model, []).append(field.name)
    for dataset in blocks:
        if dataset.kind != "dataset":
            continue
        metrics = {
            field.name: field
            for field in dataset.fields
            if field.kind == "metric" and not field.hidden and field.definition
        }
        readings = {
            name: grouped_expression(metric.definition or "")
            for name, metric in metrics.items()
        }
        fields = [
            f"{model}.{name}"
            for model in dataset.models
            for name in dimensions.get(model, [])
        ]
        for name, metric in metrics.items():
            if found := _filtered(name, readings):
                yield _warning(dataset, metric, *found)
            elif named := _named(name, fields):
                base = name.rpartition("_by_")[0]
                yield _warning(
                    dataset, metric, base if base in metrics else None, named
                )


def _warning(
    dataset: AmlBlock, metric: AmlField, base: str | None, field: str
) -> Problem:
    one = base or "the metric it breaks down"
    return Problem(
        metric.path,
        metric.start_line,
        f"metric {metric.name}: it is {one} broken down by {field}",
        codes.SEMANTIC_BREAKDOWN_METRIC,
        "definition" if base else "name",
        {"dataset": dataset.name, "metric": base, "field": field},
        RULE,
        f"Remove it and query {one} by the field: explore {{ dimensions "
        f"{{ {field} }} measures {{ {base or '<metric>'} }} }}. A page's table, "
        "pivot or trend takes the same two, and a breakdown in "
        "semantic/metric_values.yml offers the field on the metric's own page. For "
        "one value, limit a tile, trend line or table column with "
        f"{{metric: {base or '<metric>'}, where: {{<breakdown>: <value>}}, "
        "label: <title>}",
        name=f"{metric.owner}.{metric.name}",
        severity="warning",
    )


def _named(name: str, fields: Sequence[str]) -> str | None:
    """The dimension a name's last `_by_` ends in: `by_age_band` reads
    `age_band`, or `visitor_age_band` when no dimension has the shorter name."""
    _, by, tail = name.rpartition("_by_")
    if not by:
        return None
    names = [(field, field.rpartition(".")[2]) for field in fields]
    exact = [field for field, dimension in names if dimension == tail]
    longer = [field for field, dimension in names if dimension.endswith(f"_{tail}")]
    return next(iter(exact + longer), None)


def _filtered(name: str, readings: dict[str, Reading]) -> tuple[str, str] | None:
    """The metric this one filters, and the field it filters it on."""
    reading = readings[name]
    for other, base in readings.items():
        if other == name:
            continue
        if reading.rest == (other,):
            added = reading.filters
        elif reading.rest == base.rest and base.filters <= reading.filters:
            added = reading.filters - base.filters
        else:
            continue
        if len(added) != 1:
            continue
        [(condition, times)] = added.items()
        match = ONE_FIELD.fullmatch(condition)
        read = sum(
            1 for word in reading.rest if FIELD.fullmatch(word) or word in readings
        )
        if match and (times == read or condition in reading.whole):
            return other, match["field"]
    return None


def grouped_expression(definition: str) -> Reading:
    """The expression and the filters it pipes onto its operands."""
    tokens = [
        match[0] for match in TOKEN.finditer(definition) if match.lastgroup != "skip"
    ]
    rest: list[str] = []
    filter_ends: list[tuple[int, str]] = []
    filters: Counter[str] = Counter()
    outside: set[str] = set()
    joined = False  # an operator outside every bracket: a filter binds to one side
    nesting = position = 0
    while position < len(tokens):
        if tokens[position : position + 3] != ["|", "where", "("]:
            token = tokens[position]
            nesting += {"(": 1, ")": -1}.get(token, 0)
            joined = joined or (not nesting and token in "+-*/")
            rest.append(token)
            position += 1
            continue
        start = position = position + 3
        depth = 1
        while position < len(tokens) and depth:
            depth += {"(": 1, ")": -1}.get(tokens[position], 0)
            position += 1
        condition = " ".join(tokens[start : position - 1])
        filters[condition] += 1
        filter_ends.append((len(rest), condition))
        if not nesting:
            outside.add(condition)
    return Reading(
        tuple(rest),
        filters,
        tuple(filter_ends),
        frozenset() if joined else frozenset(outside),
    )
