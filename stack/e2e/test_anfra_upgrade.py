"""Compare every template metric and golden query across the last anfra upgrade."""

import json
import os
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from decimal import Decimal
from pathlib import Path
from typing import Any

import pytest
from anfra_upgrade_support import (
    ANSWERS,
    PINNED_ANSWERS,
    answer_digest,
    capture_snapshot,
    compared_pins,
    engine_version,
    engine_versions,
    grouped_snapshot,
    moved_answers,
    write_snapshot,
)
from e2e_support import CORE_ROOT, E2eStack, shared_chain
from test_rotation_support import full_test

from metrics_book.checks.e2e_proofs import ANFRA_INPUTS
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.golden import read_golden

SEMANTIC = CORE_ROOT / "templates/ecommerce/semantic"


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
    if full:
        before, after = results["before"][bucket], results["after"][bucket]
        moved = moved_answers(before, after)
        # Kept for the review of an upgrade: each moved answer, before and after.
        write_snapshot(
            state / f"changes_{bucket}.json",
            {key: {"before": before[key], "after": after[key]} for key in moved},
        )
        print(
            f"anfra {' and '.join(map(engine_version, compared_pins()))}: "
            f"{len(before)} {bucket} answers compared, {len(moved)} differ"
        )
    results["version"] = stack.anfra("version", {})
    return results


def require_pinned_answers(upgrade: dict[str, Any], bucket: str) -> None:
    version = upgrade["version"]
    current = engine_version(compared_pins()[1])
    assert version["answer"]["version"] == current, version
    pins = json.loads(ANSWERS.read_text())
    after = upgrade["after"][bucket]
    if "before" in upgrade:
        moved = moved_answers(upgrade["before"][bucket], after)
        assert moved == pins["expected_changes"][bucket], (
            f"The previous anfra answers these differently; changes_{bucket}.json "
            "under .metrics_book/state/anfra-upgrade has both answers"
        )
    assert answer_digest(after) == pins[bucket]


def test_template_numbers_and_dates_survive_upgrade(upgrade: dict[str, Any]) -> None:
    require_pinned_answers(upgrade, "numbers")


def test_grouped_answers_match_approved_upgrade(upgrade: dict[str, Any]) -> None:
    require_pinned_answers(upgrade, "grouped")


def test_changed_pinned_number_is_refused(upgrade: dict[str, Any]) -> None:
    refuses_a_changed_answer(upgrade, "numbers")


def test_changed_pinned_grouped_answer_is_refused(upgrade: dict[str, Any]) -> None:
    refuses_a_changed_answer(upgrade, "grouped")


def refuses_a_changed_answer(upgrade: dict[str, Any], bucket: str) -> None:
    require_pinned_answers(upgrade, bucket)
    answers = deepcopy(upgrade["after"][bucket])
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
    changed = {**upgrade, "after": {bucket: answers}}
    with pytest.raises(AssertionError):
        require_pinned_answers(changed, bucket)
    # The pin alone refuses it too, where the previous engine does not run.
    changed.pop("before", None)
    with pytest.raises(AssertionError):
        require_pinned_answers(changed, bucket)
