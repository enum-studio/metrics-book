"""The Python reader of a metric's format agrees with the web's on every shared
case, and mb check refuses a format no renderer reads."""

import json
from pathlib import Path
from typing import Any

import pytest

from metrics_book.output import codes
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.number_format import FormatProblem, parse_format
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
