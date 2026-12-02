"""--dry-run on a template command shows the diff and writes nothing: the project
hashes the same before and after, and the real run then writes what the diff showed."""

import json
import os
import subprocess
from pathlib import Path
from typing import Any

import pytest
import testkit
from docker_test_support import GIT_REPOSITORY_ENV
from templates_support import install, run_templates, snapshot


@pytest.fixture
def project(tmp_path: Path) -> Path:
    return testkit.project(tmp_path / "acme")


def document(command: str, project: Path, *extra: str) -> dict[str, Any]:
    result = run_templates(command, project, *extra, "--json")
    assert result.exit_code == 0, result.output
    shown: dict[str, Any] = json.loads(result.stdout)
    return shown


def _git(*arguments: str) -> None:
    # These calls also run safely outside pytest's configuration hook.
    environment = dict(os.environ)
    for name in GIT_REPOSITORY_ENV:
        environment.pop(name, None)
    subprocess.run(
        ["git", *arguments], env=environment, check=True, capture_output=True
    )


def test_template_git_ignores_inherited_repository_overrides(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("GIT_CEILING_DIRECTORIES", str(tmp_path))
    original, project = tmp_path / "original", tmp_path / "project"
    _git("init", str(original))
    config = original / ".git/config"
    before = config.read_bytes()
    with pytest.MonkeyPatch.context() as patch:
        for name in GIT_REPOSITORY_ENV:
            patch.setenv(name, str(original / ".git"))
        patch.setenv("GIT_CONFIG", str(config))
        patch.setenv("GIT_CONFIG_COUNT", "0")
        patch.setenv("GIT_CONFIG_PARAMETERS", "'review.inherited=dirty'")
        _git("init", str(project))
        _git("-C", str(project), "config", "review.probe", "written")
        (project / "tracked.txt").write_text("test\n")
        _git("-C", str(project), "add", "tracked.txt")
    assert config.read_bytes() == before
    assert (project / ".git/index").is_file()
    assert not (original / ".git/index").exists()
    assert not list((original / ".git/objects").glob("*/*"))


def test_install_dry_run_shows_what_install_writes_and_writes_nothing(
    project: Path,
) -> None:
    before = snapshot(project)

    dry = document("install", project, "--dry-run")

    assert snapshot(project) == before
    assert dry["dry_run"] is True
    assert "templates.lock.yml" in dry["changed"]
    assert "+++ b/templates.lock.yml" in dry["diff"]
    real = document("install", project)
    assert sorted(real["changed"]) == sorted(dry["changed"])


def test_remove_dry_run_shows_what_remove_deletes_and_writes_nothing(
    project: Path,
) -> None:
    install(project)
    before = snapshot(project)

    dry = document("remove", project, "--dry-run")

    assert snapshot(project) == before
    assert dry["changed"]
    assert "+++ /dev/null" in dry["diff"]
    real = document("remove", project)
    assert real["removed"] == dry["removed"]


def test_copy_dry_run_writes_nothing(project: Path) -> None:
    before = snapshot(project)

    dry = document("copy", project, "cohort", "--dry-run")

    assert snapshot(project) == before
    assert dry["changed"]
    assert not (project / dry["changed"][0]).exists()
    real = document("copy", project, "cohort")
    assert real["changed"] == dry["changed"]


@pytest.mark.parametrize("bad", ["malformed_lock", "unset_variable"])
def test_bad_package_inputs_refuse_without_installing(project: Path, bad: str) -> None:
    if bad == "malformed_lock":
        (project / "transform/package-lock.yml").write_text("packages: [")
    else:
        (project / "transform/packages.yml").write_text(
            "packages:\n  - package: dbt-labs/dbt_project_evaluator\n"
            "    version: \"{{ env_var('I_33NC_UNSET') }}\"\n"
        )
    before = snapshot(project)
    result = run_templates("install", project, "--json")
    assert result.exit_code == 1, result.output
    assert (
        json.loads(result.stdout)["refusals"][0]["code"]
        == "sync.package_contents_unpinned"
    )
    assert snapshot(project) == before


@pytest.mark.parametrize("dry_run", [False, True])
@pytest.mark.parametrize("retained", [False, True])
def test_private_package_canary_never_leaves_template_inputs(
    project: Path, monkeypatch: pytest.MonkeyPatch, dry_run: bool, retained: bool
) -> None:
    canary = "made-up-i33nc-private-token"
    monkeypatch.setenv("DBT_ENV_SECRET_PACKAGE_TOKEN", canary)
    declaration = (
        "packages:\n  - git: https://{{ env_var('DBT_ENV_SECRET_PACKAGE_TOKEN') }}"
        "@example.com/private.git\n    revision: " + "a" * 40 + "\n"
    )
    if retained:
        (project / "transform/package-lock.yml").write_text(
            "packages:\n  - name: dbt_utils\n    git: https://"
            + "{{ env_var('DBT_ENV_SECRET_PACKAGE_TOKEN') }}"
            + "@example.com/private.git\n    revision: "
            + "a" * 40
            + "\n"
        )
    else:
        (project / "transform/packages.yml").write_text(declaration)
    before = snapshot(project)
    result = run_templates(
        "install", project, "--json", *(["--dry-run"] if dry_run else [])
    )
    assert result.exit_code == 1
    assert canary not in result.output
    assert (
        "Private Git packages" in json.loads(result.stdout)["refusals"][0]["suggestion"]
    )
    assert snapshot(project) == before
    for path in project.rglob("*"):
        if path.is_file():
            assert canary.encode() not in path.read_bytes()


@pytest.mark.parametrize(
    "location",
    [
        "missing_name",
        "note",
        "top",
        "comment",
        "revision",
        "name",
        "identifier_name",
        "package",
        "anchor_name",
        "anchor_entry",
        "anchor_packages",
        "anchor_document",
        "directive",
        "directive_x",
        "directive_tag",
    ],
)
@pytest.mark.parametrize("route", ["lock", "preview", "install", "check"])
def test_lock_canaries_never_reach_output_or_written_files(
    project: Path, monkeypatch: pytest.MonkeyPatch, location: str, route: str
) -> None:
    import yaml
    from typer.testing import CliRunner

    from metrics_book.cli import app

    canary = (
        "https://made-up-round4-token@example.com/private.git"
        if location == "missing_name"
        else "made-up-round4-token"
        if location == "name"
        else "github_pat_round5_canary"
    )
    path = project / "transform/package-lock.yml"
    lock = yaml.safe_load(path.read_text())
    entry = lock["packages"][0]
    if location == "missing_name":
        entry.pop("name")
        entry["revision"] = canary
    elif location == "identifier_name":
        entry["name"] = canary
    elif location == "top":
        lock["note"] = canary
    elif location not in {
        "comment",
        "anchor_name",
        "anchor_entry",
        "anchor_packages",
        "anchor_document",
        "directive",
        "directive_x",
        "directive_tag",
    }:
        if location == "package":
            entry.pop("name")
        entry[location] = canary
    path.write_text(
        yaml.safe_dump(lock) + ("# " + canary if location == "comment" else "")
    )
    raw = path.read_text()
    if location.startswith("anchor"):
        raw = {
            "anchor_name": raw.replace("name: ", "name: &" + canary + " ", 1),
            "anchor_entry": raw.replace("- git:", "- &" + canary + "\n  git:", 1),
            "anchor_packages": raw.replace("packages:", "packages: &" + canary, 1),
            "anchor_document": "--- &" + canary + "\n" + raw,
        }[location]
    elif location.startswith("directive"):
        raw = (
            {
                "directive": "%" + canary + " anything",
                "directive_x": "%X " + canary,
                "directive_tag": "%TAG !x! tag:" + canary + ":",
            }[location]
            + "\n---\n"
            + raw
        )
    path.write_text(raw)
    before = snapshot(project)
    if route == "check":
        _git("init", str(project))
        _git("-C", str(project), "add", "transform/package-lock.yml")
        monkeypatch.chdir(project)
        result = CliRunner().invoke(app, ["check", "--staged", "--json"])
    elif route == "lock":
        result = CliRunner().invoke(
            app, ["packages", "lock", "--project", str(project), "--dry-run", "--json"]
        )
    else:
        result = run_templates(
            "install", project, "--json", *(["--dry-run"] if route == "preview" else [])
        )
    assert result.exit_code == 1, result.output
    assert canary not in result.output
    assert "sync.package_contents_unpinned" in result.output
    expected = (
        (
            "A core dependency is missing"
            if route == "check"
            else "Retained packages have no declaration"
        )
        if location == "identifier_name"
        else "Package lock format is invalid"
    )
    assert expected in result.output
    assert snapshot(project) == before


@pytest.mark.parametrize("dry_run", [False, True])
def test_declaration_anchors_cannot_reach_template_diffs(
    project: Path, dry_run: bool
) -> None:
    canary = "github_pat_declaration_canary"
    path = project / "transform/packages.yml"
    path.write_text(path.read_text().replace("packages:", "packages: &" + canary, 1))
    before = snapshot(project)
    result = run_templates(
        "install", project, "--json", *(["--dry-run"] if dry_run else [])
    )
    assert result.exit_code == 1 and canary not in result.output
    assert snapshot(project) == before


@pytest.mark.parametrize(
    "declarations",
    [
        'packages:\n- package: dbt-labs/dbt_utils\n  version: [">=1.4.1", "<=1.4.1"]\n',
        "---\npackages:\n- package: dbt-labs/dbt_utils\n  version: 1.4.1\n",
        "packages:\n- {package: dbt-labs/dbt_utils, version: 1.4.1}\n",
    ],
)
def test_valid_declaration_syntax_can_be_installed(
    project: Path, declarations: str
) -> None:
    (project / "transform/packages.yml").write_text(declarations + "# ghp_CANARY\n")
    result = run_templates("install", project, "--dry-run", "--json")
    assert result.exit_code == 0, result.output
    assert "ghp_CANARY" not in result.output


@pytest.mark.parametrize("case", ["unknown", "escaped", "comment", "empty"])
def test_package_command_previews_render_no_raw_text(project: Path, case: str) -> None:
    import yaml
    from dbt.config.project import package_config_from_data
    from dbt.task.deps import _create_sha1_hash
    from typer.testing import CliRunner

    from metrics_book.cli import app

    transform = project / "transform"
    if case in ("unknown", "escaped"):
        entry = {
            "name": "ghp_CANARY",
            "git": "https://github.com/ghp_CANARY/x.git",
            "revision": "a" * 40,
        }
        declarations = {"packages": [{key: entry[key] for key in ("git", "revision")}]}
        (transform / "packages.yml").write_text(yaml.safe_dump(declarations))
        lock = yaml.safe_load((transform / "package-lock.yml").read_text())
        lock["packages"].append(entry)
        lock["sha1_hash"] = _create_sha1_hash(
            package_config_from_data(declarations, declarations).packages
        )
        text = yaml.safe_dump(lock)
        (transform / "package-lock.yml").write_text(
            text.replace("name: ghp_CANARY", 'name: "ghp\\x5fCANARY"')
            if case == "escaped"
            else text
        )
        result = CliRunner().invoke(
            app, ["packages", "lock", "--project", str(project), "--dry-run", "--json"]
        )
        assert result.exit_code == 0
        safe = "ghp_CANARY" not in result.output
        assert safe
    else:
        (transform / "packages.yml").write_text(
            "packages: [] # ghp_CANARY\n"
            if case == "empty"
            else "# ghp_CANARY\npackages:\n"
            "- package: dbt-labs/dbt_project_evaluator\n  version: 1.4.1\n"
        )
    result = run_templates("install", project, "--dry-run", "--json")
    assert result.exit_code == 0
    safe = "ghp_CANARY" not in result.output
    assert safe


@pytest.mark.parametrize(
    "raw",
    [
        b"\xffghp_CANARY",
        rb'x: "\UFFFFFFFF" # ghp_CANARY',
        b"x: 2001-13-45 # ghp_CANARY",
        rb'packages_empty: "\ud800" # ghp_CANARY',
    ],
)
def test_template_lock_parser_refuses_without_quoting_source(
    project: Path, raw: bytes
) -> None:
    (project / "templates.lock.yml").write_bytes(raw)
    result = run_templates("install", project, "--dry-run", "--json")
    assert result.exit_code == 1 and "ghp_CANARY" not in result.output
    assert json.loads(result.stdout)["refusals"]
