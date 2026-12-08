"""Keep the grouped approval exact across warehouse representations."""

from copy import deepcopy
from typing import Any

import pytest
from anfra_upgrade_support import grouped_changes, grouped_summary
from test_anfra_upgrade import approved_days


def answer(value: str | None) -> dict[str, Any]:
    return {
        "sales|orders.price": {
            "count": {
                "status": 200,
                "scope": ["count"],
                "records": [["1.00", value]],
            }
        }
    }


def test_normalizes_decimal_scale_without_changing_approved_answers() -> None:
    old, new = answer(None), answer("0")
    expected = grouped_summary(grouped_changes(old, new, {"orders.price": "number"}))
    old["sales|orders.price"]["count"]["records"][0][0] = "1.000000000"
    new["sales|orders.price"]["count"]["records"] = [["1", "0.000000000"]]
    assert (
        grouped_summary(grouped_changes(old, new, {"orders.price": "number"}))
        == expected
    )
    assert expected["sales.count"]["null_to_number"] == 1
    assert expected["sales.count"]["after"] == "0"


@pytest.mark.parametrize("case", ["number", "removed", "scope", "status", "duplicate"])
def test_refuses_changes_beyond_nulls_and_added_rows(case: str) -> None:
    old, new = answer("2"), answer("2")
    data = new["sales|orders.price"]["count"]
    if case == "number":
        data["records"][0][1] = "0"
    elif case == "removed":
        data["records"] = []
    elif case == "scope":
        data["scope"] = ["count", "extra"]
    elif case == "status":
        data["status"] = 500
    else:
        data["records"].append(deepcopy(data["records"][0]))
    with pytest.raises(AssertionError):
        grouped_changes(old, new, {"orders.price": "number"})


@pytest.mark.parametrize("case", ["field", "value", "extra_member", "member"])
def test_pins_exact_dimension_members_and_values(case: str) -> None:
    old, new = answer(None), answer("0")
    expected = grouped_summary(grouped_changes(old, new, {"orders.price": "number"}))
    if case == "field":
        for snapshot in (old, new):
            snapshot["sales|orders.other"] = snapshot.pop("sales|orders.price")
    elif case == "value":
        new["sales|orders.price"]["count"]["records"][0][1] = "0.000000001"
    elif case == "extra_member":
        new["sales|orders.price"]["count"]["records"].append(["2", "0"])
    else:
        for snapshot in (old, new):
            snapshot["sales|orders.price"]["count"]["records"][0][0] = "3"
    types = {"orders.price": "number", "orders.other": "number"}
    assert grouped_summary(grouped_changes(old, new, types)) != expected


def test_daily_and_grouped_approvals_have_separate_scopes() -> None:
    from anfra_upgrade_support import approved_grouped

    assert len(approved_days()) == 3
    assert sum(map(len, approved_days().values())) == 265
    grouped = approved_grouped()
    assert len(grouped) == 11
    assert sum(e["null_to_number"] for e in grouped.values()) == 5263
    assert sum(e["added_numeric_rows"] for e in grouped.values()) == 205
    assert sum(e["added_null_rows"] for e in grouped.values()) == 1435


def test_datetime_members_preserve_the_exact_utc_instant() -> None:
    old, new = answer(None), answer("0")
    for snapshot in (old, new):
        snapshot["sales|orders.price"]["count"]["records"][0][0] = (
            "2026-08-01T00:00:00Z"
        )
    types = {"orders.price": "datetime"}
    expected = grouped_summary(grouped_changes(old, new, types))
    for snapshot in (old, new):
        snapshot["sales|orders.price"]["count"]["records"][0][0] = (
            "2026-08-01T01:00:00+01:00"
        )
    assert grouped_summary(grouped_changes(old, new, types)) == expected
    for snapshot in (old, new):
        snapshot["sales|orders.price"]["count"]["records"][0][0] = (
            "2026-08-02T00:00:00Z"
        )
    assert grouped_summary(grouped_changes(old, new, types)) != expected


def test_matching_failures_require_an_explicit_refusal() -> None:
    old, new = answer(None), answer(None)
    old["sales|orders.price"]["count"] = {"status": 500}
    # Compiler v2 refuses with 422 what the baseline refused with a 500.
    new["sales|orders.price"]["count"] = {"status": 500}
    with pytest.raises(AssertionError, match=r"sales.*orders.price.*count"):
        grouped_changes(
            old,
            new,
            {"orders.price": "number"},
            expected_refusals=frozenset({("sales|orders.price", "count", 500)}),
        )
    new["sales|orders.price"]["count"] = {"status": 422}
    with pytest.raises(AssertionError, match=r"sales.*orders.price.*count"):
        grouped_changes(old, new, {"orders.price": "number"})
    assert (
        grouped_changes(
            old,
            new,
            {"orders.price": "number"},
            expected_refusals=frozenset({("sales|orders.price", "count", 500)}),
        )
        == {}
    )
    new["sales|orders.price"]["count"] = answer(None)["sales|orders.price"]["count"]
    with pytest.raises(AssertionError):
        grouped_changes(old, new, {"orders.price": "number"})


def test_grouped_refusals_pin_the_known_customer_and_inventory_queries() -> None:
    from collections import Counter

    from anfra_upgrade_support import expected_grouped_refusals

    refusals = expected_grouped_refusals()
    assert Counter(key.split("|")[0] for key, _, _ in refusals) == {
        "ecommerce_customers": 63,
        "ecommerce_inventory": 517,
    }
    assert {status for _, _, status in refusals} == {500}
