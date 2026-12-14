"""The model the check predicts unique() lists is the model the pinned anfra reads.

anfra compiles unique() broken down by another model to a first CTE that lists
the (breakdown, day) pairs of one model, joined to the models on its way; an
anfra that picks another way, or joins another way, fails here. Every reading is
compiled, the ones the check stays silent on too, so a wrong silence fails as
surely as a wrong warning. Each warning's suggestion is then applied as written
and compiled. Needs docker and the pinned image; the test fails, never skips,
without them.
"""

import re
import subprocess
from pathlib import Path

import httpx
import yaml

from metrics_book.anfra_check.check import CORE_ANFRA_SETTINGS
from metrics_book.conventions.model import DEFAULTS
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.unique_source import (
    fact_test,
    unique_readings,
    unique_source_warnings,
)

from .semantic_rules_support import (
    DATA_SOURCES,
    anfra_answer,
    anfra_client,
    anfra_show,
    compiled_sql,
    write_files,
)
from .unique_source_support import (
    CASES,
    CHANNEL_DAYS,
    CHANNELS,
    COLUMNS,
    CUSTOMERS,
    DATES,
    FLIGHTS,
    GROUPED_FLIGHTS,
    MARKETS,
    NO_PIN_FORM,
    ORDERS,
    PROMOTIONS,
    PROMOTIONS_CHANNEL,
    PROMOTIONS_DATE_GE,
    REGIONS,
    SEGMENTS,
    SPEND,
    SPEND_JOINS,
    SPONSORSHIPS,
    TARGETS,
    Case,
    applied,
    files,
    join,
    offered,
    still_warned,
)

MARTS = re.compile(r'"marts"\."(\w+)"')


def repository(root: Path, cases: dict[str, Case]) -> Path:
    return write_files(
        root,
        {
            ".anfra/config.yml": CORE_ANFRA_SETTINGS,
            ".anfra/data_sources.yml": DATA_SOURCES,
            **files(cases),
        },
    )


def first_cte(
    client: httpx.Client, dataset: str, metric: str, breakdown: str | None
) -> list[str]:
    """The models the compiled query's first CTE reads, its FROM first."""
    dimensions = (
        f"dimensions {{ {breakdown}.{COLUMNS[breakdown][0][0]} }} " if breakdown else ""
    )
    query = f"explore {{ {dimensions}measures {{ {metric} }} }}"
    sql = compiled_sql(client, dataset, query)
    found = MARTS.findall(sql.split("GROUP BY", 1)[0])
    assert found, sql
    return list(found)


def join_on(
    client: httpx.Client, dataset: str, metric: str, first: str, second: str
) -> str:
    """The ON condition by which the first CTE, broken down by the channels,
    joins two models: what anfra compiles their relationship to."""
    query = f"explore {{ dimensions {{ {CHANNELS}.channel }} measures {{ {metric} }} }}"
    cte = compiled_sql(client, dataset, query).split("GROUP BY", 1)[0]
    (condition,) = [
        on
        for on in re.findall(r" ON (.+)", cte)
        if f'"{first}".' in on and f'"{second}".' in on
    ]
    return str(condition).strip()


def test_anfra_lists_the_rows_of_the_model_the_check_predicts(
    tmp_path: Path, anfra_tool: str
) -> None:
    repo = repository(tmp_path / "repo", CASES)
    assert anfra_answer(repo, anfra_tool, "validate")["valid"] is True

    blocks = read_repo(repo)
    readings = {
        (r.dataset.name, r.field.name, r.breakdown): r for r in unique_readings(blocks)
    }
    shown = {
        "targets_with_dates_ge": (TARGETS, "target_date"),
        "targets_with_dates_le": (TARGETS, "target_date"),
        "targets_with_dates_ne": (TARGETS, "target_date"),
        "targets_with_dates_lt": (TARGETS, "target_date"),
    }
    orders, metric = "orders_listed_first", "average_daily_spend"
    with anfra_client(repo) as client:
        joined = {key: first_cte(client, *key) for key in readings}
        conditions = {
            name: join_on(client, name, metric, model, DATES)
            for name, (model, _column) in shown.items()
        }
        whole = first_cte(client, orders, metric, None)
        grouped = first_cte(client, orders, "grouped_daily_spend", CHANNELS)
    compiled = {key: models[0] for key, models in joined.items()}
    assert compiled == {key: r.ranked[0] for key, r in readings.items()}
    # The first CTE joins the models on the pick's shortest paths and no other:
    # a fact on the way decides which rows are listed.
    assert {key: set(models) for key, models in joined.items()} == {
        key: set(r.joined) for key, r in readings.items()
    }
    # Where the check is silent, anfra reads a fact the metric reads, or a model
    # that joins every other fact the rule tells apart only after a fact the
    # metric reads, or the metric's own fact reaches no pair at all (the flights
    # by the orders): it has no rows of its own to lose.
    is_fact = fact_test(DEFAULTS)
    warned = {
        (value["dataset"], str(problem.name).split(".")[-1], breakdown)
        for problem in unique_source_warnings(repo, blocks)
        if isinstance(value := problem.value, dict)
        for breakdown in value["breakdowns"]
    }
    unreached = set()
    for key, reading in readings.items():
        if key not in warned and compiled[key] not in reading.reads:
            if reading.lists is not None:
                assert reading.reads == (), key
                unreached.add(key)
                continue
            # anfra joins in walk order: a fact joined after one the metric
            # reads lists only rows that join the metric's fact first.
            models = joined[key]
            others = set(models) - {*reading.reads, *reading.wanted}
            assert not [
                model
                for model in others
                if is_fact(model)
                and not set(models[: models.index(model)]) & set(reading.reads)
            ], (key, models)
    assert unreached == {
        ("flights_own_returns_listed_first", "average_daily_spend", ORDERS)
    }
    # A many_to_many ranks below every other join: ad spend, not the flights
    # listed first, under both breakdowns.
    for breakdown in (CHANNELS, MARKETS):
        key = ("flights_in_force_listed_first", "average_daily_spend", breakdown)
        assert compiled[key] == SPEND
        assert key not in warned
    # Two facts in force only: anfra reads FROM the dates and walks the
    # many_to_many listed first in relationships:, not first in models:.
    for name, fact in (
        ("two_in_force_sponsorships_joined_first", SPONSORSHIPS),
        ("two_in_force_flights_joined_first", FLIGHTS),
    ):
        key = (name, "average_daily_spend", CHANNELS)
        assert joined[key] == [DATES, fact, CHANNELS], (name, joined[key])
    assert ("two_in_force_sponsorships_joined_first", *key[1:]) in warned
    assert key not in warned
    # The orders on the flights' only way to the channels: anfra reads FROM the
    # dates through the flights, and the check stays silent.
    key = ("flights_own_orders_on_the_way", "average_daily_spend", CHANNELS)
    assert joined[key] == [DATES, FLIGHTS, ORDERS, CHANNELS]
    assert key not in warned
    # With a window of their own the orders take the dates to the channels in
    # fewer joins than through the flights: anfra lists the orders' days, and
    # the check warns though the orders lie on the flights' own walk. Without
    # the flights' own join to the dates it warns too.
    for name in ("flights_own_orders_in_window", "flights_only_through_orders_window"):
        key = (name, "average_daily_spend", CHANNELS)
        assert joined[key] == [DATES, ORDERS, CHANNELS], (name, joined[key])
        assert key in warned
    # Stating the channel days' joins leaves anfra's first CTE as it was, and
    # the check silent.
    stated = ("channel_days_listed_first", "stated_daily_spend", CHANNELS)
    assert joined[stated] == joined[(stated[0], "average_daily_spend", CHANNELS)]
    assert joined[stated][0] == CHANNEL_DAYS
    assert stated not in warned
    # The table of the spec, both suggested pins included.
    assert compiled[("orders_listed_first", "pinned_daily_spend", CHANNELS)] == SPEND
    assert compiled[("two_facts_listed_first", "pinned_daily_spend", CHANNELS)] == SPEND
    assert {
        name: compiled[(name, "average_daily_spend", case.breakdown)]
        for name, case in CASES.items()
    } == {name: case.source for name, case in CASES.items()}
    # The dates listed first join the targets on their way to the channels.
    for name in (
        "dates_listed_before_targets_one",
        "orders_listed_first_dates_targets_one",
    ):
        assert TARGETS in joined[(name, "average_daily_spend", CHANNELS)]
    # anfra 0.25 documents only > and - as short forms. Every other operator it
    # takes it shows as one_to_one, as written, and compiles as an = join.
    for name, (model, column) in shown.items():
        (relationship,) = [
            r
            for r in anfra_show(repo, name, anfra_tool)["relationships"]
            if r["from"] == f"{model}.{column}"
        ]
        assert (relationship["to"], relationship["type"]) == (
            f"{DATES}.calendar_date",
            "one_to_one",
        ), name
        condition = conditions[name]
        assert sorted(condition.split(" = ")) == sorted(
            [f'"{model}"."{column}"', f'"{DATES}"."calendar_date"']
        ), (name, condition)
    # So the dates, joined to the promotions by >= or <, list the days a
    # promotion starts on, as with -, and the check is silent.
    for name in ("dates_through_promotions_ge",):
        key = (name, "average_daily_spend", CHANNELS)
        assert joined[key][0] == DATES
        assert PROMOTIONS in joined[key]
        assert readings[key].lists is None
        assert key not in warned
    # The diamond: the customers are read first and joined to both, though the
    # orders reach the regions without them.
    key = ("diamond", "average_daily_spend", REGIONS)
    assert joined[key][0] == CUSTOMERS
    assert set(joined[key]) == {CUSTOMERS, REGIONS, SEGMENTS}
    assert key in warned
    # Without a breakdown unique() lists the dates themselves, and the group form
    # lists the fact's own rows: both are silent.
    assert whole == [DATES]
    assert grouped[0] == SPEND


def test_every_short_join_but_greater_than_compiles_as_one_to_one_equality(
    tmp_path: Path, anfra_tool: str
) -> None:
    """The promotions joined to the dates by each short operator but >: anfra
    shows a one_to_one, compiles an = join, and reads FROM the dates, as it does
    for -. The check reads each the same way and is silent."""
    operators = ("-", "=", "==", ">=", "<=", "!=", "<")
    shape = CASES["dates_through_promotions_ge"]
    cases = {
        f"promotions_{index}": shape._replace(
            joins=[
                join(PROMOTIONS_CHANNEL),
                join(PROMOTIONS_DATE_GE.replace(">=", operator)),
                *SPEND_JOINS,
            ]
        )
        for index, operator in enumerate(operators)
    }
    repo = repository(tmp_path / "repo", cases)
    assert anfra_answer(repo, anfra_tool, "validate")["valid"] is True
    blocks = read_repo(repo)
    assert list(unique_source_warnings(repo, blocks)) == []
    readings = {
        r.dataset.name: r for r in unique_readings(blocks) if r.breakdown == CHANNELS
    }
    metric = "average_daily_spend"
    with anfra_client(repo) as client:
        compiled = {
            name: (
                join_on(client, name, metric, PROMOTIONS, DATES),
                first_cte(client, name, metric, CHANNELS),
            )
            for name in cases
        }
    for name in cases:
        (relationship,) = [
            r
            for r in anfra_show(repo, name, anfra_tool)["relationships"]
            if r["from"] == f"{PROMOTIONS}.start_date"
        ]
        assert (relationship["to"], relationship["type"]) == (
            f"{DATES}.calendar_date",
            "one_to_one",
        ), name
        condition, models = compiled[name]
        assert sorted(condition.split(" = ")) == sorted(
            [f'"{PROMOTIONS}"."start_date"', f'"{DATES}"."calendar_date"']
        ), (name, condition)
        assert models[0] == readings[name].ranked[0] == DATES, name
        assert set(models) == set(readings[name].joined), name
        assert readings[name].lists is None, name


def test_every_suggestion_applied_lists_the_metrics_own_fact(
    tmp_path: Path, anfra_tool: str
) -> None:
    """Each warning's suggestion, read from the warning and applied as written,
    the pin and the group form, parses and compiles to a first CTE that reads the
    metric's own fact under every breakdown it names, and the check is then
    silent. Every suggestion the check prints across the cases is applied."""
    warned = write_files(tmp_path / "warned", files())
    found = list(unique_source_warnings(warned, read_repo(warned)))
    fixed = applied(CASES, found)
    repo = repository(tmp_path / "repo", fixed)
    assert anfra_answer(repo, anfra_tool, "validate")["valid"] is True
    assert still_warned(found, unique_source_warnings(repo, read_repo(repo))) == []
    forms = offered(found)
    expected: dict[tuple[str, str, str], str] = {}
    # A fact that reaches the dates only through a many_to_many is never ranked:
    # pinned, anfra reads FROM the unique() model and joins that fact.
    through: dict[tuple[str, str, str], tuple[str, str, str]] = {}
    unpinned = set()
    for problem in found:
        value = problem.value
        assert isinstance(value, dict)
        metric = str(problem.name).split(".")[-1]
        dataset = str(value["dataset"])
        if problem.suggestion.startswith(NO_PIN_FORM):
            # No pin to apply: the warning says none fixes it.
            unpinned.add(dataset)
        for form in ("pinned", "grouped", "stated"):
            # A form only under the breakdowns whose warning offered it.
            for breakdown in value["breakdowns"]:
                if breakdown not in forms.get((dataset, f"{form}_{metric}"), ()):
                    continue
                key = (dataset, f"{form}_{metric}", breakdown)
                own = value["own"][0]
                if form == "stated":
                    # The dimension the metric says it means is listed.
                    expected[key] = str(value["lists"])
                elif own in value["candidates"]:
                    expected[key] = own
                else:
                    through[key] = (
                        value["unique"][0].split(".")[0],
                        own,
                        str(value["lists"]),
                    )
    # The pin of the two-breakdown market case, a >= join pinned with -, a
    # Relationship block pinned by its name, each listed dimension stated, and
    # the pins of a fact that reaches the dates only through a many_to_many:
    # the other fact's dates, the pick's own joins, the other block.
    assert {
        ("by_channel_and_market", "pinned_average_daily_spend", MARKETS),
        ("by_channel_and_market", "pinned_average_daily_spend", CHANNELS),
        ("targets_with_dates_ge", "pinned_average_daily_spend", CHANNELS),
        ("named_orders_listed_first", "pinned_average_daily_spend", CHANNELS),
        ("channel_days_listed_first", "stated_average_daily_spend", CHANNELS),
        ("promotions_listed_first", "stated_average_daily_spend", CHANNELS),
        ("diamond", "stated_average_daily_spend", REGIONS),
    } <= set(expected)
    assert set(through) == {
        (name, "pinned_average_daily_spend", CHANNELS)
        for name in (
            "flights_own_orders_listed_first",
            "flights_own_orders_in_window",
            "flights_own_returns_listed_first",
            "two_in_force_sponsorships_joined_first",
        )
    }
    assert unpinned == {
        "flights_on_the_dates_orders_to_channels",
        "flights_on_the_dates_promotions_and_orders_to_channels",
        "flights_on_the_dates_spend_and_targets_to_channels",
        "flights_only_through_orders_window",
    }
    # The pin offered by market alone, where by channel no pin frees the flights.
    assert forms[
        ("flights_through_orders_by_market_and_channel", "pinned_average_daily_spend")
    ] == {MARKETS}
    # Every printed suggestion was applied: each warning, each form it offers.
    assert {
        (name, metric) for name, case in fixed.items() for metric in case.metrics
    } == set(forms)
    with anfra_client(repo) as client:
        read = {key: first_cte(client, *key) for key in (*expected, *through)}
    assert {key: read[key][0] for key in expected} == expected
    for key, (model, own, named) in through.items():
        models = read[key]
        assert (models[0], own in models) == (model, True), (key, models)
        # The model the warning named no longer decides the rows: it is gone,
        # or joined only after the metric's own fact.
        assert named not in models or own in models[: models.index(named)], (
            key,
            named,
            models,
        )


def test_anfra_refuses_the_group_form_of_a_fact_in_force(
    tmp_path: Path, anfra_tool: str
) -> None:
    """The flights reach the dates only through a many_to_many, so starting the
    metric from them with group() is a fan-out anfra refuses: the check offers
    them the pin alone."""
    case = CASES["flights_own_orders_listed_first"]
    repo = repository(
        tmp_path / "repo",
        {"grouped": case._replace(metrics={"grouped_flights": GROUPED_FLIGHTS})},
    )
    workdir = str(repo.resolve())
    run = subprocess.run(
        ["docker", "exec", "--workdir", workdir, anfra_tool, "anfra", "validate"],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
    )
    answer = yaml.safe_load(run.stdout)
    assert (run.returncode, answer["valid"]) == (1, False), run.stdout + run.stderr
    (report,) = answer["reports"]
    assert (report["fqn"], report["severity"]) == ("grouped", "error")
    assert report["message"].startswith("Fan-out error."), report
