"""Deployed plans retain company and team scope through the build inputs."""

import json
from pathlib import Path

from metrics_book.definition_digest import definition_digest
from metrics_book.page_catalog import page_catalog_json


def test_page_catalog_carries_qualified_company_and_team_plans(
    team_goal_project: Path,
) -> None:
    catalog = json.loads(page_catalog_json(team_goal_project))
    company, team = catalog["goals"]
    assert company["file"] == "goals/2026.yml"
    assert company["team"] is None
    assert company["root"] == "sales.total_sales"
    assert company["tree"]["children"][0]["metric"] == "sales.number_of_orders"
    assert company["tree"]["target"] == {"kind": "vs_last_year", "value": "0.10"}
    assert company["status"]["band"] == {"on_track": "0.03", "at_risk": "0.08"}
    assert company["target_gap"] == "percent"
    assert team["team"] == "marketing"
    assert team["file"] == "goals/2026/marketing.yml"
    assert team["root"] == "sales.number_of_orders"


def test_a_nested_team_plan_changes_the_definition_digest(
    team_goal_project: Path,
) -> None:
    before = definition_digest(team_goal_project)
    plan = team_goal_project / "goals/2026/marketing.yml"
    plan.write_text(plan.read_text().replace("Grow orders", "More orders"))
    assert definition_digest(team_goal_project) != before


def test_status_thresholds_use_decimal_digits_on_the_wire(goal_project: Path) -> None:
    path = goal_project / "goals/2026.yml"
    path.write_text(path.read_text() + "status: {band: {on_track: 0.000000001}}\n")
    catalog = json.loads(page_catalog_json(goal_project))
    assert catalog["goals"][0]["status"]["band"]["on_track"] == "0.000000001"


def test_the_plans_target_gap_reaches_the_catalog(goal_project: Path) -> None:
    path = goal_project / "goals/2026.yml"
    path.write_text(path.read_text() + "target_gap: absolute\n")
    catalog = json.loads(page_catalog_json(goal_project))
    assert catalog["goals"][0]["target_gap"] == "absolute"


def test_the_plans_split_sort_reaches_the_catalog_only_when_it_is_set(
    goal_project: Path,
) -> None:
    assert "split_sort" not in json.loads(page_catalog_json(goal_project))["goals"][0]
    path = goal_project / "goals/2026.yml"
    path.write_text(path.read_text() + "split_sort: so_far\n")
    catalog = json.loads(page_catalog_json(goal_project))
    assert catalog["goals"][0]["split_sort"] == "so_far"
