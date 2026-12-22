"""unique() broken down by a dimension several facts share lists another fact's rows.

anfra 0.28.0 lists the rows of `unique(<model>.<field>)` broken down by a second
one-side model through the model of the dataset that reaches both: the fewest
joins, then the first in the dataset's `models:`. A one_to_one join counts both
ways, whichever side it is written from, and the two models themselves compete.
A path through a many_to_many ranks below every other: with none
but such paths, anfra reads FROM the unique() model and walks the fewest joins,
the first many_to_many in the dataset's `relationships:` breaking a tie. The
fact the metric aggregates plays no part, so the metric can average over
another fact's days without a sign. anfra's maintainers call that ambiguous and
advise switching the other fact's join off (holistics/anfra#210). A model that
reaches the breakdown through a fact lists only the rows that join that fact,
so the check tells facts from dimensions by the project's fact-mart prefix
(docs/specs/2026-12-09-unique-over-shared-dimension.md). The prediction is
proved against the pinned image in test_unique_source_against_anfra.py.
"""

import re
from collections import deque
from collections.abc import Callable, Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import DEFAULTS, Conventions, fact_prefixes
from metrics_book.output import codes
from metrics_book.semantic_rules.aml import JOIN_OPERATORS, TOKEN, AmlBlock, AmlField
from metrics_book.semantic_rules.rules import Problem

# The short operators anfra accepts in a dataset's relationships. Its
# with_relationships reference documents only > (many_to_one) and - (one_to_one),
# but the pinned anfra also takes <, =, ==, >=, <= and !=, shows each as a
# one_to_one from the side written first and compiles it as an = join
# (test_unique_source_against_anfra.py). So every one but > is read as -.
ONE_TO_ONE = tuple(op for op in JOIN_OPERATORS if op != ">")
# A relationship's name as a text literal, the one form anfra takes for a
# Relationship block inside with_relationships: _source keeps it.
NAME = re.compile(r"'(\w+)'")
# a.x <operator> b.y as _source spaces it: each operator character a token.
JOIN = re.compile(r"(\w+)\.(\w+) [^\w ]+(?: [^\w ]+)? (\w+)\.(\w+)")
WORD = re.compile(r"[A-Za-z_][\w.]*")
# Wrappers whose fields neither supply the metric's rows nor regroup them, the
# way the API's metricSources reads a definition. A where() is one: the pinned
# anfra lists the same fact with or without a filter naming another one.
NOT_READ = ("with_relationships", "of_all", "of_all_except", "where")
RULE = (
    "Broken down by a dimension several facts share, unique() lists the rows of "
    "the model anfra reaches first: fewest joins, then first in the dataset's "
    "models, and only those that join each fact on its way to the breakdown. A "
    "metric must list the rows of a fact it reads, of the unique() model or of a "
    "dimension one to one with it, or switch the other models off"
)


@dataclass(frozen=True)
class UniqueReading:
    """Where unique() in one metric lists its rows in one dataset, broken down by
    one other one-side model."""

    field: AmlField
    dataset: AmlBlock
    breakdown: str
    unique: tuple[str, ...]  # the fields unique() lists, as written
    wanted: tuple[str, ...]  # their models and the breakdown, in models: order
    ranked: tuple[str, ...]  # the models that reach them all, anfra's pick first
    reads: tuple[str, ...]  # the ranked models the metric reads, in rank
    # order, then those that reach the wanted ones only through a many_to_many,
    # the wanted ones left out
    pin: tuple[str, ...]  # relationship(..., false) entries that make it read its own
    # relationship(..., true) entries that state a listed dimension as intended:
    # its joins to every wanted model. Empty unless a dimension is listed.
    state: tuple[str, ...]
    # The models anfra's first CTE joins: its pick, then those on the pick's
    # shortest paths to the wanted models, in models: order.
    joined: tuple[str, ...]
    # Whose rows unique() lists in place of the metric's own: the pick, or a fact
    # the metric does not read that the pick joins on its way. None when silent.
    lists: str | None
    # The wanted models the metric's own fact cannot reach once the listed fact
    # and every model a pin would have to take out after it are taken out, in
    # models: order. Empty when it reaches them all or lists nothing.
    unreached: tuple[str, ...] = ()
    # Those taken-out models on the metric's own fact's way to the unreached
    # ones, in models: order: each such way passes through one of them.
    through: tuple[str, ...] = ()
    # Every dataset model the metric reads, to recheck a pin with.
    read: frozenset[str] = frozenset()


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
    # One finding per metric or measure, dataset, unique() fields, listed model
    # and pick: it names every breakdown under which anfra lists that model,
    # unless only some of them have a pin or their pins do not clear them all
    # together: then one per breakdown. Its `own` and `candidates` are those of
    # the first breakdown it names.
    groups: dict[tuple[int, str, tuple[str, ...], str, str], list[UniqueReading]]
    groups = {}
    for reading in unique_readings(blocks, conventions=conventions):
        if not reading.reads or reading.lists is None:
            continue
        key = (
            id(reading.field),
            reading.dataset.name,
            reading.unique,
            reading.lists,
            reading.ranked[0],
        )
        groups.setdefault(key, []).append(reading)
    is_fact = fact_test(conventions)
    for readings in groups.values():
        # A pin is printed only where every breakdown has one and their union,
        # read back as the warning writes it, leaves none of them listing
        # another fact. Otherwise each breakdown gets a warning of its own.
        pin = list(dict.fromkeys(entry for r in readings for entry in r.pin))
        if all(r.pin for r in readings) and all(
            _clears(r, pin, is_fact) for r in readings
        ):
            yield _warning(readings, pin)
        elif not any(r.pin for r in readings):
            yield _warning(readings, [])
        else:
            for r in readings:
                cleared = bool(r.pin) and _clears(r, list(r.pin), is_fact)
                yield _warning([r], list(r.pin) if cleared else [])


def _warning(readings: list[UniqueReading], pin: list[str]) -> Problem:
    """One warning for readings that share a metric, dataset, listed model and
    pick, offering the pin given: one that clears every breakdown, or none."""
    first = readings[0]
    field, pick, own = first.field, first.ranked[0], first.reads[0]
    source = first.lists or pick
    rows = source if source == pick else f"{pick} joined to {source}"
    breakdowns = [reading.breakdown for reading in readings]
    listed = ", ".join(first.unique)
    pins = f"| with_relationships({', '.join(pin)})"
    if own in first.ranked:
        # The group form first: it is short and always lists the metric's
        # own rows.
        suggestion = f"Start it with {own} | group({listed}) to list its own rows"
        if pin:
            suggestion += f", or add {pins}"
    # A fact that reaches the unique() model only through a many_to_many
    # cannot start a group(): anfra refuses the fan-out. With the others
    # switched off, anfra lists the unique() model's rows through it.
    elif pin:
        suggestion = f"Add {pins} to list the rows {own} joins"
    else:
        suggestion = _no_pin(readings, own)
    state = list(dict.fromkeys(entry for r in readings for entry in r.state))
    if state:
        suggestion += (
            f". If listing from {source} is intended, state it with "
            f"| with_relationships({', '.join(state)})"
        )
    return Problem(
        field.path,
        field.start_line,
        f"{field.kind} {field.name}: by {', '.join(breakdowns)}, "
        f"unique({listed}) lists the rows of {rows}, not {own}",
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
        suggestion,
        name=f"{field.owner}.{field.name}",
        severity="warning",
    )


def _no_pin(readings: list[UniqueReading], own: str) -> str:
    """Why no pin the check can write frees the metric's own fact. Where every
    way it has to some wanted model passes through a model a pin would take out,
    it names those models; else it says only that no pin makes it the fact
    listed. It names no join to add: a join added to the fact may still leave
    anfra listing another model's rows."""
    cut = ", ".join(dict.fromkeys(m for r in readings for m in r.unreached))
    through = list(dict.fromkeys(m for r in readings for m in r.through))
    if not (cut and through):
        breakdowns = ", ".join(reading.breakdown for reading in readings)
        return (
            f"No single with_relationships pin fixes it: {own} is not the fact "
            f"anfra lists by {breakdowns}, and no with_relationships pin the "
            "check can write makes it so"
        )
    one = len(through) == 1
    return (
        f"No single with_relationships pin fixes it: {own} reaches {cut} only "
        f"through {' or '.join(through)}, so {'a join' if one else 'the joins'} "
        f"switched off to take {' and '.join(through)} out also "
        f"{'takes the only way' if one else 'take every way'} {own} has to "
        f"{cut}"
    )


def _clears(
    reading: UniqueReading, pin: list[str], is_fact: Callable[[str], bool]
) -> bool:
    """Whether the pin, added to the definition as the warning writes it and
    read back the way the check reads any definition, leaves the reading's
    breakdown listing no other fact, with the metric's own fact among the
    models anfra's first CTE joins. A pin that cuts that fact off, or leaves a
    pick whose way misses it, is refused though the check would be silent:
    anfra then lists rows the fact does not join, such as those of a dimension
    one to one with the unique() model that carries the breakdown itself. With
    no reading left, the pinned joins must still let the fact reach every
    wanted model: anfra then reads FROM it."""
    field, dataset, own = reading.field, reading.dataset, reading.reads[0]
    source = _source(f"{field.definition} | with_relationships({', '.join(pin)})")
    targets = {word.split(".")[0] for word in reading.unique} & set(dataset.models)
    again = [
        found
        for found in _by_breakdown(
            field, dataset, source, reading.unique, targets, set(reading.read), is_fact
        )
        if found.breakdown == reading.breakdown
    ]
    if not again:
        arrows = _arrows(dataset, _active(dataset, source), many_to_many=True)
        return _paths(arrows, own, {*targets, reading.breakdown}) is not None
    return all(
        own in found.reads and own in found.joined and found.lists is None
        for found in again
    )


def unique_readings(
    blocks: Sequence[AmlBlock], *, conventions: Conventions = DEFAULTS
) -> Iterator[UniqueReading]:
    """Each metric or measure calling unique(), in each dataset that serves it,
    by each one-side model it does not list."""
    is_fact = fact_test(conventions)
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
                yield from _by_breakdown(
                    field, dataset, source, unique, targets, reads, is_fact
                )


def fact_test(conventions: Conventions) -> Callable[[str], bool]:
    """Whether a model is a fact: its name starts with the project's fact-mart
    prefix, models.date_ordered_prefixes, or else the one told apart among the
    marts prefixes, which is also what counts while that rule is off. Where none
    can be told apart, every model counts as one."""
    prefixes = (
        ()
        if "models.date_ordered_prefixes" in conventions.off
        else conventions.date_ordered_prefixes
    ) or fact_prefixes(conventions.mart_prefixes)
    return lambda model: not prefixes or model.startswith(prefixes)


def _by_breakdown(
    field: AmlField,
    dataset: AmlBlock,
    source: str,
    unique: tuple[str, ...],
    targets: set[str],
    reads: set[str],
    is_fact: Callable[[str], bool],
) -> Iterator[UniqueReading]:
    active = _active(dataset, source)
    on = _pins(dataset, source)[1]
    for breakdown in _one_sides(dataset, _arrows(dataset, active)):
        if breakdown in targets:
            continue
        wanted = {*targets, breakdown}
        arrows, ranked = _ranking(dataset, active, targets, wanted)
        if not ranked:
            continue
        # The metric's own facts: unique() names its own dimensions too. One that
        # reaches them only through a many_to_many is not ranked, but anfra still
        # lists the pick's rows in place of its own: it comes last.
        facts = reads - wanted
        own = tuple(model for model in ranked if model in facts)
        own += tuple(
            model
            for model in dataset.models
            if model in facts
            and model not in own
            and _paths(_arrows(dataset, active, many_to_many=True), model, wanted)
            is not None
        )
        pick = ranked[0]
        joins = _paths(arrows, pick, wanted) or set()
        on_way = _models(dataset, joins) - {pick}
        lists = _lists(dataset, arrows, pick, targets, wanted, reads, own, is_fact, on)
        pin, taken = (
            _pin(dataset, active, targets, wanted, reads, own, is_fact)
            if own
            else ((), ())
        )
        unreached, through = (
            _unreached(dataset, active, own[0], (lists, *taken), wanted)
            if own and lists is not None
            else ((), ())
        )
        yield UniqueReading(
            field,
            dataset,
            breakdown,
            unique,
            tuple(model for model in dataset.models if model in wanted),
            ranked,
            own,
            pin,
            tuple(_entry(dataset, index, active=True) for index in sorted(joins))
            if lists == pick and not is_fact(pick)
            else (),
            (pick, *(model for model in dataset.models if model in on_way)),
            lists,
            unreached,
            through,
            frozenset(reads),
        )


def _active(dataset: AmlBlock, source: str) -> set[int]:
    """The dataset joins in force for a definition: those active, and those its
    with_relationships(...) switches on, less those it switches off."""
    off, on = _pins(dataset, source)
    return {
        index
        for index, join in enumerate(dataset.relationships)
        if (join[4] or index in on) and index not in off
    }


def _unreached(
    dataset: AmlBlock,
    active: set[int],
    own: str,
    taken: tuple[str, ...],
    wanted: set[str],
) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """The wanted models `own` cannot reach once the taken-out models and every
    join to them are gone, and the taken-out models own reaches that reach one
    of those. Every way own has to them passes through one of the latter: a
    taken-out model on such a way is reached from own and reaches them. Both in
    models: order."""
    arrows = _arrows(dataset, active, many_to_many=True)
    out = set(taken) - {own}
    unreached = wanted - _reach(arrows, own, out)
    through = {
        model
        for model in out & _reach(arrows, own, set())
        if _reach(arrows, model, set()) & unreached
    }
    return (
        tuple(model for model in dataset.models if model in unreached),
        tuple(model for model in dataset.models if model in through),
    )


def _reach(
    arrows: dict[str, list[tuple[str, int]]], start: str, out: set[str]
) -> set[str]:
    """The models start reaches without passing through those left out."""
    reached = {start}
    queue = deque([start])
    while queue:
        for onward, _ in arrows.get(queue.popleft(), []):
            if onward not in reached and onward not in out:
                reached.add(onward)
                queue.append(onward)
    return reached


def _ranking(
    dataset: AmlBlock, active: set[int], targets: set[str], wanted: set[str]
) -> tuple[dict[str, list[tuple[str, int]]], tuple[str, ...]]:
    """The steps anfra walks and the models it ranks, its pick first. A path
    through a many_to_many ranks below every path without one, whatever their
    length or the models: order. With none but such paths anfra reads FROM the
    unique() model and walks the fewest joins; between equally short ones the
    many_to_many first in the dataset's relationships: wins, whatever the
    models: order, the blocks' names or their files
    (test_unique_source_against_anfra.py). _steps walks the joins in that
    order, so it finds the same path."""
    arrows = _arrows(dataset, active)
    ranked = _ranked(dataset, arrows, wanted)
    if ranked:
        return arrows, ranked
    arrows = _arrows(dataset, active, many_to_many=True)
    return arrows, tuple(m for m in _ranked(dataset, arrows, wanted) if m in targets)


def unique_listing_paths(
    dataset: AmlBlock, key: str, breakdowns: set[str]
) -> tuple[str, dict[str, set[int]]] | None:
    """The first CTE's source and the joins on its path to each grouping model."""
    active = {i for i, join in enumerate(dataset.relationships) if join[4]}
    wanted = {key, *breakdowns}
    arrows, ranked = _ranking(dataset, active, {key}, wanted)
    if not ranked:
        return None
    pick = ranked[0]
    paths: dict[str, set[int]] = {}
    for model in wanted:
        joins = _paths(arrows, pick, {model})
        if joins is None:
            return None
        paths[model] = joins
    return pick, paths


def unique_listing_model(
    dataset: AmlBlock, key: str, breakdowns: set[str]
) -> str | None:
    """The source of a unique listing through supported single-column joins."""
    listing = unique_listing_paths(dataset, key, breakdowns)
    if listing is None:
        return None
    source, paths = listing
    supported = set(dataset.equality_joins())
    if any(
        dataset.relationships[i] not in supported
        for path in paths.values()
        for i in path
    ):
        return None
    return source


def _lists(
    dataset: AmlBlock,
    arrows: dict[str, list[tuple[str, int]]],
    pick: str,
    targets: set[str],
    wanted: set[str],
    reads: set[str],
    own: tuple[str, ...],
    is_fact: Callable[[str], bool],
    stated: set[int],
) -> str | None:
    """Whose rows unique() lists in place of the metric's own, or None. A fact
    the metric reads lists its own rows. Any other pick lists only the rows that
    join each model on its shortest paths to the wanted models, so the first
    fact on that way the metric does not read is named, unless the pick reaches
    it through a fact the metric reads: each row then joins the metric's fact
    first, so the rows are the metric's own. A fact that merely lies on the
    metric's fact's own walk is named when the pick reaches it another way.
    Without one, a wanted model lists its own rows, and so does a dimension
    joined to the unique() models by one_to_one joins: each of its rows is one
    of theirs. So does a dimension on the metric's own fact's way to the
    unique() models and to the breakdown, many to one onto the unique() models:
    the fact reaches both through it, so it lists the pairs the fact reaches
    and more, as the unique() model itself does. Another fact, or another
    dimension whose rows map many to one onto theirs, lists its own rows
    instead of the metric's, unless the metric states every join on that
    dimension's way as active in with_relationships: listing from it is then
    intended, as from one row per channel per day."""
    if pick in reads - wanted:
        return None
    steps = _steps(arrows, pick, wanted) or {}
    on_way = _models(dataset, set(steps.values()))
    other = [
        model
        for model in dataset.models
        if model in on_way - wanted - {pick}
        and model not in reads
        and not set(_before(dataset, steps, model)) & (reads - wanted)
        and is_fact(model)
    ]
    if other:
        return other[0]
    if pick in wanted:
        return None
    if is_fact(pick):
        return pick
    if (_paths(arrows, pick, wanted) or set()) <= stated:
        return None
    operators = {
        dataset.relationships[index][6] for index in _paths(arrows, pick, targets) or ()
    }
    if operators <= set(ONE_TO_ONE):
        return None
    # The pick must sit on the fact's way to every wanted model, the breakdown
    # too: a fact that reaches the breakdown another way meets pairs the pick
    # does not list.
    on_own_way = bool(own) and all(
        pick in _models(dataset, _paths(arrows, own[0], {model}) or set())
        for model in wanted
    )
    if on_own_way and operators == {">"}:
        return None
    return pick


def _before(dataset: AmlBlock, steps: dict[str, int], model: str) -> list[str]:
    """The models the walk passes before it reaches model, nearest first: each
    step's join leads back to the model it came from, up to the walk's start."""
    chain: list[str] = []
    while model in steps:
        source, _, target, *_ = dataset.relationships[steps[model]]
        model = source if target == model else target
        chain.append(model)
    return chain


def _models(dataset: AmlBlock, joins: set[int]) -> set[str]:
    """The models the joins connect."""
    return {
        model
        for index in joins
        for model in (dataset.relationships[index][0], dataset.relationships[index][2])
    }


def _ranked(
    dataset: AmlBlock, arrows: dict[str, list[tuple[str, int]]], wanted: set[str]
) -> tuple[str, ...]:
    """The models that reach every wanted model, the wanted ones included, fewest
    joins first, then in the order of `models:`."""
    joins = {
        model: len(edges)
        for model in dataset.models
        if (edges := _paths(arrows, model, wanted)) is not None
    }
    return tuple(sorted(joins, key=lambda m: (joins[m], dataset.models.index(m))))


def _pin(
    dataset: AmlBlock,
    active: set[int],
    targets: set[str],
    wanted: set[str],
    reads: set[str],
    facts: tuple[str, ...],
    is_fact: Callable[[str], bool],
) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """The relationship(..., false) entries that leave a pick the check accepts:
    a fact the metric reads, or one _lists finds silent. Each model listed in
    its place loses the joins the metric's own fact does not use on its way to
    the unique() models, which takes it out under every breakdown, else on its
    way to the breakdown, else the pick loses its own joins: a fact listed on
    the pick's way may reach no unique() model. Empty when they share every
    join with the metric's fact. A fact that reaches them only through a
    many_to_many is never ranked: every other model is switched off until anfra
    reads FROM the unique() model and walks through that fact. Also the models
    listed in its place on the way, each of which the pin takes out."""
    switched: list[int] = []
    taken: list[str] = []
    while True:
        remaining = active - set(switched)
        arrows, ranked = _ranking(dataset, remaining, targets, wanted)
        if not ranked:
            return tuple(_entry(dataset, i) for i in sorted(switched)), tuple(taken)
        own = next((model for model in ranked if model in reads - wanted), None)
        # The joins the metric's own fact walks, in force too when it is not
        # ranked.
        in_force = _arrows(dataset, remaining, many_to_many=True)
        kept = (
            _paths(arrows, own, wanted)
            if own is not None
            else _paths(in_force, facts[0], wanted)
        ) or set()
        listed = _lists(
            dataset,
            arrows,
            ranked[0],
            targets,
            wanted,
            reads,
            () if own is None else (own,),
            is_fact,
            set(),
        )
        if listed is None:
            return tuple(_entry(dataset, i) for i in sorted(switched)), tuple(taken)
        taken.append(listed)
        tries = ((listed, targets), (listed, wanted), (ranked[0], wanted))
        first = next(
            (
                found
                for start, ends in tries
                if (found := (_paths(arrows, start, ends) or set()) - kept)
            ),
            set(),
        )
        if not first:
            # Every join left leads the metric's own fact too: what is switched
            # so far does not free it, so no pin is printed.
            return (), tuple(taken)
        switched.extend(first)


def _entry(dataset: AmlBlock, index: int, *, active: bool = False) -> str:
    """A relationship(..., false) entry for one dataset join, or (..., true), in
    a form anfra parses: a.x > b.y, a.x - b.y or a Relationship block's name as a
    text literal; a bare name fails validation. Inside with_relationships anfra
    takes only > and -, so any other operator is written with -, the one_to_one
    anfra compiles it as (test_unique_source_against_anfra.py compiles every
    one)."""
    named = {detail.index: detail.name for detail in dataset.join_details}
    state = str(active).lower()
    if index in named:
        return f"relationship('{named[index]}', {state})"
    source, source_field, target, target_field, *_, operator = dataset.relationships[
        index
    ]
    written = ">" if operator == ">" else "-"
    return (
        f"relationship({source}.{source_field} {written} "
        f"{target}.{target_field}, {state})"
    )


def _arrows(
    dataset: AmlBlock, active: set[int], *, many_to_many: bool = False
) -> dict[str, list[tuple[str, int]]]:
    """Each model's steps to a one side, in the dataset's relationships: order:
    many_to_one forward, one_to_one both ways. A many_to_many is a step both
    ways only when asked for: _ranking walks one only where no other path
    reaches the wanted models."""
    arrows: dict[str, list[tuple[str, int]]] = {}
    for index in sorted(active):
        source, _, target, _, _, _, operator = dataset.relationships[index]
        if source not in dataset.models or target not in dataset.models:
            continue
        if operator != ">" and operator not in ONE_TO_ONE and not many_to_many:
            continue
        arrows.setdefault(source, []).append((target, index))
        if operator != ">":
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
    steps = _steps(arrows, start, wanted)
    return None if steps is None else set(steps.values())


def _steps(
    arrows: dict[str, list[tuple[str, int]]], start: str, wanted: set[str]
) -> dict[str, int] | None:
    """Each model on the shortest paths from start to every wanted model other
    than itself, with the join that reaches it, or None when one is out of
    reach."""
    step: dict[str, tuple[str, int] | None] = {start: None}
    queue = deque([start])
    while queue:
        model = queue.popleft()
        for onward, index in arrows.get(model, []):
            if onward not in step:
                step[onward] = (model, index)
                queue.append(onward)
    joins: dict[str, int] = {}
    for model in wanted - {start}:
        if model not in step:
            return None
        reached = model
        while (back := step[reached]) is not None:
            joins[reached] = back[1]
            reached = back[0]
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
            elif (name := NAME.fullmatch(entry)) is not None:
                index = named.get(name[1])
            else:
                index = None
            if index is not None:
                (on if active else off).add(index)
    return off, on


def switched_joins(definition: str) -> list[tuple[str, str, str, str]] | None:
    """The joins a definition's with_relationships(...) sets, on or off, or None
    where one is not written as a.x > b.y, such as a relationship's name."""
    found = []
    for inside in _calls(_source(definition), "with_relationships"):
        for argument in _split(inside):
            entry = argument
            if argument.startswith("relationship ("):
                entry = _split(argument[len("relationship (") : -1])[0]
            if (join := JOIN.fullmatch(entry)) is None:
                return None
            found.append((join[1], join[2], join[3], join[4]))
    return found


def rows_read(definition: str) -> str:
    """A definition without what only filters, regroups or joins its rows."""
    source = _source(definition)
    for wrapper in NOT_READ:
        # Cut each outermost call where it stands: its text may also be part of a
        # name elsewhere.
        spans = _spans(source, wrapper)
        for start, end in reversed(spans):
            if not any(s < start and end <= e for s, e in spans):
                source = source[:start] + source[end:]
    return source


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
        for word in _words(rows_read(current.definition or "")):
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
    emptied, so a scan never matches inside either. A single-quoted word is kept:
    it may name a Relationship block in with_relationships."""
    return " ".join(
        match[0]
        if match.lastgroup == "string" and NAME.fullmatch(match[0])
        else "''"
        if match.lastgroup in ("string", "triple")
        else match[0]
        for match in TOKEN.finditer(definition)
        if match.lastgroup != "skip"
    )


def _calls(source: str, name: str) -> list[str]:
    """What is between the brackets of each call of name in a _source text."""
    return [
        source[start:end].split(" (", 1)[1][:-1].strip()
        for start, end in _spans(source, name)
    ]


def _spans(source: str, name: str) -> list[tuple[int, int]]:
    """Where each call of name starts and ends in a _source text."""
    found: list[tuple[int, int]] = []
    for match in re.finditer(rf"(?<![\w.]){name} \(", source):
        depth = 1
        for position in range(match.end(), len(source)):
            if source[position] == "(":
                depth += 1
            elif source[position] == ")":
                depth -= 1
                if not depth:
                    found.append((match.start(), position + 1))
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
