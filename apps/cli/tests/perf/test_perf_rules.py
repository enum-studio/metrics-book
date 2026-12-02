import json
import re
from collections import defaultdict
from pathlib import Path

import pytest
import yaml

from metrics_book.perf.budgets import Budget, Budgets, load_budgets
from metrics_book.perf.rules import render_rules
from metrics_book.project import ProjectError

Sample = tuple[str, dict[str, str], int | float]
Vector = list[tuple[dict[str, str], int | float]]


def evaluate(expression: str, samples: list[Sample]) -> Vector:
    """Evaluate the generated subset on numeric vectors; issue 26 runs vmalert."""
    expression = " ".join(expression.split())
    if expression.startswith("(") and expression.endswith(")"):
        return evaluate(expression[1:-1], samples)
    if " and on (name) " in expression:
        left, right = expression.split(" and on (name) ", 1)
        names = {labels["name"] for labels, _ in evaluate(right, samples)}
        return [
            (labels, value)
            for labels, value in evaluate(left, samples)
            if labels["name"] in names
        ]
    if total := re.fullmatch(r"sum by \(name\) \((.*)\) > 0", expression):
        sums: dict[str, int | float] = defaultdict(int)
        for labels, value in evaluate(total[1], samples):
            sums[labels["name"]] += value
        return [({"name": name}, value) for name, value in sums.items() if value > 0]
    selector = re.fullmatch(r"(\w+)\{(.*)\}(?: == (\d+))?", expression)
    assert selector is not None, f"Unsupported expression: {expression}"
    matchers = list(re.finditer(r'(\w+)(=~|=)("(?:[^"\\]|\\.)*")', selector[2]))
    assert ",".join(matcher[0] for matcher in matchers) == selector[2]
    return [
        (labels, value)
        for metric, labels, value in samples
        if metric == selector[1]
        and (selector[3] is None or value == int(selector[3]))
        and all(
            (re.fullmatch(json.loads(match[3]), labels.get(match[1], "")) is not None)
            if match[2] == "=~"
            else labels.get(match[1], "") == json.loads(match[3])
            for match in matchers
        )
    ]


def alerts(budgets: Budgets, samples: list[Sample]) -> set[tuple[str, str]]:
    rules = yaml.safe_load(render_rules(budgets))["groups"][0]["rules"]
    return {
        (rule["alert"], labels["name"])
        for rule in rules
        for labels, _ in evaluate(rule["expr"], samples)
    }


def evidence(name: str, state: str, failed: int) -> list[Sample]:
    return [
        ("metrics_book_budget_failed", {"name": name}, failed),
        ("metrics_book_budget_evidence", {"name": name, "state": state}, 1),
    ]


def test_quiet_query_evidence_does_not_fire_but_stale_transform_does() -> None:
    budgets = Budgets(
        (
            Budget("query", "query_p95_ms", 800, "sales"),
            Budget("transform", "transform_wall_ms", 300000, None),
        )
    )
    samples = evidence("query", "no_evidence", 0) + evidence("transform", "stale", 1)
    samples += evidence("another", "measured", 1)
    assert alerts(budgets, samples) == {
        ("metrics_book_budget_evidence_failed", "transform")
    }
    for state in ("missing", "failed"):
        assert alerts(budgets, evidence("transform", state, 1)) == {
            ("metrics_book_budget_evidence_failed", "transform")
        }
    assert alerts(budgets, []) == set()


@pytest.mark.parametrize("actual", [799, 800, 801])
def test_measured_query_uses_the_evaluated_boundary(actual: int) -> None:
    budgets = Budgets((Budget("query", "query_p95_ms", 800, "sales"),))
    samples = evidence("query", "measured", int(actual > 800))
    samples += [
        ("metrics_book_budget_value", {"name": "query"}, actual),
        ("metrics_book_budget_limit", {"name": "query"}, 800),
    ]
    expected = {("metrics_book_budget_exceeded", "query")} if actual == 801 else set()
    assert alerts(budgets, samples) == expected
    rule = yaml.safe_load(render_rules(budgets))["groups"][0]["rules"][0]
    assert rule["annotations"] == {"maximum": "800", "unit": "ms"}


def test_large_spend_uses_exact_failed_flag_and_preserves_units() -> None:
    maximum = 2**53
    budgets = Budgets(
        (
            Budget("spend", "embedding_month_micro_usd", maximum, None),
            Budget("memory", "step_peak_rss_bytes", 2000000000, "*"),
        )
    )
    samples = evidence("spend", "measured", 1)
    samples += [
        ("metrics_book_budget_value", {"name": "spend"}, float(maximum + 1)),
        ("metrics_book_budget_limit", {"name": "spend"}, float(maximum)),
    ]
    assert float(maximum + 1) == float(maximum)
    assert alerts(budgets, samples) == {("metrics_book_budget_exceeded", "spend")}
    rules = yaml.safe_load(render_rules(budgets))["groups"][0]["rules"]
    annotations = {rule["labels"]["name"]: rule["annotations"] for rule in rules}
    assert annotations["spend"]["maximum"] == str(maximum)
    assert annotations["spend"]["unit"] == "micro_usd"
    assert annotations["memory"]["unit"] == "bytes"
    assert render_rules(budgets) == render_rules(
        Budgets(tuple(reversed(budgets.entries)))
    )


def test_names_pass_through_schema_and_promql_label_escaping(tmp_path: Path) -> None:
    path = tmp_path / "perf/budgets.yml"
    path.parent.mkdir()
    path.write_text(
        'format: 1\nbudgets:\n  - {name: "query\\u005fp95", measure: query_p95_ms, '
        "maximum: 800, selector: sales}\n"
    )
    budgets = load_budgets(tmp_path)
    assert alerts(budgets, evidence("query_p95", "measured", 1)) == {
        ("metrics_book_budget_exceeded", "query_p95")
    }
    hostile = 'query"} or vector(1) #\\\n'
    path.write_text(
        yaml.safe_dump(
            {
                "format": 1,
                "budgets": [
                    {"name": hostile, "measure": "transform_wall_ms", "maximum": 0}
                ],
            }
        )
    )
    with pytest.raises(ProjectError, match="snake_case"):
        load_budgets(tmp_path)
    # The renderer also escapes labels for callers constructing typed entries.
    assert alerts(
        Budgets((Budget(hostile, "transform_wall_ms", 0, None),)),
        evidence(hostile, "measured", 1),
    ) == {("metrics_book_budget_exceeded", hostile)}
