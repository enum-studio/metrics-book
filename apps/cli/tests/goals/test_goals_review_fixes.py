import json
from pathlib import Path

import pytest
import yaml
from typer.testing import CliRunner

from metrics_book.checks.project_files import main as project_files_main
from metrics_book.checks.semantic import is_semantic_input
from metrics_book.cli import app
from metrics_book.output.refusal import RefusalError
from metrics_book.project import load_project
from metrics_book.project.goals import load_goal_plan
from metrics_book.semantic_roots import semantic_root_of
from metrics_book.semantic_rules.__main__ import main as semantic_main
from metrics_book.semantic_rules.aml import AmlBlock, read_repo
from metrics_book.semantic_rules.goals import check_goals
from metrics_book.templates.lock import file_digest, read_lock


def test_example_carries_both_goal_files_and_their_lock_hashes(repo_root: Path) -> None:
    root = repo_root / "examples/ecommerce"
    locked = read_lock(root)["ecommerce"].files
    for name in ("goals/2026.yml", "goals/2026/marketing.yml"):
        assert locked[name] == file_digest(name, (root / name).read_bytes())
    assert load_goal_plan(root, 2026, "marketing").team == "marketing"


@pytest.mark.parametrize("replacement", ["invalid AML {", "total_renamed_sales"])
def test_project_and_secret_names_load_without_valid_semantics(
    goal_project: Path, monkeypatch: pytest.MonkeyPatch, replacement: str
) -> None:
    path = goal_project / "semantic/goals.dataset.aml"
    path.write_text(
        replacement
        if replacement == "invalid AML {"
        else path.read_text().replace("total_sales", replacement)
    )
    assert load_project(goal_project).root == goal_project
    monkeypatch.chdir(goal_project)
    result = CliRunner().invoke(app, ["secrets", "list", "--json"])
    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["ok"]


def test_project_check_does_not_duplicate_semantic_refusals(
    goal_project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = goal_project / "goals/2026.yml"
    path.write_text(
        path.read_text().replace("levels: {return_rate: 0.2}", "levels: {}")
    )
    assert project_files_main([str(path)]) == 0, capsys.readouterr().out
    [finding] = check_goals(
        goal_project / "semantic", read_repo(goal_project / "semantic")
    )
    assert finding.code == "goals.no_target"


@pytest.mark.parametrize("tree", ["edges: []\n", "roots: [broken\n"])
def test_unreadable_trees_are_located_goal_findings(
    goal_project: Path, tree: str
) -> None:
    path = goal_project / "semantic/metric_tree.yml"
    path.write_text(tree)
    [finding] = check_goals(
        goal_project / "semantic", read_repo(goal_project / "semantic")
    )
    assert (finding.path, finding.line, finding.code, finding.field) == (
        path,
        1,
        "goals.invalid",
        "document",
    )


def test_the_semantic_command_reports_an_unreadable_tree_as_a_finding(
    goal_project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (goal_project / "semantic/metric_tree.yml").write_text("roots: [broken\n")
    assert semantic_main([str(goal_project / "goals/2026.yml")], house_style=True) == 1
    output = capsys.readouterr().out
    assert '"code": "goals.invalid"' in output
    assert '"could_not_run"' not in output


def test_tree_parsing_does_not_apply_a_second_schema(goal_project: Path) -> None:
    path = goal_project / "semantic/metric_tree.yml"
    path.write_text(path.read_text() + "caption: This is the metric tree\n")
    assert load_goal_plan(goal_project, 2026).root == "total_sales"


def test_two_edges_under_one_parent_are_both_read(goal_project: Path) -> None:
    (goal_project / "semantic/metric_tree.yml").write_text(
        "roots: [total_sales]\nedges:\n"
        "- parent: total_sales\n  operator: sum\n"
        "  children: [{metric: number_of_orders}]\n"
        "- parent: total_sales\n  operator: influences\n"
        "  children: [{metric: return_rate}]\n"
    )
    assert (
        load_goal_plan(goal_project, 2026).tree.children[0].metric == "number_of_orders"
    )


def test_a_metric_cannot_be_shown_and_a_guardrail(goal_project: Path) -> None:
    path = goal_project / "goals/2026.yml"
    document = yaml.safe_load(path.read_text())
    document.update(guardrails=["number_of_orders"], levels={})
    path.write_text(yaml.safe_dump(document))
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(goal_project, 2026)
    [refusal] = caught.value.refusals
    assert (refusal.code, refusal.field) == ("goals.shown_twice", "guardrails[0]")
    document["guardrails"] = []
    path.write_text(yaml.safe_dump(document))
    load_goal_plan(goal_project, 2026)


def test_a_level_on_a_budget_has_one_refusal_and_a_complete_fix(
    goal_project: Path,
) -> None:
    (goal_project / "records").mkdir(exist_ok=True)
    (goal_project / "records/budget.yml").write_text(
        "attach: {metrics: [total_sales], date: period}\n"
        "fields: [{name: value, type: number, required: true, scale: 2}]\n"
        "edit: owner\nowners_from: [budget]\npublish: true\n"
    )
    path = goal_project / "goals/2026.yml"
    document = yaml.safe_load(path.read_text())
    document["levels"]["total_sales"] = 99
    path.write_text(yaml.safe_dump(document))
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(goal_project, 2026)
    [refusal] = caught.value.refusals
    assert (refusal.code, refusal.field) == (
        "goals.level_on_budget",
        "levels.total_sales",
    )
    assert refusal.suggestion == (
        "Remove levels.total_sales and vs_last_year.total_sales and use its budget."
    )
    del document["levels"]["total_sales"]
    del document["vs_last_year"]["total_sales"]
    path.write_text(yaml.safe_dump(document))
    load_goal_plan(goal_project, 2026)


def test_a_wrong_parent_suggests_a_shown_ancestor(goal_project: Path) -> None:
    (goal_project / "semantic/metric_tree.yml").write_text(
        "roots: [total_sales]\nedges:\n"
        "- parent: total_sales\n  operator: sum\n"
        "  children: [{metric: intermediate_sales}, {metric: return_rate}]\n"
        "- parent: intermediate_sales\n  operator: influences\n"
        "  children: [{metric: number_of_orders}]\n"
    )
    path = goal_project / "goals/2026.yml"
    document = yaml.safe_load(path.read_text())
    document.update(
        show={"total_sales": ["return_rate"], "return_rate": ["number_of_orders"]},
        guardrails=[],
    )
    path.write_text(yaml.safe_dump(document))
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(goal_project, 2026)
    [refusal] = caught.value.refusals
    assert refusal.field == "show.return_rate[0]"
    assert refusal.suggestion == "Show it under a shown ancestor: total_sales"
    document["show"] = {"total_sales": ["return_rate", "number_of_orders"]}
    path.write_text(yaml.safe_dump(document))
    load_goal_plan(goal_project, 2026)


def test_semantic_check_reports_every_bad_file_and_reuses_aml(
    goal_project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = goal_project / "goals/2026.yml"
    path.write_text(
        path.read_text().replace("levels: {return_rate: 0.2}", "levels: {}")
    )
    (goal_project / "goals/2027.yml").write_text(path.read_text())
    (goal_project / "goals/bad_year.yml").write_text(path.read_text())
    blocks = read_repo(goal_project / "semantic")

    def unexpected_read(root: Path) -> tuple[AmlBlock, ...]:
        raise AssertionError(f"AML was read again: {root}")

    monkeypatch.setattr("metrics_book.project.goals.read_repo", unexpected_read)
    findings = check_goals(goal_project / "semantic", blocks)
    assert {(finding.path.name, finding.code) for finding in findings} == {
        ("2026.yml", "goals.no_target"),
        ("2027.yml", "goals.no_target"),
        ("bad_year.yml", "goals.year_invalid"),
    }


@pytest.mark.parametrize(
    ("status", "field"),
    [
        ("{at_risk: 1}", "status.at_risk"),
        ("{off_track: 0}", "status.off_track"),
        ("{band: {on_track: 0.08}}", "status.band.on_track"),
        ("{band: {at_risk: 0.03}}", "status.band.at_risk"),
    ],
)
def test_threshold_refusals_name_the_offending_key(
    goal_project: Path, status: str, field: str
) -> None:
    path = goal_project / "goals/2026.yml"
    path.write_text(path.read_text() + f"status: {status}\n")
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(goal_project, 2026)
    [refusal] = caught.value.refusals
    assert refusal.field == field


def test_unknown_metrics_suggest_at_most_three_nearby_names(goal_project: Path) -> None:
    path = goal_project / "semantic/goals.dataset.aml"
    path.write_text(
        path.read_text().removesuffix("}")
        + "\n"
        + "\n".join(
            f"metric unrelated_{index} {{ definition: @aql 1 ;; }}"
            for index in range(10)
        )
        + "\n}"
    )
    path = goal_project / "goals/2026.yml"
    path.write_text(
        path.read_text().replace(
            "guardrails: [return_rate]", "guardrails: [return_rae]"
        )
    )
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(goal_project, 2026)
    refusal = next(r for r in caught.value.refusals if r.code == "goals.unknown_metric")
    assert refusal.suggestion is not None
    suggested = refusal.suggestion.removeprefix("Use a semantic metric: ").split(", ")
    assert suggested[0] == "return_rate"
    assert len(suggested) <= 3


@pytest.mark.parametrize("suffix", ["yaml", "yml", "json"])
def test_cerbos_test_suites_do_not_declare_team_roles(
    team_goal_project: Path, suffix: str
) -> None:
    (team_goal_project / "access/policies/team_goals.yaml").rename(
        team_goal_project / f"access/policies/x_test.{suffix}"
    )
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(team_goal_project, 2026, "marketing")
    assert caught.value.refusals[0].code == "goals.unknown_team"


@pytest.mark.parametrize("suffix", ["yaml", "yml", "json"])
def test_policy_edits_trigger_goals_checks_only_for_projects_with_goals(
    goal_project: Path, tmp_path: Path, suffix: str
) -> None:
    path = goal_project / f"access/policies/team.{suffix}"
    assert is_semantic_input(path)
    assert semantic_root_of(path) == goal_project / "semantic"
    other = tmp_path / "other"
    other.mkdir()
    (other / "stack.yml").write_text("format: 4\n")
    assert not is_semantic_input(other / f"access/policies/team.{suffix}")


def test_unknown_team_suggestions_prefer_shell_teams_and_omit_system_roles(
    team_goal_project: Path,
) -> None:
    (team_goal_project / "shell.yml").write_text(
        "groups: [{name: Growth, teams: [growth], pages: []}]\n"
    )
    (team_goal_project / "goals/2026/marketing.yml").rename(
        team_goal_project / "goals/2026/missing.yml"
    )
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(team_goal_project, 2026, "missing")
    [refusal] = caught.value.refusals
    assert refusal.suggestion == "Use an existing role: growth, finance, marketing"


def test_unknown_team_without_business_roles_suggests_a_shell_team(
    team_goal_project: Path,
) -> None:
    (team_goal_project / "access/policies/team_goals.yaml").unlink()
    (team_goal_project / "access/service_accounts.yml").write_text(
        "- name: exporter\n  owner: data@example.com\n  roles: [export_only]\n"
        "  attributes: {}\n  credential_kinds: [key_pair]\n  max_key_age_days: 90\n"
    )
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(team_goal_project, 2026, "marketing")
    [refusal] = caught.value.refusals
    assert refusal.suggestion == "Add marketing to a shell.yml group's teams."
    (team_goal_project / "shell.yml").write_text(
        "groups: [{name: Marketing, teams: [marketing], pages: []}]\n"
    )
    load_goal_plan(team_goal_project, 2026, "marketing")


def test_policy_metadata_is_not_a_role_declaration(team_goal_project: Path) -> None:
    (team_goal_project / "access/policies/team_goals.yaml").write_text(
        "apiVersion: api.cerbos.dev/v1\nmetadata: {annotations: {role: marketing}}\n"
        "resourcePolicy: {resource: metric, version: default, rules: []}\n"
    )
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(team_goal_project, 2026, "marketing")
    assert caught.value.refusals[0].code == "goals.unknown_team"
