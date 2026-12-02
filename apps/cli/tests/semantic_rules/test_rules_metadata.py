"""The rules on a metric's tier, direction and roll-up tags and on the description
lines that come with them (docs/design/ecommerce_template.md, "Metric metadata").
A failing case holds exactly the one problem it names. Each metric is written on
one line, in a dataset that starts on line 1."""

import re
from pathlib import Path
from typing import Any

import pytest

from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import (
    DIRECTIONS,
    ROLLUPS,
    TIERS,
    check_aml,
)

from .semantic_rules_support import CHECKOUT, write_files

NAME = "number_of_orders"
TAGS = ("domain:sales", "unit:count", "tier:diagnostic", "direction:neutral")
TAGS += ("rollup:sum", "importance:high")
SHAPE = (
    "**Definition:** The orders customers placed.\n"
    "**When to use:** To see demand.\n**Formula:** Count orders. One order per row."
)


@pytest.fixture(autouse=True)
def in_a_project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(tmp_path)
    (tmp_path / "stack.yml").write_text("")


def without(prefix: str) -> tuple[str, ...]:
    return tuple(tag for tag in TAGS if not tag.startswith(prefix))


def tagged_with(key: str, value: str) -> tuple[str, ...]:
    return (*without(f"{key}:"), f"{key}:{value}")


def problems(name: str, tags: tuple[str, ...], text: str) -> list[str]:
    label = name.replace("_", " ").capitalize()
    tagged = "".join(f"@tag({tag!r}) " for tag in tags)
    metric = (
        f"  {tagged}metric {name} {{ label: {label!r} type: 'number' "
        f"description: {text!r} definition: @aql 1 ;; }}\n"
    )
    root = write_files(
        Path("semantic"),
        {"datasets/sales.dataset.aml": f"Dataset sales {{ label: 'X'\n{metric}}}\n"},
    )
    return [str(problem) for problem in check_aml(root, read_repo(root))]


Case = tuple[dict[str, Any], str | None]

# Exactly one tag of each kind, from its values: none, two and a stranger fail.
OPTIONS = {
    "tier": ("north_star, driver, guardrail or diagnostic", "guardrail", TIERS),
    "direction": (
        "higher_is_better, lower_is_better, in_band or neutral",
        "in_band",
        DIRECTIONS,
    ),
    "rollup": (
        "sum, last, first, average, median, ratio or distinct",
        "last",
        ROLLUPS,
    ),
}
TAG_CASES: list[Case] = []
for key, (options, other, values) in OPTIONS.items():
    exactly = f"needs exactly one {key}: tag ({options}); it has"
    TAG_CASES += [
        ({"tags": without(f"{key}:")}, f"{exactly} 0"),
        ({"tags": (*TAGS, f"{key}:{other}")}, f"{exactly} 2"),
        ({"tags": tagged_with(key, "x")}, f"has {key}:x, which is none of {options}"),
        # Every tier uses the same three description lines.
        *(({"tags": tagged_with(key, v), "text": SHAPE}, None) for v in values),
    ]

# A snapshot's name says its roll-up.
SNAPSHOT_CASES: list[Case] = []
for prefix, right, wrong in (("latest", "last", "sum"), ("opening", "first", "last")):
    name = f"{prefix}_number_of_units_on_hand"
    needs = f"a name starting {prefix}_ needs rollup:{right}"
    SNAPSHOT_CASES += [
        ({"name": name, "tags": tagged_with("rollup", right)}, None),
        ({"name": name, "tags": tagged_with("rollup", wrong)}, needs),
    ]


@pytest.mark.parametrize(
    ("kwargs", "problem"),
    [
        ({}, None),
        *TAG_CASES,
        *SNAPSHOT_CASES,
    ],
)
def test_each_metadata_rule_names_its_line_and_the_passing_case_names_none(
    kwargs: dict[str, Any], problem: str | None
) -> None:
    name = kwargs.get("name", NAME)
    found = problems(name, kwargs.get("tags", TAGS), kwargs.get("text", SHAPE))

    wanted = [f"semantic/datasets/sales.dataset.aml:2: metric {name}: {problem}"]
    assert found == (wanted if problem else [])


def test_every_problem_of_a_metric_with_no_metadata_is_named() -> None:
    found = problems(NAME, ("domain:sales", "unit:count"), SHAPE)

    assert [line.split(": ", 2)[2] for line in found] == [
        f"needs exactly one {key}: tag ({options}); it has 0"
        for key, (options, _, _) in OPTIONS.items()
    ] + ["A metric needs an importance: tag unless it is role:building_block"]


def test_the_naming_standard_names_every_value_a_tag_takes() -> None:
    standard = (CHECKOUT / "docs/standards/naming.md").read_text()
    documented = set(re.findall(r"`(\w+)`", standard))

    assert {*TIERS, *DIRECTIONS, *ROLLUPS} <= documented
    assert all(
        f"**{line}:**" in standard for line in ("Definition", "When to use", "Formula")
    )
