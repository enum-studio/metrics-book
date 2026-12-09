"""semantic.unique_source_other_fact predicts the fact unique() lists by a shared
dimension, and warns when the metric reads another one."""

from pathlib import Path

from metrics_book.semantic_rules.__main__ import RULE_SETS
from metrics_book.semantic_rules.aml import AmlBlock, read_repo
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.unique_source import (
    unique_readings,
    unique_source_warnings,
)

from .semantic_rules_support import write_files
from .unique_source_support import (
    AVERAGE,
    CASES,
    CHANNELS,
    DATES,
    LINES,
    MODELS,
    ORDERS,
    ORDERS_CHANNEL,
    ORDERS_DATE,
    SPEND,
    SPEND_DATE,
    TARGETS,
    Case,
    files,
    join,
)


def blocks(tmp_path: Path, cases: dict[str, Case] = CASES) -> tuple[AmlBlock, ...]:
    return read_repo(write_files(tmp_path / "semantic", files(cases)))


def warnings(tmp_path: Path, cases: dict[str, Case] = CASES) -> list[Problem]:
    found = blocks(tmp_path, cases)
    return list(unique_source_warnings(tmp_path / "semantic", found))


def value(problem: Problem) -> dict[str, object]:
    assert isinstance(problem.value, dict)
    return problem.value


def test_each_shape_predicts_the_fact_anfra_lists(tmp_path: Path) -> None:
    predicted = {
        reading.dataset.name: reading.ranked[0]
        for reading in unique_readings(blocks(tmp_path))
        if reading.field.name == "average_daily_spend"
    }
    assert predicted == {name: case.source for name, case in CASES.items()}


def test_a_tie_is_broken_by_models_order_and_warns(tmp_path: Path) -> None:
    (found,) = [
        w
        for w in warnings(tmp_path)
        if w.name == "orders_listed_first.average_daily_spend"
    ]
    assert found.code == "semantic.unique_source_other_fact"
    assert found.severity == "warning"
    assert found.field == "definition"
    assert found.name == "orders_listed_first.average_daily_spend"
    assert found.what == (
        f"metric average_daily_spend: by {CHANNELS}, unique({DATES}.calendar_date) "
        f"lists the rows of {ORDERS}, not {SPEND}"
    )
    assert found.value == {
        "dataset": "orders_listed_first",
        "breakdowns": [CHANNELS],
        "unique": [f"{DATES}.calendar_date"],
        "lists": ORDERS,
        "own": [SPEND],
        "candidates": [ORDERS, SPEND],
    }
    assert found.rule.startswith("Broken down by a dimension several facts share")
    assert found.suggestion == (
        "Add | with_relationships(relationship("
        f"{ORDERS_CHANNEL}, false), relationship({ORDERS_DATE}, false)) to the "
        f"definition, or start it with {SPEND} | group({DATES}.calendar_date) "
        "to list the fact's own rows"
    )


def test_only_the_shapes_that_list_another_fact_warn(tmp_path: Path) -> None:
    assert sorted(
        (value(w)["dataset"], value(w)["lists"]) for w in warnings(tmp_path)
    ) == [
        ("chain_union", ORDERS),
        ("orders_listed_first", ORDERS),
        ("orders_listed_first", ORDERS),
        ("orders_listed_first_two_way", ORDERS),
        ("targets_with_dates", TARGETS),
        ("targets_with_dates_ge", TARGETS),
        ("targets_with_dates_le", TARGETS),
        ("targets_with_dates_ne", TARGETS),
        ("targets_with_dates_one", TARGETS),
    ]


def test_a_closer_fact_wins_over_one_listed_first(tmp_path: Path) -> None:
    (reading,) = [
        r
        for r in unique_readings(blocks(tmp_path))
        if r.dataset.name == "lines_listed_first"
    ]
    assert reading.ranked == (SPEND, ORDERS, LINES)
    assert reading.reads == (SPEND,)


def test_the_suggested_pin_and_group_form_silence_it(tmp_path: Path) -> None:
    readings = {
        r.field.name: r
        for r in unique_readings(blocks(tmp_path))
        if r.dataset.name == "orders_listed_first"
    }
    # The pinned metric is the warning's own suggestion applied.
    assert readings["pinned_daily_spend"].ranked == (SPEND,)
    assert "grouped_daily_spend" not in readings
    # A fact's own column lists the fact's own rows.
    assert "own_days_spend" not in readings
    assert {
        w.name
        for w in warnings(tmp_path)
        if value(w)["dataset"] == "orders_listed_first"
    } == {
        "orders_listed_first.average_daily_spend",
        "orders_listed_first.filtered_daily_spend",
    }


def test_a_filter_naming_the_other_fact_does_not_silence_it(tmp_path: Path) -> None:
    """anfra lists the same fact with or without the where(), so a where() naming
    the fact it lists is not the metric reading it."""
    readings = {
        r.field.name: r
        for r in unique_readings(blocks(tmp_path))
        if r.dataset.name == "orders_listed_first"
    }
    assert readings["filtered_daily_spend"].reads == (SPEND,)


def test_a_chain_counts_each_shared_join_once(tmp_path: Path) -> None:
    (reading,) = [
        r for r in unique_readings(blocks(tmp_path)) if r.dataset.name == "chain_union"
    ]
    assert reading.ranked == (ORDERS, SPEND)


def test_one_finding_lists_every_breakdown(tmp_path: Path) -> None:
    regions = "dim_ecommerce_high_level__regions"
    root = write_files(
        tmp_path / "semantic",
        files({"orders_listed_first": CASES["orders_listed_first"]}),
    )
    (root / f"models/{regions}.model.aml").write_text(
        MODELS[CHANNELS].replace(CHANNELS, regions).replace("channel", "region")
    )
    path = root / "datasets/orders_listed_first.dataset.aml"
    path.write_text(
        path.read_text()
        .replace("models: [", f"models: [{regions}, ")
        .replace(
            "  relationships: [\n",
            "  relationships: [\n"
            f"    relationship({ORDERS}.channel > {regions}.region, true, 'one_way'),\n"
            f"    relationship({SPEND}.channel > {regions}.region, true, 'one_way'),\n",
        )
    )
    found = [
        w
        for w in unique_source_warnings(root, read_repo(root))
        if w.name == "orders_listed_first.average_daily_spend"
    ]
    assert len(found) == 1
    assert value(found[0])["breakdowns"] == [regions, CHANNELS]
    assert found[0].what.startswith(
        f"metric average_daily_spend: by {regions}, {CHANNELS}, unique("
    )


def test_a_dimension_one_fact_reaches_stays_silent(tmp_path: Path) -> None:
    cases = {name: CASES[name] for name in ("spend_only", "targets_without_dates")}
    assert warnings(tmp_path, cases) == []


def test_no_breakdown_stays_silent(tmp_path: Path) -> None:
    alone = Case([DATES, SPEND], [join(SPEND_DATE)], SPEND, {"a": AVERAGE})
    assert list(unique_readings(blocks(tmp_path, {"alone": alone}))) == []


def test_a_model_measure_is_checked_in_every_dataset_listing_its_model(
    tmp_path: Path,
) -> None:
    measure = (
        "  measure average_daily_spend_of_model {\n    label: 'Average'\n"
        f"    type: 'number'\n    definition: @aql {AVERAGE};;\n  }}\n}}\n"
    )
    root = write_files(
        tmp_path / "semantic",
        files(
            {
                name: CASES[name]
                for name in ("spend_listed_first", "orders_listed_first")
            }
        ),
    )
    (root / f"models/{SPEND}.model.aml").write_text(
        MODELS[SPEND].rstrip().removesuffix("}") + measure
    )
    found = list(unique_source_warnings(root, read_repo(root)))
    assert sorted((w.name, value(w)["dataset"]) for w in found) == [
        (f"{SPEND}.average_daily_spend_of_model", "orders_listed_first"),
        ("orders_listed_first.average_daily_spend", "orders_listed_first"),
        ("orders_listed_first.filtered_daily_spend", "orders_listed_first"),
    ]


def test_mb_check_runs_it_beside_the_other_warnings() -> None:
    assert unique_source_warnings in RULE_SETS
