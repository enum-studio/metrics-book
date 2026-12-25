from decimal import Decimal
from pathlib import Path

import pytest
import yaml
from testkit.projects import project

from metrics_book.checks.project_files import project_of
from metrics_book.checks.semantic import is_semantic_input
from metrics_book.output.refusal import RefusalError
from metrics_book.project import load_project
from metrics_book.project.goals import load_goal_plan, load_goal_plans, pace_status
from metrics_book.semantic_roots import semantic_root_of
from metrics_book.semantic_rules.__main__ import main as semantic_main
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.goals import check_goals
from metrics_book.templates.library import find_template, installed_templates
from metrics_book.templates.lock import read_lock
from metrics_book.templates.remove import remove_template


def test_the_plan_has_typed_targets_and_default_thresholds(goal_project: Path) -> None:
    plan = load_goal_plan(goal_project, 2026)
    assert plan.year == 2026
    assert plan.team is None
    assert plan.tree.metric == "total_sales"
    assert plan.tree.target.kind == "vs_last_year"
    assert plan.tree.target.value == Decimal("0.10")
    assert plan.tree.children[0].metric == "number_of_orders"
    assert plan.guardrails[0].target.value == Decimal("0.2")
    assert plan.status.band_on_track == Decimal("0.03")


@pytest.mark.parametrize(
    ("code", "field", "change", "repair"),
    [
        (
            "goals.not_connected",
            "show.number_of_orders",
            {"show": {"number_of_orders": []}},
            {"show": {"total_sales": ["number_of_orders"], "number_of_orders": []}},
        ),
        (
            "goals.shown_twice",
            "show.total_sales[1]",
            {"show": {"total_sales": ["number_of_orders"] * 2}},
            {"show": {"total_sales": ["number_of_orders"]}},
        ),
        (
            "goals.not_in_tree",
            "show.total_sales[0]",
            {"show": {"total_sales": ["return_rate"]}},
            {"show": {"total_sales": []}, "vs_last_year": {"total_sales": 0.1}},
        ),
        (
            "goals.unknown_metric",
            "guardrails[0]",
            {"guardrails": ["return_rae"]},
            {"guardrails": ["return_rate"]},
        ),
        (
            "goals.no_target",
            "guardrails[0]",
            {"levels": {}},
            {"levels": {"return_rate": 0.2}},
        ),
        (
            "goals.two_targets",
            "root",
            {"levels": {"return_rate": 0.2, "total_sales": 99}},
            {"vs_last_year": {"number_of_orders": -0.1}},
        ),
        (
            "goals.not_additive",
            "vs_last_year.return_rate",
            {
                "vs_last_year": {
                    "total_sales": 0.1,
                    "number_of_orders": -0.1,
                    "return_rate": 0.1,
                },
                "levels": {},
            },
            {
                "vs_last_year": {"total_sales": 0.1, "number_of_orders": -0.1},
                "levels": {"return_rate": 0.2},
            },
        ),
        (
            "goals.target_not_shown",
            "levels.missing_metric",
            {"levels": {"return_rate": 0.2, "missing_metric": 1}},
            {"levels": {"return_rate": 0.2}},
        ),
        (
            "goals.status_thresholds",
            "status.off_track",
            {"status": {"at_risk": 0.9, "off_track": 0.95}},
            {"status": {"at_risk": 0.9, "off_track": 0.85}},
        ),
        (
            "goals.target_gap",
            "target_gap",
            {"target_gap": "points"},
            {"target_gap": "absolute"},
        ),
        (
            "goals.split_sort",
            "split_sort",
            {"split_sort": "progress"},
            {"split_sort": "gap"},
        ),
        ("goals.invalid", "surprise", {"surprise": True}, {}),
        (
            "goals.invalid_change",
            "vs_last_year.total_sales",
            {"vs_last_year": {"total_sales": -1, "number_of_orders": -0.1}},
            {"vs_last_year": {"total_sales": -0.1, "number_of_orders": -0.1}},
        ),
    ],
)
def test_refusals_have_actionable_fields(
    goal_project: Path,
    code: str,
    field: str,
    change: dict[str, object],
    repair: dict[str, object],
) -> None:
    path = goal_project / "goals/2026.yml"
    document = yaml.safe_load(path.read_text())
    document.update(change)
    path.write_text(yaml.safe_dump(document))
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(goal_project, 2026)
    refusal = next(r for r in caught.value.refusals if r.code == code)
    assert refusal.field == field
    assert refusal.value is not None
    assert refusal.rule
    assert refusal.suggestion
    document.update(repair)
    if code == "goals.invalid":
        del document["surprise"]
    path.write_text(yaml.safe_dump(document))
    load_goal_plan(goal_project, 2026)


def test_the_gap_opens_on_percent_unless_the_plan_says_absolute(
    goal_project: Path,
) -> None:
    assert load_goal_plan(goal_project, 2026).target_gap == "percent"
    path = goal_project / "goals/2026.yml"
    path.write_text(path.read_text() + "target_gap: absolute\n")
    assert load_goal_plan(goal_project, 2026).target_gap == "absolute"


@pytest.mark.parametrize("metric", ["total_sales", "sales.total_sales"])
def test_a_level_cannot_replace_a_budget(goal_project: Path, metric: str) -> None:
    (goal_project / "records").mkdir(exist_ok=True)
    (goal_project / "records/budget.yml").write_text(
        f"attach: {{metrics: [{metric}], date: period}}\n"
        "fields: [{name: value, type: number, required: true, scale: 2}]\n"
        "edit: owner\nowners_from: [budget]\npublish: true\n"
    )
    path = goal_project / "goals/2026.yml"
    path.write_text(path.read_text() + "levels: {return_rate: 0.2, total_sales: 99}\n")
    # Keep the YAML itself valid so the target rule is the refusal under test.
    path.write_text(path.read_text().replace("levels: {return_rate: 0.2}\n", ""))
    document = yaml.safe_load(path.read_text())
    del document["vs_last_year"]["total_sales"]
    path.write_text(yaml.safe_dump(document))
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(goal_project, 2026)
    [refusal] = caught.value.refusals
    assert (refusal.code, refusal.field) == (
        "goals.level_on_budget",
        "levels.total_sales",
    )
    del document["levels"]["total_sales"]
    path.write_text(yaml.safe_dump(document))
    load_goal_plan(goal_project, 2026)


@pytest.mark.parametrize("direction", ["neutral", ""])
def test_a_goal_needs_its_own_direction(goal_project: Path, direction: str) -> None:
    path = goal_project / "semantic/goals.dataset.aml"
    path.write_text(
        path.read_text().replace(
            "@tag('direction:lower_is_better')",
            f"@tag('direction:{direction}')" if direction else "",
        )
    )
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(goal_project, 2026)
    [refusal] = caught.value.refusals
    assert (refusal.code, refusal.field) == ("goals.no_direction", "guardrails[0]")
    assert "@tag('direction:higher_is_better')" in (refusal.suggestion or "")
    path.write_text(
        path.read_text().replace(
            f"@tag('direction:{direction}')" if direction else "@tag('rollup:ratio')",
            "@tag('direction:higher_is_better')"
            if direction
            else "@tag('rollup:ratio') @tag('direction:higher_is_better')",
        )
    )
    load_goal_plan(goal_project, 2026)


@pytest.mark.parametrize("year", [2026, 2027])
def test_the_template_plan_passes(tmp_path: Path, year: int) -> None:
    root = project(tmp_path / "ecommerce", template="ecommerce")
    plan = load_goal_plan(root, year)
    assert plan.tree.metric == "total_expected_contribution_profit_excl_vat"
    assert plan.tree.target.kind == "budget"
    assert plan.tree.target.value is None
    assert len(plan.guardrails) == 3
    team_plan = load_goal_plan(root, year, team="marketing")
    assert team_plan.team == "marketing"
    assert team_plan.root == "total_marketing_spend_excl_vat"
    assert [node.metric for node in team_plan.tree.children] == [
        "number_of_new_customers",
        "customer_acquisition_cost_excl_vat",
    ]


def test_the_registered_semantic_check_reads_an_installed_plan(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = project(tmp_path / "ecommerce", template="ecommerce")
    assert semantic_main([str(root / "goals/2026.yml")]) == 0, capsys.readouterr().out


def test_the_template_owns_and_removes_its_goal_plan(tmp_path: Path) -> None:
    root = project(tmp_path / "ecommerce", template="ecommerce")
    plans = [
        "goals/2026.yml",
        "goals/2026/marketing.yml",
        "goals/2027.yml",
        "goals/2027/marketing.yml",
    ]
    assert set(plans) <= set(read_lock(root)["ecommerce"].files)
    assert (root / "goals/2026.yml").read_text().startswith("# template: ecommerce@1\n")
    remove_template(
        load_project(root),
        find_template("ecommerce"),
        False,
        installed_templates(),
        keep_data=True,
    )
    assert not any((root / plan).exists() for plan in plans)
    assert load_goal_plans(root) == ()
    assert load_project(root).root == root


def test_team_plans_can_start_below_a_metric_tree_root(team_goal_project: Path) -> None:
    plan = load_goal_plan(team_goal_project, 2026, "marketing")
    assert (plan.year, plan.team, plan.root) == (2026, "marketing", "number_of_orders")
    assert plan.tree.target.value == Decimal("0.10")
    assert {(plan.year, plan.team) for plan in load_goal_plans(team_goal_project)} == {
        (2026, None),
        (2026, "marketing"),
    }
    assert [plan.team for plan in load_goal_plans(team_goal_project)] == [
        None,
        "marketing",
    ]
    (team_goal_project / "goals/2026.yml").unlink()
    assert load_goal_plans(team_goal_project) == (plan,)
    with pytest.raises(FileNotFoundError):
        load_goal_plan(team_goal_project, 2026)


def test_unknown_teams_name_the_file_and_existing_roles(
    team_goal_project: Path,
) -> None:
    path = team_goal_project / "goals/2026/missing_team.yml"
    (team_goal_project / "goals/2026/marketing.yml").rename(path)
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(team_goal_project, 2026, "missing_team")
    [refusal] = caught.value.refusals
    assert (refusal.code, refusal.field, refusal.value) == (
        "goals.unknown_team",
        "goals/2026/missing_team.yml",
        "missing_team",
    )
    assert "finance" in (refusal.suggestion or "")
    assert "marketing" in (refusal.suggestion or "")
    path.rename(team_goal_project / "goals/2026/finance.yml")
    load_goal_plan(team_goal_project, 2026, "finance")


@pytest.mark.parametrize("team", ["Marketing", "paid-search", "123", "../marketing"])
def test_team_arguments_follow_role_naming(team_goal_project: Path, team: str) -> None:
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(team_goal_project, 2026, team)
    [refusal] = caught.value.refusals
    assert (refusal.code, refusal.field, refusal.value) == (
        "goals.invalid_team",
        "team",
        team,
    )
    load_goal_plan(team_goal_project, 2026, "marketing")


def test_a_team_filename_follows_role_naming(team_goal_project: Path) -> None:
    (team_goal_project / "goals/2026/marketing.yml").rename(
        team_goal_project / "goals/2026/Paid-Search.yml"
    )
    with pytest.raises(RefusalError) as caught:
        load_goal_plans(team_goal_project)
    assert caught.value.refusals[0].code == "goals.invalid_team"


def test_team_files_are_semantic_and_project_check_inputs(
    team_goal_project: Path,
) -> None:
    path = team_goal_project / "goals/2026/marketing.yml"
    assert is_semantic_input(path)
    assert project_of(path) == team_goal_project
    assert semantic_root_of(path) == team_goal_project / "semantic"
    path.write_text(path.read_text().replace("number_of_orders: 0.10", ""))
    [problem] = check_goals(
        team_goal_project / "semantic", read_repo(team_goal_project / "semantic")
    )
    assert problem.code == "goals.no_target"


def test_shell_teams_are_existing_roles(team_goal_project: Path) -> None:
    (team_goal_project / "access/policies/team_goals.yaml").unlink()
    (team_goal_project / "shell.yml").write_text(
        "groups: [{name: Marketing, teams: [marketing], pages: []}]\n"
    )
    assert load_goal_plan(team_goal_project, 2026, "marketing").team == "marketing"


@pytest.mark.parametrize(
    "policy",
    [
        "apiVersion: api.cerbos.dev/v1\nrolePolicy: {role: marketing, rules: []}\n",
        "apiVersion: api.cerbos.dev/v1\nrolePolicy:\n"
        "  role: leadership\n  parentRoles: [marketing]\n  rules: []\n",
        "apiVersion: api.cerbos.dev/v1\nderivedRoles:\n"
        "  name: readers\n  definitions:\n"
        "  - name: marketing_reader\n    parentRoles: [marketing]\n",
    ],
)
def test_policy_role_names_and_parent_roles_are_known(
    team_goal_project: Path, policy: str
) -> None:
    (team_goal_project / "access/policies/team_goals.yaml").write_text(policy)
    assert load_goal_plan(team_goal_project, 2026, "marketing").team == "marketing"


def test_json_policies_declare_roles(team_goal_project: Path) -> None:
    (team_goal_project / "access/policies/team_goals.yaml").unlink()
    (team_goal_project / "access/policies/team_goals.json").write_text(
        '{"apiVersion":"api.cerbos.dev/v1","resourcePolicy":'
        '{"resource":"metric","version":"default","rules":'
        '[{"actions":["read"],"effect":"EFFECT_ALLOW","roles":["marketing"]}]}}'
    )
    assert load_goal_plan(team_goal_project, 2026, "marketing").team == "marketing"


@pytest.mark.parametrize(
    "name", [".draft.yaml", "testdata/roles.yml", "notes.txt", "x_test.yaml"]
)
def test_non_policy_files_do_not_declare_team_roles(
    team_goal_project: Path, name: str
) -> None:
    target = team_goal_project / "access/policies" / name
    target.parent.mkdir(parents=True, exist_ok=True)
    (team_goal_project / "access/policies/team_goals.yaml").rename(target)
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(team_goal_project, 2026, "marketing")
    assert caught.value.refusals[0].code == "goals.unknown_team"


def test_wildcards_do_not_declare_every_team(team_goal_project: Path) -> None:
    path = team_goal_project / "access/policies/team_goals.yaml"
    path.write_text(path.read_text().replace("[marketing, finance]", "['*']"))
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(team_goal_project, 2026, "marketing")
    assert caught.value.refusals[0].code == "goals.unknown_team"


def test_unknown_team_checks_are_reported_as_goal_findings(
    team_goal_project: Path,
) -> None:
    (team_goal_project / "goals/2026/marketing.yml").rename(
        team_goal_project / "goals/2026/unknown.yml"
    )
    [problem] = check_goals(
        team_goal_project / "semantic", read_repo(team_goal_project / "semantic")
    )
    assert (problem.code, problem.field, problem.line) == (
        "goals.unknown_team",
        "goals/2026/unknown.yml",
        1,
    )


@pytest.mark.parametrize(
    "name", ["26/marketing.yml", "2026/marketing.yaml", "2026/nested/marketing.yml"]
)
def test_team_plans_need_a_four_digit_year_and_one_team_component(
    team_goal_project: Path, name: str
) -> None:
    target = team_goal_project / "goals" / name
    target.parent.mkdir(parents=True, exist_ok=True)
    (team_goal_project / "goals/2026/marketing.yml").rename(target)
    with pytest.raises(RefusalError) as caught:
        load_goal_plans(team_goal_project)
    assert caught.value.refusals[0].code == "goals.year_invalid"


def test_goals_are_project_and_semantic_check_inputs(goal_project: Path) -> None:
    path = goal_project / "goals/2026.yml"
    assert project_of(path) == goal_project
    assert semantic_root_of(path) == goal_project / "semantic"
    assert is_semantic_input(path)
    path.write_text(
        path.read_text().replace("levels: {return_rate: 0.2}", "levels: {}")
    )
    [finding] = check_goals(
        goal_project / "semantic", read_repo(goal_project / "semantic")
    )
    assert (finding.code, finding.field, finding.line) == (
        "goals.no_target",
        "guardrails[0]",
        5,
    )
    assert load_project(goal_project).root == goal_project


@pytest.mark.parametrize("name", ["26.yml", "2026.yaml", "nested/2026.yml", "٢٠٢٦.yml"])
def test_a_year_is_four_ascii_digits_in_a_direct_yml_file(
    goal_project: Path, name: str
) -> None:
    target = goal_project / "goals" / name
    target.parent.mkdir(parents=True, exist_ok=True)
    (goal_project / "goals/2026.yml").rename(target)
    with pytest.raises(RefusalError) as caught:
        load_goal_plans(goal_project)
    [refusal] = caught.value.refusals
    assert (refusal.code, refusal.field, refusal.value) == (
        "goals.year_invalid",
        "file",
        f"goals/{name}",
    )
    target.rename(goal_project / "goals/2026.yml")
    load_goal_plan(goal_project, 2026)


def test_several_years_and_a_project_without_plans(goal_project: Path) -> None:
    path = goal_project / "goals/2026.yml"
    next_year = goal_project / "goals/2027.yml"
    next_year.write_text(path.read_text())
    assert [plan.year for plan in load_goal_plans(goal_project)] == [2026, 2027]
    path.unlink()
    next_year.unlink()
    assert load_goal_plans(goal_project) == ()


def test_numeric_targets_preserve_written_precision(goal_project: Path) -> None:
    path = goal_project / "goals/2026.yml"
    path.write_text(
        path.read_text().replace(
            "return_rate: 0.2", "return_rate: 0.1234567890123456789"
        )
    )
    assert load_goal_plan(goal_project, 2026).guardrails[0].target.value == Decimal(
        "0.1234567890123456789"
    )


@pytest.mark.parametrize(
    "status",
    [
        "{at_risk: 1}",
        "{off_track: 0}",
        "{at_risk: 0.93}",
        "{band: {on_track: 0.08}}",
        "{band: {at_risk: 0.03}}",
        "{band: {on_track: -0.01}}",
        "{band: {at_risk: 1.1}}",
        "{at_risk: .nan}",
        "{band: {on_track: .inf}}",
    ],
)
def test_thresholds_refuse_invalid_values_and_order(
    goal_project: Path, status: str
) -> None:
    path = goal_project / "goals/2026.yml"
    path.write_text(path.read_text() + f"status: {status}\n")
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(goal_project, 2026)
    assert caught.value.refusals[0].code == "goals.status_thresholds"


def test_status_uses_overrides_and_defaults_for_omitted_keys(
    goal_project: Path,
) -> None:
    path = goal_project / "goals/2026.yml"
    path.write_text(
        path.read_text() + "status: {at_risk: 0.95, band: {on_track: 0.01}}\n"
    )
    thresholds = load_goal_plan(goal_project, 2026).status
    assert thresholds.off_track == Decimal("0.93")
    assert thresholds.band_at_risk == Decimal("0.08")
    assert pace_status(Decimal("0.96"), "higher_is_better", thresholds) == "on_track"
    assert pace_status(Decimal("1.04"), "lower_is_better", thresholds) == "on_track"
    assert pace_status(Decimal("1.02"), "in_band", thresholds) == "at_risk"


@pytest.mark.parametrize("value", [".nan", ".inf", "-.inf"])
def test_targets_are_finite(goal_project: Path, value: str) -> None:
    path = goal_project / "goals/2026.yml"
    path.write_text(
        path.read_text().replace("return_rate: 0.2", f"return_rate: {value}")
    )
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(goal_project, 2026)
    assert "goals.invalid" in {r.code for r in caught.value.refusals}


def test_nested_unknown_keys_name_the_yaml_path(goal_project: Path) -> None:
    path = goal_project / "goals/2026.yml"
    path.write_text(path.read_text() + "status: {band: {good: 0.01}}\n")
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(goal_project, 2026)
    [refusal] = caught.value.refusals
    assert (refusal.code, refusal.field, refusal.value) == (
        "goals.invalid",
        "status.band.good",
        "0.01",
    )


def test_a_plan_can_skip_an_intermediate_tree_node(goal_project: Path) -> None:
    path = goal_project / "semantic/metric_tree.yml"
    path.write_text(
        "roots: [total_sales]\nedges:\n"
        "- parent: total_sales\n  operator: product\n"
        "  children: [{metric: intermediate_sales}]\n"
        "- parent: intermediate_sales\n  operator: influences\n"
        "  children: [{metric: number_of_orders}]\n"
    )
    assert (
        load_goal_plan(goal_project, 2026).tree.children[0].metric == "number_of_orders"
    )


def test_a_wrong_parent_suggests_the_actual_tree_parent(goal_project: Path) -> None:
    path = goal_project / "goals/2026.yml"
    path.write_text(path.read_text().replace("root: total_sales", "root: return_rate"))
    path.write_text(
        path.read_text().replace("show: {total_sales:", "show: {return_rate:")
    )
    with pytest.raises(RefusalError) as caught:
        load_goal_plan(goal_project, 2026)
    refusal = next(r for r in caught.value.refusals if r.field == "show.return_rate[0]")
    assert refusal.code == "goals.not_in_tree"
    assert refusal.suggestion == "Remove number_of_orders from show.return_rate."


@pytest.mark.parametrize(
    ("direction", "pace", "expected"),
    [
        ("higher_is_better", "0.98", "on_track"),
        ("higher_is_better", "0.93", "at_risk"),
        ("higher_is_better", "0.929", "off_track"),
        ("lower_is_better", "1.02", "on_track"),
        ("lower_is_better", "1.0201", "at_risk"),
        ("lower_is_better", "1.07", "at_risk"),
        ("lower_is_better", "1.071", "off_track"),
        ("in_band", "0.97", "on_track"),
        ("in_band", "1.03", "on_track"),
        ("in_band", "0.92", "at_risk"),
        ("in_band", "1.08", "at_risk"),
        ("in_band", "1.081", "off_track"),
    ],
)
def test_status_boundaries(direction: str, pace: str, expected: str) -> None:
    assert pace_status(Decimal(pace), direction) == expected
