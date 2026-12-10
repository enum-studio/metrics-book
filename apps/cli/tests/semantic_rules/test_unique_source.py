"""semantic.unique_source_other_fact predicts the fact unique() lists by a shared
dimension, and warns when the metric reads another one."""

import re
from pathlib import Path

from metrics_book.conventions.model import Conventions
from metrics_book.semantic_rules.__main__ import RULE_SETS
from metrics_book.semantic_rules.aml import AmlBlock, read_repo
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.unique_source import (
    fact_test,
    unique_readings,
    unique_source_warnings,
)

from .semantic_rules_support import write_files
from .unique_source_support import (
    AVERAGE,
    CASES,
    CHANNEL_DAYS,
    CHANNEL_DAYS_CHANNEL,
    CHANNEL_DAYS_DATE,
    CHANNELS,
    CUSTOMERS,
    CUSTOMERS_REGION,
    DATES,
    DATES_TARGETS_ONE,
    FISCAL,
    FLIGHT_AVERAGE,
    FLIGHTS,
    FLIGHTS_CHANNEL,
    IN_FORCE,
    LINES,
    MARKETS,
    MODELS,
    NO_PIN_FORM,
    ORDER_JOINS,
    ORDERS,
    ORDERS_CHANNEL,
    ORDERS_DATE,
    ORDERS_IN_WINDOW,
    PERIODS,
    PROMOTIONS,
    PROMOTIONS_CHANNEL,
    PROMOTIONS_DATE,
    PROMOTIONS_DATE_GE,
    REGIONS,
    RETURNS,
    RETURNS_DATE,
    RETURNS_ORDER,
    SEGMENTS,
    SPEND,
    SPEND_CHANNEL,
    SPEND_DATE,
    SPEND_JOINS,
    SPONSORSHIP_IN_FORCE,
    SPONSORSHIPS,
    STATE_FORM,
    STATED,
    TARGETS,
    TARGETS_CHANNEL,
    TARGETS_DATE,
    TARGETS_DATE_NE,
    X_ORDERS,
    Case,
    applied,
    files,
    join,
    offered,
    still_warned,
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
        and reading.breakdown == CASES[reading.dataset.name].breakdown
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
    # The group form first, then the pin: only the other fact's join to the dates.
    assert found.suggestion == (
        f"Start it with {SPEND} | group({DATES}.calendar_date) to list its own "
        f"rows, or add | with_relationships(relationship({ORDERS_DATE}, false))"
    )


def test_only_the_shapes_that_list_another_fact_warn(tmp_path: Path) -> None:
    assert sorted(
        (value(w)["dataset"], value(w)["lists"]) for w in warnings(tmp_path)
    ) == [
        ("by_channel_and_market", ORDERS),
        ("chain_union", ORDERS),
        ("channel_days_listed_first", CHANNEL_DAYS),
        ("dates_listed_before_targets_one", TARGETS),
        ("diamond", CUSTOMERS),
        ("flights_in_force_before_targets_one", TARGETS),
        ("flights_on_the_dates_orders_to_channels", ORDERS),
        ("flights_on_the_dates_promotions_and_orders_to_channels", PROMOTIONS),
        ("flights_on_the_dates_spend_and_targets_to_channels", SPEND),
        ("flights_only_through_orders_window", ORDERS),
        ("flights_own_orders_in_window", ORDERS),
        ("flights_own_orders_listed_first", ORDERS),
        ("flights_own_returns_listed_first", ORDERS),
        ("flights_through_orders_by_market_and_channel", ORDERS),
        ("flights_through_orders_by_market_and_channel", ORDERS),
        ("named_orders_listed_first", ORDERS),
        ("orders_listed_first", ORDERS),
        ("orders_listed_first", ORDERS),
        ("orders_listed_first_dates_targets_one", TARGETS),
        ("orders_listed_first_two_way", ORDERS),
        ("promotions_listed_first", PROMOTIONS),
        ("targets_with_dates", TARGETS),
        ("targets_with_dates_ge", TARGETS),
        ("targets_with_dates_le", TARGETS),
        ("targets_with_dates_lt", TARGETS),
        ("targets_with_dates_ne", TARGETS),
        ("targets_with_dates_one", TARGETS),
        ("targets_with_dates_one_dates_first", TARGETS),
        ("two_facts_listed_first", ORDERS),
        ("two_in_force_sponsorships_joined_first", SPONSORSHIPS),
    ]


def test_a_one_to_one_joins_both_ways_whichever_side_is_written_first(
    tmp_path: Path,
) -> None:
    """Proved on the image: the targets list the days whether their one_to_one is
    written from them or from the dates, and a dimension that reaches the
    breakdown through a one_to_one with another dimension lists its own rows
    either way."""
    ranked = {
        reading.dataset.name: reading.ranked
        for reading in unique_readings(blocks(tmp_path))
        if reading.breakdown == CASES[reading.dataset.name].breakdown
    }
    assert ranked["targets_with_dates_one"] == (TARGETS, DATES, SPEND)
    assert ranked["targets_with_dates_one_dates_first"] == (TARGETS, DATES, SPEND)
    assert ranked["fiscal_dates_one_fiscal_written_first"] == (DATES, FISCAL, SPEND)
    assert ranked["fiscal_dates_one_dates_written_first"] == (DATES, FISCAL, SPEND)
    assert ranked["dates_listed_before_targets_one"] == (DATES, TARGETS, SPEND)
    assert ranked["fiscal_dates_listed_first"] == (FISCAL, DATES, SPEND)
    # A dimension that reaches the others through dimensions alone lists its own
    # rows, and the fiscal dates are the dates one to one: silent.
    silent = {
        "fiscal_dates_one_fiscal_written_first",
        "fiscal_dates_one_dates_written_first",
        "fiscal_dates_listed_first",
    }
    assert not [w for w in warnings(tmp_path) if value(w)["dataset"] in silent]


def test_a_wanted_model_joined_through_another_fact_lists_that_facts_rows(
    tmp_path: Path,
) -> None:
    """anfra reads FROM the dates and joins the targets on its way to the
    channels: each channel's days are the targets' days."""
    found = {w.name: w for w in warnings(tmp_path)}
    for name in (
        "dates_listed_before_targets_one",
        "orders_listed_first_dates_targets_one",
    ):
        problem = found[f"{name}.average_daily_spend"]
        assert problem.what == (
            f"metric average_daily_spend: by {CHANNELS}, unique({DATES}."
            f"calendar_date) lists the rows of {DATES} joined to {TARGETS}, "
            f"not {SPEND}"
        )
        assert value(problem)["lists"] == TARGETS
        assert value(problem)["candidates"][0] == DATES  # type: ignore[index]
    # The targets lose their one_to_one with the dates; the orders, then ranked
    # first, lose their join to the dates.
    assert found[
        "orders_listed_first_dates_targets_one.average_daily_spend"
    ].suggestion.endswith(
        f"with_relationships(relationship({ORDERS_DATE}, false), "
        f"relationship({DATES_TARGETS_ONE}, false))"
    )


def test_facts_are_told_apart_by_the_projects_prefix(tmp_path: Path) -> None:
    """Where the targets do not carry the fact prefix, they are a dimension the
    dates reach the channels through: silent."""
    cases = {"d": CASES["dates_listed_before_targets_one"]}
    found = blocks(tmp_path, cases)
    root = tmp_path / "semantic"
    assert [w.name for w in unique_source_warnings(root, found)] == [
        "d.average_daily_spend"
    ]
    renamed = Conventions(date_ordered_prefixes=("fct_marketing_",))
    assert not list(unique_source_warnings(root, found, conventions=renamed))


def test_a_dimension_many_to_one_onto_the_dates_is_named(tmp_path: Path) -> None:
    (found,) = [
        w
        for w in warnings(tmp_path)
        if value(w)["dataset"] == "promotions_listed_first"
    ]
    assert found.what == (
        f"metric average_daily_spend: by {CHANNELS}, unique({DATES}.calendar_date) "
        f"lists the rows of {PROMOTIONS}, not {SPEND}"
    )
    pin, _, stated = found.suggestion.partition(STATE_FORM)
    assert pin.endswith(f"with_relationships(relationship({PROMOTIONS_DATE}, false))")
    # A dimension: the metric may mean to list its rows, and can say so.
    assert stated == (
        f"{PROMOTIONS} is intended, state it with | with_relationships("
        f"relationship({PROMOTIONS_CHANNEL}, true), "
        f"relationship({PROMOTIONS_DATE}, true))"
    )


def test_a_dimension_ranked_first_on_the_metrics_own_joins_stays_silent(
    tmp_path: Path,
) -> None:
    """unique() of months by fiscal period: the dates, many to one onto the
    months, are read first, and ad spend reaches the months only through them.
    The dates list every calendar month, the superset the months list
    themselves: silent."""
    cases = {"months_by_fiscal_period": CASES["months_by_fiscal_period"]}
    readings = {r.breakdown: r for r in unique_readings(blocks(tmp_path, cases))}
    # By the fiscal dates too: the dates reach them in one join.
    for breakdown in (FISCAL, PERIODS):
        assert readings[breakdown].ranked[0] == DATES
        assert readings[breakdown].lists is None
    assert warnings(tmp_path, cases) == []


def test_a_dimension_the_fact_bypasses_on_its_way_to_the_breakdown_is_named(
    tmp_path: Path,
) -> None:
    """The customers sit on the orders' way to the segments, but the orders reach
    the regions directly: the customers' (region, segment) pairs are not the
    pairs the orders meet, so the customers are named."""
    cases = {"diamond": CASES["diamond"]}
    readings = {r.breakdown: r for r in unique_readings(blocks(tmp_path, cases))}
    assert readings[REGIONS].ranked == (CUSTOMERS, X_ORDERS)
    assert readings[REGIONS].lists == CUSTOMERS
    # By the customers themselves they list their own rows.
    assert readings[CUSTOMERS].lists is None
    (found,) = warnings(tmp_path, cases)
    assert found.what == (
        f"metric average_daily_spend: by {REGIONS}, unique({SEGMENTS}.segment) "
        f"lists the rows of {CUSTOMERS}, not {X_ORDERS}"
    )
    assert found.suggestion.partition(STATE_FORM)[0].endswith(
        f"with_relationships(relationship({CUSTOMERS_REGION}, false))"
    )


def test_every_short_join_but_greater_than_is_read_as_one_to_one(
    tmp_path: Path,
) -> None:
    """The dates reach the channels through the promotions. anfra compiles every
    short operator but > as an = join, one_to_one, so the dates list the days a
    promotion of the channel starts on, as with -: silent, the accepted limit of
    a one_to_one partner missing rows."""
    for index, operator in enumerate(("-", "=", "==", ">=", "<=", "!=", "<")):
        joined = PROMOTIONS_DATE_GE.replace(">=", operator)
        case = CASES["dates_through_promotions_ge"]._replace(
            joins=[join(PROMOTIONS_CHANNEL), join(joined), *SPEND_JOINS]
        )
        root = tmp_path / str(index)
        (reading,) = [
            r
            for r in unique_readings(blocks(root, {"d": case}))
            if r.breakdown == CHANNELS
        ]
        assert reading.ranked[0] == DATES, operator
        assert reading.joined == (DATES, CHANNELS, PROMOTIONS), operator
        assert reading.lists is None, operator
        assert warnings(root, {"d": case}) == [], operator


def test_with_the_date_order_rule_off_facts_follow_the_marts_prefixes() -> None:
    """models.date_ordered_prefixes in off keeps no prefix of its own: the fact
    prefix is told apart among the marts prefixes, or every model is a fact."""
    off = frozenset({"models.date_ordered_prefixes"})
    layers = {"staging": ("stg_",), "intermediate": ("int_",)}
    derived = fact_test(
        Conventions(model_prefixes={**layers, "marts": ("fakta_", "dim_")}, off=off)
    )
    assert derived("fakta_orders")
    assert not derived("fct_orders")
    assert not derived("dim_dates")
    unknown = fact_test(
        Conventions(model_prefixes={**layers, "marts": ("mart_",)}, off=off)
    )
    assert unknown("dim_dates")
    assert unknown("fct_orders")


def test_every_suggestion_applied_is_silent(tmp_path: Path) -> None:
    """Each warning's suggestion, applied as written, both the pin and the group
    form, raises nothing: the multi-breakdown pins and the market case too."""
    found = warnings(tmp_path / "warned")
    fixed = applied(CASES, found)
    assert {name for name, case in fixed.items() if len(case.metrics) == 2} >= {
        "by_channel_and_market",
        "two_facts_listed_first",
    }
    (market,) = [w for w in found if value(w)["dataset"] == "by_channel_and_market"]
    assert value(market)["breakdowns"] == [CHANNELS, MARKETS]
    assert still_warned(found, warnings(tmp_path / "fixed", fixed)) == []
    # Under each breakdown a warning named, the form it offered reads the
    # metric's own fact.
    named = offered(found)
    readings = [
        r
        for r in unique_readings(blocks(tmp_path / "read", fixed))
        if r.breakdown in named.get((r.dataset.name, r.field.name), set())
    ]
    assert readings
    for r in readings:
        if r.field.name.startswith("stated_"):
            # The stated dimension is listed, as the metric says it means.
            assert r.lists is None, r.field.name
            assert r.ranked[0] not in r.reads
        elif r.ranked[0] not in r.reads:
            # A fact in force only: anfra reads FROM the unique() model and
            # walks through it.
            assert r.ranked[0] in r.wanted and r.reads[0] in r.joined, r


def test_a_closer_fact_wins_over_one_listed_first(tmp_path: Path) -> None:
    (reading,) = [
        r
        for r in unique_readings(blocks(tmp_path))
        if r.dataset.name == "lines_listed_first" and r.breakdown == CHANNELS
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
    assert readings["pinned_daily_spend"].ranked[0] == SPEND
    assert "grouped_daily_spend" not in readings
    # A fact's own column lists the fact's own rows.
    assert readings["own_days_spend"].ranked[0] == SPEND
    assert {
        w.name
        for w in warnings(tmp_path)
        if value(w)["dataset"] == "orders_listed_first"
    } == {
        "orders_listed_first.average_daily_spend",
        "orders_listed_first.filtered_daily_spend",
    }


def test_a_join_not_written_with_greater_than_is_pinned_with_dash(
    tmp_path: Path,
) -> None:
    """anfra refuses >=, <= and != inside with_relationships and takes -, the
    one_to_one it compiles them as."""
    found = {value(w)["dataset"]: w.suggestion for w in warnings(tmp_path)}
    for operator in ("ge", "le", "ne", "lt"):
        assert found[f"targets_with_dates_{operator}"].endswith(
            f"relationship({TARGETS}.target_date - {DATES}.calendar_date, false))"
        )


def test_the_pin_switches_off_each_fact_ranked_first(tmp_path: Path) -> None:
    found = {
        w.name: w
        for w in warnings(tmp_path)
        if value(w)["dataset"] == "two_facts_listed_first"
    }
    assert list(found) == ["two_facts_listed_first.average_daily_spend"]
    assert found["two_facts_listed_first.average_daily_spend"].suggestion.endswith(
        f"with_relationships(relationship({ORDERS_DATE}, false), "
        f"relationship({TARGETS_DATE}, false))"
    )


def test_a_filter_naming_the_other_fact_does_not_silence_it(tmp_path: Path) -> None:
    """anfra lists the same fact with or without the where(), so a where() naming
    the fact it lists is not the metric reading it."""
    readings = {
        r.field.name: r
        for r in unique_readings(blocks(tmp_path))
        if r.dataset.name == "orders_listed_first"
    }
    assert readings["filtered_daily_spend"].reads == (SPEND,)


def test_a_filter_is_cut_where_it_stands_not_wherever_its_text_appears(
    tmp_path: Path,
) -> None:
    """where(x.marketing_spend) once also erased the start of
    x.marketing_spend_excl_vat_eur, so the metric seemed to read nothing."""
    base = CASES["orders_listed_first"]
    metric = (
        f"unique({DATES}.calendar_date) | where({SPEND}.marketing_spend) | "
        f"select(x: sum({SPEND}.marketing_spend_excl_vat_eur)) | avg(x)"
    )
    case = Case(base.models, base.joins, base.source, {"prefixed": metric})
    (reading,) = unique_readings(blocks(tmp_path, {"prefixed": case}))
    assert reading.reads == (SPEND,)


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
    # Switching off the other fact's dates takes it out under every breakdown.
    assert found[0].suggestion.endswith(
        f"with_relationships(relationship({ORDERS_DATE}, false))"
    )
    assert found[0].what.startswith(
        f"metric average_daily_spend: by {regions}, {CHANNELS}, unique("
    )


def test_a_many_to_many_ranks_below_every_other_join(tmp_path: Path) -> None:
    """The flights reach the dates in force in as few joins as ad spend and come
    first in models:, yet anfra reads ad spend under both breakdowns."""
    readings = [
        r
        for r in unique_readings(blocks(tmp_path))
        if r.dataset.name == "flights_in_force_listed_first"
    ]
    assert {r.breakdown: r.ranked for r in readings} == {
        CHANNELS: (SPEND,),
        MARKETS: (SPEND,),
    }
    # Below a one_to_one too: the targets, one to one with the dates, rank
    # first, and the flights listed before them not at all.
    (targets,) = [
        r
        for r in unique_readings(blocks(tmp_path))
        if r.dataset.name == "flights_in_force_before_targets_one"
        and r.breakdown == CHANNELS
    ]
    assert targets.ranked == (TARGETS, DATES, SPEND)
    # Of the flights cases, those whose own fact is the flights warn, and the
    # targets ranked before the flights.
    flights = [str(value(w)["dataset"]) for w in warnings(tmp_path)]
    assert sorted(name for name in flights if "flights" in name) == [
        "flights_in_force_before_targets_one",
        "flights_on_the_dates_orders_to_channels",
        "flights_on_the_dates_promotions_and_orders_to_channels",
        "flights_on_the_dates_spend_and_targets_to_channels",
        "flights_only_through_orders_window",
        "flights_own_orders_in_window",
        "flights_own_orders_listed_first",
        "flights_own_returns_listed_first",
        "flights_through_orders_by_market_and_channel",
        "flights_through_orders_by_market_and_channel",
    ]


def test_a_breakdown_only_a_many_to_many_reaches_is_read_from_the_dates(
    tmp_path: Path,
) -> None:
    """With no path of many_to_one joins anfra reads FROM the dates joined through
    the many_to_many. Ad spend reaches no date, so it has no days of its own to
    lose and nothing warns."""
    only = Case(
        [CHANNELS, DATES, FLIGHTS, SPEND],
        [join(IN_FORCE, one_way=False), join(FLIGHTS_CHANNEL), join(SPEND_CHANNEL)],
        SPEND,
        {"average_daily_spend": AVERAGE},
    )
    (reading,) = unique_readings(blocks(tmp_path, {"only": only}))
    assert (reading.ranked, reading.joined) == ((DATES,), (DATES, CHANNELS, FLIGHTS))
    assert (reading.lists, reading.reads) == (FLIGHTS, ())
    assert warnings(tmp_path / "w", {"only": only}) == []


def test_two_facts_in_force_tie_by_the_relationships_order(tmp_path: Path) -> None:
    """anfra reads FROM the dates and walks the many_to_many listed first in
    relationships:, whatever the models: order: the sponsorships' block first
    lists the sponsorships' days in the flights' average."""
    readings = {
        r.dataset.name: r
        for r in unique_readings(blocks(tmp_path))
        if r.dataset.name.startswith("two_in_force_")
    }
    first = readings["two_in_force_sponsorships_joined_first"]
    assert (first.ranked, first.lists) == ((DATES,), SPONSORSHIPS)
    assert first.joined == (DATES, CHANNELS, SPONSORSHIPS)
    other = readings["two_in_force_flights_joined_first"]
    assert (other.joined, other.lists) == ((DATES, CHANNELS, FLIGHTS), None)
    (found,) = [
        w
        for w in warnings(tmp_path)
        if value(w)["dataset"] == "two_in_force_sponsorships_joined_first"
    ]
    assert found.what == (
        f"metric average_daily_spend: by {CHANNELS}, unique({DATES}.calendar_date) "
        f"lists the rows of {DATES} joined to {SPONSORSHIPS}, not {FLIGHTS}"
    )
    assert found.suggestion == (
        f"Add | with_relationships(relationship('{SPONSORSHIP_IN_FORCE}', false)) "
        f"to list the rows {FLIGHTS} joins"
    )


def test_a_fact_on_the_way_that_reaches_no_date_pins_the_picks_own_joins(
    tmp_path: Path,
) -> None:
    """The returns are read first; the orders on their way decide the rows but
    reach no date, so the pin switches off the returns' own joins."""
    (found,) = [
        w
        for w in warnings(tmp_path)
        if value(w)["dataset"] == "flights_own_returns_listed_first"
    ]
    assert (value(found)["lists"], value(found)["candidates"]) == (ORDERS, [RETURNS])
    assert found.suggestion == (
        f"Add | with_relationships(relationship({RETURNS_DATE}, false), "
        f"relationship({RETURNS_ORDER}, false), "
        f"relationship({ORDERS_CHANNEL}, false)) to list the rows {FLIGHTS} joins"
    )


def test_a_stated_listed_dimension_stays_silent(tmp_path: Path) -> None:
    """One row per channel per day, listed first, lists every channel's days. A
    metric that states the dimension's joins means it; one that does not is
    warned, with that form among the suggestions."""
    (found,) = [
        w
        for w in warnings(tmp_path)
        if value(w)["dataset"] == "channel_days_listed_first"
    ]
    assert str(found.name).endswith(".average_daily_spend")
    assert found.suggestion.endswith(
        f". If listing from {CHANNEL_DAYS} is intended, state it with "
        f"| with_relationships(relationship({CHANNEL_DAYS_CHANNEL}, true), "
        f"relationship({CHANNEL_DAYS_DATE}, true))"
    )
    # Stating only one of its joins is not stating it.
    half = CASES["channel_days_listed_first"]._replace(
        metrics={
            "half": STATED.split(", relationship(")[0] + ")",
        }
    )
    assert [value(w)["lists"] for w in warnings(tmp_path / "half", {"h": half})] == [
        CHANNEL_DAYS
    ]


def test_a_fact_in_force_on_the_dates_is_still_its_own(tmp_path: Path) -> None:
    """The flights' budget reaches the dates only through the many_to_many, so
    the orders list the days in its place. anfra refuses the group form's
    fan-out, so the suggestion is the pin alone: with the orders' dates off,
    anfra lists the dates through the flights."""
    (found,) = [
        w
        for w in warnings(tmp_path)
        if value(w)["dataset"] == "flights_own_orders_listed_first"
    ]
    assert (value(found)["lists"], value(found)["own"]) == (ORDERS, [FLIGHTS])
    assert found.suggestion == (
        f"Add | with_relationships(relationship({ORDERS_DATE}, false)) to list "
        f"the rows {FLIGHTS} joins"
    )


def test_a_relationship_block_is_pinned_by_its_name_as_text(
    tmp_path: Path,
) -> None:
    """anfra refuses a bare name inside with_relationships."""
    (found,) = [
        w
        for w in warnings(tmp_path)
        if value(w)["dataset"] == "named_orders_listed_first"
    ]
    assert found.suggestion.endswith(
        "with_relationships(relationship('orders_on_date', false))"
    )


def test_every_printed_pin_is_a_form_anfra_parses(tmp_path: Path) -> None:
    """Each entry is a.x > b.y, a.x - b.y or a Relationship block's name as a
    text literal, never a bare name or a single field."""
    entry = r"relationship\((?:\w+\.\w+ [>-] \w+\.\w+|'\w+'), {}\)"
    pins, states = [], []
    for w in warnings(tmp_path):
        suggestion, _, stated = w.suggestion.partition(STATE_FORM)
        if pin := suggestion.partition("| with_relationships(")[2]:
            pins.append(pin.split(" to list ")[0])
        if stated:
            states.append(stated.partition("| with_relationships(")[2])
    assert len(pins) > 2
    assert len(states) >= 3
    for found, state in ((pins, "false"), (states, "true")):
        one = entry.format(state)
        for pin in found:
            assert re.fullmatch(rf"{one}(?:, {one})*\)", pin), pin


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


def test_a_fact_on_the_metrics_own_walk_stays_silent_and_no_pin_is_empty(
    tmp_path: Path,
) -> None:
    """The orders lie on the flights' only way to the channels: anfra reads FROM
    the dates through the flights, so nothing is named and no empty
    with_relationships() is ever printed."""
    found = warnings(tmp_path)
    assert not [
        w for w in found if value(w)["dataset"] == "flights_own_orders_on_the_way"
    ]
    assert not [w for w in found if "with_relationships()" in w.suggestion]


def test_a_fact_anfra_reaches_around_the_metrics_own_walk_is_named(
    tmp_path: Path,
) -> None:
    """The orders lie on the flights' walk to the channels, but they meet the
    dates in a window of their own: anfra walks from the dates through the orders
    alone and lists their days. Only a fact the pick reaches through the metric's
    own fact lists the metric's rows, so the orders are named and their window
    pinned off."""
    (reading,) = [
        r
        for r in unique_readings(blocks(tmp_path))
        if r.dataset.name == "flights_own_orders_in_window" and r.breakdown == CHANNELS
    ]
    assert (reading.ranked, reading.joined) == ((DATES,), (DATES, CHANNELS, ORDERS))
    assert (reading.lists, reading.reads) == (ORDERS, (FLIGHTS,))
    (found,) = [
        w
        for w in warnings(tmp_path / "w")
        if value(w)["dataset"] == "flights_own_orders_in_window"
    ]
    assert found.what == (
        f"metric average_daily_spend: by {CHANNELS}, unique({DATES}.calendar_date) "
        f"lists the rows of {DATES} joined to {ORDERS}, not {FLIGHTS}"
    )
    assert found.suggestion == (
        f"Add | with_relationships(relationship('{ORDERS_IN_WINDOW}', false)) "
        f"to list the rows {FLIGHTS} joins"
    )


def test_a_fact_no_pin_can_free_is_still_warned(tmp_path: Path) -> None:
    """The flights reach the dates only through their orders' window, so every
    join that would take the orders out takes the flights' only way too. The
    check still warns, names the orders and says no pin fixes it."""
    (found,) = [
        w
        for w in warnings(tmp_path)
        if value(w)["dataset"] == "flights_only_through_orders_window"
    ]
    assert (value(found)["lists"], value(found)["own"]) == (ORDERS, [FLIGHTS])
    assert found.suggestion == (
        f"{NO_PIN_FORM}{FLIGHTS} reaches {CHANNELS}, {DATES} only through "
        f"{ORDERS}, so a join switched off to take {ORDERS} out also takes the "
        f"only way {FLIGHTS} has to {CHANNELS}, {DATES}"
    )


def test_the_no_pin_warning_names_only_what_the_fact_cannot_reach(
    tmp_path: Path,
) -> None:
    """The flights are in force on the dates already: what they reach only
    through the orders is the channels, so the warning names those, not the
    dates. It advises no join: anfra may list another model's rows after one."""
    (found,) = [
        w
        for w in warnings(tmp_path)
        if value(w)["dataset"] == "flights_on_the_dates_orders_to_channels"
    ]
    assert found.suggestion == (
        f"{NO_PIN_FORM}{FLIGHTS} reaches {CHANNELS} only through {ORDERS}, so a "
        f"join switched off to take {ORDERS} out also takes the only way "
        f"{FLIGHTS} has to {CHANNELS}"
    )


def test_the_no_pin_warning_names_every_model_a_pin_would_take_out(
    tmp_path: Path,
) -> None:
    """The flights are in force on the dates. anfra lists the promotions' days,
    or ad spend's; with those switched off it lists those of the orders or the
    daily targets, the flights' only way to the channels. The warning names that
    way and the channels, not the dates the flights reach already."""
    found = {
        value(w)["dataset"]: w
        for w in warnings(tmp_path)
        if value(w)["dataset"]
        in (
            "flights_on_the_dates_promotions_and_orders_to_channels",
            "flights_on_the_dates_spend_and_targets_to_channels",
        )
    }
    for name, listed, way in (
        ("flights_on_the_dates_promotions_and_orders_to_channels", PROMOTIONS, ORDERS),
        ("flights_on_the_dates_spend_and_targets_to_channels", SPEND, TARGETS),
    ):
        assert value(found[name])["lists"] == listed
        assert found[name].suggestion.partition(STATE_FORM)[0] == (
            f"{NO_PIN_FORM}{FLIGHTS} reaches {CHANNELS} only through {way}, so a "
            f"join switched off to take {way} out also takes the only way "
            f"{FLIGHTS} has to {CHANNELS}"
        )


def test_a_pin_the_check_reads_back_otherwise_is_not_printed(
    tmp_path: Path,
) -> None:
    """The orders reach the dates by two joins on the same columns. A pin names
    a join by its columns, so the check reads it back as the last of the two:
    the first stays on, and the orders' days are still listed. Ad spend gets
    the group form alone. The flights, in force on the dates, cannot start a
    group(), and every model they need is theirs to reach: the warning says no
    pin it can write fixes it, and names no join as missing."""
    spend = CASES["orders_listed_first"]._replace(
        joins=[*ORDER_JOINS, *SPEND_JOINS, join(ORDERS_DATE, one_way=False)],
        metrics={"average_daily_spend": AVERAGE},
    )
    flights = CASES["flights_own_orders_listed_first"]
    flights = flights._replace(joins=[*flights.joins, join(ORDERS_DATE, one_way=False)])
    found = warnings(tmp_path, {"spend": spend, "flights": flights})
    assert {value(w)["dataset"]: w.suggestion for w in found} == {
        "spend": f"Start it with {SPEND} | group({DATES}.calendar_date) to list "
        "its own rows",
        "flights": f"{NO_PIN_FORM}{FLIGHTS} is not the fact anfra lists by "
        f"{CHANNELS}, and no with_relationships pin the check can write makes it "
        "so",
    }


def test_a_pin_that_leaves_a_one_to_one_partner_carrying_the_breakdown_is_not_printed(
    tmp_path: Path,
) -> None:
    """The daily targets are listed first. With their join to the dates switched
    off, anfra reads FROM the dates through the promotions, one to one with them
    by >=, to the channels: the promotions' (channel, day) pairs, which the
    flights, in force on the dates, do not join. The check is silent there, but
    the flights are not on that way, so no pin is printed (fuzz draws s4 z415
    and s5 z1061, recorded against anfra)."""
    case = Case(
        [TARGETS, DATES, FLIGHTS, PROMOTIONS, CHANNELS],
        [
            join(TARGETS_CHANNEL),
            join(PROMOTIONS_DATE_GE),
            join(PROMOTIONS_CHANNEL),
            join(IN_FORCE, one_way=False),
            join(TARGETS_DATE_NE),
        ],
        TARGETS,
        {"average_daily_spend": FLIGHT_AVERAGE},
    )
    (found,) = warnings(tmp_path, {"ge": case})
    assert (value(found)["lists"], value(found)["own"]) == (TARGETS, [FLIGHTS])
    assert found.suggestion == (
        f"{NO_PIN_FORM}{FLIGHTS} is not the fact anfra lists by {CHANNELS}, and no "
        "with_relationships pin the check can write makes it so"
    )


def test_a_pin_that_cuts_the_metrics_own_fact_off_is_not_printed(
    tmp_path: Path,
) -> None:
    """The promotions reach the dates by > and >= on the same columns. The pin
    the check would write names the > join by its columns, which reads back as
    the >= one: the flights then reach no channel, and the check, reading
    nothing of theirs, would call the pin a fix (fuzz draw s4 z983). It prints
    none."""
    case = Case(
        [CHANNELS, FLIGHTS, PROMOTIONS, DATES],
        [
            join(PROMOTIONS_CHANNEL),
            join(PROMOTIONS_DATE),
            join(PROMOTIONS_DATE_GE),
            join(IN_FORCE, one_way=False),
        ],
        PROMOTIONS,
        {"average_daily_spend": FLIGHT_AVERAGE},
    )
    (found,) = warnings(tmp_path, {"twice": case})
    assert (value(found)["lists"], value(found)["own"]) == (PROMOTIONS, [FLIGHTS])
    assert (
        "with_relationships(relationship"
        not in found.suggestion.partition(STATE_FORM)[0]
    )
    assert found.suggestion.startswith(NO_PIN_FORM)


def test_a_pin_is_offered_only_by_the_breakdowns_it_clears(tmp_path: Path) -> None:
    """Switching the orders' join to the markets off frees the flights by
    market, but by channel the orders stay their only way: the pin is offered
    by market alone, and by channel the group form stands without one."""
    found = [
        w
        for w in warnings(tmp_path)
        if value(w)["dataset"] == "flights_through_orders_by_market_and_channel"
    ]
    assert [(value(w)["breakdowns"], w.suggestion) for w in found] == [
        (
            [MARKETS],
            f"Start it with {FLIGHTS} | group({DATES}.calendar_date) to list its "
            f"own rows, or add | with_relationships(relationship({ORDERS}.market "
            f"> {MARKETS}.market, false))",
        ),
        (
            [CHANNELS],
            f"Start it with {FLIGHTS} | group({DATES}.calendar_date) to list its "
            "own rows",
        ),
    ]


def test_a_pin_is_never_printed_unless_it_clears_the_warning(
    tmp_path: Path,
) -> None:
    """A printed pin, applied, leaves no reading that lists another fact under
    the breakdowns its warning names. Each breakdown's own pin does too: where
    the passes switch off what they can and the warning stays, it has none."""
    found = warnings(tmp_path / "warned")
    pinned = {
        value(w)["dataset"]
        for w in found
        if "with_relationships(relationship" in w.suggestion.partition(STATE_FORM)[0]
    }
    assert {
        "flights_through_orders_by_market_and_channel",
        "orders_listed_first",
    } <= pinned
    fixed = {
        name: case for name, case in applied(CASES, found).items() if name in pinned
    }
    assert still_warned(found, warnings(tmp_path / "fixed", fixed)) == []
    listing = [
        r
        for r in unique_readings(blocks(tmp_path / "read"))
        if r.reads and r.lists is not None
    ]
    alone = {
        f"{r.dataset.name}_{index}": CASES[r.dataset.name]._replace(
            metrics={
                r.field.name: f"{r.field.definition} | "
                f"with_relationships({', '.join(r.pin)})"
            }
        )
        for index, r in enumerate(listing)
        if r.pin
    }
    breakdowns = {
        f"{r.dataset.name}_{index}": r.breakdown for index, r in enumerate(listing)
    }
    left = []
    for w in warnings(tmp_path / "alone", alone):
        name, named = str(value(w)["dataset"]), value(w)["breakdowns"]
        assert isinstance(named, list)
        left += [name] if breakdowns[name] in named else []
    assert left == []
    # The passes reach a warning they cannot clear: the promotions, then the
    # orders, stand between the flights and the channels.
    assert {
        r.dataset.name: (r.pin, r.through)
        for r in listing
        if r.dataset.name.startswith("flights_on_the_dates_")
    } == {
        "flights_on_the_dates_orders_to_channels": ((), (ORDERS,)),
        "flights_on_the_dates_promotions_and_orders_to_channels": ((), (ORDERS,)),
        "flights_on_the_dates_spend_and_targets_to_channels": ((), (TARGETS,)),
    }
