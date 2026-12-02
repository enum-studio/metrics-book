import json
from pathlib import Path

import pytest
import testkit
from typer.testing import CliRunner

from metrics_book.checks import registry
from metrics_book.checks.changes import changed_files
from metrics_book.cli import app
from metrics_book.init import managed_files
from metrics_book.perf.budgets import Budget, Budgets, load_budgets
from metrics_book.project import ProjectError, load_project


def test_present_invalid_budget_file_is_refused_by_load_project(
    tmp_path: Path,
) -> None:
    root = tmp_path / "acme"
    testkit.project(root, "acme")
    budget_file = root / "perf/budgets.yml"
    budget_file.parent.mkdir(parents=True, exist_ok=True)

    invalid_documents = [
        (
            "format: 1\nbudgets:\n  - name: transform_time\n"
            "    measure: transform_wall_ms\n    maximum: 9007199254740992\n",
            ("maximum", "set maximum to an integer such as 0"),
        ),
        (
            "format: 1\nbudgets:\n  - name: transform_time\n"
            "    measure: transform_wall_ms\n    maximum: 1e300\n",
            ("maximum", "set maximum to an integer such as 0"),
        ),
        (
            "format: 1\nbudgets:\n  - name: transform_time\n"
            "    measure: unknown_measure\n    maximum: 300000\n",
            (
                "perf/budgets.yml",
                "budgets[0].measure",
                "must be one of",
                "use a listed measure",
            ),
        ),
        (
            "format: 1\nbudgets:\n  - name: transform_time\n"
            "    measure: transform_wall_ms\n    maximum: -1\n",
            ("maximum", "0 or more", "set maximum to an integer such as 0"),
        ),
        (
            "format: 1\nbudgets:\n  - name: transform_time\n"
            "    measure: transform_wall_ms\n    maximum: 1.5\n",
            ("maximum", "whole number", "set maximum to an integer such as 0"),
        ),
        (
            "format: 1\nbudgets:\n  - name: transform_time\n"
            "    measure: transform_wall_ms\n    maximum: true\n",
            ("maximum", "whole number", "set maximum to an integer such as 0"),
        ),
        (
            "format: 1\nbudgets:\n"
            "  - {name: transform_time, measure: transform_wall_ms, maximum: 1}\n"
            "  - {name: transform_time, measure: query_p95_ms, maximum: 2, "
            "selector: sales}\n",
            (
                "budgets[1].name",
                "budgets[0] already declares",
                "give each budget a different snake_case name",
            ),
        ),
        (
            "format: 1\nbudgets:\n  - name: transform_time\n"
            "    name: second_name\n    measure: transform_wall_ms\n    maximum: 1\n",
            ("perf/budgets.yml", "written once", "written again"),
        ),
        (
            "format: 1\nbudgets:\n  - name: transform_time\n"
            "    measure: transform_wall_ms\n    maximum: 1\n"
            "    selector: unexpected\n",
            ("selector", "forbidden", "remove selector"),
        ),
        (
            "format: 1\nbudgets:\n  - name: sales_query\n"
            "    measure: query_p95_ms\n    maximum: 1\n"
            "    selector: 'not a selector'\n",
            ("selector", "snake_case dataset name"),
        ),
        (
            "format: 1\nbudgets:\n"
            + "".join(
                f"  - name: budget_{index}\n"
                "    measure: transform_wall_ms\n    maximum: 0\n"
                for index in range(101)
            ),
            ("budgets", "at most 100"),
        ),
        (
            "format: 1\nbudgets: nope\n",
            ("budgets", "must be a list"),
        ),
        (
            "format: 1\nbudgets: []\n" + "#" + "x" * (256 * 1024),
            ("perf/budgets.yml", "256 KiB"),
        ),
    ]

    for document, expected in invalid_documents:
        budget_file.write_text(document)
        with pytest.raises(ProjectError) as raised:
            load_project(root)
        message = str(raised.value)
        assert all(part in message for part in expected), message


def test_only_a_budget_change_runs_and_fails_project_validation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "acme"
    testkit.project(root, "acme")
    budget_file = root / "perf/budgets.yml"
    budget_file.write_text(budget_file.read_text().replace("300000", "-1"))
    assert changed_files(root) == [
        Path("perf/budgets.yml"),
        Path("transform/dbt_project.yml"),
    ]
    monkeypatch.chdir(root)
    # The budget file alone selects project_files; the dbt checks that
    # dbt_project.yml would select are not under test here.
    (check,) = (
        check
        for check in registry.checks_for([Path("perf/budgets.yml")], all=False)
        if check.name == "project_files"
    )
    monkeypatch.setattr(registry, "_checks", [check])

    result = CliRunner().invoke(app, ["check", "--json"])

    assert result.exit_code == 1, result.output
    checks = {entry["name"]: entry for entry in json.loads(result.stdout)["checks"]}
    assert "project_files" in checks, result.stdout
    assert not checks["project_files"]["passed"]
    assert (
        "perf/budgets.yml: budgets[0].maximum" in checks["project_files"]["output_tail"]
    )


@pytest.mark.parametrize(
    ("measure", "selector", "suggestion"),
    [
        ("query_p95_ms", "", "add selector with a dataset name"),
        ("step_peak_rss_bytes", "", "add selector with a step name or *"),
        ("query_p95_ms", "    selector: '*'\n", "replace selector with a dataset name"),
    ],
)
def test_selector_rules_refuse_with_a_passing_suggestion(
    tmp_path: Path, measure: str, selector: str, suggestion: str
) -> None:
    root = tmp_path / "acme"
    testkit.project(root, "acme")
    budget_file = root / "perf/budgets.yml"
    declaration = (
        "format: 1\nbudgets:\n  - name: test_budget\n"
        f"    measure: {measure}\n    maximum: 1\n"
    )
    budget_file.write_text(declaration + selector)

    with pytest.raises(ProjectError) as raised:
        load_project(root)

    assert "perf/budgets.yml: budgets[0]" in str(raised.value)
    assert suggestion in str(raised.value)
    replacement = "ecommerce_sales" if measure == "query_p95_ms" else "*"
    budget_file.write_text(declaration + f"    selector: '{replacement}'\n")
    assert load_project(root).root == root.resolve()


def test_invalid_name_refusal_describes_the_snake_case_rule(tmp_path: Path) -> None:
    root = tmp_path / "acme"
    testkit.project(root, "acme")
    budget_file = root / "perf/budgets.yml"
    budget_file.write_text(
        budget_file.read_text().replace("transform_wall_time", "Bad")
    )

    with pytest.raises(ProjectError) as raised:
        load_project(root)

    assert "budgets[0].name: must be a snake_case name" in str(raised.value)
    assert "unique" not in str(raised.value)


def test_missing_and_configured_budgets_load_to_typed_entries(tmp_path: Path) -> None:
    root = tmp_path / "acme"
    testkit.project(root, "acme")
    budget_file = root / "perf/budgets.yml"

    assert load_budgets(tmp_path) == Budgets(())
    assert load_budgets(root).entries == (
        Budget("transform_wall_time", "transform_wall_ms", 300000, None),
        Budget(
            "ecommerce_sales_query_p95",
            "query_p95_ms",
            800,
            "ecommerce_sales",
            template="ecommerce",
        ),
        Budget("step_peak_memory", "step_peak_rss_bytes", 2000000000, "*"),
        Budget("embedding_monthly_spend", "embedding_month_micro_usd", 5000000, None),
    )

    budget_file.unlink()
    assert load_budgets(root) == Budgets(())


def test_init_supplies_four_limits_without_overwriting_edited_budgets(
    tmp_path: Path,
) -> None:
    root = tmp_path / "acme"
    testkit.project(root, "acme")
    budget_file = root / "perf/budgets.yml"

    assert budget_file.read_text() == (
        "# maximum bytes are decimal bytes, not GiB.\n"
        "format: 1\n"
        "budgets:\n"
        "  - name: transform_wall_time\n"
        "    measure: transform_wall_ms\n"
        "    maximum: 300000\n"
        "  - name: ecommerce_sales_query_p95\n"
        # The copied template budget must retain its provenance.
        "    template: ecommerce\n"
        "    measure: query_p95_ms\n"
        "    maximum: 800\n"
        "    selector: ecommerce_sales\n"
        "  - name: step_peak_memory\n"
        "    measure: step_peak_rss_bytes\n"
        "    maximum: 2000000000\n"
        '    selector: "*"\n'
        "  - name: embedding_monthly_spend\n"
        "    measure: embedding_month_micro_usd\n"
        "    maximum: 5000000\n"
    )

    edited = budget_file.read_text().replace("maximum: 300000", "maximum: 123456")
    budget_file.write_text(edited)
    for relative, contents in managed_files("acme").items():
        target = root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(contents)

    assert budget_file.read_text() == edited
