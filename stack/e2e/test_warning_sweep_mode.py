"""Exercise explicit sweep selection and numeric warning approvals."""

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
