"""mb access policies sync: the core's policies over the project's own copy."""

import json
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner

from metrics_book.checks.domains import check_root
from metrics_book.cli import app
from metrics_book.init import access_files
from metrics_book.output import codes

RESTRICTED = """domains:
  people:
    owner: hr@example.com
    restricted: true
"""
# A reader rule from before access by domain: it reads tags, not `restricted`.
OLD_READERS = """apiVersion: api.cerbos.dev/v1
derivedRoles:
  name: dataset_readers
  definitions:
    - name: open_reader
      parentRoles: [viewer]
      condition:
        match:
          expr: size(R.attr.tags) > 0
"""
OWN = "access/policies/hr_lead.yaml"
READERS = "access/policies/dataset_readers.yaml"


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    files = {
        "stack.yml": "format: 1\n",
        "access/domains.yml": RESTRICTED,
        **access_files(),
        "access/policies/dataset_readers.yaml": OLD_READERS,
        OWN: "# the project's own rule\n",
    }
    del files["access/policies/domain.yaml"]
    for relative, text in files.items():
        (tmp_path / relative).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / relative).write_text(text)
    monkeypatch.chdir(tmp_path)
    return tmp_path


def run(*arguments: str) -> tuple[int, dict[str, Any]]:
    result = CliRunner().invoke(
        app, ["access", "policies", "sync", *arguments, "--json"]
    )
    return result.exit_code, json.loads(result.stdout)


def test_dry_run_shows_the_diff_and_writes_nothing(project: Path) -> None:
    code, out = run("--dry-run")

    assert code == 0
    assert out["dry_run"] is True
    assert out["changed"] == []
    assert out["files"] == [
        "access/policies/dataset_readers.yaml",
        "access/policies/domain.yaml",
    ]
    assert "+++ access/policies/domain.yaml" in out["diff"]
    assert "-          expr: size(R.attr.tags) > 0" in out["diff"]
    assert out["kept"] == [OWN]
    assert not (project / "access/policies/domain.yaml").exists()
    assert (project / "access/policies/dataset_readers.yaml").read_text() == (
        OLD_READERS
    )


def test_sync_writes_the_policies_the_outdated_check_asks_for(project: Path) -> None:
    [finding] = check_root(project)
    assert finding["code"] == codes.DOMAINS_POLICIES_OUTDATED
    assert "--overwrite <file> for each replaced file" in str(finding["suggestion"])

    # The suggestion as written: the dry run names the replaced file.
    _, dry = run("--dry-run")
    assert dry["replaced"] == [READERS]
    code, out = run("--overwrite", READERS)

    assert code == 0
    assert out["changed"] == [
        "access/policies/dataset_readers.yaml",
        "access/policies/domain.yaml",
    ]
    expected = access_files()
    for relative in out["changed"]:
        assert (project / relative).read_text() == expected[relative]
    # The project's own file stays, and the refusal clears.
    assert (project / OWN).read_text() == "# the project's own rule\n"
    assert check_root(project) == []
    # A second run changes nothing.
    again_code, again = run()
    assert again_code == 0
    assert again["changed"] == []
    assert again["diff"] == ""


def test_a_symlinked_policy_is_refused_and_nothing_is_written(
    project: Path, tmp_path_factory: pytest.TempPathFactory
) -> None:
    outside = tmp_path_factory.mktemp("outside") / "dataset_readers.yaml"
    outside.write_text(OLD_READERS)
    readers = project / "access/policies/dataset_readers.yaml"
    readers.unlink()
    readers.symlink_to(outside)

    code, out = run()

    assert code != 0
    assert out["refusals"][0]["code"] == codes.SYMLINK
    assert outside.read_text() == OLD_READERS
    # All or none: domain.yaml was not written either.
    assert not (project / "access/policies/domain.yaml").exists()


def test_a_shipped_file_the_project_changed_is_refused_without_overwrite(
    project: Path,
) -> None:
    """A project's narrowed copy is never replaced silently: nothing is written,
    domain.yaml included, until the person names the file."""
    code, out = run()

    assert code == 1
    [refusal] = out["refusals"]
    assert refusal["code"] == codes.ACCESS_POLICIES_OVERWRITE
    assert refusal["value"] == READERS
    assert f"--overwrite {READERS}" in refusal["suggestion"]
    assert (project / READERS).read_text() == OLD_READERS
    assert not (project / "access/policies/domain.yaml").exists()


def test_overwrite_names_only_a_shipped_file(project: Path) -> None:
    code, out = run("--overwrite", OWN)

    assert code == 2
    assert out["refusals"][0]["code"] == codes.ACCESS_POLICIES_OVERWRITE
    assert out["refusals"][0]["value"] == OWN
    assert (project / OWN).read_text() == "# the project's own rule\n"


def test_sync_lists_every_dataset_still_tagged_sensitivity(project: Path) -> None:
    (project / "semantic").mkdir()
    (project / "semantic/pay.dataset.aml").write_text(
        "@tag('domain:people')\n@tag('sensitivity:restricted')\n"
        "Dataset pay {\n  models: []\n}\n"
    )

    code, out = run("--dry-run")

    assert code == 0
    assert [
        (each["code"], each["field"], each["value"]) for each in out["retired_tags"]
    ] == [
        (
            codes.ACCESS_SENSITIVITY_TAG_RETIRED,
            "semantic/pay.dataset.aml:dataset pay:tags",
            "sensitivity:restricted",
        )
    ]
