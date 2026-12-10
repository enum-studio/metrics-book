"""Every pinned migration list ends at the journal's last tag, with no gap.

Four TypeScript files pin the migration chain. Their suites need Postgres, so
CI never ran them when a migration was added to the journal alone. This test
compares files only and runs in the fast suite.
"""

import json
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[4]
API = ROOT / "apps" / "api"
JOURNAL = API / "drizzle" / "meta" / "_journal.json"
LISTS = [
    "scripts/check_ops_migrations.ts",
    "src/db/check-ops-migrations.test.ts",
    "src/db/ops-upgrade_security_test.ts",
    "src/db/sync-schema_security_test.ts",
]
ENTRY = re.compile(r'\s*(?:\{ idx: \d+, tag: )?"(\d{4}_[a-z0-9_]+)"(?: \})?,\s*')
EXPECTED_LINE = re.compile(
    r'"Checked snapshots 0017 to (\d+), migrations through (\d+)"'
)
MIN_LIST = 10
# Function, view and grant migrations keep the preceding table snapshot, so
# the checker's snapshot range stops at the last migration outside this set.
FUNCTION_ONLY = re.compile(r"FUNCTION_ONLY_MIGRATIONS = new Set\(\[([^\]]*)\]\)")


def journal_tags() -> list[str]:
    entries = json.loads(JOURNAL.read_text(encoding="utf-8"))["entries"]
    return [entry["tag"] for entry in entries]


def last_snapshot_index(last: int) -> int:
    text = (API / LISTS[0]).read_text(encoding="utf-8")
    match = FUNCTION_ONLY.search(text)
    assert match, (
        f"apps/api/{LISTS[0]}: FUNCTION_ONLY_MIGRATIONS not found. Restore it "
        "or update this test's pattern."
    )
    function_only = {int(n) for n in re.findall(r"\d+", match[1])}
    while last in function_only:
        last -= 1
    return last


def runs_of_entries(text: str) -> list[list[str]]:
    runs: list[list[str]] = []
    current: list[str] = []
    for line in text.splitlines():
        match = ENTRY.fullmatch(line)
        if match:
            current.append(match[1])
        else:
            if len(current) >= MIN_LIST:
                runs.append(current)
            current = []
    if len(current) >= MIN_LIST:
        runs.append(current)
    return runs


def pinned_list(relative: str) -> list[str]:
    runs = runs_of_entries((API / relative).read_text(encoding="utf-8"))
    assert runs, (
        f"apps/api/{relative}: no list of migration tags found (a run of "
        f'{MIN_LIST} or more lines like `"0017_name",`). Restore the list '
        "or update this test's pattern."
    )
    newest = max(tag for run in runs for tag in run)
    return next(run for run in runs if newest in run)


def problems(relative: str, journal: list[str]) -> list[str]:
    pinned = pinned_list(relative)
    file = f"apps/api/{relative}"
    if pinned[0] not in journal:
        return [f"{file}: tag {pinned[0]} is not in the journal."]
    start = journal.index(pinned[0])
    wanted = journal[start:]
    found: list[str] = []
    for position, tag in enumerate(wanted):
        if tag not in pinned:
            previous = journal[start + position - 1] if position else journal[start]
            found.append(
                f"{file}: missing {tag}. Fix: add `{tag}` after `{previous}` in {file}."
            )
    extra = [tag for tag in pinned if tag not in wanted]
    if extra:
        found.append(
            f"{file}: lists {extra[0]}, which is not in the journal. Fix: remove it."
        )
    if not found and pinned != wanted:
        found.append(
            f"{file}: tags are out of journal order. Fix: sort them like the journal."
        )
    return found


@pytest.mark.parametrize("relative", LISTS)
def test_pinned_list_ends_at_journal_last_tag_without_gap(relative: str) -> None:
    journal = journal_tags()
    assert len(journal) > MIN_LIST, "journal has no migrations: check the path"
    assert problems(relative, journal) == []


def test_expected_line_names_the_last_snapshot_and_index() -> None:
    relative = "src/db/check-ops-migrations.test.ts"
    text = (API / relative).read_text(encoding="utf-8")
    match = EXPECTED_LINE.search(text)
    last = len(journal_tags()) - 1
    snapshot = last_snapshot_index(last)
    assert match, (
        f"apps/api/{relative}: expected line `Checked snapshots 0017 to N, "
        "migrations through M` not found."
    )
    assert (int(match[1]), int(match[2])) == (snapshot, last), (
        f"apps/api/{relative}: expected line names {match[1]} and {match[2]}; "
        f"the journal ends at {last} and its last table snapshot is {snapshot}. "
        f"Fix: `Checked snapshots 0017 to {snapshot}, migrations through {last}`."
    )
