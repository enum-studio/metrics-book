"""The model the check predicts unique() lists is the model the pinned anfra reads.

anfra compiles unique() broken down by another model to a first CTE that lists
the (breakdown, day) pairs of one model; an anfra that picks another way fails
here. Every reading is compiled, the ones the check stays silent on too, so a
wrong silence fails as surely as a wrong warning. Needs docker and the pinned
image; the test fails, never skips, without them.
"""

import re
from pathlib import Path

from metrics_book.anfra_check.check import CORE_ANFRA_SETTINGS
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.unique_source import (
    unique_readings,
    unique_source_warnings,
)

from .semantic_rules_support import DATA_SOURCES, anfra_answer, write_files
from .unique_source_support import CASES, CHANNELS, COLUMNS, DATES, SPEND, files

FIRST_SOURCE = re.compile(r'\bFROM\s+"marts"\."(\w+)"')


def test_anfra_lists_the_rows_of_the_model_the_check_predicts(
    tmp_path: Path, anfra_tool: str
) -> None:
    repo = write_files(
        tmp_path / "repo",
        {
            ".anfra/config.yml": CORE_ANFRA_SETTINGS,
            ".anfra/data_sources.yml": DATA_SOURCES,
            **files(),
        },
    )
    assert anfra_answer(repo, anfra_tool, "validate")["valid"] is True

    def first_source(dataset: str, metric: str, breakdown: str | None) -> str:
        dimensions = (
            f"dimensions {{ {breakdown}.{COLUMNS[breakdown][0][0]} }} "
            if breakdown
            else ""
        )
        query = f"explore {{ {dimensions}measures {{ {metric} }} }}"
        answer = anfra_answer(
            repo, anfra_tool, "query", "compile", "--dataset", dataset, query
        )
        found = FIRST_SOURCE.search(str(answer["sql"]))
        assert found is not None, answer["sql"]
        return found[1]

    blocks = read_repo(repo)
    readings = {
        (r.dataset.name, r.field.name, r.breakdown): r for r in unique_readings(blocks)
    }
    compiled = {key: first_source(*key) for key in readings}
    assert compiled == {key: r.ranked[0] for key, r in readings.items()}
    # Where the check is silent, anfra reads a fact the metric reads or a model
    # unique() or the breakdown names, never another fact.
    warned = {
        (value["dataset"], str(problem.name).split(".")[-1], breakdown)
        for problem in unique_source_warnings(repo, blocks)
        if isinstance(value := problem.value, dict)
        for breakdown in value["breakdowns"]
    }
    for key, reading in readings.items():
        if key not in warned:
            assert compiled[key] in (*reading.reads, *reading.wanted), key
    # The table of the spec, both suggested pins included.
    assert compiled[("orders_listed_first", "pinned_daily_spend", CHANNELS)] == SPEND
    assert compiled[("two_facts_listed_first", "pinned_daily_spend", CHANNELS)] == SPEND
    assert {
        name: compiled[(name, "average_daily_spend", case.breakdown)]
        for name, case in CASES.items()
    } == {name: case.source for name, case in CASES.items()}
    # Without a breakdown unique() lists the dates themselves, and the group form
    # lists the fact's own rows: both are silent.
    assert first_source("orders_listed_first", "average_daily_spend", None) == DATES
    assert first_source("orders_listed_first", "grouped_daily_spend", CHANNELS) == SPEND
