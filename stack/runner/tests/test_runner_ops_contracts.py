from collections.abc import Mapping, Sequence
from types import MappingProxyType

import pytest

from metrics_book_runner.ops.contracts import validate_result


def item(value: object) -> Mapping[str, object]:
    return {"kind": "budget", "name": "spend", "values": {"value": value}}


def test_result_contract_rejects_nested_and_oversize_values() -> None:
    validate_result([item(None), item("9007199254740993"), item(True)], [])
    validate_result(
        (
            MappingProxyType(
                {
                    "kind": "budget",
                    "name": "spend",
                    "values": MappingProxyType({"value": None}),
                }
            ),
        ),
        (),
    )
    with pytest.raises(ValueError, match="scalar"):
        validate_result([item({"nested": 1})], [])
    with pytest.raises(ValueError, match="1048576"):
        validate_result([item("x" * 1_048_576)], [])
    with pytest.raises(ValueError, match="1048576"):
        validate_result([item("é" * 524_288)], [])


def test_result_contract_bounds_tables_and_numbers() -> None:
    validate_result([item(1)] * 100, [])
    with pytest.raises(ValueError, match="100"):
        validate_result([item(1)] * 101, [])
    for value in [float("nan"), float("inf"), 9_007_199_254_740_992, [1]]:
        with pytest.raises(ValueError, match="scalar"):
            validate_result([item(value)], [])
    validate_result([item(9_007_199_254_740_991), item(0.5)], [])


def test_result_contract_closes_shapes_and_checks_evidence() -> None:
    check: dict[str, object] = {
        "code": "query",
        "field": "p95",
        "value": None,
        "rule": "<=800",
        "passed": True,
        "suggestion": "Run a query.",
        "evidence": "no_evidence",
    }
    validate_result([], [check])
    invalid_checks: Sequence[Mapping[str, object]] = [
        {**check, "value": 0},
        {**check, "passed": False},
        {**check, "evidence": "stale"},
        {**check, "evidence": "unknown"},
        {**check, "value": {}},
        {**check, "passed": 1},
        {**check, "extra": 1},
    ]
    for invalid in invalid_checks:
        with pytest.raises(ValueError):
            validate_result([], [invalid])
    for evidence in ["missing", "stale", "failed"]:
        validate_result([], [{**check, "evidence": evidence, "passed": False}])
    with pytest.raises(ValueError):
        validate_result(
            [{"kind": "budget", "name": "spend", "values": {}, "sql": "x"}], []
        )
