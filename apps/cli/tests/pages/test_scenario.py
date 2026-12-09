import copy
import importlib.resources as resources
import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project.pages import block_catalog
from metrics_book.scenario_formula import (
    SCENARIO_PAGE_STEPS_DEFAULT,
    SCENARIO_PAGE_STEPS_MAX,
    SCENARIO_STEPS_DEFAULT,
    SCENARIO_STEPS_MAX,
    FormulaError,
    Scope,
    formula_problem,
    page_steps_problem,
    parse,
    steps_per_row,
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


@pytest.mark.parametrize(
    "entry", CASES["steps"], ids=[str(entry["per_row"]) for entry in CASES["steps"]]
)
def test_the_python_step_count_agrees_with_the_typescript_one(
    entry: dict[str, Any],
) -> None:
    rows = [parse(formula) for formula in entry["rows"].values()]
    outputs = [parse(formula) for formula in entry["outputs"]]
    assert steps_per_row(rows, outputs) == entry["per_row"]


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
            "number_of_partners",
        ),
        (
            {"rows": {"kept": "number_of_partners * $ churn", **REVENUE}},
            "rows.kept",
            "number_of_partners * $ churn",
            "number_of_partners * churn",
        ),
        (
            {"rows": {"kept": "sqrt(number_of_partners)", **REVENUE}},
            "rows.kept",
            "sqrt(number_of_partners)",
            "(number_of_partners)",
        ),
        (
            {"rows": {"kept": "((", **REVENUE}},
            "rows.kept",
            "((",
            "number_of_partners * churn",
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


@pytest.mark.parametrize(
    "formula",
    ["number_of_partners *", "number_of_partners * $ churn", "round(churn)", "(("],
)
def test_a_syntax_error_suggests_a_formula_that_passes(
    page_project: Path, formula: str
) -> None:
    write_scenario(page_project, changed(rows={"kept": formula, **REVENUE}))
    [problem] = scenario_findings(page_project)
    write_scenario(page_project, changed(rows={"kept": problem.suggestion, **REVENUE}))
    assert scenario_findings(page_project) == []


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
    assert CASES["limits"]["max_rows"] == {"default": 5000, "min": 1, "max": 20000}


def test_the_step_cap_is_a_bounded_setting() -> None:
    schema = block_catalog()["scenario"]["properties"]["max_steps"]
    assert schema | {"description": ""} == {
        "type": "integer",
        "minimum": 1,
        "maximum": SCENARIO_STEPS_MAX,
        "default": SCENARIO_STEPS_DEFAULT,
        "description": "",
    }
    # The TypeScript model clamps to the same bounds (scenario.ts SCENARIO_STEPS).
    assert CASES["limits"]["max_steps"] == {
        "default": SCENARIO_STEPS_DEFAULT,
        "min": 1,
        "max": SCENARIO_STEPS_MAX,
    }


def test_a_block_over_its_steps_is_refused_with_rows_that_fit(
    page_project: Path,
) -> None:
    # kept: 5 nodes, revenue: 3, and two outputs that sum over the rows: 10.
    heavy = changed(series={**EXAMPLE["series"], "max_rows": 20000}, max_steps=100000)
    write_scenario(page_project, heavy)
    [problem] = scenario_findings(page_project)
    assert problem.code == codes.PAGES_SCENARIO_STEPS
    assert problem.field.endswith("scenario.max_steps")
    scenarios = len(EXAMPLE["scenarios"])
    assert problem.value == 20000 * scenarios * 10
    assert "max_steps" in problem.rule
    fits = 100000 // (scenarios * 10)
    assert problem.suggestion == f"Set series.max_rows to {fits}"
    write_scenario(
        page_project,
        changed(series={**EXAMPLE["series"], "max_rows": fits}, max_steps=100000),
    )
    assert scenario_findings(page_project) == []
    with pytest.raises(RefusalError) as refused:
        write_scenario(page_project, heavy)
        page_catalog_json(page_project)
    assert refused.value.refusals[0].code == codes.PAGES_SCENARIO_STEPS


def test_the_page_ceiling_is_a_bounded_setting() -> None:
    schema = json.loads(
        (resources.files("metrics_book") / "schemas/page.schema.json").read_text()
    )["properties"]["max_scenario_steps"]
    assert schema | {"description": ""} == {
        "type": "integer",
        "minimum": 1,
        "maximum": SCENARIO_PAGE_STEPS_MAX,
        "default": SCENARIO_PAGE_STEPS_DEFAULT,
        "description": "",
    }
    # The TypeScript model clamps to the same bounds (scenario.ts SCENARIO_PAGE_STEPS).
    assert CASES["limits"]["max_scenario_steps"] == {
        "default": SCENARIO_PAGE_STEPS_DEFAULT,
        "min": 1,
        "max": SCENARIO_PAGE_STEPS_MAX,
    }


@pytest.mark.parametrize(
    "entry",
    CASES["page_steps"],
    ids=[str(len(entry["blocks"])) for entry in CASES["page_steps"]],
)
def test_the_python_page_ceiling_agrees_with_the_typescript_one(
    entry: dict[str, Any],
) -> None:
    found = page_steps_problem(sum(entry["blocks"]), entry["ceiling"])
    assert (None if found is None else found[1]) == entry.get("suggestion")


def write_page(root: Path, blocks: int, **page: Any) -> None:
    document = {
        "page": "Partners overview",
        "filters": ["period"],
        **page,
        "sections": [{"blocks": [{"scenario": changed()} for _ in range(blocks)]}],
    }
    path = root / "pages/partners/overview.yml"
    path.write_text(yaml.safe_dump(document, sort_keys=False))


def test_a_page_over_its_scenario_steps_is_refused_with_a_setting_that_fits(
    page_project: Path,
) -> None:
    one = 5000 * len(EXAMPLE["scenarios"]) * 10
    write_page(page_project, 3, max_scenario_steps=2 * one)
    [problem] = scenario_findings(page_project)
    assert problem.code == codes.PAGES_SCENARIO_PAGE_STEPS
    # The block that first passes the ceiling carries it, with the page's total.
    assert problem.field.endswith("sections.0.blocks.2.scenario")
    assert problem.value == 3 * one
    assert "max_scenario_steps" in problem.rule
    assert problem.suggestion == f"Set max_scenario_steps to {3 * one:,} on the page."
    write_page(page_project, 3, max_scenario_steps=3 * one)
    assert scenario_findings(page_project) == []
    write_page(page_project, 3, max_scenario_steps=2 * one)
    with pytest.raises(RefusalError) as refused:
        page_catalog_json(page_project)
    assert refused.value.refusals[0].code == codes.PAGES_SCENARIO_PAGE_STEPS


def test_a_page_past_the_most_it_may_set_is_told_to_lower_its_blocks(
    page_project: Path,
) -> None:
    heavy = 5000 * len(EXAMPLE["scenarios"]) * 10
    write_page(
        page_project,
        SCENARIO_PAGE_STEPS_MAX // heavy + 1,
        max_scenario_steps=SCENARIO_PAGE_STEPS_MAX,
    )
    [problem] = scenario_findings(page_project)
    assert problem.code == codes.PAGES_SCENARIO_PAGE_STEPS
    assert problem.suggestion.startswith("Lower series.max_rows or max_steps")


def test_the_page_catalog_carries_the_ceiling(page_project: Path) -> None:
    write_page(page_project, 1)
    catalog = json.loads(page_catalog_json(page_project))
    page = next(p for p in catalog["pages"] if p["path"] == "partners/overview")
    assert page["max_scenario_steps"] == SCENARIO_PAGE_STEPS_DEFAULT
