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
from pathlib import Path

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
    anfra_show,
    write_files,
)
from .unique_source_support import (
    CASES,
    CHANNELS,
    COLUMNS,
    CUSTOMERS,
    DATES,
    MARKETS,
    PROMOTIONS,
    REGIONS,
    SEGMENTS,
    SPEND,
    TARGETS,
    Case,
    applied,
    files,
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
    repo: Path, anfra_tool: str, dataset: str, metric: str, breakdown: str | None
) -> list[str]:
    """The models the compiled query's first CTE reads, its FROM first."""
    dimensions = (
        f"dimensions {{ {breakdown}.{COLUMNS[breakdown][0][0]} }} " if breakdown else ""
    )
    query = f"explore {{ {dimensions}measures {{ {metric} }} }}"
    answer = anfra_answer(
        repo, anfra_tool, "query", "compile", "--dataset", dataset, query
    )
    sql = str(answer["sql"])
    found = MARTS.findall(sql.split("GROUP BY", 1)[0])
    assert found, sql
    return list(found)


def test_anfra_lists_the_rows_of_the_model_the_check_predicts(
    tmp_path: Path, anfra_tool: str
) -> None:
    repo = repository(tmp_path / "repo", CASES)
    assert anfra_answer(repo, anfra_tool, "validate")["valid"] is True

    blocks = read_repo(repo)
    readings = {
        (r.dataset.name, r.field.name, r.breakdown): r for r in unique_readings(blocks)
    }
    joined = {key: first_cte(repo, anfra_tool, *key) for key in readings}
    compiled = {key: models[0] for key, models in joined.items()}
    assert compiled == {key: r.ranked[0] for key, r in readings.items()}
    # The first CTE joins the models on the pick's shortest paths and no other:
    # a fact on the way decides which rows are listed.
    assert {key: set(models) for key, models in joined.items()} == {
        key: set(r.joined) for key, r in readings.items()
    }
    # Where the check is silent, anfra reads a fact the metric reads, or a model
    # that joins no fact the rule tells apart on its way.
    is_fact = fact_test(DEFAULTS)
    warned = {
        (value["dataset"], str(problem.name).split(".")[-1], breakdown)
        for problem in unique_source_warnings(repo, blocks)
        if isinstance(value := problem.value, dict)
        for breakdown in value["breakdowns"]
    }
    for key, reading in readings.items():
        if key not in warned and compiled[key] not in reading.reads:
            assert reading.lists is None, key
            others = set(joined[key]) - {*reading.reads, *reading.wanted}
            assert not [model for model in others if is_fact(model)], key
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
    # And the promotions, by the comparison join, on theirs, < included.
    for name in ("dates_through_promotions_ge", "dates_through_promotions_lt"):
        key = (name, "average_daily_spend", CHANNELS)
        assert joined[key][0] == DATES
        assert PROMOTIONS in joined[key]
    # anfra reads < as the comparisons: one_to_one as written, not a > backwards.
    (less,) = [
        r
        for r in anfra_show(repo, "targets_with_dates_lt", anfra_tool)["relationships"]
        if r["from"] == f"{TARGETS}.target_date"
    ]
    assert (less["to"], less["type"]) == (f"{DATES}.calendar_date", "one_to_one")
    # The diamond: the customers are read first and joined to both, though the
    # orders reach the regions without them.
    key = ("diamond", "average_daily_spend", REGIONS)
    assert joined[key][0] == CUSTOMERS
    assert set(joined[key]) == {CUSTOMERS, REGIONS, SEGMENTS}
    assert key in warned
    # Without a breakdown unique() lists the dates themselves, and the group form
    # lists the fact's own rows: both are silent.
    orders = "orders_listed_first"
    assert first_cte(repo, anfra_tool, orders, "average_daily_spend", None) == [DATES]
    grouped = first_cte(repo, anfra_tool, orders, "grouped_daily_spend", CHANNELS)
    assert grouped[0] == SPEND


def test_every_suggestion_applied_lists_the_metrics_own_fact(
    tmp_path: Path, anfra_tool: str
) -> None:
    """Each warning's suggestion, read from the warning and applied as written,
    the pin and the group form, compiles to a first CTE that reads the metric's
    own fact under every breakdown it names, and the check is then silent."""
    warned = write_files(tmp_path / "warned", files())
    found = list(unique_source_warnings(warned, read_repo(warned)))
    fixed = applied(CASES, found)
    repo = repository(tmp_path / "repo", fixed)
    assert anfra_answer(repo, anfra_tool, "validate")["valid"] is True
    assert list(unique_source_warnings(repo, read_repo(repo))) == []
    expected: dict[tuple[str, str, str], str] = {}
    for problem in found:
        value = problem.value
        assert isinstance(value, dict)
        metric = str(problem.name).split(".")[-1]
        dataset = str(value["dataset"])
        for form in ("pinned", "grouped"):
            if f"{form}_{metric}" in fixed[dataset].metrics:
                for breakdown in value["breakdowns"]:
                    key = (dataset, f"{form}_{metric}", breakdown)
                    expected[key] = value["own"][0]
    # The pin of the two-breakdown market case, and a comparison join pinned
    # with -.
    assert {
        ("by_channel_and_market", "pinned_average_daily_spend", MARKETS),
        ("by_channel_and_market", "pinned_average_daily_spend", CHANNELS),
        ("dates_through_promotions_ge", "pinned_average_daily_spend", CHANNELS),
    } <= set(expected)
    assert {key: first_cte(repo, anfra_tool, *key)[0] for key in expected} == expected
