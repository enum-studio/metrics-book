import json
import shutil
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path

import pytest
import testkit
from cli_support import Repository
from templates_support import (
    contract_library,
    install,
    run_templates,
    sample_project,
    small_library,
    snapshot,
    with_sample,
)
from typer.testing import Result

from metrics_book.project.warehouse_drops import DropEntry, load_drops, write_drops
from metrics_book.templates.fills import (
    FILLS,
    read_fills,
    render_fills,
    replace_fills,
)
from metrics_book.templates.lock import LOCK_FILE, read_lock, write_lock

CONTRACT = "stg_orders_base__orders"
FILLER = "stg_orders_base__sample_ecommerce_orders"
STAGING = "transform/models/templates/ecommerce/orders_base/staging"
SAMPLE_PIPELINE = "pipelines/pkg/a.py"
CORE_FILES = (f"{STAGING}/{CONTRACT}.sql", f"{STAGING}/{CONTRACT}.yml")


def only_refusal(result: Result) -> dict[str, object]:
    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    for key in ("code", "field", "value", "rule", "suggestion"):
        assert refusal[key] is not None, refusal
    return dict(refusal)


def run_suggestion(project: Path, suggestion: object) -> Result:
    """Runs a suggestion of the form `mb templates <command> ecommerce [flags]`."""
    words = str(suggestion).split()
    assert words[:2] == ["mb", "templates"] and words[3] == "ecommerce", suggestion
    return run_templates(words[2], project, *words[4:], "--json")


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    return sample_project(tmp_path, monkeypatch)


def test_sample_removal_is_atomic_and_keeps_core(project: Path) -> None:
    path = project / "pipelines/pkg/a.py"
    path.write_text("changed\n")
    before = snapshot(project)
    result = run_templates("remove", project, "--sample-only")
    assert result.exit_code == 1, result.output
    assert "changed since installed" in result.output
    assert snapshot(project) == before
    preview = run_templates(
        "remove", project, "--sample-only", "--force", "--dry-run", "--json"
    )
    assert preview.exit_code == 0, preview.output
    assert all(
        name in json.loads(preview.stdout)["diff"]
        for name in (FILLS, LOCK_FILE, "warehouse_drops.yml")
    )
    assert snapshot(project) == before
    edits = read_lock(project)["ecommerce"].edits
    removed = run_templates("remove", project, "--sample-only", "--force", "--json")
    assert removed.exit_code == 0, removed.output
    result_json = json.loads(removed.stdout)
    assert result_json["sample_only"] is True
    after = snapshot(project)
    assert all(after[name] == before[name] for name in CORE_FILES)
    assert set(result_json["removed"]) == {
        "pipelines/pkg/__init__.py",
        SAMPLE_PIPELINE,
        f"{STAGING}/{FILLER}.sql",
        f"{STAGING}/{FILLER}.yml",
    }
    assert {
        k: v
        for k, v in before.items()
        if k not in (*result_json["removed"], FILLS, LOCK_FILE)
    } == {
        k: v
        for k, v in after.items()
        if k not in (FILLS, LOCK_FILE, "warehouse_drops.yml")
    }
    assert read_lock(project)["ecommerce"].edits == tuple(
        e for e in edits if e.startswith("hub_package:")
    )
    assert read_fills((project / FILLS).read_text()) == {}
    again = run_templates("remove", project, "--sample-only", "--json")
    refusal = json.loads(again.stdout)["refusals"][0]
    assert again.exit_code == 1
    assert refusal["code"] == "template.sample_not_installed"
    assert refusal["field"] == "--sample-only"
    assert refusal["value"] == "ecommerce"
    assert "already removed" in refusal["rule"]
    assert refusal["suggestion"] == "Nothing to do."
    assert snapshot(project) == after


@pytest.mark.parametrize("case", ["older", "no_sample"])
def test_sample_unavailable_refuses(project: Path, tmp_path: Path, case: str) -> None:
    if case == "older":
        entry = read_lock(project)["ecommerce"]
        write_lock(project, {"ecommerce": replace(entry, edits=())})
        (project / FILLS).unlink()
    else:
        manifest = tmp_path / "library/ecommerce/template.yml"
        manifest.write_text(
            manifest.read_text().replace("sample: true", "sample: false")
        )
    before = snapshot(project)
    outcome = run_templates("remove", project, "--sample-only", "--json")
    assert outcome.exit_code == 1, outcome.output
    refusal = json.loads(outcome.stdout)["refusals"][0]
    assert refusal["code"] == "template.sample_not_installed"
    assert refusal["suggestion"] == (
        "mb templates install ecommerce"
        if case == "older"
        else "Choose a template with sample parts."
    )
    assert snapshot(project) == before
    if case == "older":
        assert run_suggestion(project, refusal["suggestion"]).exit_code == 0
        assert run_templates("remove", project, "--sample-only").exit_code == 0


def test_full_remove_keeps_project_fills(project: Path) -> None:
    path = project / FILLS
    path.write_text(
        replace_fills(
            path.read_text(),
            {**read_fills(path.read_text()), "own_contract": ["own_filler"]},
        )
    )
    assert run_templates("remove", project, "--sample-only").exit_code == 0
    result = run_templates("remove", project, "--json")
    assert result.exit_code == 0, result.output
    assert read_fills(path.read_text()) == {"own_contract": ["own_filler"]}
    assert json.loads(result.stdout)["kept_fills"] == ["own_filler"]


@pytest.mark.parametrize("sample_only", [False, True])
def test_unreadable_fills_refuse_before_writing(
    project: Path, sample_only: bool
) -> None:
    (project / FILLS).write_text("{% set fills = dynamic %}")
    before = snapshot(project)
    result = run_templates(
        "remove", project, *(["--sample-only"] if sample_only else []), "--json"
    )
    assert result.exit_code == 1, result.output
    assert (
        json.loads(result.stdout)["refusals"][0]["code"] == "template.fills_unreadable"
    )
    assert snapshot(project) == before


@pytest.mark.parametrize("read_only", ["warehouse_drops.yml", LOCK_FILE, FILLS])
def test_failed_removal_changes_nothing_and_a_retry_writes_the_entry(
    project: Path, read_only: str
) -> None:
    personal = DropEntry("personal", "review", ("raw_personal",), ())
    write_drops(project, (personal,))
    path = project / read_only
    path.chmod(0o444)
    before = snapshot(project)
    failed = run_templates("remove", project, "--sample-only", "--json")
    assert failed.exit_code == 1, failed.output
    assert json.loads(failed.stdout)["refusals"]
    assert snapshot(project) == before
    assert not read_lock(project)["ecommerce"].sample_removed
    path.chmod(0o644)
    retried = run_templates("remove", project, "--sample-only", "--json")
    assert retried.exit_code == 0, retried.output
    assert read_lock(project)["ecommerce"].sample_removed
    (kept, written) = load_drops(project)
    assert kept == personal
    assert written.id == json.loads(retried.stdout)["drop_entry"]


@pytest.mark.parametrize(
    "extra",
    [
        "{# Keep my comment. #}\n",
        "{% macro own_macro() %} select 1 {% endmacro %}\n",
    ],
)
def test_full_remove_keeps_the_text_a_person_added(project: Path, extra: str) -> None:
    path = project / FILLS
    path.write_text(extra + path.read_text())
    result = run_templates("remove", project, "--json")
    assert result.exit_code == 0, result.output
    assert extra.strip() in path.read_text()
    assert read_fills(path.read_text()) == {}
    document = json.loads(result.stdout)
    assert document["kept_fills"] == []
    assert document["kept_fills_file"] is True


@pytest.mark.parametrize("already_empty", [False, True])
def test_full_remove_deletes_only_the_exact_empty_fills_file(
    project: Path, already_empty: bool
) -> None:
    path = project / FILLS
    if already_empty:
        path.write_text(render_fills({}))
    result = run_templates("remove", project, "--json")
    assert result.exit_code == 0, result.output
    assert not path.exists()
    assert json.loads(result.stdout)["kept_fills_file"] is False


def test_missing_fills_file_refuses_with_a_suggestion_that_passes(
    project: Path,
) -> None:
    (project / FILLS).unlink()
    before = snapshot(project)
    refusal = only_refusal(run_templates("remove", project, "--sample-only", "--json"))
    assert refusal["code"] == "template.fills_unreadable"
    assert refusal["field"] == FILLS
    assert refusal["value"] == "missing"
    assert snapshot(project) == before
    assert run_suggestion(project, refusal["suggestion"]).exit_code == 0
    assert (project / FILLS).is_file()
    assert run_templates("remove", project, "--sample-only").exit_code == 0
    assert read_fills((project / FILLS).read_text()) == {}


def test_a_line_a_person_wrote_for_the_sample_is_removed_and_reported(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    library = small_library(tmp_path, monkeypatch, {"__init__.py": "", "a.py": "a\n"})
    with_sample(library)
    project = testkit.project(tmp_path / "project")
    (project / FILLS).write_text(
        render_fills({CONTRACT: [FILLER, "stg_orders_base__own_orders"]})
    )
    assert install(project).exit_code == 0
    assert read_lock(project)["ecommerce"].edits == ()
    result = run_templates("remove", project, "--sample-only", "--json")
    assert result.exit_code == 0, result.output
    assert read_fills((project / FILLS).read_text()) == {
        CONTRACT: ["stg_orders_base__own_orders"]
    }
    document = json.loads(result.stdout)
    assert document["unowned_fills_removed"] == [FILLER]
    assert document["kept_fills"] == ["stg_orders_base__own_orders"]
    assert read_lock(project)["ecommerce"].sample_removed


def test_lock_omitting_sample_paths_refuses_and_install_moves_it_forward(
    project: Path,
) -> None:
    entry = read_lock(project)["ecommerce"]
    files = {k: v for k, v in entry.files.items() if k != SAMPLE_PIPELINE}
    write_lock(project, {"ecommerce": replace(entry, files=files)})
    before = snapshot(project)
    refusal = only_refusal(run_templates("remove", project, "--sample-only", "--json"))
    assert refusal["code"] == "template.sample_not_installed"
    assert refusal["field"] == "--sample-only"
    assert refusal["value"] == 1
    assert SAMPLE_PIPELINE in str(refusal["rule"])
    assert snapshot(project) == before
    assert not read_lock(project)["ecommerce"].sample_removed
    assert run_suggestion(project, refusal["suggestion"]).exit_code == 0
    assert run_templates("remove", project, "--sample-only").exit_code == 0
    assert not (project / SAMPLE_PIPELINE).exists()


@pytest.mark.parametrize("flags", [("--sample-only",), ()])
def test_changed_file_refusal_names_path_value_and_a_fix(
    project: Path, flags: tuple[str, ...]
) -> None:
    (project / SAMPLE_PIPELINE).write_text("changed\n")
    before = snapshot(project)
    refusal = only_refusal(run_templates("remove", project, *flags, "--json"))
    assert refusal["code"] == "template.refused"
    assert refusal["field"] == SAMPLE_PIPELINE
    assert len(str(refusal["value"])) == 64
    assert "changed since installed" in str(refusal["rule"])
    assert snapshot(project) == before
    assert refusal["suggestion"] == " ".join(
        ["mb templates remove ecommerce", *flags, "--force"]
    )
    assert run_suggestion(project, refusal["suggestion"]).exit_code == 0


def test_keep_data_survives_into_the_suggestion(project: Path) -> None:
    (project / SAMPLE_PIPELINE).write_text("changed\n")
    refusal = only_refusal(
        run_templates("remove", project, "--sample-only", "--keep-data", "--json")
    )
    assert run_suggestion(project, refusal["suggestion"]).exit_code == 0
    assert not (project / "warehouse_drops.yml").exists()


def test_a_folder_in_the_way_refuses_with_the_path(project: Path) -> None:
    path = project / SAMPLE_PIPELINE
    path.unlink()
    path.mkdir()
    before = snapshot(project)
    refusal = only_refusal(run_templates("remove", project, "--sample-only", "--json"))
    assert refusal["field"] == SAMPLE_PIPELINE
    assert refusal["value"] == "not a file"
    assert SAMPLE_PIPELINE in str(refusal["suggestion"])
    assert snapshot(project) == before
    path.rmdir()
    assert run_templates("remove", project, "--sample-only").exit_code == 0


@pytest.mark.parametrize("linked", ["file", "folder"])
def test_symlink_on_the_way_refuses_and_touches_nothing_outside(
    project: Path, tmp_path: Path, linked: str
) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    path = project / SAMPLE_PIPELINE
    if linked == "file":
        shutil.move(path, outside / path.name)
        path.symlink_to(outside / path.name)
    else:
        shutil.move(path.parent, outside / "pkg")
        path.parent.symlink_to(outside / "pkg", target_is_directory=True)
    held = snapshot(outside)
    refusal = only_refusal(run_templates("remove", project, "--sample-only", "--json"))
    assert refusal["code"] == "template.refused"
    assert str(refusal["field"]).startswith("pipelines/pkg/")
    assert refusal["value"] == "symlink"
    assert "Replace" in str(refusal["suggestion"])
    assert snapshot(outside) == held
    assert not read_lock(project)["ecommerce"].sample_removed
    if linked == "file":
        path.unlink()
        shutil.move(outside / path.name, path)
    else:
        path.parent.unlink()
        shutil.move(outside / "pkg", path.parent)
    assert run_templates("remove", project, "--sample-only").exit_code == 0


@pytest.mark.parametrize("flags", [("--sample-only",), ()])
def test_fills_symlink_guard_refuses_before_any_write(
    project: Path, tmp_path: Path, flags: tuple[str, ...]
) -> None:
    outside = tmp_path / "outside.sql"
    path = project / FILLS
    shutil.move(path, outside)
    path.symlink_to(outside)
    held = outside.read_bytes()
    before = snapshot(project)
    refusal = only_refusal(run_templates("remove", project, *flags, "--json"))
    assert refusal["code"] == "template.fills_unreadable"
    assert refusal["field"] == FILLS
    assert refusal["value"] == "symlink"
    assert "Replace" in str(refusal["suggestion"])
    assert outside.read_bytes() == held
    assert snapshot(project) == before
    path.unlink()
    shutil.move(outside, path)
    assert run_templates("remove", project, *flags).exit_code == 0


def test_text_names_the_entry_to_review(project: Path) -> None:
    result = run_templates("remove", project, "--sample-only")
    assert result.exit_code == 0, result.output
    (entry,) = load_drops(project)
    assert entry.id in result.output
    assert "Restored warehouse_drops.yml" not in result.output


def test_real_removal_passes_fmt_and_check_and_names_the_unfilled_contract(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    mb_with_containers: Callable[..., Result],
) -> None:
    library = small_library(tmp_path, monkeypatch, {"__init__.py": "", "a.py": "a\n"})
    contract_library(library)
    project = testkit.project(tmp_path / "project")
    assert install(project).exit_code == 0
    Repository(project).commit("Install the template")
    removed = run_templates("remove", project, "--sample-only")
    assert removed.exit_code == 0, removed.output
    monkeypatch.chdir(project)
    formatted = mb_with_containers("fmt", "--check", "--json")
    assert formatted.exit_code == 0, formatted.output
    checked = mb_with_containers("check", "--json")
    assert checked.exit_code == 0, checked.output
    (contracts,) = (
        each
        for each in json.loads(checked.stdout)["checks"]
        if each["name"] == "staging_contracts"
    )
    (finding,) = contracts["findings"]
    assert finding["code"] == "staging_contract.unfilled"
    assert finding["field"] == CONTRACT


def test_contract_fixture_reads_the_shipped_macro(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    library = small_library(tmp_path, monkeypatch, {"__init__.py": ""})
    contract_library(library)
    shipped = (
        Path(__file__).resolve().parents[4] / "templates/ecommerce/transform/macros"
    )
    assert (library / "transform/macros/staging_contract.sql").read_text() == (
        shipped / "staging_contract.sql"
    ).read_text()


def test_persistent_filler_survives_sample_removal_and_is_owned_until_full_removal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    library = small_library(tmp_path, monkeypatch, {"__init__.py": "", "a.py": "a\n"})
    with_sample(library)
    manifest = library / "template.yml"
    manifest.write_text(
        manifest.read_text()
        + "fills:\n  stg_orders_base__orders: stg_orders_base__records_orders\n"
    )
    filler = "stg_orders_base__records_orders.sql"
    core = library / "transform/models/orders_base/staging"
    (core / filler).write_text("select cast('ord_2' as varchar) as order_id\n")
    root = testkit.project(tmp_path / "project")
    assert install(root).exit_code == 0
    removed = run_templates("remove", root, "--sample-only")
    assert removed.exit_code == 0, removed.output
    assert (root / STAGING / filler).is_file()
    assert read_fills((root / FILLS).read_text()) == {
        CONTRACT: ["stg_orders_base__records_orders"]
    }
    assert (
        "fill:stg_orders_base__orders=stg_orders_base__records_orders"
        in read_lock(root)["ecommerce"].edits
    )
    assert install(root).exit_code == 0
    assert read_fills((root / FILLS).read_text()) == {
        CONTRACT: ["stg_orders_base__records_orders"]
    }
    removed = run_templates("remove", root)
    assert removed.exit_code == 0, removed.output
    assert not (root / FILLS).exists()
