"""mb templates install never reads, writes or deletes outside the project, and never
through a symlink, whichever of the lock, the template or the project names the path."""

import json
import os
from pathlib import Path

import pytest
import testkit
import yaml
from templates_support import install, run_templates, sha256, small_library, snapshot

from metrics_book.templates.lock import LOCK_FILE

SAMPLE = "pipelines/sample_ecommerce"


@pytest.fixture
def project(tmp_path: Path) -> Path:
    return testkit.project(tmp_path / "project")


@pytest.fixture
def outside(tmp_path: Path) -> Path:
    folder = tmp_path / "outside"
    folder.mkdir()
    return folder


def write_lock(project: Path, files: dict[str, str]) -> None:
    path = project / LOCK_FILE
    lock = (
        yaml.safe_load(path.read_text())
        if path.is_file()
        else {"templates": {"ecommerce": {"version": 1}}}
    )
    # These cases change file ownership, keeping the installed block ownership intact.
    lock["templates"]["ecommerce"]["files"] = files
    path.write_text(yaml.safe_dump(lock))


@pytest.mark.parametrize("kind", ["parent", "absolute", "empty"])
def test_a_lock_entry_that_leaves_the_project_is_refused_and_its_file_kept(
    project: Path, outside: Path, kind: str
) -> None:
    victim = outside / "victim.txt"
    victim.write_text("keep\n")
    entry = {
        "parent": "../outside/victim.txt",
        "absolute": str(victim),
        "empty": "",
    }[kind]
    write_lock(project, {entry: sha256(victim)})

    result = install(project)

    assert result.exit_code == 1
    assert f"{LOCK_FILE} lists {entry!r}" in result.output
    assert victim.read_text() == "keep\n"
    assert outside.is_dir()


@pytest.mark.parametrize(
    "key",
    [
        "pipelines/./sample_ecommerce/__init__.py",
        "./pipelines/sample_ecommerce/__init__.py",
        "pipelines//sample_ecommerce/__init__.py",
        "pipelines/sample_ecommerce/__init__.py/",
    ],
)
def test_a_lock_key_in_another_spelling_of_a_wanted_file_is_refused_and_it_is_kept(
    project: Path, key: str
) -> None:
    install(project)
    wanted = project / SAMPLE / "__init__.py"
    write_lock(project, {key: sha256(wanted)})

    result = install(project)

    assert result.exit_code == 1
    assert f"{LOCK_FILE} lists {key!r}" in result.output
    assert wanted.is_file()


def test_a_lock_key_in_another_case_is_not_removed_as_a_file_the_template_dropped(
    project: Path,
) -> None:
    install(project)
    wanted = project / SAMPLE / "__init__.py"
    write_lock(project, {"Pipelines/sample_ecommerce/__init__.py": sha256(wanted)})

    result = install(project, "--json")

    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["removed"] == []
    assert wanted.is_file()


def test_a_lock_key_for_a_second_name_of_a_wanted_file_is_kept_and_said_so(
    project: Path,
) -> None:
    install(project)
    wanted = project / SAMPLE / "__init__.py"
    os.link(wanted, project / "alias.py")
    write_lock(project, {"alias.py": sha256(wanted)})

    result = install(project)

    assert result.exit_code == 0, result.output
    assert "Kept alias.py: it is the same file as one the template installs" in (
        result.output
    )
    assert "0 removed" in result.output
    assert (project / "alias.py").is_file()


def test_a_dangling_symlink_in_the_way_is_refused_not_written_through(
    project: Path, outside: Path
) -> None:
    link = project / SAMPLE / "__init__.py"
    link.parent.mkdir(parents=True)
    link.symlink_to(outside / "created.txt")

    result = install(project)

    assert result.exit_code == 1
    assert f"{SAMPLE}/__init__.py" in result.output
    assert "symlink" in result.output
    assert not (outside / "created.txt").exists()


def test_a_symlinked_folder_in_the_project_is_refused_not_written_into(
    project: Path, outside: Path
) -> None:
    (outside / "pipes").mkdir()
    (project / SAMPLE).parent.mkdir(exist_ok=True)
    (project / SAMPLE).symlink_to(outside / "pipes")

    result = install(project)

    assert result.exit_code == 1
    assert "symlink" in result.output
    assert list((outside / "pipes").iterdir()) == []


def test_a_symlinked_folder_holding_a_locked_file_is_not_deleted_from(
    project: Path, outside: Path
) -> None:
    victim = outside / "victim.txt"
    victim.write_text("keep\n")
    (project / "old").symlink_to(outside)
    write_lock(project, {"old/victim.txt": sha256(victim)})

    result = install(project)

    assert result.exit_code == 1
    assert "old/victim.txt" in result.output
    assert victim.read_text() == "keep\n"


@pytest.mark.parametrize("kind", ["parent", "absolute", "empty"])
def test_a_destination_that_leaves_the_project_is_refused(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    project: Path,
    outside: Path,
    kind: str,
) -> None:
    destination = {
        "parent": "../outside/pipes",
        "absolute": str(outside / "pipes"),
        "empty": "''",
    }[kind]
    small_library(tmp_path, monkeypatch, {"a.py": "a\n"}, destination=destination)

    result = install(project)

    assert result.exit_code == 1
    assert "destination" in result.output
    assert list(outside.iterdir()) == []


def test_a_symlink_in_a_template_is_refused_not_copied_as_a_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, project: Path, outside: Path
) -> None:
    secret = outside / "secret.txt"
    secret.write_text("secret\n")
    template = small_library(tmp_path, monkeypatch, {"a.py": "a\n"})
    (template / "sample_data/pkg/secret.txt").symlink_to(secret)

    result = install(project)

    assert result.exit_code == 1
    assert "sample_data/pkg/secret.txt" in result.output
    assert "symlink" in result.output
    assert not (project / "pipelines/pkg").exists()


@pytest.mark.parametrize("extra", [[], ["--check"]])
def test_a_symlink_that_points_inside_the_project_is_refused_too(
    project: Path, extra: list[str]
) -> None:
    assert install(project).exit_code == 0
    installed = project / SAMPLE / "__init__.py"
    moved = project / "moved_init.py"
    installed.rename(moved)
    installed.symlink_to(moved)
    before = snapshot(project)

    result = install(project, *extra)

    assert result.exit_code == 1
    assert f"{SAMPLE}/__init__.py" in result.output
    assert "symlink" in result.output
    assert installed.is_symlink()
    assert snapshot(project) == before


def test_a_sample_destination_that_leaves_the_project_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, project: Path, outside: Path
) -> None:
    from templates_support import with_sample

    template = small_library(tmp_path, monkeypatch, {"a.py": "a\n"})
    with_sample(template)
    manifest = template / "template.yml"
    manifest.write_text(
        manifest.read_text().replace("pipelines/pkg", "../outside/pipes")
    )
    before = snapshot(project)
    result = install(project)
    assert result.exit_code == 1
    assert "destination" in result.output
    assert snapshot(project) == before
    assert list(outside.iterdir()) == []


@pytest.mark.parametrize("link_parent", [False, True])
def test_a_symlink_at_the_fills_path_is_refused_without_changes(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    project: Path,
    outside: Path,
    link_parent: bool,
) -> None:
    from templates_support import with_sample

    from metrics_book.templates.fills import FILLS, render_fills

    template = small_library(tmp_path, monkeypatch, {"a.py": "a\n"})
    with_sample(template)
    text = render_fills(
        {
            "stg_orders_base__orders": ["stg_orders_base__sample_ecommerce_orders"],
        }
    )
    target = outside / "staging_adapters.sql"
    target.write_text(text)
    fills = project / FILLS
    if link_parent:
        fills.parent.rename(project / "original_macros")
        fills.parent.symlink_to(outside, target_is_directory=True)
    else:
        fills.symlink_to(target)
    before = snapshot(project)
    result = install(project, "--json")
    assert result.exit_code == 1, result.output
    assert "symlink" in result.output
    assert snapshot(project) == before
    assert target.read_text() == text


@pytest.mark.parametrize(
    "source",
    ["nested/shell.yml", "../shell.yml", "..", "/shell.yml", "./shell.yml", ""],
)
def test_a_shell_part_refuses_any_source_other_than_a_plain_file_name(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, project: Path, source: str
) -> None:
    template = small_library(tmp_path, monkeypatch, {})
    (template / "nested").mkdir()
    (template / "nested/shell.yml").write_text("groups: []\n")
    (template / "shell.yml").write_text("groups: []\n")
    document = yaml.safe_load((template / "template.yml").read_text())
    document["parts"] = [
        {"name": "shell", "source": source, "kind": "shell", "destination": "shell.yml"}
    ]
    (template / "template.yml").write_text(yaml.safe_dump(document))
    before = snapshot(project)
    result = install(project)
    assert result.exit_code == 1, result.output
    assert "shell" in result.output
    assert snapshot(project) == before


@pytest.mark.parametrize("kind", ["directory", "destination", "symlink"])
def test_a_shell_part_refuses_folders_conflicting_destinations_and_symlinks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, project: Path, kind: str
) -> None:
    template = small_library(tmp_path, monkeypatch, {})
    part: dict[str, object] = {
        "name": "shell",
        "source": "shell.yml",
        "kind": "shell",
        "destination": "shell.yml",
    }
    if kind == "directory":
        (template / "shell.yml").mkdir()
    elif kind == "destination":
        part["destination"] = "pages"
        (template / "shell.yml").write_text("groups: []\n")
    else:
        (template / "shell.yml").symlink_to(template / "template.yml")
    document = yaml.safe_load((template / "template.yml").read_text())
    document["parts"] = [part]
    (template / "template.yml").write_text(yaml.safe_dump(document))
    before = snapshot(project)
    result = install(project)
    assert result.exit_code == 1, result.output
    assert ("symlink" if kind == "symlink" else "shell") in result.output
    assert snapshot(project) == before


@pytest.mark.parametrize("value", [True, False, "true", 1, None])
def test_removed_root_parts_are_refused_with_a_stable_code(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, project: Path, value: object
) -> None:
    template = small_library(tmp_path, monkeypatch, {})
    document = yaml.safe_load((template / "template.yml").read_text())
    document["parts"] = [
        {"name": "root", "source": "shell.yml", "destination_root": value}
    ]
    (template / "template.yml").write_text(yaml.safe_dump(document))
    before = snapshot(project)
    refused = install(project, "--json")
    assert refused.exit_code == 1, refused.output
    refusal = json.loads(refused.stdout)["refusals"][0]
    assert refusal["code"] == "template.refused"
    assert "destination_root" in refusal["rule"]
    assert refusal["value"] == "destination_root"
    assert snapshot(project) == before


def test_force_refuses_ambiguous_group_ownership_without_removing_any_group(
    project: Path,
) -> None:
    added = install(project)
    assert added.exit_code == 0, added.output
    shell = project / "shell.yml"
    document = yaml.safe_load(shell.read_text())
    document["groups"].append({"name": "Overview", "pages": []})
    shell.write_text(yaml.safe_dump(document))
    before = snapshot(project)
    refused = run_templates("remove", project, "--force")
    assert refused.exit_code == 1, refused.output
    assert "ambiguous" in refused.output
    assert snapshot(project) == before
