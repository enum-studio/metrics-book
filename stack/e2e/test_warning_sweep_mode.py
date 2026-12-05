"""Exercise explicit sweep selection and numeric warning approvals."""

import json
import shutil
import subprocess
import time
from collections.abc import Callable
from pathlib import Path

import pytest
from warning_sweep import warning_sweep_mode


@pytest.mark.parametrize("value", ["", "FULL", "sample", "true"])
def test_refuses_unknown_sweep_mode(value: str) -> None:
    with pytest.raises(ValueError, match="MB_WARNING_SWEEP must be unset"):
        warning_sweep_mode(value)


@pytest.mark.parametrize(
    "mode,rotation,full",
    [
        (None, None, False),
        ("full", None, True),
        (None, "all", True),
    ],
)
def test_only_explicit_modes_select_full_sweep(
    mode: str | None, rotation: str | None, full: bool
) -> None:
    assert warning_sweep_mode(mode, rotation) is full


def test_membership_rejects_every_field_reaches_weakening() -> None:
    from warning_sweep import require_compile_membership

    observed = [["sales", "revenue", "returns.reason", "filter"]]
    require_compile_membership(observed, observed)
    with pytest.raises(AssertionError, match="compile projection"):
        require_compile_membership(observed, [])


def test_warning_identity_pin_rejects_same_count_substitution() -> None:
    from warning_sweep import warned_pairs_digest

    rows = [
        ["sales", "revenue", "orders.channel", "filter"],
        ["sales", "cost", "returns.reason", "breakdown"],
    ]
    assert (
        warned_pairs_digest(rows)
        == "b0ababb46db2e8c3f8c45379445b47008f942c0354f0a1ffa207dddaca84b1b1"
    )
    assert warned_pairs_digest(rows[::-1]) == warned_pairs_digest(rows)
    rows[1] = ["sales", "cost", "orders.channel", "breakdown"]
    assert (
        warned_pairs_digest(rows)
        != "b0ababb46db2e8c3f8c45379445b47008f942c0354f0a1ffa207dddaca84b1b1"
    )


def test_approved_warning_delta_keeps_the_previous_pin() -> None:
    from warning_sweep import APPROVED_COUNT_BREAKDOWNS

    assert len(APPROVED_COUNT_BREAKDOWNS) == 14
    assert all(
        row[0:2] == ("ecommerce_customers", "number_of_returning_customers")
        and row[3] == "breakdown"
        for row in APPROVED_COUNT_BREAKDOWNS
    )


@pytest.mark.parametrize(
    "case",
    [
        "valid",
        "null_total",
        "zero_total",
        "unknown_field",
        "metric",
        "filter",
        "nonzero",
        "null",
        "empty",
    ],
)
def test_only_approved_empty_count_breakdowns_explain_changed_totals(case: str) -> None:
    from warning_sweep import APPROVED_COUNT_BREAKDOWNS, approved_empty_count

    pair = next(iter(APPROVED_COUNT_BREAKDOWNS))
    rows: list[list[str | None]] = [["one", "0"], ["two", "0.000000000"]]
    if case == "unknown_field":
        pair = (
            *pair[:2],
            "fct_ecommerce_high_level__customer_lifetimes.unknown",
            pair[3],
        )
    elif case == "metric":
        pair = (pair[0], "other", *pair[2:])
    elif case == "filter":
        pair = (*pair[:3], "filter")
    elif case == "nonzero":
        rows[1][1] = "0.000000001"
    elif case == "null":
        rows[1][1] = None
    elif case == "empty":
        rows = []
    total = [None] if case == "null_total" else ["0"] if case == "zero_total" else ["5"]
    assert approved_empty_count(pair, total, rows) is (case in {"valid", "null_total"})


@pytest.mark.parametrize("mode,rotation", [("full", None), (None, "all")])
def test_full_modes_select_every_numeric_pair(
    mode: str | None, rotation: str | None
) -> None:
    from test_semantic_filters import SEMANTIC, warning_candidates, warning_sample

    from metrics_book.semantic_rules.aml import read_repo

    candidates = warning_candidates(read_repo(SEMANTIC))
    assert len(candidates) == 10_968
    selected = warning_sample(
        candidates, "commit", full=warning_sweep_mode(mode, rotation)
    )
    assert len(selected) == len(candidates)
    assert selected == set(candidates)
    assert len(warning_sample(candidates, "commit")) < len(candidates)


def test_halving_ends_at_a_metric_refused_alone() -> None:
    from warning_sweep import ask_in_halves

    asked: list[list[str]] = []

    def ask(metrics: list[str]) -> dict[str, int] | None:
        asked.append(metrics)
        if "broken" in metrics:
            return None
        return {metric: len(metric) for metric in metrics}

    answers = ask_in_halves(["revenue", "broken", "orders", "units"], ask)
    assert answers == {"revenue": 7, "broken": None, "orders": 6, "units": 5}
    assert asked == [
        ["revenue", "broken", "orders", "units"],
        ["revenue", "broken"],
        ["revenue"],
        ["broken"],
        ["orders", "units"],
    ]


def test_halving_refuses_an_empty_scope_before_asking() -> None:
    from warning_sweep import ask_in_halves

    def ask(metrics: list[str]) -> None:
        raise AssertionError(f"asked for {metrics}")

    with pytest.raises(ValueError, match="at least one metric"):
        ask_in_halves([], ask)


STUB_ENGINE = """
export const createSemanticEngine = () => ({
  show: async ({dataset}) => ({object: {name: dataset}}),
});
"""

# Records each compile and the most compiles in flight at once.
STUB_QUERY = """
import { writeFileSync } from 'node:fs';
const calls = [];
let open = 0, most = 0;
process.on('exit', () =>
  writeFileSync('calls.json', JSON.stringify({calls, most})));
export async function compileWarningDecision(engine, dataset, metric, field) {
  if (field === 'hangs.forever') return new Promise(() => {});
  calls.push([dataset, metric, field]);
  most = Math.max(most, ++open);
  await new Promise((done) => setTimeout(done, 20));
  open--;
  return !field.startsWith('ignored.');
}
export const metricSources = () =>
  ({models: new Set(), regrouped: false, overrides: false});
export const fanOutOnPath = () => null;
"""


def projection_api(tmp_path: Path) -> Callable[[str, float], str]:
    node = shutil.which("node")
    assert node, "the projection tests run node, as the api container does"
    for name, source in [
        ("semantic/engine.js", STUB_ENGINE),
        ("services/query.js", STUB_QUERY),
    ]:
        (tmp_path / "dist" / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / "dist" / name).write_text(source)

    def run(stdin: str, timeout: float) -> str:
        done = subprocess.run(
            [node, "--input-type=module", "-"],
            cwd=tmp_path,
            input=stdin,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        assert done.returncode == 0, done.stderr
        return done.stdout

    return run


def test_projection_compiles_each_decision_once_two_at_a_time(
    tmp_path: Path,
) -> None:
    from warning_sweep import COMPILES_IN_FLIGHT, run_projection

    observed = [
        [dataset, metric, field, kind]
        for dataset in ("sales", "returns")
        for metric in ("revenue", "orders", "units")
        for field in ("ignored.reason", "kept.country")
        for kind in ("filter", "breakdown")
    ]
    metadata = {
        dataset: {"relationships": [], "dimensions": []}
        for dataset in ("sales", "returns")
    }
    result = run_projection(projection_api(tmp_path), observed, metadata)
    record = json.loads((tmp_path / "calls.json").read_text())
    # Each distinct dataset, metric and field compiles exactly once.
    assert sorted(record["calls"]) == sorted(
        [list(triple) for triple in {tuple(row[:3]) for row in observed}]
    )
    assert record["most"] == COMPILES_IN_FLIGHT == 2
    assert result.decisions == 12
    # An ignored filter warns as filter and breakdown; a reached one does not.
    assert result.rows == [row for row in observed if row[2] == "ignored.reason"]


def test_projection_every_field_reaches_mutation_still_compiles(
    tmp_path: Path,
) -> None:
    from warning_sweep import require_compile_membership, run_projection

    anchor = ["sales", "revenue", "ignored.reason", "filter"]
    metadata = {"sales": {"relationships": [], "dimensions": []}}
    honest = run_projection(projection_api(tmp_path), [anchor], metadata)
    require_compile_membership([anchor], honest.rows)
    weakened = run_projection(
        projection_api(tmp_path), [anchor], metadata, every_field_reaches=True
    )
    record = json.loads((tmp_path / "calls.json").read_text())
    assert record["calls"] == [anchor[:3]]
    with pytest.raises(AssertionError, match="compile projection"):
        require_compile_membership([anchor], weakened.rows)


def test_projection_stops_itself_at_its_deadline(tmp_path: Path) -> None:
    from warning_sweep import run_projection

    observed = [
        ["sales", "revenue", "kept.country", "filter"],
        ["sales", "revenue", "hangs.forever", "filter"],
    ]
    metadata = {"sales": {"relationships": [], "dimensions": []}}
    started = time.monotonic()
    with pytest.raises(AssertionError, match="passed its 1 s deadline with 1 of 2"):
        run_projection(projection_api(tmp_path), observed, metadata, deadline_seconds=1)
    assert time.monotonic() - started < 30


def test_projection_backstop_names_the_timeout() -> None:
    from warning_sweep import run_projection

    def run(stdin: str, timeout: float) -> str:
        assert timeout == 61
        raise subprocess.TimeoutExpired(["node"], timeout)

    with pytest.raises(AssertionError, match="2 warned rows did not finish within 61"):
        run_projection(run, [["a", "b", "c", "filter"]] * 2, {}, deadline_seconds=1)
