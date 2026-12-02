from pathlib import Path

import pytest
from testkit.projects import project


@pytest.fixture
def goal_project(tmp_path: Path) -> Path:
    root = project(tmp_path / "project")
    (root / "goals").mkdir()
    (root / "goals/2026.yml").write_text(
        "title: Plan\nobjective: Grow sales\nroot: total_sales\n"
        "show: {total_sales: [number_of_orders]}\nguardrails: [return_rate]\n"
        "vs_last_year: {total_sales: 0.10, number_of_orders: -0.10}\n"
        "levels: {return_rate: 0.2}\n"
    )
    (root / "semantic/goals.dataset.aml").write_text(
        "Dataset sales {\n"
        "@tag('rollup:sum') @tag('direction:higher_is_better') "
        "metric total_sales { definition: @aql 1 ;; }\n"
        "@tag('rollup:sum') @tag('direction:higher_is_better') "
        "metric number_of_orders { definition: @aql 1 ;; }\n"
        "@tag('rollup:ratio') @tag('direction:lower_is_better') "
        "metric return_rate { definition: @aql 1 ;; }\n}"
    )
    (root / "semantic/metric_tree.yml").write_text(
        "roots: [total_sales]\nedges:\n"
        "- parent: total_sales\n  operator: influences\n"
        "  children: [{metric: number_of_orders}]\n"
    )
    return root


@pytest.fixture
def team_goal_project(goal_project: Path) -> Path:
    (goal_project / "access/policies/team_goals.yaml").write_text(
        "apiVersion: api.cerbos.dev/v1\nresourcePolicy:\n"
        "  resource: metric\n  version: default\n  rules:\n"
        "  - actions: [read]\n    effect: EFFECT_ALLOW\n"
        "    roles: [marketing, finance]\n"
    )
    (goal_project / "goals/2026").mkdir()
    (goal_project / "goals/2026/marketing.yml").write_text(
        "title: Marketing plan\nobjective: Grow orders\nroot: number_of_orders\n"
        "show: {}\nguardrails: []\nvs_last_year: {number_of_orders: 0.10}\n"
    )
    return goal_project
