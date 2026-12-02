"""The rule that every north star and driver metric has a golden query
(docs/decisions/semantic.md, "The checks"). No anfra: it reads files only."""

import json
from pathlib import Path

import pytest

from metrics_book.semantic_rules.__main__ import main, run_rules
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.golden import check_golden

from .semantic_rules_support import CHECKOUT, write_files

RULE = "every north star and driver metric has a golden query"
TEMPLATE = CHECKOUT / "templates/ecommerce/semantic"
METRIC = "total_net_sales_excl_vat"


def dataset(tier: str | None) -> dict[str, str]:
    tag = f"@tag('tier:{tier}') " if tier else ""
    return {
        "datasets/sales.dataset.aml": "Dataset sales { label: 'X'\n"
        f"  {tag}metric {METRIC} {{ label: 'X' type: 'number' "
        "definition: @aql 1 ;; }\n}\n"
    }


def golden(*measures: str, file: str = "sales.yml") -> dict[str, str]:
    asked = ", ".join(measures)
    return {
        f"golden_queries/{file}": "- question: Q\n  dataset: sales\n"
        f'  aql: "explore {{ measures {{ {asked} }} }}"\n'
        '  expected: [["1"]]\n'
    }


def suggestions(files: dict[str, str]) -> list[str]:
    root = write_files(Path("semantic"), files)
    return [problem.suggestion for problem in check_golden(root, read_repo(root))]


@pytest.fixture(autouse=True)
def in_a_project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(tmp_path)
    (tmp_path / "stack.yml").write_text("")


@pytest.mark.parametrize(
    ("tier", "word"), [("north_star", "north star"), ("driver", "driver")]
)
def test_a_role_metric_without_a_golden_query_is_refused(tier: str, word: str) -> None:
    root = write_files(Path("semantic"), dataset(tier))
    (problem,) = check_golden(root, read_repo(root))
    suggestion = (
        f"Add a golden query that asks for {METRIC} to "
        "semantic/golden_queries/sales.yml"
    )
    assert problem.code == "golden_query_missing"
    assert problem.rule == RULE
    assert problem.suggestion == suggestion
    assert str(problem).endswith(
        f"metric {METRIC}: the {word} metric has no golden query; {RULE}; {suggestion}"
    )


def test_a_covered_metric_passes() -> None:
    assert suggestions({**dataset("driver"), **golden(METRIC)}) == []


def test_the_suggestion_names_the_file_that_holds_the_datasets_queries() -> None:
    files = {**dataset("driver"), **golden("number_of_orders", file="own.yml")}
    (suggestion,) = suggestions(files)
    assert suggestion.endswith("semantic/golden_queries/own.yml")


@pytest.mark.parametrize("tier", ["guardrail", "diagnostic", None])
def test_a_metric_with_neither_role_is_not_asked_for_a_query(tier: str | None) -> None:
    assert suggestions(dataset(tier)) == []


def test_the_template_as_shipped_covers_every_role_metric() -> None:
    assert check_golden(TEMPLATE, read_repo(TEMPLATE)) == []


def test_the_rule_runs_with_the_other_semantic_rules() -> None:
    root = write_files(Path("semantic"), dataset("driver"))
    assert [p.code for p in run_rules(root) if p.code == "golden_query_missing"] == [
        "golden_query_missing"
    ]


@pytest.mark.parametrize(
    ("names", "wanted"),
    [
        (["own", "sales", "zeta"], "sales"),
        (["zeta", "beta"], "beta"),
    ],
)
def test_the_suggestion_prefers_the_file_named_for_the_dataset_else_the_first(
    names: list[str], wanted: str
) -> None:
    files = dataset("driver")
    for name in names:
        files |= golden("number_of_orders", file=f"{name}.yml")
    (suggestion,) = suggestions(files)
    assert suggestion.endswith(f"semantic/golden_queries/{wanted}.yml")


@pytest.mark.parametrize(
    ("text", "field", "quoted"),
    [
        ("- question: [\n", "yaml", "golden_queries/sales.yml"),
        ("- question: Q\n", "$[0]", "'aql' is a required property"),
    ],
)
def test_a_golden_file_that_does_not_read_is_refused_not_blamed_on_the_metrics(
    text: str, field: str, quoted: str
) -> None:
    files = {**dataset("driver"), "golden_queries/sales.yml": text}
    root = write_files(Path("semantic"), files)
    problems = check_golden(root, read_repo(root))
    assert {p.code for p in problems} == {"golden_file_unreadable"}
    problem = problems[0]
    assert problem.path == root / "golden_queries/sales.yml"
    assert problem.field == field
    assert problem.rule == RULE
    assert quoted in problem.suggestion
    assert problem.suggestion.count("golden_queries/sales.yml") == 1
    assert problem.suggestion.endswith(str(problem.value).split(": ", 1)[1])


LOCK = "templates:\n  ecommerce:\n    version: 1\n    files: {}\n"


@pytest.mark.parametrize(
    ("path", "text", "lock"),
    [
        ("datasets/templates/ecommerce/sales.dataset.aml", None, LOCK),
        ("datasets/sales.dataset.aml", "hidden", ""),
    ],
)
def test_an_installed_templates_metric_and_a_hidden_metric_are_not_asked_for_a_query(
    path: str, text: str | None, lock: str
) -> None:
    (aml,) = dataset("driver").values()
    aml = (
        aml.replace("label: 'X' type", "label: 'X' hidden: true type") if text else aml
    )
    write_files(Path("."), {"templates.lock.yml": lock} if lock else {})
    root = write_files(Path("semantic"), {path: aml})
    assert check_golden(root, read_repo(root)) == []


@pytest.mark.parametrize("house_style", [False, True])
def test_entry_checks_golden_queries_in_both_output_modes(
    house_style: bool, capsys: pytest.CaptureFixture[str]
) -> None:
    root = write_files(Path("semantic"), dataset("driver"))
    if house_style:
        Path("conventions.yml").write_text("format: 1\n")
    assert main([str(root)]) == 1
    output = capsys.readouterr()
    assert output.err == ""
    findings = [json.loads(line) for line in output.out.splitlines()]
    (finding,) = [f for f in findings if f["code"] == "golden_query_missing"]
    assert finding["rule"] == RULE
    assert ("rule_id" in finding) == house_style
