"""Accept only the explicitly approved historical answer additions."""

import json
import os
import subprocess
import time
from copy import deepcopy
from pathlib import Path
from typing import Any
from unittest.mock import Mock

import pytest
from anfra_upgrade_support import (
    BASELINE_COMPOSE,
    DISPATCH_SCRIPT,
    GROUPED_SCRIPT,
    VERSION_PROBE,
    capture_snapshot,
    grouped_snapshot,
    read_snapshot_batch,
    snapshot_batch_timeout,
)
from test_anfra_upgrade import QUERIES, matches_expected_changes

from metrics_book.semantic_rules.golden import read_golden


def test_version_probe_reads_the_native_engine_responses() -> None:
    transport = """
const replies = new Map([
  ['http://historical:7878/api/core.version', {version: '0.14.2'}],
  ['http://anfra:7878/api/core.version', {version: '0.25.1'}],
]);
globalThis.fetch = async (url) => Response.json(replies.get(url));
"""
    versions = subprocess.check_output(
        ["node", "--input-type=module", "-e", transport + VERSION_PROBE],
        input=json.dumps({"before": "historical", "after": "anfra"}),
        text=True,
        timeout=10,
    )
    assert json.loads(versions) == {"before": "0.14.2", "after": "0.25.1"}


def test_the_historical_engine_is_one_container_beside_several(
    tmp_path: Path,
) -> None:
    project = tmp_path / "project.yml"
    project.write_text(
        "services:\n  anfra:\n    image: current\n    deploy:\n"
        "      replicas: ${MB_HOST_ANFRA_PROCESSES:-1}\n"
        "networks: {query: {}}\nvolumes: {marts: {}, anfra_config: {}}\n"
    )
    baseline = tmp_path / "baseline.yml"
    baseline.write_text(
        BASELINE_COMPOSE.format(
            hostname="historical",
            project_compose=json.dumps(str(project)),
            image="baseline",
            labels="{}",
        )
    )
    # Reads the files only: compose refuses a named service with several here.
    rendered = subprocess.run(
        [
            *("docker", "compose", "--file", str(project), "--file", str(baseline)),
            *("config", "--format", "json"),
        ],
        check=False,
        env={**os.environ, "MB_HOST_ANFRA_PROCESSES": "4"},
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert rendered.returncode == 0, rendered.stderr
    services = json.loads(rendered.stdout)["services"]
    assert {name: one["deploy"]["replicas"] for name, one in services.items()} == {
        "anfra": 4,
        "historical": 1,
    }


@pytest.mark.parametrize("value", ["-1", "-1.000000000"])
def test_accepts_only_the_approved_day_and_value(value: str) -> None:
    before: dict[str, Any] = {
        "fields": ["day", "metric"],
        "records": [["2025-06-26", "2"]],
    }
    after = deepcopy(before)
    after["records"].append(["2025-06-27", value])
    assert matches_expected_changes(
        {"metric.day": {"before": before, "after": after}},
        {"metric.day": ["2025-06-27"]},
    )


@pytest.mark.parametrize(
    "case",
    [
        "existing_row",
        "extra_day",
        "wrong_value",
        "rounded",
        "fields",
        "missing",
        "extra",
    ],
)
def test_refuses_any_change_beyond_the_approved_addition(case: str) -> None:
    before: dict[str, Any] = {
        "fields": ["day", "metric"],
        "records": [["2025-06-26", "2"]],
    }
    after = deepcopy(before)
    after["records"].append(["2025-06-27", "-1"])
    changed = {"metric.day": {"before": before, "after": after}}
    if case == "existing_row":
        after["records"][0][1] = "3"
    elif case == "extra_day":
        after["records"].append(["2025-06-28", "-1"])
    elif case == "wrong_value":
        after["records"][1][1] = "0"
    elif case == "rounded":
        after["records"][1][1] = "-1.000000001"
    elif case == "fields":
        after["fields"][1] = "other"
    elif case == "missing":
        changed.clear()
    else:
        changed["other.day"] = {"before": before, "after": after}
    assert not matches_expected_changes(changed, {"metric.day": ["2025-06-27"]})


def test_pinned_answer_digest_refuses_a_planted_number() -> None:
    from anfra_upgrade_support import answer_digest

    answer = {"total": "1.000000001", "count": "2"}
    digest = answer_digest(answer)
    assert answer_digest(dict(reversed(list(answer.items())))) == digest
    answer["total"] = "1.000000002"
    assert answer_digest(answer) != digest


def test_dispatch_claims_work_in_order_without_waiting_for_a_batch() -> None:
    script = """
let unblockFirst;
const first = new Promise(resolve => { unblockFirst = resolve; });
let active = 0;
let peak = 0;
await dispatch([0, 1, 2, 3, 4, 5, 6], async index => {
  peak = Math.max(peak, ++active);
  if (index === 0) await first;
  if (index === 6) unblockFirst();
  await Promise.resolve();
  --active;
  return ["value", index];
});
if (peak !== 4) process.exitCode = 1;
"""
    result = subprocess.check_output(
        ["node", "--input-type=module", "-e", DISPATCH_SCRIPT + script], text=True
    )
    keys = [str(index) for index in range(7)]
    answer, failure = read_snapshot_batch(result, keys)
    assert failure is None
    assert list(answer) == keys
    assert list(answer.values()) == [["value", index] for index in range(7)]


def test_dispatch_reports_lowest_failed_index_and_stops_claiming_work() -> None:
    script = """
let failFirst;
const first = new Promise((_, reject) => { failFirst = reject; });
await dispatch([0, 1, 2, 3, 4, 5], async index => {
  if (index === 0) await first;
  if (index === 1) {
    failFirst();
    throw new Error();
  }
  return index;
});
"""
    result = subprocess.check_output(
        ["node", "--input-type=module", "-e", DISPATCH_SCRIPT + script], text=True
    )
    assert read_snapshot_batch(result, list("abcdef")) == ({"c": 2, "d": 3}, "a")
    with pytest.raises(AssertionError, match="Duplicate anfra snapshot query a"):
        read_snapshot_batch('{"records":[[0,1],[0,2]],"failed":null}', ["a"])


def test_dispatch_says_why_the_lowest_failed_query_failed() -> None:
    script = """
await dispatch([0, 1, 2], async (index, request) => {
  if (index === 1) throw new Error("anfra answered 500");
  if (index === 2) throw new Error("later failure");
  return index;
});
"""
    result = subprocess.check_output(
        ["node", "--input-type=module", "-e", DISPATCH_SCRIPT + script], text=True
    )
    assert json.loads(result)["reason"] == "Error: anfra answered 500"
    assert read_snapshot_batch(result, list("abc"))[1] == "b"


def test_a_failed_snapshot_names_the_query_and_the_reason(tmp_path: Path) -> None:
    stack = Mock()
    stack.compose.return_value = (
        '{"records":[[0,"1.0000"]],"failed":1,"reason":"TimeoutError"}'
    )
    queries = {key: {"query": key} for key in "ab"}
    with pytest.raises(
        AssertionError, match=r"anfra snapshot query failed: b \(TimeoutError\)"
    ):
        capture_snapshot(stack, tmp_path / "numbers.json", "anfra", "script", queries)


def test_snapshot_tracks_completed_queries_and_keeps_prior_stages(
    tmp_path: Path,
) -> None:
    stack = Mock()
    stack.compose.side_effect = [
        '{"records":[[1,"2.0000"],[0,null]],"failed":null}',
        '{"records":[[1,{"status":500}]],"failed":0}',
    ]
    queries = {key: {"query": key} for key in "abcd"}
    previous = tmp_path / "numbers.json"
    previous.write_text('{"total":"9.0000"}\n')
    path = tmp_path / "grouped.json"

    with pytest.raises(AssertionError, match="anfra snapshot query failed: c"):
        capture_snapshot(stack, path, "anfra", "query script", queries, batch_size=2)

    receipt = json.loads(path.with_suffix(".progress.json").read_text())
    assert receipt.pop("seconds") >= 0
    assert receipt == {"status": "failed", "expected": 4, "completed": 3}
    assert previous.read_text() == '{"total":"9.0000"}\n'
    assert not path.exists()
    assert [
        json.loads(call.kwargs["stdin"])["queries"]
        for call in stack.compose.call_args_list
    ] == [
        [{"query": "a"}, {"query": "b"}],
        [{"query": "c"}, {"query": "d"}],
    ]
    with pytest.raises(AssertionError, match="Unowned anfra snapshot endpoint"):
        capture_snapshot(stack, path, "anfra-before-unknown", "query script", queries)
    assert stack.compose.call_count == 2


def test_snapshot_batches_all_grouped_fields_and_keeps_numeric_batch_size(
    tmp_path: Path,
) -> None:
    stack = Mock()

    def answer(*arguments: str, stdin: str, timeout: float) -> str:
        assert arguments[:3] == ("exec", "-T", "api")
        assert 0 < timeout <= 180
        batch = json.loads(stdin)["queries"]
        return json.dumps({"records": list(enumerate(batch)), "failed": None})

    stack.compose.side_effect = answer
    grouped = grouped_snapshot(stack, "anfra", tmp_path / "grouped.json")
    assert len(grouped) == 519
    assert list(grouped) == [
        f"{request['dataset']}|{request['field']}" for request in grouped.values()
    ]
    assert [
        len(json.loads(call.kwargs["stdin"])["queries"])
        for call in stack.compose.call_args_list
    ] == [8] * 64 + [7]
    stack.compose.reset_mock()
    queries = {str(i): {"query": str(i)} for i in range(65)}
    assert capture_snapshot(stack, tmp_path / "numbers.json", "anfra", "", queries) == (
        queries
    )
    assert [
        len(json.loads(call.kwargs["stdin"])["queries"])
        for call in stack.compose.call_args_list
    ] == [64, 1]


@pytest.mark.parametrize(
    ("statuses", "delays"),
    [([500, 500], []), ([500, 200], []), ([503, 200], [250]), ([0, 200], [250])],
)
def test_grouped_retry_only_delays_transient_and_transport_failures(
    statuses: list[int], delays: list[int]
) -> None:
    transport = """
const calls = [];
const delays = [];
globalThis.setTimeout = (callback, delay) => {
  delays.push(delay);
  queueMicrotask(callback);
};
globalThis.fetch = async (url, options) => {
  if (url !== 'http://anfra:7878/api/core.query') throw new Error('wrong target');
  const status = statuses[calls.length];
  calls.push([status, options.body]);
  if (status === 0) throw new Error('unavailable');
  return Response.json({result: {fields: ['c', 'm'], records: [['a', '7']]}},
    {status});
};
"""
    script = GROUPED_SCRIPT.replace(
        "import {parseQueryResult} from '/app/apps/api/dist/semantic/parse.js';",
        "const parseQueryResult = value => value;",
    )
    fixture = f"const statuses = {json.dumps(statuses)};\n"
    report = "console.log(JSON.stringify({calls, delays}));"
    output = subprocess.check_output(
        [
            "node",
            "--input-type=module",
            "-e",
            fixture + transport + DISPATCH_SCRIPT + script + report,
        ],
        input=json.dumps(
            {
                "endpoint": "anfra",
                "queries": [{"dataset": "synthetic", "field": "d", "metrics": ["m"]}],
                "period": "2026-08",
            }
        ),
        text=True,
        timeout=10,
    )
    results, trace = output.splitlines()
    answers, failure = read_snapshot_batch(results, ["d"])
    assert failure is None
    expected: dict[str, Any] = {"status": statuses[-1]}
    if statuses[-1] == 200:
        expected.update(scope=["m"], records=[["a", "7"]])
    assert answers == {"d": {"m": expected}}
    measured = json.loads(trace)
    assert measured["delays"] == delays
    first, second = measured["calls"]
    assert [first[0], second[0]] == statuses
    assert first[1] == second[1]


def numeric_snapshot(replies: list[Any]) -> tuple[str, Any]:
    """Run the numeric snapshot script against an engine that answers each
    attempt with the next reply: a status and body, or 0 for a dropped
    connection."""
    transport = """
const calls = [];
const delays = [];
globalThis.setTimeout = (callback, delay) => {
  delays.push(delay);
  queueMicrotask(callback);
};
globalThis.fetch = async (url, options) => {
  if (url !== 'http://anfra:7878/api/core.query') throw new Error('wrong target');
  const [status, body] = replies[calls.length];
  calls.push([status, options.body]);
  if (status === 0) throw new Error('socket hang up');
  return typeof body === 'string'
    ? new Response(body, {status}) : Response.json(body, {status});
};
"""
    script = QUERIES.replace(
        'import { parseQueryResult } from "/app/apps/api/dist/semantic/parse.js";',
        "const parseQueryResult = value => value;",
    )
    output = subprocess.check_output(
        [
            "node",
            "--input-type=module",
            "-e",
            f"const replies = {json.dumps(replies)};\n"
            + transport
            + DISPATCH_SCRIPT
            + script
            + "console.log(JSON.stringify({calls, delays}));",
        ],
        input=json.dumps(
            {"endpoint": "anfra", "queries": [{"dataset": "d", "query": "q"}]}
        ),
        text=True,
        timeout=10,
    )
    results, trace = output.splitlines()
    measured = json.loads(trace)
    assert len({body for _, body in measured["calls"]}) == 1
    return results, measured


NUMBERS = {"result": {"fields": ["m"], "records": [["7"]]}, "columns": []}
SIDECAR_RESET = {"error": {"code": "internal_server_error", "message": "reset"}}


@pytest.mark.parametrize(
    "first",
    [
        [0, None],
        [429, {"error": {"code": "rate_limited"}}],
        [500, SIDECAR_RESET],
        [502, "<html>bad gateway</html>"],
        [503, {"error": {"code": "sidecar_unavailable"}}],
        [504, "gateway timeout"],
    ],
)
def test_numeric_snapshot_asks_again_after_a_transient_failure(first: Any) -> None:
    results, measured = numeric_snapshot([first, [200, NUMBERS]])
    answers, failure = read_snapshot_batch(results, ["n"])
    assert failure is None
    assert answers == {"n": {"fields": ["m"], "columns": [], "records": [["7"]]}}
    assert [status for status, _ in measured["calls"]] == [first[0], 200]
    assert measured["delays"] == [250]


@pytest.mark.parametrize(
    ("replies", "reason"),
    [
        (
            [[500, SIDECAR_RESET]] * 3,
            "Error: Numeric snapshot refused: 500 internal_server_error",
        ),
        ([[0, None]] * 3, "Error: Numeric snapshot transport failure: "),
        (
            [[400, {"error": {"code": "query_invalid"}}]],
            "Error: Numeric snapshot refused: 400 query_invalid",
        ),
        (
            [[422, {"error": {"code": "query_failed"}}]],
            "Error: Numeric snapshot refused: 422 query_failed",
        ),
        ([[200, {**NUMBERS, "has_more": True}]], "Error: Truncated numeric snapshot"),
        ([[200, "{not json"]], "Error: Unreadable numeric snapshot: 200"),
    ],
)
def test_numeric_snapshot_names_why_it_has_no_answer(
    replies: list[Any], reason: str
) -> None:
    results, measured = numeric_snapshot(replies)
    assert read_snapshot_batch(results, ["n"]) == ({}, "n")
    assert json.loads(results)["reason"].startswith(reason)
    # A refusal or a truncated answer is never asked again; only a transient
    # failure is, at most three times in all.
    assert len(measured["calls"]) == len(replies)


def grouped_matrix(metrics: list[str], refused: list[str], fail_once: str) -> Any:
    """Run the grouped script against an engine that refuses `refused` in any
    batch with 500 and fails the batch `fail_once` once with 500."""
    transport = """
const batches = [];
globalThis.setTimeout = (callback) => queueMicrotask(callback);
globalThis.fetch = async (url, options) => {
  const query = JSON.parse(options.body).query;
  const metrics = query.match(/measures \\{([^}]*)\\}/)[1].split(', ');
  const batch = metrics.join(',');
  const seen = batches.includes(batch);
  batches.push(batch);
  if (metrics.some(metric => refused.includes(metric))
      || (batch === failOnce && !seen))
    return Response.json({error: 'refused'}, {status: 500});
  return Response.json({result: {fields: ['c', ...metrics],
    records: [['x', ...metrics.map(metric => `${metric}1`)]]}});
};
"""
    script = GROUPED_SCRIPT.replace(
        "import {parseQueryResult} from '/app/apps/api/dist/semantic/parse.js';",
        "const parseQueryResult = value => value;",
    )
    fixture = (
        f"const refused = {json.dumps(refused)};\n"
        f"const failOnce = {json.dumps(fail_once)};\n"
    )
    output = subprocess.check_output(
        [
            "node",
            "--input-type=module",
            "-e",
            fixture
            + transport
            + DISPATCH_SCRIPT
            + script
            + "console.log(JSON.stringify(batches));",
        ],
        input=json.dumps(
            {
                "endpoint": "anfra",
                "queries": [{"dataset": "synthetic", "field": "d", "metrics": metrics}],
                "period": "2026-08",
            }
        ),
        text=True,
        timeout=10,
    )
    results, batches = output.splitlines()
    answers, failure = read_snapshot_batch(results, ["d"])
    assert failure is None
    return answers["d"], json.loads(batches)


def test_grouped_split_retries_a_refusal_only_for_one_metric() -> None:
    answers, batches = grouped_matrix(["a", "b", "c", "d"], ["c"], "")
    # The batches, and so every answer's scope, are the ones the pin approves.
    assert answers == {
        "a": {"status": 200, "scope": ["a", "b"], "records": [["x", "a1"]]},
        "b": {"status": 200, "scope": ["a", "b"], "records": [["x", "b1"]]},
        "c": {"status": 500},
        "d": {"status": 200, "scope": ["d"], "records": [["x", "d1"]]},
    }
    # A refused batch splits at once; the refused metric alone is asked twice.
    assert batches == ["a,b,c,d", "a,b", "c,d", "c", "c", "d"]


def test_grouped_batch_failing_without_a_refusal_answers_as_one_batch() -> None:
    answers, batches = grouped_matrix(["a", "b"], [], "a,b")
    assert answers == {
        "a": {"status": 200, "scope": ["a", "b"], "records": [["x", "a1"]]},
        "b": {"status": 200, "scope": ["a", "b"], "records": [["x", "b1"]]},
    }
    assert batches == ["a,b", "a", "b", "a,b"]


def test_completed_snapshot_preserves_cells_and_reports_expected_count(
    tmp_path: Path,
) -> None:
    stack = Mock()
    stack.compose.return_value = json.dumps(
        {
            "records": [[1, {"status": 500}], [0, ["2026-01-01", "2.0000", None]]],
            "failed": None,
        }
    )
    path = tmp_path / "grouped.json"
    endpoint = "anfra-before-" + "a" * 12 + "-" + "b" * 32
    answer = capture_snapshot(
        stack, path, endpoint, "script", {"day": {}, "refusal": {}}
    )
    assert answer == {"day": ["2026-01-01", "2.0000", None], "refusal": {"status": 500}}
    assert json.loads(path.read_text()) == answer
    progress = json.loads(path.with_suffix(".progress.json").read_text())
    assert progress.pop("seconds") >= 0
    assert progress == {"status": "complete", "expected": 2, "completed": 2}
    assert json.loads(stack.compose.call_args.kwargs["stdin"])["endpoint"] == endpoint


def test_template_golden_caller_uses_canonical_bounded_capture(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    import test_semantic_filters as golden

    entries = read_golden(golden.SEMANTIC)[0][:2]
    assert len(entries) == 2
    monkeypatch.setattr(golden, "read_golden", lambda _: (entries, []))
    monkeypatch.setattr(golden, "FULL_WARNING_SWEEP", False)
    stack = Mock(warehouse="duckdb")
    stack.compose.return_value = json.dumps(
        {
            "records": [[i, {"records": entries[i]["expected"]}] for i in (1, 0)],
            "failed": None,
        }
    )

    golden.test_existing_template_goldens(stack, tmp_path)

    execution = stack.compose.call_args
    stack.compose.assert_called_once()
    assert execution.args[:3] == ("exec", "-T", "api")
    assert "async function dispatch" in execution.args[-1]
    request = json.loads(execution.kwargs["stdin"])
    assert request["endpoint"] == "anfra"
    assert request["queries"] == [
        {"dataset": entry["dataset"], "query": entry["aql"]} for entry in entries
    ]
    assert 0 < request["timeoutMs"] < execution.kwargs["timeout"] * 1000


@pytest.mark.parametrize("expired", [False, True])
def test_snapshot_timeout_keeps_only_failed_progress(
    expired: bool, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    deadline = time.monotonic() + (121 if expired else 180)
    monkeypatch.setenv("MB_E2E_DEADLINE", str(deadline))
    stack = Mock()
    stack.compose.side_effect = subprocess.TimeoutExpired("docker compose exec", 60)
    path = tmp_path / "numbers.json"
    path.write_text('{"stale":[]}' + "\n")

    with pytest.raises(TimeoutError, match=r"stack cleanup|subprocess timed out"):
        capture_snapshot(stack, path, "anfra", "script", {"fresh": {}})

    if expired:
        stack.compose.assert_not_called()
    else:
        stack.compose.assert_called_once()
        assert 0 < stack.compose.call_args.kwargs["timeout"] <= 60
    assert not path.exists()
    progress = json.loads(path.with_suffix(".progress.json").read_text())
    assert progress.pop("seconds") >= 0
    assert progress == {"status": "failed", "expected": 1, "completed": 0}


def test_snapshot_batch_deadline_aborts_an_inflight_request() -> None:
    script = """
globalThis.fetch = (_url, options) => new Promise((resolve, reject) => {
  const fallback = setTimeout(() => resolve('unguarded request'), 1000);
  options.signal?.addEventListener('abort', () => {
    clearTimeout(fallback);
    reject(options.signal.reason);
  }, {once:true});
});
await dispatch([0], (_, request) => request('http://anfra.invalid', {}), 10);
"""
    output = subprocess.check_output(
        ["node", "--input-type=module", "-e", DISPATCH_SCRIPT + script],
        text=True,
        timeout=10,
    )
    assert read_snapshot_batch(output, ["answer"]) == ({}, "answer")


@pytest.mark.parametrize("bucket", [None, "main_duckdb"])
def test_only_named_e2e_group_propagates_a_check_deadline(
    bucket: str | None,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    request: pytest.FixtureRequest,
) -> None:
    config_path = Path(__file__).with_name("conftest.py").resolve()
    e2e = request.config.pluginmanager.get_plugin(str(config_path))
    assert e2e is not None
    monkeypatch.setenv("MB_CHECK_DEADLINE_SECONDS", "180")
    monkeypatch.setenv("MB_E2E_DEADLINE", "stale")
    monkeypatch.delenv("MB_E2E_CHECK_GROUP", raising=False)
    monkeypatch.setenv("MB_E2E_RUN_ID", "fixture")
    controller = Mock(spec=pytest.Config, stash={}, args=[])
    controller.option = Mock(collectonly=True)
    controller.getoption.return_value = bucket
    controller.invocation_params = Mock(dir=tmp_path)
    e2e.pytest_configure(controller)
    node = Mock(workerinput={})
    e2e.pytest_configure_node(node)
    worker = Mock(stash={}, workerinput=node.workerinput)
    e2e.pytest_configure(worker)

    if bucket is None:
        assert "e2e_deadline" not in node.workerinput
        assert "MB_E2E_DEADLINE" not in os.environ
        assert snapshot_batch_timeout() == 180
    else:
        assert os.environ["MB_E2E_DEADLINE"] == node.workerinput["e2e_deadline"]
        assert 0 < snapshot_batch_timeout() <= 60
