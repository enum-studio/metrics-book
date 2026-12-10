"""The unique() check against the recorded reading of every join shape.

No Docker: `shapes_recording.json` holds what the pinned anfra compiled each shape
to (see test_unique_source_shapes_against_anfra.py, which proves the recording
still holds). The check's warning or silence, its pins and its no-pin texts are
compared with it.
"""

from pathlib import Path

from semantic_rules.semantic_rules_support import write_files
from semantic_rules.unique_source_shapes import (
    CHANNELS,
    REFUSED,
    anfra_refusal,
    load_recording,
    no_pin_errors,
    pinned_cases,
    pins_not_own_first,
    recorded_cases,
    short,
)
from semantic_rules.unique_source_support import CASES, COLUMNS, files, still_warned

from metrics_book.conventions.model import DEFAULTS
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.unique_source import (
    fact_test,
    unique_readings,
    unique_source_warnings,
)

FULL = {short(model): model for model in COLUMNS}


def test_every_recorded_shape_reads_as_the_check_predicts(tmp_path: Path) -> None:
    assert len(FULL) == len(COLUMNS)
    cases = recorded_cases()
    repo = write_files(tmp_path / "repo", files(cases))
    blocks = read_repo(repo)
    found = list(unique_source_warnings(repo, blocks))
    is_fact = fact_test(DEFAULTS)
    recording = load_recording()
    assert set(recording["reads"]) == {
        f"{name}|{metric}" for name, case in cases.items() for metric in case.metrics
    }, "the recording is stale: record it against anfra"
    readings = {
        f"{r.dataset.name}|{r.field.name}": r
        for r in unique_readings(blocks)
        if r.breakdown == CHANNELS
    }
    warned = {
        f"{p.value['dataset']}|{str(p.name).split('.')[-1]}": p
        for p in found
        if CHANNELS in p.value["breakdowns"]
    }
    wrong = []
    for key, cte in recording["reads"].items():
        reading = readings.get(key)
        if cte == REFUSED:
            if reading is not None:
                wrong.append((key, "anfra refuses it, the check reads it"))
            continue
        if reading is None:
            # The metric's own fact is read first: a fact, and no warning.
            if not is_fact(FULL[cte[0]]) or key in warned:
                wrong.append((key, "anfra compiles it, the check has no reading"))
            continue
        models = [FULL[name] for name in cte]
        if models[0] != reading.ranked[0] or set(models) != set(reading.joined):
            wrong.append((key, "pick or joined", cte, reading.ranked, reading.joined))
            continue
        # Another fact joined before any fact the metric reads decides the rows,
        # unless the metric reaches no pair at all.
        reads = set(reading.reads)
        others = [
            m
            for i, m in enumerate(models)
            if is_fact(m) and m not in reads and not set(models[:i]) & reads
        ]
        truth = bool(others) and bool(reads) and models[0] not in reads
        listed = warned[key].value["lists"] if key in warned else None
        if key.split("|")[0] in CASES or (
            listed is not None and not is_fact(listed) and listed == models[0]
        ):
            # The named cases state their own expectation, tested elsewhere, and
            # so does a dimension anfra reads FROM that the warning names, such
            # as one row per channel per day (channel_days_listed_first).
            truth = truth or key in warned
        if (key in warned) != truth:
            wrong.append((key, "warning", cte, key in warned, reading.reads))
    assert not wrong, wrong


def test_every_printed_pin_puts_the_metrics_own_fact_first(tmp_path: Path) -> None:
    cases = recorded_cases()
    repo = write_files(tmp_path / "repo", files(cases))
    found = list(unique_source_warnings(repo, read_repo(repo)))
    fixed, pins = pinned_cases(cases, found)
    recording = load_recording()
    assert set(recording["pins"]) == set(pins), "the recording is stale"
    assert pins, "no pin is printed for any shape"
    # The pin, applied, leaves the check silent for what it was printed for.
    pinned = write_files(tmp_path / "pinned", files(fixed))
    assert still_warned(found, unique_source_warnings(pinned, read_repo(pinned))) == []
    assert pins_not_own_first(found, recording["pins"]) == []


def test_every_no_pin_text_is_true_of_its_joins(tmp_path: Path) -> None:
    cases = recorded_cases()
    repo = write_files(tmp_path / "repo", files(cases))
    blocks = read_repo(repo)
    texts = [
        p for p in unique_source_warnings(repo, blocks) if "No single" in p.suggestion
    ]
    assert texts, "no shape has a no-pin text"
    wrong = {
        p.value["dataset"]: errors
        for p in texts
        if (errors := no_pin_errors(blocks, p))
    }
    assert not wrong, wrong


def test_only_anfras_own_refusal_records_a_shape_as_refused() -> None:
    refused = (
        "---\nerror:\n  code: query_invalid\n  scope: user\n  message: 'compile AQL"
        ' for dataset "x": Relationship not found. Cannot resolve relationship'
        ' between selected fields \'\n  request_id: ""\n'
    )
    assert anfra_refusal(refused)
    for failure in (
        "",
        "Error response from daemon: container is not running\n",
        "---\nerror:\n  code: internal\n  scope: system\n  message: boom\n",
        "---\nerror:\n  code: query_invalid\n  scope: system\n",
        "---\nerror:\n  code: query_invalid\n  scope: user\n"
        "  message: 'compile AQL for dataset \"x\": unknown field m'\n",
        "Traceback (most recent call last):\n  File x\n",
        "- not\n- a mapping\n",
    ):
        assert not anfra_refusal(failure), failure
