"""The Python reader of a metric's format agrees with the web's on every shared
case, and mb check refuses a format no renderer reads."""

import json
from pathlib import Path
from typing import Any

import pytest

from metrics_book.output import codes
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.number_format import (
    PLAIN,
    FormatProblem,
    number_text,
    parse_format,
)
from metrics_book.semantic_rules.rules import check_aml

from .semantic_rules_support import CHECKOUT, write_files
from .test_rules import SHAPE, dataset, metric

CASES: list[dict[str, Any]] = json.loads(
    (CHECKOUT / "packages/charts/src/number-format-cases.json").read_text()
)
HEALTH = '[>=2][status:worse]"At risk";[>=1][status:warning]"Watch";"Healthy"'


@pytest.fixture(autouse=True)
def in_a_project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(tmp_path)
    (tmp_path / "stack.yml").write_text("")


@pytest.mark.parametrize("case", CASES, ids=[case["format"] for case in CASES])
def test_reads_the_shared_cases_as_the_web_does(case: dict[str, Any]) -> None:
    read = parse_format(case["format"])
    if "problem" in case:
        assert read == FormatProblem(case["problem"], case["section"])
    else:
        assert not isinstance(read, FormatProblem)
        assert len(read) == case["sections"]


def formatted(value: str) -> dict[str, str]:
    line = metric(text=SHAPE).replace(
        "type: 'number' ", f"type: 'number' format: {value!r} "
    )
    return dataset(line)


def test_refuses_a_format_no_renderer_reads() -> None:
    root = write_files(Path("semantic"), formatted('[>=1]"Watch";[>=2]"At risk";"OK"'))
    found = [
        p
        for p in check_aml(root, read_repo(root))
        if p.code == codes.SEMANTIC_FORMAT_INVALID
    ]
    assert len(found) == 1
    problem = found[0]
    assert (problem.field, problem.value) == (
        "format",
        '[>=1]"Watch";[>=2]"At risk";"OK"',
    )
    assert problem.rule == "Some value reaches every section"
    assert not isinstance(
        parse_format(problem.suggestion.split(" as in ")[-1]), FormatProblem
    )
    assert "section 2" in problem.what


def test_refuses_a_sign_with_parentheses_and_suggests_formats_that_pass() -> None:
    root = write_files(Path("semantic"), formatted("#,##0;-(#,##0)"))
    found = [
        p
        for p in check_aml(root, read_repo(root))
        if p.code == codes.SEMANTIC_FORMAT_INVALID
    ]
    assert len(found) == 1
    suggestion = found[0].suggestion
    for example in ("#,##0;(#,##0)", "#,##0;-#,##0"):
        assert example in suggestion
        assert not isinstance(parse_format(example), FormatProblem)


@pytest.mark.parametrize("value", [HEALTH, "[$€]#,##0.00", "0.0%", "#,##0"])
def test_passes_a_format_the_renderers_read(value: str) -> None:
    root = write_files(Path("semantic"), formatted(value))
    assert not [
        p
        for p in check_aml(root, read_repo(root))
        if p.code == codes.SEMANTIC_FORMAT_INVALID
    ]


def test_every_shipped_format_passes() -> None:
    shipped = [
        path
        for folder in ("templates", "examples")
        for path in (CHECKOUT / folder).rglob("*.aml")
    ]
    refused = [
        (path.name, line)
        for path in shipped
        for line in path.read_text().splitlines()
        if line.strip().startswith("format: '")
        and isinstance(parse_format(line.strip()[len("format: '") : -1]), FormatProblem)
    ]
    assert shipped and refused == []


def test_writes_the_plain_shared_cases_as_the_web_does() -> None:
    written = [
        (case["format"], value["value"], value["text"])
        for case in CASES
        if PLAIN.fullmatch(case["format"])
        for value in case.get("values", [])
        if isinstance(value["value"], int | float)
    ]
    assert len({text for text, _, _ in written}) >= 3
    for text, value, shown in written:
        assert number_text(str(value), text) == shown, (text, value)


@pytest.mark.parametrize(
    ("value", "text", "shown"),
    [
        ("40.0000", None, "40"),
        ("12.5000", None, "12.5"),
        ("2026", None, "2026"),
        ("100.00", None, "100"),
        ("0.0000", None, "0"),
        ("40.0000", "#,##0", "40"),
        ("12.5000", "[$DKK]#,##0.00", "DKK 12.50"),
        ("0.125", "0.0%", "12.5%"),
        ("1" * 38, "0.00", f"{int('1' * 38):,}.00"),
        # What only the web draws leaves the digits.
        ("3.0000", '[>=2]"At risk";"Healthy"', "3"),
        ("h_1f2e", "#,##0", "h_1f2e"),
    ],
)
def test_writes_a_stored_number_for_a_person(
    value: str, text: str | None, shown: str
) -> None:
    assert number_text(value, text) == shown
