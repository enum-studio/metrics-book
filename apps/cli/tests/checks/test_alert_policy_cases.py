import json
import shutil
from pathlib import Path

import yaml

from metrics_book.checks.cerbos import (
    channel_policy_refusals,
    channel_policy_suite,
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


def test_channel_policy_cases_ask_as_a_viewer_of_kind_channel(
    repo_root: Path, tmp_path: Path
) -> None:
    root = tmp_path / "shop"
    shutil.copytree(
        repo_root / "examples/ecommerce",
        root,
        ignore=shutil.ignore_patterns("node_modules", "target", ".venv"),
    )
    assert channel_policy_suite(root)[1] == {}
    path = root / "alerts/net_sales_down.yml"
    alert = yaml.safe_load(path.read_text())
    path.write_text(
        yaml.safe_dump({**alert, "notify": ["channel:all", "channel:lead"]})
    )

    suite, findings = channel_policy_suite(root)

    assert suite["principals"] == {
        name: {
            "id": f"channel:{name}",
            "roles": ["viewer"],
            "attr": {"principal_kind": "channel"},
        }
        for name in ("all", "lead")
    }
    assert suite["resources"] == {
        "ecommerce_sales": {
            "kind": "dataset",
            "id": "ecommerce_sales",
            "attr": {
                "tags": ["domain:sales", "template:ecommerce@1"],
                "template": "ecommerce@1",
                "domain": "sales",
                "restricted": False,
                "declared": True,
            },
        }
    }
    [case] = suite["tests"]
    assert case["expected"][0]["actions"] == {
        "describe": "EFFECT_ALLOW",
        "query": "EFFECT_ALLOW",
    }
    report = {
        "suites": [
            {
                "file": "tests/core_alert_channels_test.yaml",
                "testCases": [
                    {
                        "name": "net_sales_down",
                        "principals": [
                            {
                                "name": name,
                                "resources": [
                                    {"actions": [{"details": {"result": result}}]}
                                ],
                            }
                            for name, result in [
                                ("all", "RESULT_PASSED"),
                                ("lead", "RESULT_FAILED"),
                            ]
                        ],
                    }
                ],
            }
        ]
    }
    [refusal] = map(json.loads, channel_policy_refusals(report, findings))
    assert refusal["code"] == "alerts.channel_closed"
    assert refusal["value"] == "channel:lead"
