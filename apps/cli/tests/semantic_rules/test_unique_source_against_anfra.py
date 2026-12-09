"""The fact the check predicts unique() lists is the fact the pinned anfra reads.

anfra compiles unique() broken down by channel to a first CTE that lists the
(channel, day) pairs of one fact; an anfra that picks another way fails here.
Needs docker and the pinned image; the test fails, never skips, without them.
"""

import re
from pathlib import Path

from metrics_book.anfra_check.check import CORE_ANFRA_SETTINGS
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.unique_source import unique_readings

from .semantic_rules_support import DATA_SOURCES, anfra_answer, write_files
from .unique_source_support import CASES, CHANNELS, DATES, SPEND, files

FIRST_SOURCE = re.compile(r'\bFROM\s+"marts"\."(\w+)"')


def test_anfra_lists_the_rows_of_the_fact_the_check_predicts(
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

    def first_source(dataset: str, metric: str, *, breakdown: bool = True) -> str:
        dimensions = f"dimensions {{ {CHANNELS}.channel }} " if breakdown else ""
        query = f"explore {{ {dimensions}measures {{ {metric} }} }}"
        answer = anfra_answer(
            repo, anfra_tool, "query", "compile", "--dataset", dataset, query
        )
        found = FIRST_SOURCE.search(str(answer["sql"]))
        assert found is not None, answer["sql"]
        return found[1]

    predicted = {
        (r.dataset.name, r.field.name): r.ranked[0]
        for r in unique_readings(read_repo(repo))
        if r.breakdown == CHANNELS
    }
    compiled = {key: first_source(*key) for key in predicted}
    assert compiled == predicted
    # The table of the spec, the suggested pin included.
    assert predicted[("orders_listed_first", "pinned_daily_spend")] == SPEND
    assert {name: predicted[(name, "average_daily_spend")] for name in CASES} == {
        name: case.source for name, case in CASES.items()
    }
    # Without a breakdown unique() lists the dates themselves, and the group form
    # and unique() of a fact's own column list that fact's rows: all are silent.
    assert (
        first_source("orders_listed_first", "average_daily_spend", breakdown=False)
        == DATES
    )
    assert first_source("orders_listed_first", "grouped_daily_spend") == SPEND
    assert first_source("orders_listed_first", "own_days_spend") == SPEND
