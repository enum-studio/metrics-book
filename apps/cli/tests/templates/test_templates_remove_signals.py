import hashlib
import json
import re
import signal
import subprocess
import sys
from pathlib import Path

import pytest
import testkit
import yaml
from atomic_support import SIGNALS
from cli_support import Repository
from templates_support import contract_library, install, run_templates, small_library

from metrics_book.output.dry_run import files_under
from metrics_book.project.warehouse_drops import DropEntry, load_drops, write_drops
from metrics_book.templates.drops import checked_objects
from metrics_book.templates.fills import FILLS
from metrics_book.templates.library import load_template
from metrics_book.templates.lock import LOCK_FILE, read_drop_records

STAGING = "transform/models/templates/ecommerce/orders_base/staging"
LANDINGS = (
    "warehouse_drops.yml",
    "pipelines/pkg/__init__.py",
    "pipelines/pkg/a.py",
    f"{STAGING}/stg_orders_base__sample_ecommerce_orders.sql",
    f"{STAGING}/stg_orders_base__sample_ecommerce_orders.yml",
    FILLS,
    LOCK_FILE,
)
DRIVER = (
    SIGNALS
    + r"""
import threading
# The command starts native worker threads that leave these signals unblocked.
# While a landing blocks them on the main thread, the kernel hands the signal to
# one of those threads, whose handler can run only after the last landing. A
# thread of our own guarantees a taker. Python writes the wakeup byte once it
# has recorded the signal, so the landing goes on only after the signal arrived.
taker = threading.Thread(target=threading.Event().wait, daemon=True)
taker.start()
woken, wakeup = os.pipe()
os.set_blocking(wakeup, False)
signal.set_wakeup_fd(wakeup)

def send(number):
    os.kill(os.getpid(), number)
    if number != signal.SIGKILL:
        os.read(woken, 1)

from metrics_book.templates import library
library.PACKAGED = root.parent / "library"
os.chdir(root.parent / "elsewhere")
from metrics_book.cli import app
app(["templates", sys.argv[5], "ecommerce", "--project", str(root),
     "--json", *sys.argv[6:]], prog_name="mb")
"""
)


def make_signal_project(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    installed: bool = True,
    aliased: bool = True,
    hub_packages: tuple[tuple[str, str], ...] = (),
) -> Path:
    """A project with the small template library. aliased gives one template
    model a dbt alias, as a project from before format 3 may have, so a drop
    list must record the relation the alias names; mb check refuses it
    (models.one_name), so a test that runs mb check passes aliased=False."""
    library = small_library(
        tmp_path,
        monkeypatch,
        {"__init__.py": "", "a.py": "VALUE = 1\n"},
        hub_packages=hub_packages,
    )
    contract_library(library)
    (library / "warehouse_objects.json").write_text(
        json.dumps(checked_objects(load_template(library)))
    )
    root = testkit.project(tmp_path / "project")
    if aliased:
        config_path = root / "transform/dbt_project.yml"
        config = yaml.safe_load(config_path.read_text())
        config["models"]["acme"]["templates"] = {
            "ecommerce": {
                "orders_base": {
                    "staging": {
                        "stg_orders_base__sample_ecommerce_orders": {
                            "+alias": "actual_sample"
                        }
                    }
                }
            }
        }
        config_path.write_text(yaml.safe_dump(config, sort_keys=False))
    if installed:
        assert install(root).exit_code == 0
    if aliased or installed:
        Repository(root).commit("Prepare the project")
    return root


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    return make_signal_project(tmp_path, monkeypatch)


def snapshot(root: Path) -> dict[str, bytes]:
    return {name: path.read_bytes() for name, path in files_under(root).items()}


def normalized(root: Path) -> dict[str, bytes]:
    (entry,) = load_drops(root)
    # The timestamp can change on retry. The lock-derived suffix must stay exact.
    prefix, _ = entry.id.rsplit("-", 1)
    result = {
        name: data.replace(prefix.encode(), b"<entry>")
        for name, data in snapshot(root).items()
        if not name.startswith(".metrics_book/state/")
    }
    result[LOCK_FILE] = re.sub(
        rb"(<entry>-[0-9a-f]{8}: )[0-9a-f]{64}", rb"\1<digest>", result[LOCK_FILE]
    )
    return result


@pytest.fixture(scope="module")
def golden(tmp_path_factory: pytest.TempPathFactory) -> dict[bool, dict[str, bytes]]:
    # A clean sample-only removal passing mb check is proven on the real template
    # by test_templates_remove_sample.py::
    # test_real_removal_passes_fmt_and_check_and_names_the_unfilled_contract.
    results = {}
    for sample_only in (False, True):
        with pytest.MonkeyPatch.context() as patch:
            root = make_signal_project(tmp_path_factory.mktemp("clean-removal"), patch)
            extra = ("--sample-only",) if sample_only else ()
            result = run_templates("remove", root, *extra, "--json")
            assert result.exit_code == 0, result.output
            results[sample_only] = normalized(root)
    return results


def interrupt(
    project: Path, kind: str, path: str, when: str, *extra: str, command: str = "remove"
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-c", DRIVER, str(project), kind, path, when, command, *extra],
        capture_output=True,
        text=True,
        check=False,
    )


# Each landing and moment gets one catchable signal, the three taking turns.
# test_atomic_applied proves every signal on atomic_applied itself.
CATCHABLE = [
    (path, when, ("int", "term", "hup")[(index * 2 + offset) % 3])
    for index, path in enumerate(LANDINGS)
    for offset, when in enumerate(("before", "after"))
]


@pytest.mark.parametrize(("path", "when", "kind"), CATCHABLE)
def test_catchable_signal_at_each_landing_restores_the_original_project(
    project: Path, path: str, when: str, kind: str
) -> None:
    before = snapshot(project)
    result = interrupt(project, kind, path, when, "--sample-only")
    assert result.returncode != 0, result.stdout
    assert snapshot(project) == before
    assert not tuple((project / ".metrics_book/state").glob("atomic-*"))


@pytest.mark.parametrize("sample_only", [False, True])
@pytest.mark.parametrize("when", ["before", "after"])
def test_sigkill_at_every_landing_reuses_one_reviewed_entry_and_matches_a_clean_removal(
    project: Path, golden: dict[bool, dict[str, bytes]], sample_only: bool, when: str
) -> None:
    extra = ("--sample-only",) if sample_only else ()
    original = snapshot(project)
    preview = run_templates("remove", project, *extra, "--dry-run", "--json")
    assert preview.exit_code == 0, preview.output
    paths = json.loads(preview.stdout)["changed"]
    lock_bytes = (project / LOCK_FILE).read_bytes()
    suffix = hashlib.sha256(
        lock_bytes + b"ecommerce" + str(sample_only).encode()
    ).hexdigest()[:8]
    for path in paths:
        for name in snapshot(project):
            (project / name).unlink()
        for name, data in original.items():
            target = project / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        killed = interrupt(project, "kill", path, when, *extra)
        assert killed.returncode == -signal.SIGKILL, killed.stderr
        if (project / LOCK_FILE).read_bytes() != lock_bytes:
            assert len(load_drops(project)) == 1
            assert not (project / "pipelines/pkg/a.py").exists()
        entry_before = load_drops(project)
        if not entry_before:
            assert snapshot(project) == original
        abandoned = set((project / ".metrics_book/state").glob("atomic-*"))
        retried = run_templates("remove", project, *extra, "--json")
        finished = path == LOCK_FILE and when == "after"
        assert retried.exit_code == (1 if finished else 0), retried.output
        (entry,) = load_drops(project)
        assert entry.id.endswith("-" + suffix)
        assert entry.schemas == ("raw_pkg", "raw_pkg_staging")
        assert ("staging", "actual_sample") in entry.relations
        if entry_before:
            assert entry == entry_before[0]
        assert read_drop_records(project)["ecommerce"][entry.id]
        assert normalized(project) == golden[sample_only]
        assert set((project / ".metrics_book/state").glob("atomic-*")) == abandoned


def test_sigkill_retry_with_keep_data_does_not_authorize_drops(project: Path) -> None:
    result = interrupt(project, "kill", FILLS, "after", "--sample-only", "--keep-data")
    assert result.returncode == -signal.SIGKILL
    assert (
        run_templates("remove", project, "--sample-only", "--keep-data").exit_code == 0
    )
    assert not load_drops(project)
    assert not read_drop_records(project)


def test_interruption_keeps_an_existing_reviewed_list(project: Path) -> None:
    write_drops(project, (DropEntry("personal", "review", ("raw_personal",), ()),))
    before = snapshot(project)
    assert interrupt(project, "term", FILLS, "after", "--sample-only").returncode != 0
    assert snapshot(project) == before
    assert not tuple((project / ".metrics_book/state").glob("atomic-*"))


def test_later_install_keeps_deliberate_commits_after_a_completed_kill(
    project: Path,
) -> None:
    previous = (project / FILLS).read_bytes()
    assert (
        interrupt(project, "kill", LOCK_FILE, "after", "--sample-only").returncode
        == -signal.SIGKILL
    )
    repo = Repository(project)
    repo.commit("Remove the sample")
    (project / FILLS).write_bytes(previous)
    repo.commit("Put the fills back on purpose")
    (project / "own.txt").write_text("later work\n")
    repo.commit("Keep later work")
    before = snapshot(project)
    result = install(project)
    assert result.exit_code == 0, result.output
    assert snapshot(project) == before


def test_reviewed_drop_list_lands_before_any_sample_deletion(project: Path) -> None:
    lock = (project / LOCK_FILE).read_bytes()
    result = interrupt(
        project, "kill", "pipelines/pkg/__init__.py", "before", "--sample-only"
    )
    assert result.returncode == -signal.SIGKILL, result.stderr
    assert len(load_drops(project)) == 1
    assert (project / LOCK_FILE).read_bytes() == lock
    assert (project / "pipelines/pkg/a.py").exists()


def test_keep_data_retry_cancels_and_reports_the_unrecorded_drop_entry(
    project: Path,
) -> None:
    killed = interrupt(project, "kill", "warehouse_drops.yml", "after", "--sample-only")
    assert killed.returncode == -signal.SIGKILL
    entries = load_drops(project)
    result = run_templates("remove", project, "--sample-only", "--keep-data", "--json")
    assert result.exit_code == 0, result.output
    assert not load_drops(project)
    assert json.loads(result.stdout)["cancelled_drops"] == [entries[0].id]
    assert not read_drop_records(project)


def test_retry_reuses_the_reviewed_entry_after_its_model_files_are_gone(
    project: Path,
) -> None:
    killed = interrupt(
        project,
        "kill",
        f"{STAGING}/stg_orders_base__sample_ecommerce_orders.yml",
        "after",
        "--sample-only",
    )
    assert killed.returncode == -signal.SIGKILL
    entries = load_drops(project)
    assert entries[0].relations == (("staging", "actual_sample"),)
    result = run_templates("remove", project, "--sample-only", "--json")
    assert result.exit_code == 0, result.output
    assert load_drops(project) == entries
    from metrics_book.templates.drops import entry_digest

    assert read_drop_records(project)["ecommerce"][entries[0].id] == entry_digest(
        entries[0]
    )
