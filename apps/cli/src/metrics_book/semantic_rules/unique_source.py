"""unique() broken down by a dimension several facts share lists another fact's rows.

anfra 0.25.0 lists the rows of `unique(<model>.<field>)` broken down by a second
one-side model through a fact that reaches both: the fewest joins, then the
first in the dataset's `models:`. The fact the metric aggregates plays no part,
so the metric can average over another fact's days without a sign
(docs/specs/2026-12-09-unique-over-shared-dimension.md). The prediction is
proved against the pinned image in test_unique_source_against_anfra.py.
"""

import re
from collections import deque
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.output import codes
from metrics_book.semantic_rules.aml import TOKEN, AmlBlock, AmlField
from metrics_book.semantic_rules.rules import Problem

# The operators anfra shows as many_to_one (>) and as one_to_one, the comparisons
# >=, <= and != among them. Proved in test_unique_source_against_anfra.py: a fact
# joined to a dimension by any of them is listed like one joined by >.
ONE_TO_ONE = ("-", "<", "=", "==", ">=", "<=", "!=")
# a.x <operator> b.y as _source spaces it: each operator character a token.
JOIN = re.compile(r"(\w+)\.(\w+) [^\w ]+(?: [^\w ]+)? (\w+)\.(\w+)")
WORD = re.compile(r"[A-Za-z_][\w.]*")
# Wrappers whose fields neither supply the metric's rows nor regroup them, the
# way the API's metricSources reads a definition. A where() is one: the pinned
# anfra lists the same fact with or without a filter naming another one.
NOT_READ = ("with_relationships", "of_all", "of_all_except", "where")
RULE = (
    "Broken down by a dimension several facts share, unique() lists the rows of "
    "the fact anfra reaches first: fewest joins, then first in the dataset's "
    "models. A metric must read that fact or switch the others off"
)


@dataclass(frozen=True)
class UniqueReading:
    """Where unique() in one metric lists its rows in one dataset, broken down by
    one other one-side model."""

    field: AmlField
    dataset: AmlBlock
    breakdown: str
    unique: tuple[str, ...]  # the fields unique() lists, as written
    ranked: tuple[str, ...]  # the facts that reach them all, anfra's pick first
    reads: tuple[str, ...]  # the ranked facts the metric reads, in rank order
    pin: tuple[str, ...]  # relationship(..., false) entries that make it read its own


def unique_source_warnings(
    root: Path,
    blocks: Sequence[AmlBlock],
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> Iterator[Problem]:
    """A metric or measure whose unique() lists another fact's rows under some
    breakdown. A warning: `mb check` shows it and still passes."""
    # One finding per metric and dataset: every breakdown that lists the same fact.
    groups: dict[tuple[int, str, tuple[str, ...], str], list[UniqueReading]] = {}
    for reading in unique_readings(blocks):
        if not reading.reads or reading.ranked[0] in reading.reads:
            continue
        key = (
            id(reading.field),
            reading.dataset.name,
            reading.unique,
            reading.ranked[0],
        )
        groups.setdefault(key, []).append(reading)
    for readings in groups.values():
        first = readings[0]
        field, source, own = first.field, first.ranked[0], first.reads[0]
        breakdowns = [reading.breakdown for reading in readings]
        listed = ", ".join(first.unique)
        fixes = [f"start it with {own} | group({listed}) to list the fact's own rows"]
        pin = list(dict.fromkeys(entry for r in readings for entry in r.pin))
        if pin:
            fixes.insert(
                0, f"Add | with_relationships({', '.join(pin)}) to the definition"
            )
        suggestion = ", or ".join(fixes)
        yield Problem(
            field.path,
            field.start_line,
            f"{field.kind} {field.name}: by {', '.join(breakdowns)}, "
            f"unique({listed}) lists the rows of {source}, not {own}",
            codes.SEMANTIC_UNIQUE_SOURCE_OTHER_FACT,
            "definition",
            {
                "dataset": first.dataset.name,
                "breakdowns": breakdowns,
                "unique": list(first.unique),
                "lists": source,
                "own": list(first.reads),
                "candidates": list(first.ranked),
            },
            RULE,
            suggestion[0].upper() + suggestion[1:],
            name=f"{field.owner}.{field.name}",
            severity="warning",
        )


def unique_readings(blocks: Sequence[AmlBlock]) -> Iterator[UniqueReading]:
    """Each metric or measure calling unique(), in each dataset that serves it,
    by each one-side model it does not list."""
    model_fields = {
        f"{block.name}.{field.name}": field
        for block in blocks
        if block.kind == "model"
        for field in block.fields
    }
    for dataset in (block for block in blocks if block.kind == "dataset"):
        fields = [
            field
            for block in blocks
            if block.name == dataset.name
            or (block.kind == "model" and block.name in dataset.models)
            for field in block.fields
            if field.kind in ("metric", "measure") and field.definition
        ]
        metrics = {f.name: f for f in dataset.fields if f.kind == "metric"}
        seen: set[tuple[int, tuple[str, ...]]] = set()
        for field in fields:
            source = _source(field.definition or "")
            for listed in _calls(source, "unique"):
                unique = tuple(_words(listed))
                if (id(field), unique) in seen:
                    continue
                seen.add((id(field), unique))
                targets = {w.split(".")[0] for w in unique} & set(dataset.models)
                if not targets:
                    continue
                reads = _reads(field, dataset, metrics, model_fields)
                yield from _by_breakdown(field, dataset, source, unique, targets, reads)


def _by_breakdown(
    field: AmlField,
    dataset: AmlBlock,
    source: str,
    unique: tuple[str, ...],
    targets: set[str],
    reads: set[str],
) -> Iterator[UniqueReading]:
    off, on = _pins(dataset, source)
    active = {
        index
        for index, join in enumerate(dataset.relationships)
        if (join[4] or index in on) and index not in off
    }
    arrows = _arrows(dataset, active)
    forward = {
        model: [
            (onward, i) for onward, i in steps if dataset.relationships[i][0] == model
        ]
        for model, steps in arrows.items()
    }
    for breakdown in _one_sides(dataset, arrows):
        if breakdown in targets:
            continue
        wanted = {*targets, breakdown}
        # A dimension that reaches the others by joins written from it lists the
        # rows itself; the way back of a one_to_one through a fact does not count.
        if any(_paths(forward, model, wanted) is not None for model in wanted):
            continue
        ranked = _ranked(dataset, arrows, wanted)
        if not ranked:
            continue
        own = tuple(model for model in ranked if model in reads)
        yield UniqueReading(
            field,
            dataset,
            breakdown,
            unique,
            ranked,
            own,
            _pin(dataset, active, wanted, reads) if own else (),
        )


def _ranked(
    dataset: AmlBlock, arrows: dict[str, list[tuple[str, int]]], wanted: set[str]
) -> tuple[str, ...]:
    """The models that reach every wanted model, fewest joins first, then in the
    order of `models:`."""
    joins = {
        model: len(edges)
        for model in dataset.models
        if model not in wanted and (edges := _paths(arrows, model, wanted)) is not None
    }
    return tuple(sorted(joins, key=lambda m: (joins[m], dataset.models.index(m))))


def _pin(
    dataset: AmlBlock, active: set[int], wanted: set[str], reads: set[str]
) -> tuple[str, ...]:
    """The relationship(..., false) entries that leave a fact the metric reads
    first: each fact ranked before it loses the joins its own fact does not use.
    Empty when a fact ranked first shares every join with it."""
    switched: list[int] = []
    while True:
        arrows = _arrows(dataset, active - set(switched))
        ranked = _ranked(dataset, arrows, wanted)
        own = next((model for model in ranked if model in reads), None)
        if own is None:
            return ()
        if ranked[0] == own:
            return tuple(_entry(dataset, index) for index in sorted(switched))
        kept = _paths(arrows, own, wanted) or set()
        first = (_paths(arrows, ranked[0], wanted) or set()) - kept
        if not first:
            return ()
        switched.extend(first)


def _entry(dataset: AmlBlock, index: int) -> str:
    named = {detail.index: detail.name for detail in dataset.join_details}
    if index in named:
        return f"relationship({named[index]}, false)"
    source, source_field, target, target_field, *_, operator = dataset.relationships[
        index
    ]
    return (
        f"relationship({source}.{source_field} {operator} "
        f"{target}.{target_field}, false)"
    )


def _arrows(dataset: AmlBlock, active: set[int]) -> dict[str, list[tuple[str, int]]]:
    """Each model's steps to a one side: many_to_one forward, one_to_one both ways."""
    arrows: dict[str, list[tuple[str, int]]] = {}
    for index in sorted(active):
        source, _, target, _, _, _, operator = dataset.relationships[index]
        if source not in dataset.models or target not in dataset.models:
            continue
        if operator == ">" or operator in ONE_TO_ONE:
            arrows.setdefault(source, []).append((target, index))
        if operator in ONE_TO_ONE:
            arrows.setdefault(target, []).append((source, index))
    return arrows


def _one_sides(
    dataset: AmlBlock, arrows: dict[str, list[tuple[str, int]]]
) -> list[str]:
    ends = {target for steps in arrows.values() for target, _ in steps}
    return [model for model in dataset.models if model in ends]


def _paths(
    arrows: dict[str, list[tuple[str, int]]], start: str, wanted: set[str]
) -> set[int] | None:
    """The joins of the shortest paths from start to every wanted model other than
    itself, or None when one is out of reach."""
    step: dict[str, tuple[str, int] | None] = {start: None}
    queue = deque([start])
    while queue:
        model = queue.popleft()
        for onward, index in arrows.get(model, []):
            if onward not in step:
                step[onward] = (model, index)
                queue.append(onward)
    joins: set[int] = set()
    for model in wanted - {start}:
        if model not in step:
            return None
        back = step[model]
        while back is not None:
            joins.add(back[1])
            back = step[back[0]]
    return joins


def _pins(dataset: AmlBlock, source: str) -> tuple[set[int], set[int]]:
    """The dataset joins the metric's with_relationships(...) switches off and on."""
    named = {detail.name: detail.index for detail in dataset.join_details}
    ends = {
        frozenset({(j[0], j[1]), (j[2], j[3])}): index
        for index, j in enumerate(dataset.relationships)
    }
    off: set[int] = set()
    on: set[int] = set()
    for inside in _calls(source, "with_relationships"):
        for argument in _split(inside):
            entry, active = argument, True
            if argument.startswith("relationship ("):
                entry, *options = _split(argument[len("relationship (") : -1])
                active = not any(
                    option.replace(" ", "") in ("false", "active:false")
                    for option in options
                )
            if (join := JOIN.fullmatch(entry)) is not None:
                index = ends.get(frozenset({(join[1], join[2]), (join[3], join[4])}))
            else:
                index = named.get(entry)
            if index is not None:
                (on if active else off).add(index)
    return off, on


def _reads(
    field: AmlField,
    dataset: AmlBlock,
    metrics: dict[str, AmlField],
    model_fields: dict[str, AmlField],
) -> set[str]:
    """The dataset's models a definition reads, following the metrics and model
    measures it names."""
    reads = {field.owner} & set(dataset.models)
    seen = {id(field)}
    pending = [field]
    while pending:
        current = pending.pop()
        source = _source(current.definition or "")
        for wrapper in NOT_READ:
            for inside in _calls(source, wrapper):
                source = source.replace(inside, "")
        for word in _words(source):
            model = word.split(".")[0]
            if "." in word and model in dataset.models:
                reads.add(model)
            named = model_fields.get(word) or metrics.get(word)
            if named is not None and id(named) not in seen:
                seen.add(id(named))
                pending.append(named)
    return reads


def _source(definition: str) -> str:
    """The definition's tokens joined by spaces, comments dropped and strings
    emptied, so a scan never matches inside either."""
    return " ".join(
        "''" if match.lastgroup in ("string", "triple") else match[0]
        for match in TOKEN.finditer(definition)
        if match.lastgroup != "skip"
    )


def _calls(source: str, name: str) -> list[str]:
    """What is between the brackets of each call of name in a _source text."""
    found = []
    for match in re.finditer(rf"(?<![\w.]){name} \(", source):
        depth, start = 1, match.end()
        for position in range(start, len(source)):
            if source[position] == "(":
                depth += 1
            elif source[position] == ")":
                depth -= 1
                if not depth:
                    found.append(source[start:position].strip())
                    break
    return found


def _split(inside: str) -> list[str]:
    """The comma-separated arguments of a _source text, at its own depth."""
    parts, depth, start = [], 0, 0
    for position, character in enumerate(inside):
        depth += {"(": 1, ")": -1}.get(character, 0)
        if character == "," and not depth:
            parts.append(inside[start:position].strip())
            start = position + 1
    parts.append(inside[start:].strip())
    return [part for part in parts if part]


def _words(source: str) -> list[str]:
    return [word for word in source.split(" ") if WORD.fullmatch(word)]
