from pathlib import Path

import pytest
from dbt_rules_support import write_project

from metrics_book.dbt_rules.dialect import project_refusals
from metrics_book.output.refusal import Refusal

# Each way to switch the warehouse, in a file of its own, so one project parsed
# once shows every switch as its own refusal.
SWITCHES = {
    "models/config.sql": "{{ config(snowflake_warehouse='OTHER') }} select 1 as id",
    "models/pre_hook.sql": "{{ config(pre_hook='use warehouse OTHER') }}"
    " select 1 as id",
    "models/post_hook.sql": "{{ config(post_hook='USE /*why*/ WAREHOUSE OTHER') }}"
    " select 1 as id",
    "models/statement.sql": "use warehouse OTHER; select 1 as id",
    "models/folder/configured.sql": "select 1 as id",
}
PROJECT_CONFIG = (
    "on-run-start: ['use warehouse OTHER']\n"
    "on-run-end: ['use warehouse OTHER']\n"
    "models:\n  acme:\n    folder:\n      +snowflake_warehouse: OTHER\n"
)
LITERALS = "models/literals.sql"


@pytest.fixture(scope="module")
def refusals(tmp_path_factory: pytest.TempPathFactory) -> tuple[Path, list[Refusal]]:
    project = write_project(
        tmp_path_factory.mktemp("switches"),
        {
            **SWITCHES,
            LITERALS: "select 'use warehouse OTHER' as note -- use warehouse OTHER\n",
        },
    )
    with (project / "dbt_project.yml").open("a") as config:
        config.write(PROJECT_CONFIG)
    return project, project_refusals(project, "snowflake")


# Each switch with the refusals it makes: on-run-start and on-run-end each make one
# for dbt_project.yml.
EXPECTED = {
    "models/config.sql": ["snowflake_warehouse"],
    "models/pre_hook.sql": ["use warehouse"],
    "models/post_hook.sql": ["use warehouse"],
    "models/statement.sql": ["use warehouse"],
    "models/folder/configured.sql": ["snowflake_warehouse"],
    "dbt_project.yml": ["use warehouse", "use warehouse"],
}


def test_dbt_rule_refuses_warehouse_switches(
    refusals: tuple[Path, list[Refusal]],
) -> None:
    # One item, not one per switch, keeps the parse on one worker.
    project, found = refusals
    values = {
        file: [item.value for item in found if item.field == str(project / file)]
        for file in EXPECTED
    }
    assert values == EXPECTED, found
    assert all(item.code == "warehouse_switch" for item in found)
    assert all(item.rule and item.suggestion for item in found)
    assert all("stack.yml" in item.suggestion for item in found)


def test_dbt_rule_ignores_comments_and_literals(
    refusals: tuple[Path, list[Refusal]],
) -> None:
    _, found = refusals
    # The switch rule reads past comments and literals; it runs over every node.
    assert [item.field for item in found if LITERALS in item.field] == []
    # Nothing is refused beyond the switches.
    assert len(found) == len(SWITCHES) + 2, found
