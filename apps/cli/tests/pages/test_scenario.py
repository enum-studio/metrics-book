import copy
import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.output import codes
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project.pages import block_catalog
from metrics_book.scenario_formula import (
    FormulaError,
    Scope,
    formula_problem,
    parse,
)
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

CASES = json.loads(
    (Path(__file__).parents[4] / "packages/charts/src/scenario-cases.json").read_text()
)


def formula_of(entry: dict[str, Any]) -> str:
    """A case's formula: its own text, or a part repeated to reach a limit."""
    if "repeat" not in entry:
        return str(entry["formula"])
    times = int(entry["times"])
    return (
        str(entry["repeat"]) * times
        + str(entry["suffix"])
        + str(entry["close"]) * times
    )


@pytest.mark.parametrize(
    "entry", CASES["parse"], ids=[entry["formula"] for entry in CASES["parse"]]
)
def test_the_python_parser_agrees_with_the_typescript_one(
    entry: dict[str, Any],
) -> None:
    formula = formula_of(entry)
    if "tree" in entry:
        assert parse(formula) == entry["tree"]
    elif entry["error"] is None:
        parse(formula)
    else:
        with pytest.raises(FormulaError) as raised:
            parse(formula)
        assert raised.value.kind == entry["error"]


@pytest.mark.parametrize(
    "entry", CASES["check"], ids=[entry["formula"] for entry in CASES["check"]]
)
def test_the_python_name_check_agrees_with_the_typescript_one(
    entry: dict[str, Any],
) -> None:
    scope = Scope(**{key: frozenset(names) for key, names in entry["scope"].items()})
    problem = formula_problem(parse(entry["formula"]), entry["place"], scope)
    found = None if problem is None else {"kind": problem.kind, "name": problem.subject}
    assert found == entry["problem"]


EXAMPLE = block_catalog()["scenario"]["examples"][0]
REVENUE = {"revenue": "kept * fee"}


def write_scenario(root: Path, scenario: dict[str, Any]) -> None:
    path = root / "pages/partners/overview.yml"
    document = {
        "page": "Partners overview",
        "filters": ["period"],
        "sections": [{"blocks": [{"scenario": scenario}]}],
    }
    path.write_text(yaml.safe_dump(document, sort_keys=False))


def scenario_findings(root: Path) -> list[Problem]:
    return [
        problem
        for problem in check_pages(root / "semantic", read_repo(root / "semantic"))
        if problem.code.startswith("pages.")
    ]


def changed(**changes: Any) -> dict[str, Any]:
    scenario: dict[str, Any] = copy.deepcopy(EXAMPLE)
    scenario.update(changes)
    return scenario


def test_the_example_passes_and_builds_with_its_dataset(page_project: Path) -> None:
    write_scenario(page_project, changed())
    assert scenario_findings(page_project) == []
    catalog = json.loads(page_catalog_json(page_project))
    page = next(p for p in catalog["pages"] if p["path"] == "partners/overview")
    built = page["sections"][0]["blocks"][0]["scenario"]
    ref = {"metric": "number_of_partners", "dataset": "sales"}
    assert built["series"] == {
        "by": "partners.country",
        "metrics": [ref],
        "dataset": "sales",
    }
    assert built["dataset"] == "sales"
    assert built["metrics"] == [ref]
    assert built["rows"] == EXAMPLE["rows"]
    assert built["outputs"] == EXAMPLE["outputs"]


def test_a_metric_default_resolves_on_the_series_dataset(page_project: Path) -> None:
    inputs = copy.deepcopy(EXAMPLE["inputs"])
    inputs[1]["default"] = {"metric": "number_of_partners"}
    write_scenario(page_project, changed(inputs=inputs))
    assert scenario_findings(page_project) == []
    catalog = json.loads(page_catalog_json(page_project))
    page = next(p for p in catalog["pages"] if p["path"] == "partners/overview")
    built = page["sections"][0]["blocks"][0]["scenario"]
    ref = {"metric": "number_of_partners", "dataset": "sales"}
    assert built["inputs"][1]["default"] == {"metric": ref}
    assert built["metrics"] == [ref]


@pytest.mark.parametrize(
    ("changes", "field", "value", "suggestion"),
    [
        (
            {"rows": {"kept": "number_of_partners * (1 - churm)", **REVENUE}},
            "rows.kept",
            "number_of_partners * (1 - churm)",
            "churn",
        ),
        (
            {"rows": {"kept": "number_of_partners *", **REVENUE}},
            "rows.kept",
            "number_of_partners *",
            "Write numbers, declared names",
        ),
        (
            {"rows": {"kept": "sum(number_of_partners)", **REVENUE}},
            "rows.kept",
            "sum(number_of_partners)",
            "Move the aggregate to an output",
        ),
        (
            {
                "outputs": [
                    {"name": "kept_partners", "label": "Kept", "formula": "kept * 2"}
                ]
            },
            "outputs.0.formula",
            "kept * 2",
            "sum(kept)",
        ),
        (
            {
                "outputs": [
                    {"name": "a", "label": "A", "formula": "b + 1"},
                    {"name": "b", "label": "B", "formula": "sum(kept)"},
                ]
            },
            "outputs.0.formula",
            "b + 1",
            "fee",
        ),
        (
            {
                "rows": {
                    "number_of_partners": "1",
                    "kept": "number_of_partners * (1 - churn)",
                    **REVENUE,
                }
            },
            "rows.number_of_partners",
            "number_of_partners",
            "Rename it, such as number_of_partners_modelled",
        ),
        (
            {"chart": {"lines": ["number_of_partners"], "scenario_line": "kpt"}},
            "chart.scenario_line",
            "kpt",
            "kept",
        ),
        (
            {"scenarios": [{"name": "base", "label": "Base", "inputs": {"chrn": 1}}]},
            "scenarios.0.inputs.chrn",
            "chrn",
            "churn",
        ),
    ],
)
def test_a_formula_or_name_that_cannot_work_is_refused(
    page_project: Path,
    changes: dict[str, Any],
    field: str,
    value: str,
    suggestion: str,
) -> None:
    write_scenario(page_project, changed(**changes))
    found = scenario_findings(page_project)
    assert [problem.code for problem in found] == [codes.PAGES_SCENARIO_FORMULA]
    [problem] = found
    assert problem.field.endswith(f"scenario.{field}")
    assert problem.value == value
    assert problem.rule
    assert problem.suggestion.startswith(suggestion)


def test_a_suggested_fix_passes(page_project: Path) -> None:
    write_scenario(
        page_project,
        changed(rows={"kept": "number_of_partners * (1 - churn)", "revenue": "fee"}),
    )
    assert scenario_findings(page_project) == []


def test_a_series_needs_one_dataset_that_answers_it(page_project: Path) -> None:
    models = page_project / "semantic/models/partners.aml"
    models.write_text(
        models.read_text() + "\nDataset partner_copy { models: [partners] "
        "metric number_of_partners { type: 'number' } }"
    )
    write_scenario(page_project, changed())
    [problem] = scenario_findings(page_project)
    assert problem.code == codes.PAGES_SCENARIO_DATASET
    assert problem.suggestion == "Set series.dataset to one of partner_copy, sales"
    series = {**EXAMPLE["series"], "dataset": "sales"}
    write_scenario(page_project, changed(series=series))
    assert scenario_findings(page_project) == []
    write_scenario(page_project, changed(series={**series, "dataset": "missing"}))
    [problem] = scenario_findings(page_project)
    assert problem.code == codes.PAGES_SCENARIO_DATASET
    assert problem.field.endswith("scenario.series.dataset")
    assert problem.suggestion == "Set series.dataset to partner_copy"


def test_the_row_cap_is_a_bounded_setting() -> None:
    schema = block_catalog()["scenario"]["properties"]["series"]["properties"]
    assert schema["max_rows"] | {"description": ""} == {
        "type": "integer",
        "minimum": 1,
        "maximum": 20000,
        "default": 5000,
        "description": "",
    }
