import json
from pathlib import Path

from metrics_book.checks.cerbos import (
    follow_up_policy_refusals,
    follow_up_policy_suite,
)


def test_follow_up_policy_cases_use_the_core_principal_and_declared_type(
    repo_root: Path,
) -> None:
    suite, findings = follow_up_policy_suite(repo_root / "examples/ecommerce")
    assert suite["principals"] == {
        "core_alerts": {
            "id": "alerts",
            "roles": ["alerts"],
            "attr": {"principal_kind": "service_account"},
        }
    }
    assert suite["resources"]["type_metric_follow_up"] == {
        "kind": "record_type",
        "id": "metric_follow_up",
        "attr": {"entity": None, "edit": "role", "writers": ["admin", "sales_viewer"]},
    }
    assert {case["name"] for case in suite["tests"]} == set(findings)
    assert findings["net_sales_down"]["value"] == "metric_follow_up"


def test_refused_follow_up_policy_has_a_complete_refusal_and_nearest_passing_type() -> (
    None
):
    findings = {
        name: {
            "code": "alerts.follow_up_policy",
            "field": "follow_up.records",
            "value": value,
            "rule": "allow alerts to write",
        }
        for name, value in [("bad", "metric_follow_upp"), ("good", "metric_follow_up")]
    }
    report = {
        "suites": [
            {
                "file": "tests/core_alert_follow_ups_test.yaml",
                "testCases": [
                    {
                        "name": name,
                        "principals": [
                            {
                                "resources": [
                                    {"actions": [{"details": {"result": result}}]}
                                ]
                            }
                        ],
                    }
                    for name, result in [
                        ("bad", "RESULT_FAILED"),
                        ("good", "RESULT_PASSED"),
                    ]
                ],
            }
        ]
    }
    [refusal] = map(json.loads, follow_up_policy_refusals(report, findings))
    assert refusal == {**findings["bad"], "suggestion": "metric_follow_up"}
