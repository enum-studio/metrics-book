import json
from pathlib import Path

import pytest
from templates_support import install, run_templates
from test_templates_remove_signals import interrupt, snapshot
from test_templates_remove_signals import project as project

from metrics_book.project.warehouse_drops import DropEntry, load_drops, write_drops
from metrics_book.templates.drops import removal_suffix


def test_sample_removal_refuses_a_read_only_macros_directory_without_landing(
    project: Path,
) -> None:
    before = snapshot(project)
    folder = project / "transform/macros"
    folder.chmod(0o555)
    try:
        result = run_templates("remove", project, "--sample-only", "--json")
        assert result.exit_code == 1
        (refusal,) = json.loads(result.stdout)["refusals"]
        assert refusal["code"] == "filesystem.error"
        assert refusal["field"] == str(folder)
        assert snapshot(project) == before
        assert not load_drops(project)
    finally:
        folder.chmod(0o755)


@pytest.mark.parametrize("keep_data", [False, True])
@pytest.mark.parametrize("kind", ["prefix", "reason", "timestamp"])
def test_removal_never_adopts_or_cancels_a_persons_matching_suffix(
    project: Path, keep_data: bool, kind: str
) -> None:
    suffix = removal_suffix(project, "ecommerce", sample_only=True)
    personal = DropEntry(
        "cleanup-old-" + suffix
        if kind == "prefix"
        else "ecommerce-sample-"
        + ("invalid" if kind == "timestamp" else "20261104T120000Z")
        + "-"
        + suffix,
        "a person's cleanup"
        if kind == "reason"
        else "mb templates remove ecommerce --sample-only",
        ("raw_personal",),
        (),
    )
    write_drops(project, (personal,))
    result = run_templates(
        "remove",
        project,
        "--sample-only",
        "--json",
        *(("--keep-data",) if keep_data else ()),
    )
    assert result.exit_code == 0, result.output
    assert personal in load_drops(project)
    assert personal.id not in json.loads(result.stdout).get("cancelled_drops", [])
    if not keep_data:
        assert json.loads(result.stdout)["drop_entry"] != personal.id
        assert run_templates("remove", project, "--json").exit_code == 0
        assert install(project, "--json").exit_code == 0
        assert personal in load_drops(project)


def test_reuse_excludes_an_entry_the_lock_already_records() -> None:
    from metrics_book.templates.drops import pending_removal

    entry = DropEntry(
        "ecommerce-sample-20261104T120000Z-1234abcd",
        "mb templates remove ecommerce --sample-only",
        ("raw_pkg",),
        (),
    )
    assert (
        pending_removal(
            (entry,), "ecommerce", "1234abcd", sample_only=True, recorded={entry.id}
        )
        is None
    )
    assert (
        pending_removal(
            (entry,), "ecommerce", "1234abcd", sample_only=True, recorded=set()
        )
        == entry
    )


@pytest.mark.parametrize("change", ["flags", "lock"])
@pytest.mark.parametrize("json_output", [False, True])
def test_keep_data_reports_unrecorded_entries_it_cannot_withdraw(
    project: Path, change: str, json_output: bool
) -> None:
    killed = interrupt(project, "kill", "warehouse_drops.yml", "after", "--sample-only")
    assert killed.returncode != 0
    (entry,) = load_drops(project)
    if change == "lock":
        with (project / "templates.lock.yml").open("a") as lock:
            lock.write("# Deliberate change after the interrupted removal.\n")
    arguments = ("--sample-only",) if change == "lock" else ()
    result = run_templates(
        "remove",
        project,
        *arguments,
        "--keep-data",
        *(("--json",) if json_output else ()),
    )
    assert result.exit_code == 0, result.output
    assert load_drops(project) == (entry,)
    if json_output:
        document = json.loads(result.stdout)
        assert document["kept_drops"] == [entry.id]
        assert document["cancelled_drops"] == []
        assert document["drop_entry"] is None
    else:
        assert entry.id in result.stdout
        assert "will still drop data" in result.stdout
        assert "remove" in result.stdout


def test_keep_data_withdrawal_does_not_claim_already_dropped_data_is_kept(
    project: Path,
) -> None:
    killed = interrupt(project, "kill", "warehouse_drops.yml", "after", "--sample-only")
    assert killed.returncode != 0
    (entry,) = load_drops(project)
    result = run_templates("remove", project, "--sample-only", "--keep-data")
    assert result.exit_code == 0, result.output
    assert entry.id in result.stdout
    assert "Data already dropped stays dropped" in result.stdout
    assert "to keep its data" not in result.stdout
