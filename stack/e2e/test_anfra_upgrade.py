"""Compare every template metric and golden query across the anfra upgrade."""

import json
import os
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

import pytest
from anfra_upgrade_support import (
    PINNED_ANSWERS,
    answer_digest,
    capture_snapshot,
    compare_grouped,
    engine_versions,
    expected_changes,
    grouped_snapshot,
    write_snapshot,
)
from e2e_support import CORE_ROOT, E2eStack, shared_chain
from test_rotation_support import full_test

from metrics_book.checks.e2e_proofs import ANFRA_INPUTS
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.golden import read_golden

SEMANTIC = CORE_ROOT / "templates/ecommerce/semantic"


def approved_days() -> dict[str, list[str]]:
    return {
        entry["metric"] + ".day": entry["dates"]
        for entry in expected_changes()["expected_changes"]
        if entry["grain"] == "day"
    }


def matches_expected_changes(
    changed: dict[str, Any], approved: dict[str, list[str]]
) -> bool:
    if changed.keys() != approved.keys():
        return False
    for key, days in approved.items():
        before, after = changed[key]["before"], changed[key]["after"]
        if before is None or after is None or before["fields"] != after["fields"]:
            return False
        if any(row[0] in days for row in before["records"]):
            return False
        added = [row for row in after["records"] if row[0] in days]
        if len(added) != len(days) or {row[0] for row in added} != set(days):
            return False
        for row in added:
            if len(row) != 2 or not isinstance(row[1], str):
                return False
            try:
                if Decimal(row[1]) != -1:
                    return False
            except InvalidOperation:
                return False
        expected = before["records"] + added
        if sorted(expected, key=json.dumps) != sorted(after["records"], key=json.dumps):
            return False
    return True


QUERIES = """
import { readFileSync } from "node:fs";
import { parseQueryResult } from "/app/apps/api/dist/semantic/parse.js";
const {endpoint, queries, timeoutMs} = JSON.parse(readFileSync(0, "utf8"));
// No numeric query is a pinned refusal, so a dropped connection, a 429, 502,
// 503 or 504, or a 500 (anfra's sidecar resets under load,
// docs/decisions/anfra.md) is asked again, three times in all. A retried
// answer is still compared with the pin. A 4xx, an unreadable or a truncated
// answer fails at once, and every failure says which it was.
async function numbers(body, request) {
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await request(`http://${endpoint}:7878/api/core.query`, {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({...body, lang: 'aql', page_size: 10000}),
      });
    } catch (error) {
      if (["TimeoutError", "AbortError"].includes(error?.name)) throw error;
      if (attempt === 2)
        throw new Error(`Numeric snapshot transport failure: ${error}`);
      await new Promise(resolve => setTimeout(resolve, 250));
      continue;
    }
    const text = await response.text();
    if (response.ok) {
      let answer;
      try {
        answer = parseQueryResult(JSON.parse(text), "core.query");
      } catch (error) {
        throw new Error(`Unreadable numeric snapshot: ${response.status} ${error}`);
      }
      if (answer.has_more) throw new Error("Truncated numeric snapshot");
      return {
        fields: answer.result.fields,
        columns: answer.columns,
        records: answer.result.records.sort((a, b) =>
          JSON.stringify(a).localeCompare(JSON.stringify(b))),
      };
    }
    if (![429, 500, 502, 503, 504].includes(response.status) || attempt === 2) {
      let code = null;
      try {
        const raw = JSON.parse(text);
        const detail = raw?.error && typeof raw.error === "object" ? raw.error : raw;
        if (typeof detail?.code === "string") code = detail.code.slice(0, 64);
      } catch {}
      throw new Error(`Numeric snapshot refused: ${response.status} ${code}`);
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}
await dispatch(queries, numbers, timeoutMs);
"""


def snapshot(stack: E2eStack, endpoint: str, path: Path) -> dict[str, Any]:
    queries = {}
    for dataset in (b for b in read_repo(SEMANTIC) if b.kind == "dataset"):
        metrics = [f.name for f in dataset.fields if f.kind == "metric"]
        for metric in metrics:
            for grain, dimensions in (
                ("total", ""),
                (
                    "day",
                    "dimensions { dim_ecommerce_high_level__dates.calendar_date }",
                ),
            ):
                key = f"{dataset.name}.{metric}.{grain}"
                queries[key] = {
                    "dataset": dataset.name,
                    "query": f"explore {{ measures {{ {metric} }} {dimensions} }}",
                }
    for index, entry in enumerate(read_golden(SEMANTIC)[0]):
        queries[f"golden.{index}.{entry['question']}"] = {
            "dataset": entry["dataset"],
            "query": entry["aql"],
        }
    return capture_snapshot(stack, path, endpoint, QUERIES, queries)


# Each bucket is captured on a stack of its own group, so each group fits the
# check deadline (e2e_selection.CASE_GROUPS). Both groups build the same project
# copy and publish it with the same chain, and each compares its captures with
# the same pins in anfra_answers.json.
BUCKETS = {"anfra_upgrade": "numbers", "anfra_upgrade_grouped": "grouped"}


@pytest.fixture(scope="module")
def upgrade(request: pytest.FixtureRequest, stack: E2eStack) -> dict[str, Any]:
    bucket = BUCKETS[stack.group]
    chain = shared_chain(request, stack)
    assert (chain.status, chain.error) == ("passed", None)
    assert stack.served_run() == chain.id
    assert stack.sql(
        "jobs_rw", "metrics_book", "select id from run where job = %s", ("chain",)
    ) == [{"id": chain.id}]
    state = (
        CORE_ROOT
        / ".metrics_book/state/anfra-upgrade"
        / os.environ["MB_E2E_RUN_ID"]
        / stack.warehouse
    )
    write_snapshot(state / f"publication_{bucket}.json", {"served_run": chain.id})

    def capture(version: str, endpoint: str) -> dict[str, Any]:
        path = state / version / f"{bucket}.json"
        if bucket == "numbers":
            return {bucket: snapshot(stack, endpoint, path)}
        return {bucket: grouped_snapshot(stack, endpoint, path)}

    full = os.environ.get("MB_E2E_UPGRADES") == "full" or full_test(ANFRA_INPUTS)
    results: dict[str, Any] = {}
    if full:
        with engine_versions(stack) as endpoints, ThreadPoolExecutor(2) as pool:
            assert endpoints.keys() == {"before", "after"}
            pending = {
                version: pool.submit(capture, version, endpoint)
                for version, endpoint in endpoints.items()
            }
            for version, future in pending.items():
                results[version] = future.result()
    else:
        results["after"] = capture("after", "anfra")
    assert stack.served_run() == chain.id
    write_snapshot(PINNED_ANSWERS / f"{bucket}.json", results["after"][bucket])
    results["version"] = stack.anfra("version", {})
    return results


def test_template_numbers_and_dates_survive_upgrade(
    stack: E2eStack, upgrade: dict[str, Any]
) -> None:
    state = CORE_ROOT / ".metrics_book/state/anfra-upgrade" / stack.warehouse
    state.mkdir(parents=True, exist_ok=True)
    after = upgrade["after"]["numbers"]
    version = upgrade["version"]
    assert version["answer"]["version"] == "0.24.0", version
    assert (
        answer_digest(after)
        == json.loads((CORE_ROOT / "stack/e2e/anfra_answers.json").read_text())[
            "numbers"
        ]
    )
    if "before" not in upgrade:
        return
    before = upgrade["before"]["numbers"]
    (state / "before.json").write_text(json.dumps(before, sort_keys=True) + "\n")
    (state / "after.json").write_text(json.dumps(after, sort_keys=True) + "\n")
    changed = {
        key: {"before": before.get(key), "after": after.get(key)}
        for key in before.keys() | after.keys()
        if answer_digest({key: before.get(key)}) != answer_digest({key: after.get(key)})
    }
    (state / "changes.json").write_text(json.dumps(changed, sort_keys=True) + "\n")
    # The daily scope must not absorb the separate grouped-query approvals.
    accepted = matches_expected_changes(changed, approved_days())
    (state / "comparison.json").write_text(
        json.dumps({"queries": len(before), "accepted": accepted}) + "\n"
    )
    if not accepted:
        pytest.fail(
            f"Unexpected closed sample period changes: {state / 'changes.json'}",
            pytrace=False,
        )


def test_grouped_answers_match_approved_upgrade(
    stack: E2eStack, upgrade: dict[str, Any]
) -> None:
    engine = upgrade["version"]
    assert engine["answer"]["version"] == "0.24.0", engine
    assert (
        answer_digest(upgrade["after"]["grouped"])
        == json.loads((CORE_ROOT / "stack/e2e/anfra_answers.json").read_text())[
            "grouped"
        ]
    )
    if "before" not in upgrade:
        return
    compare_grouped(
        stack, {version: upgrade[version]["grouped"] for version in ("before", "after")}
    )


def test_changed_pinned_number_is_refused(
    stack: E2eStack, upgrade: dict[str, Any]
) -> None:
    refuses_a_changed_answer(stack, upgrade, "numbers")


def test_changed_pinned_grouped_answer_is_refused(
    stack: E2eStack, upgrade: dict[str, Any]
) -> None:
    refuses_a_changed_answer(stack, upgrade, "grouped")


def refuses_a_changed_answer(
    stack: E2eStack, upgrade: dict[str, Any], bucket: str
) -> None:
    answers = deepcopy(upgrade["after"][bucket])
    changed = {**upgrade, "after": {**upgrade["after"], bucket: answers}}
    pins = json.loads((CORE_ROOT / "stack/e2e/anfra_answers.json").read_text())
    assert answer_digest(answers) == pins[bucket]
    if bucket == "numbers":
        answer = answers["ecommerce_sales.total_net_sales_excl_vat.total"]
        column = 0
    else:
        column = 1
        answer = next(
            value
            for metrics in answers.values()
            for value in metrics.values()
            if value.get("records") and value["records"][0][column] is not None
        )
    answer["records"][0][column] = str(
        Decimal(answer["records"][0][column]) + Decimal("0.000000001")
    )
    with pytest.raises(AssertionError):
        if bucket == "numbers":
            test_template_numbers_and_dates_survive_upgrade(stack, changed)
        else:
            test_grouped_answers_match_approved_upgrade(stack, changed)
