"""Exercise explicit sweep selection and numeric warning approvals."""

import json
import shutil
import subprocess
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path

import pytest
from warning_sweep import DATES, month_grain_metrics, warning_sweep_mode

from metrics_book.semantic_rules.aml import AmlBlock, AmlField, read_repo

EXAMPLE = Path(__file__).parents[2] / "examples/ecommerce/semantic"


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


def example_dataset(name: str) -> tuple[AmlBlock, dict[str, AmlField]]:
    blocks = read_repo(EXAMPLE)
    [block] = [b for b in blocks if b.kind == "dataset" and b.name == name]
    definitions = {f"{f.model or b.name}.{f.name}": f for b in blocks for f in b.fields}
    definitions.update({f.name: f for f in block.fields if f.kind == "metric"})
    return block, definitions


@pytest.mark.parametrize(
    "dataset,metrics",
    [
        (
            "ecommerce_customers",
            {"cohort_retention_rate", "cohort_net_sales_retention_rate"},
        ),
        (
            "ecommerce_marketing",
            {
                "acquisition_cost_payback_period_in_months",
                "customer_lifetime_value_to_acquisition_cost_ratio",
            },
        ),
        ("ecommerce_sales", set()),
    ],
)
def test_the_joins_say_which_metrics_a_day_reaches_by_month(
    dataset: str, metrics: set[str]
) -> None:
    assert month_grain_metrics(*example_dataset(dataset)) == metrics


def test_a_join_by_day_ends_the_month_grain() -> None:
    block, definitions = example_dataset("ecommerce_marketing")
    cohorts = "fct_ecommerce_high_level__acquisition_cohorts"
    by_day = (cohorts, "x", DATES, "calendar_date", True, "one_way", ">")
    joined = replace(block, relationships=(*block.relationships, by_day))

    assert month_grain_metrics(joined, definitions) == set()


def test_membership_rejects_every_field_reaches_weakening() -> None:
    from warning_sweep import require_projection_membership

    observed = [["sales", "revenue", "returns.reason", "filter"]]
    require_projection_membership(observed, observed)
    with pytest.raises(AssertionError, match="warning projection"):
        require_projection_membership(observed, [])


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
    selected = warning_sample(
        candidates, "commit", full=warning_sweep_mode(mode, rotation)
    )
    assert len(selected) == len(candidates)
    assert selected == set(candidates)
    assert len(warning_sample(candidates, "commit")) < len(candidates)


def test_a_refused_scope_is_asked_again_one_metric_at_a_time() -> None:
    from warning_sweep import ask_alone_after_refusal

    asked: list[list[str]] = []

    def ask(metrics: list[str]) -> dict[str, int] | None:
        asked.append(metrics)
        if {"broken", "failing"} & set(metrics):
            return None
        return {metric: len(metric) for metric in metrics}

    answers = ask_alone_after_refusal(
        ["revenue", "broken", "orders", "failing", "units"], ask
    )
    assert answers == {
        "revenue": 7,
        "broken": None,
        "orders": 6,
        "failing": None,
        "units": 5,
    }
    # One refused scope, then each metric alone: every refusal but the first
    # names one metric, where halving refuses each half that holds one too.
    assert asked == [
        ["revenue", "broken", "orders", "failing", "units"],
        ["revenue"],
        ["broken"],
        ["orders"],
        ["failing"],
        ["units"],
    ]


def test_an_answered_scope_is_asked_once() -> None:
    from warning_sweep import ask_alone_after_refusal

    asked: list[list[str]] = []

    def ask(metrics: list[str]) -> dict[str, int]:
        asked.append(metrics)
        return {metric: len(metric) for metric in metrics}

    assert ask_alone_after_refusal(["revenue", "units"], ask) == {
        "revenue": 7,
        "units": 5,
    }
    assert asked == [["revenue", "units"]]


def test_a_metric_refused_alone_is_asked_once() -> None:
    from warning_sweep import ask_alone_after_refusal

    asked: list[list[str]] = []

    def ask(metrics: list[str]) -> None:
        asked.append(metrics)

    assert ask_alone_after_refusal(["broken"], ask) == {"broken": None}
    assert asked == [["broken"]]


def test_an_empty_scope_is_refused_before_asking() -> None:
    from warning_sweep import ask_alone_after_refusal

    def ask(metrics: list[str]) -> None:
        raise AssertionError(f"asked for {metrics}")

    with pytest.raises(ValueError, match="at least one metric"):
        ask_alone_after_refusal([], ask)


def test_known_refusals_are_each_asked_alone_beside_one_scope() -> None:
    from warning_sweep import ask_around_known_refusals

    asked: list[list[str]] = []

    def ask(metrics: list[str]) -> dict[str, int] | None:
        asked.append(metrics)
        if {"broken", "failing"} & set(metrics):
            return None
        return {metric: len(metric) for metric in metrics}

    answers = ask_around_known_refusals(
        ["revenue", "broken", "orders", "failing", "units"],
        frozenset({"broken", "failing"}),
        ask,
    )
    assert answers == {
        "revenue": 7,
        "broken": None,
        "orders": 6,
        "failing": None,
        "units": 5,
    }
    # No scope that only repeats a refusal: 1 + k requests, each refusal alone.
    assert asked == [["revenue", "orders", "units"], ["broken"], ["failing"]]


def test_a_known_refusal_that_answers_is_kept() -> None:
    from warning_sweep import ask_around_known_refusals

    asked: list[list[str]] = []

    def ask(metrics: list[str]) -> dict[str, int] | None:
        asked.append(metrics)
        if "failing" in metrics:
            return None
        return {metric: len(metric) for metric in metrics}

    # A sibling field refused "broken"; this field answers it, and refuses a
    # metric no sibling refused, which is then asked alone like any other.
    answers = ask_around_known_refusals(
        ["revenue", "broken", "failing"], frozenset({"broken"}), ask
    )
    assert answers == {"revenue": 7, "broken": 6, "failing": None}
    assert asked == [["revenue", "failing"], ["revenue"], ["failing"], ["broken"]]


def test_no_known_refusal_asks_as_ask_alone_after_refusal() -> None:
    from warning_sweep import ask_around_known_refusals

    asked: list[list[str]] = []

    def ask(metrics: list[str]) -> dict[str, int]:
        asked.append(metrics)
        return {metric: len(metric) for metric in metrics}

    assert ask_around_known_refusals(["revenue", "units"], frozenset(), ask) == {
        "revenue": 7,
        "units": 5,
    }
    assert asked == [["revenue", "units"]]


STUB_ENGINE = """
import { writeFileSync } from 'node:fs';
const shown = [], compiled = [];
process.on('exit', () =>
  writeFileSync('calls.json', JSON.stringify({shown, compiled})));
export const createSemanticEngine = () => ({
  show: async ({dataset}) => {
    shown.push(dataset);
    return {object: {name: dataset}};
  },
  compile: async (request) => {
    compiled.push(request);
    throw new Error('the projection compiles nothing');
  },
});
"""

# Reaches unless the field is `ignored.*`; cannot decide `unread.*`.
STUB_QUERY = """
export function filterReaches(definition, relationships, dimensions, metric, field) {
  if (field.startsWith('unread.')) return undefined;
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


def test_projection_reads_each_dataset_once_and_compiles_nothing(
    tmp_path: Path,
) -> None:
    from warning_sweep import run_projection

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
    assert record == {"shown": ["sales", "returns"], "compiled": []}
    assert result.decisions == 12
    # An ignored filter warns as filter and breakdown; a reached one does not.
    assert result.rows == [row for row in observed if row[2] == "ignored.reason"]


def test_projection_leaves_out_a_pair_it_cannot_decide(tmp_path: Path) -> None:
    from warning_sweep import require_projection_membership, run_projection

    observed = [
        ["sales", "revenue", "ignored.reason", "filter"],
        ["sales", "revenue", "unread.reason", "filter"],
    ]
    metadata = {"sales": {"relationships": [], "dimensions": []}}
    result = run_projection(projection_api(tmp_path), observed, metadata)
    assert result.rows == observed[:1]
    assert result.decisions == 2
    # The api warns nothing for it, so an observed warning there fails.
    with pytest.raises(AssertionError, match=r"unread\.reason"):
        require_projection_membership(observed, result.rows)


def test_projection_every_field_reaches_mutation_is_rejected(
    tmp_path: Path,
) -> None:
    from warning_sweep import require_projection_membership, run_projection

    anchor = ["sales", "revenue", "ignored.reason", "filter"]
    metadata = {"sales": {"relationships": [], "dimensions": []}}
    honest = run_projection(projection_api(tmp_path), [anchor], metadata)
    require_projection_membership([anchor], honest.rows)
    weakened = run_projection(
        projection_api(tmp_path), [anchor], metadata, every_field_reaches=True
    )
    with pytest.raises(AssertionError, match="warning projection"):
        require_projection_membership([anchor], weakened.rows)


def test_projection_deadline_names_the_timeout() -> None:
    from warning_sweep import run_projection

    def run(stdin: str, timeout: float) -> str:
        assert timeout == 1
        raise subprocess.TimeoutExpired(["node"], timeout)

    with pytest.raises(AssertionError, match="2 warned rows did not finish within 1"):
        run_projection(run, [["a", "b", "c", "filter"]] * 2, {}, deadline_seconds=1)


@pytest.mark.parametrize("test", ["test_warning_oracle", "test_parent_copy_oracle"])
def test_oracle_parts_cover_every_dataset_with_a_metric_once(test: str) -> None:
    from e2e_selection import CASE_GROUPS, ORACLE_DATASETS, case_groups
    from test_semantic_filters import SEMANTIC

    from metrics_book.semantic_rules.aml import read_repo

    blocks = read_repo(SEMANTIC)
    measured = {
        b.name
        for b in blocks
        if b.kind == "dataset" and any(f.kind == "metric" for f in b.fields)
    }
    groups = case_groups("main_semantic", test)
    parts = [ORACLE_DATASETS[group][test] for group in groups]
    # Each of the case's stacks asks its own datasets, and no dataset twice.
    assert len(groups) > 1
    assert all(test in CASE_GROUPS[group][1] for group in groups)
    assert sorted(d for part in parts for d in part) == sorted(measured)
    assert {group for group, tests in ORACLE_DATASETS.items() if test in tests} == set(
        groups
    )


def test_an_uncut_case_keeps_one_group() -> None:
    from e2e_selection import case_groups, oracle_datasets, split_case_group

    assert case_groups("main_semantic", "test_warning_shapes_oracle") == (
        "main_semantic_oracles",
    )
    assert case_groups("main_semantic", "test_filtered_rates_match_marts") == (
        "main_semantic",
    )
    assert split_case_group("main_semantic", "test_warning_oracle") == (
        "main_semantic_oracles"
    )
    assert (
        oracle_datasets("main_semantic_oracles", "test_warning_shapes_oracle") is None
    )
    assert oracle_datasets("sample", "test_warning_oracle") is None


def test_the_last_part_combines_every_part(tmp_path: Path) -> None:
    from warning_sweep import combine_parts

    parts = ["a", "b", "c"]
    assert combine_parts(tmp_path, "b", parts, [["b1"], ["b2"]]) is None
    assert combine_parts(tmp_path, "a", parts, [["a1"]]) is None
    # Mutation: a pin over one part's rows would check less than the sweep.
    assert combine_parts(tmp_path, "c", parts, []) == [["a1"], ["b1"], ["b2"]]


def test_one_part_combines_alone(tmp_path: Path) -> None:
    from warning_sweep import combine_parts

    assert combine_parts(tmp_path, "whole", ["whole"], [["x"]]) == [["x"]]


def test_a_part_refuses_rows_an_earlier_run_left(tmp_path: Path) -> None:
    from warning_sweep import combine_parts

    # Recheck L3: an earlier run under the same id wrote part a, and its rows
    # would combine with this run's.
    assert combine_parts(tmp_path, "a", ["a", "b"], [["old"]]) is None
    with pytest.raises(RuntimeError, match="earlier run under the same"):
        combine_parts(tmp_path, "a", ["a", "b"], [["new"]])


def test_a_full_sweep_refuses_a_run_without_every_part(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from warning_sweep import require_every_part, run_groups

    every = ["a_duckdb", "b_duckdb", "c_duckdb", "other_duckdb"]
    # mb check lists the groups of the run, after --only.
    monkeypatch.setenv("MB_E2E_RUN_GROUPS", "a_duckdb,c_duckdb")
    monkeypatch.setenv("MB_E2E_CHECK_GROUP", "a_duckdb")
    assert run_groups(every) == ["a_duckdb", "c_duckdb"]
    with pytest.raises(AssertionError, match=r"leaves out \['b'\]"):
        require_every_part(["a", "b", "c"], "duckdb", run_groups(every))
    monkeypatch.setenv("MB_E2E_RUN_GROUPS", "a_duckdb,b_duckdb,c_duckdb")
    require_every_part(["a", "b", "c"], "duckdb", run_groups(every))
    # A part runs on its own warehouse: another warehouse's group is not it.
    with pytest.raises(AssertionError, match=r"leaves out \['a', 'b', 'c'\]"):
        require_every_part(["a", "b", "c"], "postgres", run_groups(every))
    # By hand: one --e2e-group is a run of that group alone.
    monkeypatch.delenv("MB_E2E_RUN_GROUPS")
    with pytest.raises(AssertionError, match=r"leaves out \['b', 'c'\]"):
        require_every_part(["a", "b", "c"], "duckdb", run_groups(every))
    # Without --e2e-group, every group runs in one pytest.
    monkeypatch.delenv("MB_E2E_CHECK_GROUP")
    require_every_part(["a", "b", "c"], "duckdb", run_groups(every))


def test_every_oracle_part_is_a_group_a_full_run_holds(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The real names: a stack's group is the part, the run's is the e2e
    group with its warehouse. A full sweep by hand runs every part."""
    from e2e_selection import GROUP_SECONDS, ORACLE_DATASETS
    from warning_sweep import require_every_part, run_groups

    monkeypatch.delenv("MB_E2E_RUN_GROUPS", raising=False)
    monkeypatch.delenv("MB_E2E_CHECK_GROUP", raising=False)
    for oracle in ("test_warning_oracle", "test_parent_copy_oracle"):
        parts = [group for group, tests in ORACLE_DATASETS.items() if oracle in tests]
        assert len(parts) > 1, oracle
        require_every_part(parts, "duckdb", run_groups(GROUP_SECONDS))
        monkeypatch.setenv("MB_E2E_CHECK_GROUP", f"{parts[0]}_duckdb")
        with pytest.raises(AssertionError, match="leaves out"):
            require_every_part(parts, "duckdb", run_groups(GROUP_SECONDS))
        monkeypatch.delenv("MB_E2E_CHECK_GROUP")


def test_approved_target_breakdowns_must_still_be_observed() -> None:
    from warning_sweep import (
        APPROVED_TARGET_BREAKDOWNS,
        require_approved_target_breakdowns,
    )

    assert len(APPROVED_TARGET_BREAKDOWNS) == 3
    observed = [
        [*pair, False, True, "target_not_split"] for pair in APPROVED_TARGET_BREAKDOWNS
    ]
    require_approved_target_breakdowns(observed, "ecommerce_customers")
    # Another dataset has none to observe.
    require_approved_target_breakdowns([], "ecommerce_sales")
    # An approved pair no longer warned, or no longer moved, fails the sweep.
    for changed in ([False, False], [True, True]):
        rows = [[*observed[0][:4], *changed, ""], *observed[1:]]
        with pytest.raises(AssertionError):
            require_approved_target_breakdowns(rows, "ecommerce_customers")


def test_accepted_reasons_leave_a_moved_warning_explained() -> None:
    from warning_sweep import APPROVED_TARGET_BREAKDOWNS, unexplained_observation

    pair = sorted(APPROVED_TARGET_BREAKDOWNS)[0]
    for reason in ("target_not_split", "empty_count", "scope_context"):
        assert not unexplained_observation([*pair, False, True, reason], False)
    # Moved and warned with no reason, or another reason, is unexplained.
    for reason in ("", "counterfactual_moved"):
        assert unexplained_observation([*pair, False, True, reason], False)
    # A coarse filter is never odd unless explicitly unexplained.
    assert not unexplained_observation([*pair, False, True, "shared_key"], True)
    assert unexplained_observation([*pair, True, False, "unexplained"], False)
