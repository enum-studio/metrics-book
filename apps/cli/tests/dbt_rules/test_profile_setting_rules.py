"""The profile settings a run can only leave out, refused before a build."""

from pathlib import Path
from typing import Any

import pytest

from metrics_book.dbt_rules.rules import manifest_failures

RULE = "dbt_rules.profile_setting"
MART = "fct_orders__orders"


def manifest(
    meta: dict[str, Any], column: dict[str, Any] | None = None
) -> dict[str, Any]:
    node = dict(
        name=MART,
        alias=MART,
        unique_id=f"model.acme.{MART}",
        package_name="acme",
        resource_type="model",
        original_file_path=f"models/orders/marts/{MART}.sql",
        fqn=["acme", "orders", "marts", MART],
        tags=[],
        contract={"enforced": True},
        meta={"metrics_book": meta},
        columns={
            "status": {
                "name": "status",
                "data_type": "text",
                "meta": {"metrics_book": column or {}},
            }
        },
        raw_code="select 1 as status order by status",
        config={"materialized": "table"},
    )
    return {
        "metadata": {"project_name": "acme", "adapter_type": "duckdb"},
        "nodes": {node["unique_id"]: node},
        "macros": {},
        "unit_tests": {},
    }


def refused(found: dict[str, Any]) -> list[tuple[str, str]]:
    return [
        (failure.subject, failure.message)
        for failure in manifest_failures(found, Path("."))
        if failure.rule_id == RULE
    ]


def test_settings_the_catalog_step_takes_pass() -> None:
    assert not refused(
        manifest(
            {"profile_every_hours": 720, "profile_on_publish": False},
            {"profile_role": "category", "profile_categories": ["new", "paid"]},
        )
    )


@pytest.mark.parametrize(
    ("meta", "column", "subject", "said"),
    [
        ({"profile_every_hours": 721}, None, MART, "profile_every_hours is 721"),
        ({"profile_on_publish": "yes"}, None, MART, "profile_on_publish is str"),
        ({}, {"profile_role": "money"}, f"{MART}.status", "profile_role is money"),
        (
            {},
            {"profile_categories": ["x" * 25]},
            f"{MART}.status",
            "profile_categories is 1",
        ),
    ],
)
def test_each_refused_setting_names_the_model_and_the_value(
    meta: dict[str, Any], column: dict[str, Any] | None, subject: str, said: str
) -> None:
    ((found, message),) = refused(manifest(meta, column))

    assert found == subject
    assert said in message


@pytest.mark.parametrize(
    ("column", "test", "said"),
    [
        ({"meta": {"pii": True}}, None, "this one is pii"),
        ({}, "unique", "this one is identifier"),
        ({"constraints": [{"type": "foreign_key"}]}, None, "this one is identifier"),
        ({}, "accepted_values", None),
    ],
)
def test_categories_need_a_category_column_without_pii(
    column: dict[str, Any], test: str | None, said: str | None
) -> None:
    found = manifest({}, {"profile_categories": ["new"]})
    (node,) = found["nodes"].values()
    status = node["columns"]["status"]
    status["meta"].update(column.get("meta", {}))
    status["constraints"] = column.get("constraints", [])
    if test:
        found["nodes"]["test.acme.status"] = dict(
            name=f"{test}_status",
            alias=f"{test}_status",
            original_file_path="models/orders/marts/_marts.yml",
            resource_type="test",
            package_name="acme",
            attached_node=node["unique_id"],
            test_metadata={"name": test, "kwargs": {"column_name": "status"}},
        )

    messages = [message for _, message in refused(found)]

    assert len(messages) == (1 if said else 0)
    assert all(said in message for message in messages if said)
