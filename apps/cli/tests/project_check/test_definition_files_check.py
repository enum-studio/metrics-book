import json
import subprocess
import sys
from pathlib import Path

import pytest
import testkit

from metrics_book.checks.definition_files import check_root, main
from metrics_book.checks.registry import checks_for


@pytest.mark.parametrize(
    "folder", ["pages", "actions", "records", "connections", "alerts"]
)
@pytest.mark.parametrize("name", ["note.yaml", "note.md", "nested/note.txt"])
def test_unselected_definition_files_refuse(
    tmp_path: Path, folder: str, name: str, capsys: pytest.CaptureFixture[str]
) -> None:
    root = testkit.project(tmp_path / "project")
    relative = f"{folder}/{name}"
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("not a definition\n")
    findings = check_root(root)
    assert len(findings) == 1
    assert findings[0]["code"] == "project.definition_file"
    assert findings[0]["field"] == relative
    assert findings[0]["file"] == str(path)
    assert findings[0]["suggestion"]
    assert main([str(path)]) == 1
    assert json.loads(capsys.readouterr().out)["field"] == relative


@pytest.mark.parametrize("folder", ["actions", "records", "connections", "alerts"])
def test_nested_write_definitions_refuse(tmp_path: Path, folder: str) -> None:
    root = testkit.project(tmp_path / "project")
    path = root / folder / "nested/note.yml"
    path.parent.mkdir(parents=True)
    path.write_text("name: note\n")
    assert [finding["field"] for finding in check_root(root)] == [
        f"{folder}/nested/note.yml"
    ]


def test_selected_definitions_and_digest_exclusions_pass(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = testkit.project(tmp_path / "project")
    for relative in (
        "pages/nested/page.yml",
        "actions/note.yml",
        "records/note.yml",
        "connections/crm.yml",
        "alerts/up.yml",
        "pages/__pycache__/note.txt",
    ):
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("definition\n")
    assert check_root(root) == []
    monkeypatch.chdir(root)
    registered = checks_for([Path("stack.yml")], all=False)
    assert any(
        check.name == "definition_files" and check.required for check in registered
    )


def test_nonempty_placeholder_refuses(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project")
    (root / "pages/.gitkeep").write_text("notes\n")
    assert [finding["field"] for finding in check_root(root)] == ["pages/.gitkeep"]


@pytest.mark.parametrize("relative", ["pages/x.yml", "pages/nested", "actions/x.yml"])
def test_linked_definition_has_a_structured_input_refusal(
    tmp_path: Path, relative: str
) -> None:
    root = testkit.project(tmp_path / "project")
    path = root / relative
    path.symlink_to("missing")
    result = subprocess.run(
        [sys.executable, "-I", "-m", "metrics_book.checks.definition_files", str(path)],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    assert result.returncode == 1, result.stderr
    assert "Traceback" not in result.stderr
    finding = json.loads(result.stdout)
    assert finding["code"] == "project.input_type"
    assert finding["field"] == relative
    assert finding["file"] == str(path)


@pytest.mark.parametrize("source", ["examples/ecommerce", "templates/ecommerce"])
def test_shipped_definition_roots_pass(repo_root: Path, source: str) -> None:
    assert check_root(repo_root / source) == []
