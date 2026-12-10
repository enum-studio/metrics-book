"""A seeded fuzz of the unique() check's suggestions, static only.

Random datasets drawn from the joins of CASES (see `fuzz_cases`). Every no-pin
text names no join that exists and no model the fact can reach without the
listed ones, and every printed pin, applied, leaves the check silent for each
breakdown it was printed for. No anfra: the proof that the pin lists the metric's
own fact is the recording in agent_first/test_unique_source_shapes.py.
"""

from pathlib import Path

import pytest
from semantic_rules.semantic_rules_support import write_files
from semantic_rules.unique_source_shapes import (
    FUZZ_SEEDS,
    FUZZ_SIZE,
    fuzz_cases,
    no_pin_errors,
)
from semantic_rules.unique_source_support import applied, files, still_warned

from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.unique_source import unique_source_warnings

# The draws that found the z1889, z259 and z1628 shapes, and the seed that
# draws each.
FOUND_BY = {1: ("z1889",), 2: ("z1889",), 3: ("z259", "z1628")}


@pytest.mark.parametrize("seed", FUZZ_SEEDS)
def test_every_suggestion_of_a_random_dataset_is_true(
    tmp_path: Path, seed: int
) -> None:
    cases = dict(fuzz_cases(seed, FUZZ_SIZE))
    assert set(FOUND_BY[seed]) <= set(cases)
    repo = write_files(tmp_path / "repo", files(cases))
    blocks = read_repo(repo)
    found = list(unique_source_warnings(repo, blocks))
    assert found, "no random dataset warns"
    texts = [p for p in found if "No single" in p.suggestion]
    assert texts, "no random dataset warns without a pin"
    assert {
        p.value["dataset"]: errors
        for p in texts
        if (errors := no_pin_errors(blocks, p))
    } == {}
    pinned = {
        name: case._replace(
            metrics={k: v for k, v in case.metrics.items() if k.startswith("pinned_")}
        )
        for name, case in applied(cases, found).items()
    }
    pinned = {name: case for name, case in pinned.items() if case.metrics}
    assert pinned, "no random dataset prints a pin"
    after = write_files(tmp_path / "pinned", files(pinned))
    left = still_warned(found, unique_source_warnings(after, read_repo(after)))
    assert left == []
