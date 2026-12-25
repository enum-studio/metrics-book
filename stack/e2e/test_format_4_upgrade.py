"""A deployed format 3 project moves past format 4, DuckLake marts, to today's.

The group's copy of the example starts at format 3: each mart external, as
format 3 wrote it, and the format 3 schema macro. prepare runs `mb upgrade`'s
own code, all but its closing `mb check --all`, and the copy must come out as
the shipped example. The stack then serves it.

No runner from before the lake exists in this checkout (ducklake-marts spec,
D13), so the test makes a published generation look like one once a newer run
serves: it removes the older generation's catalog copy, the one thing rollback
reads to tell a generation from before the lake. A build reads only the served
generation's catalog, so the older one is a rollback target and nothing else.
"""

import json
import shutil
import sys
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from anfra_upgrade_support import capture_snapshot
from e2e_support import CORE_ROOT, E2eStack, JobRun, commit_project, run
from test_anfra_upgrade import QUERIES

from metrics_book import __version__
from metrics_book.project import FORMAT
from metrics_book.semantic_rules.golden import read_golden
from metrics_book.templates.lock import file_digest, read_lock, write_lock
from metrics_book.upgrade.format_4 import EXTERNAL, OPTIONS_COMMENT
from metrics_book_runner.warehouses.lake_generation import CATALOG_COPY

# The example ships the template's golden questions, kept with the template.
SEMANTIC = CORE_ROOT / "templates/ecommerce/semantic"
FROZEN_MACRO = (
    CORE_ROOT / "apps/cli/tests/upgrade/frozen/generate_schema_name_format_3.sql"
)
SCHEMA_MACRO = "transform/macros/generate_schema_name.sql"
LAKE_LAYER = "    materialized: table\n"
# Format 3's mart layer, in the migration's own words (its frozen fixtures pin
# them), so this file names the old path only through the migration.
EXTERNAL_LAYER = (
    f'    materialized: "{EXTERNAL}"\n    {OPTIONS_COMMENT}\n'
    "    options: { compression: zstd }\n"
)
STATE = CORE_ROOT / ".metrics_book/state/format-4-upgrade"
WORKER = "1001:1000"
MANAGED_LOCK = ".metrics_book/managed.lock.yml"
RUNTIME = ".metrics_book/stack/monitoring/runtime/"
UPGRADE_WITHOUT_CHECK = """
import json, sys
from pathlib import Path
from metrics_book.commands.upgrade import run_upgrade

checked = []

def check_left_to_the_example(project):
    checked.append(str(project))
    return 0, "{}"

result = run_upgrade(
    Path.cwd(), sys.argv[1], dry_run=False, check_runner=check_left_to_the_example
)
document = result.document("upgrade")
print(json.dumps({**document, **result.details, "checked": checked}, default=str))
"""
# The stack.yml header is the project's own text: the migration moves the
# format key and leaves the comment above it.
HEADER = (f"Project format {FORMAT};", "Project format 3;")

UNSEAL = """
import json, os, stat, sys
folder = os.path.join("/data/marts", sys.argv[1])
mode = stat.S_IMODE(os.stat(folder).st_mode)
os.chmod(folder, mode | stat.S_IWUSR)
try:
    os.unlink(os.path.join(folder, sys.argv[2]))
finally:
    os.chmod(folder, mode)
print(json.dumps(os.path.lexists(os.path.join(folder, sys.argv[2]))))
"""


def to_format_3(root: Path) -> list[str]:
    """Rewrites the example copy at root as format 3 held it, and relocks it, so
    the copies still count as unedited template files. Returns the marts files."""
    lock = read_lock(root)
    locked = {path: name for name, entry in lock.items() for path in entry.files}
    hashes: dict[str, dict[str, str]] = {}
    marts = []
    for path in sorted((root / "transform").rglob("marts/marts.yml")):
        relative = path.relative_to(root).as_posix()
        text = path.read_text()
        assert text.count(LAKE_LAYER) == 1, relative
        rewritten = text.replace(LAKE_LAYER, EXTERNAL_LAYER)
        path.write_text(rewritten)
        marts.append(relative)
        if relative in locked:
            hashes.setdefault(locked[relative], {})[relative] = file_digest(
                relative, rewritten.encode()
            )
    write_lock(
        root,
        {
            name: replace(entry, files=entry.files | hashes.get(name, {}))
            for name, entry in lock.items()
        },
    )
    shutil.copyfile(FROZEN_MACRO, root / SCHEMA_MACRO)
    stack = root / "stack.yml"
    text = stack.read_text()
    today = f"\nformat: {FORMAT}\n"
    assert today in text and HEADER[0] in text
    stack.write_text(text.replace(today, "\nformat: 3\n").replace(*HEADER))
    return marts


def files(root: Path) -> dict[str, bytes]:
    """The files git would track: mb check leaves dbt packages and its own
    progress behind, both ignored."""
    listed = run(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        cwd=root,
    )
    return {name: (root / name).read_bytes() for name in listed.split("\0") if name}


def prepare(root: Path) -> None:
    """The group's copy, upgraded from format 3 by mb upgrade's own code.

    Only the mb check --all that mb upgrade ends with is left out: it takes
    most of this check's deadline, and the byte check below holds the result
    to the shipped example, which the example's own groups check. It runs in
    a Python of its own, since mb upgrade sets signal handlers and the image
    build calls this from a worker thread."""
    shipped = files(root)
    marts = to_format_3(root)
    commit_project(root)
    output = run(
        [sys.executable, "-c", UPGRADE_WITHOUT_CHECK, __version__],
        cwd=root,
        timeout=600,
    )
    STATE.mkdir(parents=True, exist_ok=True)
    (STATE / "upgrade.json").write_text(output)
    document = json.loads(output)
    assert document["ok"], output
    assert document["checked"], "mb upgrade wrote nothing to check"
    migrated = document["migrated"]
    assert isinstance(migrated, list)
    (report,) = [entry for entry in migrated if entry.get("from_format") == 3]
    assert sorted(done["file"] for done in report["files_rewritten"]) == marts
    assert sorted(report["templates_relocked"]) == marts
    # What the migration leaves for a person is what the example ships as it
    # is: an incremental mart, which format 4 keeps (the byte check below).
    left = report["materializations_left"]
    assert all("'incremental'" in item["value"] for item in left), left
    assert report["schema_macro"]["status"] == "replaced"
    # mb upgrade refreshes compose.yml from the core: the shipped one, without
    # the container names this test gave the copy, which go back.
    upgraded = files(root)
    shipped_compose = CORE_ROOT / "examples/ecommerce/compose.yml"
    assert upgraded["compose.yml"] == shipped_compose.read_bytes()
    (root / "compose.yml").write_bytes(shipped["compose.yml"])
    upgraded["compose.yml"] = shipped["compose.yml"]
    upgraded["stack.yml"] = upgraded["stack.yml"].replace(
        HEADER[1].encode(), HEADER[0].encode()
    )
    # mb's own records are not the migration's: the upgrade writes the managed
    # lock for the new core, and its mb check renders the monitoring runtime
    # from this run's environment. The shipped bytes go back for the stack.
    lock = upgraded.pop(MANAGED_LOCK)
    assert f"core: {__version__}\n".encode() in lock
    shipped.pop(MANAGED_LOCK, None)
    for name in [name for name in upgraded if name.startswith(RUNTIME)]:
        if name in shipped:
            (root / name).write_bytes(shipped[name])
            upgraded[name] = shipped[name]
    changed = sorted(
        name
        for name in upgraded.keys() | shipped.keys()
        if upgraded.get(name) != shipped.get(name)
    )
    assert changed == [], changed


def golden_numbers(stack: E2eStack, name: str) -> dict[str, Any]:
    queries = {
        f"golden.{index}.{entry['question']}": {
            "dataset": entry["dataset"],
            "query": entry["aql"],
        }
        for index, entry in enumerate(read_golden(SEMANTIC)[0])
    }
    return capture_snapshot(stack, STATE / f"{name}.json", "anfra", QUERIES, queries)


def chain(stack: E2eStack) -> JobRun:
    ran = stack.run_job("chain")
    assert (ran.status, ran.error) == ("passed", None)
    assert stack.served_run() == ran.id
    return ran


@pytest.fixture(scope="module")
def upgraded(stack: E2eStack, first_run: JobRun) -> dict[str, Any]:
    assert (first_run.status, first_run.error) == ("passed", None)
    assert stack.served_run() == first_run.id
    return {"run": first_run.id, "numbers": golden_numbers(stack, "first")}


def test_an_upgraded_format_3_project_builds_its_marts_into_the_lake(
    stack: E2eStack, upgraded: dict[str, Any]
) -> None:
    assert upgraded["numbers"], "the example has golden questions"
    sealed = stack.jobs_python(
        "import json, os, sys; print(json.dumps(os.path.lexists(sys.argv[1])))",
        f"/data/marts/{upgraded['run']}/{CATALOG_COPY}",
    )
    assert sealed is True


def test_rollback_to_a_generation_from_before_the_lake_is_refused(
    stack: E2eStack, upgraded: dict[str, Any]
) -> None:
    before = upgraded["run"]
    # The rollback below serves this run again and compares its numbers.
    first_lake = chain(stack)
    # The generation published before, now the rollback target, as rollback
    # sees one from before the upgrade. The worker owns each generation's folder.
    assert stack.jobs_python(UNSEAL, before, CATALOG_COPY, user=WORKER) is False

    refused = stack.run_job("rollback")
    assert refused.status == "failed", refused
    assert refused.error == "RollbackError: rollback_before_upgrade", refused
    assert stack.served_run() == first_lake.id

    second_lake = chain(stack)
    rolled = stack.run_job("rollback")
    assert (rolled.status, rolled.error) == ("passed", None)
    assert stack.served_run() == first_lake.id != second_lake.id
    assert golden_numbers(stack, "rolled_back") == upgraded["numbers"]
