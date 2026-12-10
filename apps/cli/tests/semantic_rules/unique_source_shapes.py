"""Join shapes for the unique() check, a recording of anfra's reading of them, and
the static rules a warning's text must obey.

`exhaustive_shapes` is every combination of the flights' and orders' joins to the
channels and the dates (none, many_to_one or many_to_many), the flights-orders
link, the order of the joins and of `models:`. `recorded_cases` adds the
channel-broken-down rows of CASES. `shapes_recording.json` holds, once per
compiled shape, which models anfra's first CTE reads (its FROM first) with and
without the check's pin, or "refused". `fuzz_cases` draws random datasets from
the CASES' joins.
"""

import itertools
import json
import random
import re
from collections import deque
from collections.abc import Iterable, Iterator
from pathlib import Path
from typing import Any

from metrics_book.semantic_rules.aml import AmlBlock
from metrics_book.semantic_rules.rules import Problem

from . import unique_source_support as s
from .unique_source_support import Case

RECORDING = Path(__file__).with_name("shapes_recording.json")
REFUSED = "refused"
FLIGHTS, ORDERS, CHANNELS, DATES = s.FLIGHTS, s.ORDERS, s.CHANNELS, s.DATES

FLIGHT_DATE_M2O = f"{FLIGHTS}.valid_from_date > {DATES}.calendar_date"
DATE_JOINS = {
    FLIGHTS: {
        "none": None,
        "m2o": s.join(FLIGHT_DATE_M2O),
        "m2m": s.join(s.IN_FORCE, one_way=False),
    },
    ORDERS: {
        "none": None,
        "m2o": s.join(s.ORDERS_DATE),
        "m2m": s.join(s.ORDERS_IN_WINDOW, one_way=False),
    },
}
CHANNEL_JOINS = {FLIGHTS: s.join(s.FLIGHTS_CHANNEL), ORDERS: s.join(s.ORDERS_CHANNEL)}


def exhaustive_shapes() -> dict[str, Case]:
    """Every shape, named for its choices, in a fixed order."""
    found: dict[str, Case] = {}
    for fc, oc, fd, od, link, rev, forder in itertools.product(
        (0, 1), (0, 1), DATE_JOINS[FLIGHTS], DATE_JOINS[ORDERS], (0, 1), (0, 1), (0, 1)
    ):
        joins = [
            j
            for j in (
                DATE_JOINS[FLIGHTS][fd],
                DATE_JOINS[ORDERS][od],
                CHANNEL_JOINS[FLIGHTS] if fc else None,
                CHANNEL_JOINS[ORDERS] if oc else None,
                s.join(s.FLIGHTS_ORDER) if link else None,
            )
            if j
        ]
        if not joins:
            continue
        if rev:
            joins.reverse()
        models = (
            [CHANNELS, DATES, FLIGHTS, ORDERS]
            if forder
            else [CHANNELS, DATES, ORDERS, FLIGHTS]
        )
        name = f"x_fc{fc}_oc{oc}_fd{fd}_od{od}_l{link}_r{rev}_f{forder}"
        found[name] = Case(models, joins, "", {"m": s.FLIGHT_AVERAGE})
    return found


def recorded_cases() -> dict[str, Case]:
    """The cases the recording holds: the CASES broken down by the channels, and
    the exhaustive shapes."""
    cases = {k: v for k, v in s.CASES.items() if v.breakdown == CHANNELS}
    return {**cases, **exhaustive_shapes()}


def short(model: str) -> str:
    """A model's name without its folder prefix, as the recording writes it. The
    fct_x and dim_x models keep theirs: fct_x__orders is not the orders."""
    return re.sub(r"^(?:fct|dim)_(?:ecommerce_high_level|\w+_base)__", "", model)


def load_recording() -> dict[str, dict[str, Any]]:
    """Each entry's models as a list, or REFUSED."""
    return {
        section: {
            key: value if value == REFUSED else value.split()
            for key, value in entries.items()
        }
        for section, entries in json.loads(RECORDING.read_text()).items()
    }


def dump_recording(recording: dict[str, dict[str, Any]]) -> str:
    """One entry a line, its models in one string, in the layout Prettier keeps:
    a changed pick shows as one changed line."""
    return (
        json.dumps(
            {
                section: {
                    key: value if value == REFUSED else " ".join(value)
                    for key, value in sorted(entries.items())
                }
                for section, entries in recording.items()
            },
            indent=2,
        )
        + "\n"
    )


def pinned_cases(
    cases: dict[str, Case], warnings: Iterable[Problem]
) -> tuple[dict[str, Case], dict[str, tuple[str, str]]]:
    """The cases with every warning's suggestion applied, and which of their
    metrics are a pin printed for the channels: {"dataset|metric": (dataset,
    pinned metric)}."""
    found = list(warnings)
    forms = s.offered(found)
    fixed = s.applied(cases, found)
    pins = {
        f"{dataset}|{name.removeprefix('pinned_')}": (dataset, name)
        for dataset, case in fixed.items()
        for name in case.metrics
        if name.startswith("pinned_") and CHANNELS in forms.get((dataset, name), ())
    }
    return fixed, pins


# The static rule of the no-pin text, as nopin_check.py applied it.


def reach(dataset: AmlBlock, start: str, skip: Iterable[str]) -> set[str]:
    """The models `start` reaches along the dataset's active joins without
    passing through a model of `skip`."""
    skip = set(skip)
    arrows: dict[str, list[str]] = {}
    for src, _, dst, _, active, _, op in dataset.relationships:
        if not active or src in skip or dst in skip:
            continue
        arrows.setdefault(src, []).append(dst)
        if op != ">":
            arrows.setdefault(dst, []).append(src)
    seen, queue = {start}, deque([start])
    while queue:
        for node in arrows.get(queue.popleft(), []):
            if node not in seen:
                seen.add(node)
                queue.append(node)
    return seen


def no_pin_errors(blocks: Iterable[AmlBlock], problem: Problem) -> list[str]:
    """Why a "No single with_relationships pin" text is false, empty when true.

    "OWN reaches A, B only through X or Y ... Join OWN to A, B directly" is true
    when no active join links OWN with A or B, OWN reaches none of them once X and
    Y are taken out, and does reach each of them with X and Y kept, through each
    of X and Y. The other form, "OWN is not the fact anfra lists", states no
    join and is left to the anfra recording."""
    assert isinstance(problem.value, dict)
    dataset = next(b for b in blocks if b.name == problem.value["dataset"])
    text = problem.suggestion.split(s.NO_PIN_FORM, 1)[1]
    if " is not the fact anfra lists by " in text:
        return []
    named_text = re.match(r"(\w+) reaches ([\w, ]+?) only through ([\w ]+?), so ", text)
    direct_text = re.search(r"Join (\w+) to ([\w, ]+?) directly", text)
    if not (named_text and direct_text):
        return [f"unreadable: {text}"]
    own, named = named_text.group(1), named_text.group(2).split(", ")
    through = named_text.group(3).split(" or ")
    errors = []
    if direct_text.group(1) != own or direct_text.group(2).split(", ") != named:
        errors.append("the join advice names other models than the reach")
    linked = [
        n
        for n in named
        for (a, _, b, _, active, _, _) in dataset.relationships
        if active and {a, b} == {own, n}
    ]
    if linked:
        errors.append(f"{own} is already joined to {linked}")
    if left := reach(dataset, own, through) & set(named):
        errors.append(f"{own} reaches {sorted(left)} without {through}")
    if missing := set(named) - reach(dataset, own, ()):
        errors.append(f"{own} never reaches {sorted(missing)}")
    cut = [
        t
        for t in through
        if t not in reach(dataset, own, ()) or not (reach(dataset, t, ()) & set(named))
    ]
    if cut:
        errors.append(f"{cut} is not on {own}'s way to {named}")
    return errors


# The wide fuzz.

FUZZ_SEEDS = (1, 2, 3)
FUZZ_SIZE = 2000


def _pool() -> list[str]:
    return sorted({j for c in s.CASES.values() for j in c.joins if ", true" in j})


def _models_of(join: str) -> set[str]:
    found = set(re.findall(r"\b((?:fct|dim)_\w+?)\.", join))
    for name, src, dst in re.findall(
        r"Relationship (\w+) \{.*?from: r\((\w+)\..*?to: r\((\w+)\.",
        s.RELATIONSHIPS,
        re.S,
    ):
        if f"({name}," in join:
            found |= {src, dst}
    return found


def fuzz_cases(seed: int, size: int = FUZZ_SIZE) -> Iterator[tuple[str, Case]]:
    """`size` draws of 2 to 7 of the CASES' joins, each as dataset z<draw>.

    The draws are those of the probe that found the shapes z1889, z259 and z1628,
    so a name keeps its dataset. A draw with two joins between the same pair of
    models (the many_to_many Relationship block and a short join over the same
    two models) is not generated: anfra reads the pair's joins as one, and the
    check reads each, a known difference no suggestion can fix."""
    pool = _pool()
    rng = random.Random(seed)
    for i in range(size):
        joins = rng.sample(pool, rng.randint(2, 7))
        models = sorted(
            set().union(*(_models_of(j) for j in joins)) | {CHANNELS, DATES}
        )
        rng.shuffle(models)
        if FLIGHTS not in models and s.SPEND not in models:
            continue
        pairs = [frozenset(_models_of(j)) for j in joins]
        if len(set(pairs)) < len(pairs):
            continue
        metric = s.FLIGHT_AVERAGE if FLIGHTS in models else s.AVERAGE
        yield f"z{i}", Case(models, joins, "", {"m": metric})
