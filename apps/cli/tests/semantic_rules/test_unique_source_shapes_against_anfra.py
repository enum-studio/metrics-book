"""The recording of anfra's reading of every unique() join shape still holds.

`shapes_recording.json` holds, for each shape of `recorded_cases`, the models the
pinned anfra's first CTE reads under the channels (its FROM first), and the same
for the check's printed pin applied; "refused" where anfra refuses the shape. The
fast test agent_first/test_unique_source_shapes.py checks the warnings against it
without Docker. This one recompiles every shape and fails, naming each shape that
changed, when an anfra upgrade picks or joins another way, and fails, recording
or not, when a printed pin compiles with another fact read before the metric's
own. Needs docker and the
pinned image; the test fails, never skips, without them.

To regenerate the recording after an intended anfra change, run

    MB_RECORD_UNIQUE_SHAPES=1 uv run pytest -q \\
        apps/cli/tests/semantic_rules/test_unique_source_shapes_against_anfra.py

which rewrites the file and passes; review the diff, one entry a line.
"""

import os
import re
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import yaml

from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.unique_source import unique_source_warnings

from .test_unique_source_against_anfra import repository
from .unique_source_shapes import (
    CHANNELS,
    RECORDING,
    REFUSED,
    anfra_refusal,
    dump_recording,
    load_recording,
    pinned_cases,
    pins_not_own_first,
    recorded_cases,
    short,
)

MARTS = re.compile(r'"marts"\."(\w+)"')
Job = tuple[Path, str, str]
# A compile that fails without anfra refusing it is tried this many times.
ATTEMPTS = 3


def channel_cte(repo: Path, anfra_tool: str, dataset: str, metric: str) -> object:
    """The models of the CTE that lists the channels' rows: the first, unless
    anfra first builds a many_to_many bridge without them. REFUSED when anfra
    refuses the join shape. Any other failure is tried again, then fails the
    test with what docker and anfra printed, and SQL that reads no channels
    fails it at once: neither reads as a refusal."""
    query = f"explore {{ dimensions {{ {CHANNELS}.channel }} measures {{ {metric} }} }}"
    failures: list[str] = []
    for _ in range(ATTEMPTS):
        run = subprocess.run(
            [
                *("docker", "exec", "--workdir", str(repo.resolve()), anfra_tool),
                *("anfra", "query", "compile", "--dataset", dataset, query),
            ],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            check=False,
        )
        if not run.returncode:
            break
        if anfra_refusal(run.stderr):
            return REFUSED
        failures.append(
            f"exit {run.returncode}: {run.stderr.strip()[-2000:]}"
            f" {run.stdout.strip()[-2000:]}"
        )
        # A failure under load gets a moment to clear before the next try.
        time.sleep(1)
    else:
        raise AssertionError(
            f"{dataset}|{metric} did not compile and anfra did not refuse it, "
            f"{ATTEMPTS} times:\n" + "\n".join(failures)
        )
    sql = str(yaml.safe_load(run.stdout)["sql"])
    # A query with no GROUP BY is one CTE.
    parts = sql.split("GROUP BY")
    for part in parts[:-1] or parts:
        found = MARTS.findall(part)
        if CHANNELS in found:
            return [short(model) for model in found]
    raise AssertionError(
        f"{dataset}|{metric} compiled, but no CTE reads {CHANNELS}:\n{sql}"
    )


def test_every_recorded_shape_still_reads_as_recorded(
    tmp_path: Path, anfra_tool: str
) -> None:
    cases = recorded_cases()
    repo = repository(tmp_path / "repo", cases)
    warnings = list(unique_source_warnings(repo, read_repo(repo)))
    fixed, pins = pinned_cases(cases, warnings)
    pinned_repo = repository(tmp_path / "pinned", fixed)
    jobs: dict[str, dict[str, Job]] = {
        "reads": {
            f"{name}|{metric}": (repo, name, metric)
            for name, case in cases.items()
            for metric in case.metrics
        },
        "pins": {key: (pinned_repo, ds, metric) for key, (ds, metric) in pins.items()},
    }
    now: dict[str, dict[str, object]] = {}
    # The first compile of a project is slow and a parallel first one fails: do
    # one of each alone, so only a refusal anfra means is recorded.
    for section_jobs in jobs.values():
        root, name, metric = next(iter(section_jobs.values()))
        channel_cte(root, anfra_tool, name, metric)
    with ThreadPoolExecutor(6) as pool:
        for section, section_jobs in jobs.items():
            answers = pool.map(
                lambda job: channel_cte(job[0], anfra_tool, job[1], job[2]),
                section_jobs.values(),
            )
            now[section] = dict(zip(section_jobs, answers, strict=True))
    # Every printed pin, applied, compiles with the metric's own fact read before
    # any other fact, recording or not.
    assert pins_not_own_first(warnings, now["pins"]) == []
    if os.environ.get("MB_RECORD_UNIQUE_SHAPES") == "1":
        RECORDING.write_text(dump_recording(now))
        return
    recorded = load_recording()
    changed = {
        f"{section}: {key}": (recorded[section].get(key), value)
        for section, entries in now.items()
        for key, value in entries.items()
        if recorded[section].get(key) != value
    }
    gone = [
        f"{section}: {key}"
        for section, entries in recorded.items()
        for key in entries
        if key not in now[section]
    ]
    assert not changed and not gone, (changed, gone)
