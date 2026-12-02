import json
from pathlib import Path

import pytest
import testkit
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.output.refusal import RefusalError
from metrics_book.project.inputs import require_project_files


@pytest.mark.parametrize("command", ["check", "build"])
@pytest.mark.parametrize(
    "area", ["terms", "semantic", "access", "pipelines", "transform", "jobs"]
)
@pytest.mark.parametrize(
    "control", ["\n", "\t", "\x01", "\x1f", "\x7f", "\x80", "\x9f"]
)
def test_project_paths_refuse_controls_before_reading(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    command: str,
    area: str,
    control: str,
) -> None:
    root = testkit.project(tmp_path / "project", "path_probe")
    relative = f"{area}/bad{control}folder"
    (root / relative).mkdir(parents=True)
    # A content refusal keeps the unfixed build from reaching Docker.
    (root / "terms/broken.md").write_text("missing frontmatter")
    monkeypatch.chdir(root)
    arguments = [command, "--json"] + (["--dry-run"] if command == "check" else [])
    result = CliRunner().invoke(app, arguments)
    assert result.exit_code == 1, result.stdout
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "project.unusable"
    assert refusal["field"] == ascii(relative)[1:-1]
    assert refusal["value"] == f"U+{ord(control):04X}"
    assert refusal["rule"] == "Project paths cannot contain control characters."
    assert "Rename" in refusal["suggestion"]


@pytest.mark.parametrize("command", ["check", "build"])
@pytest.mark.parametrize("detail", [r"terms/bad\nfolder", "U+000A", "(U+000A); Rename"])
def test_plain_path_refusal_names_path_and_codepoint(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, command: str, detail: str
) -> None:
    root = testkit.project(tmp_path / "project", "path_probe")
    (root / "terms/bad\nfolder").mkdir()
    (root / "terms/broken.md").write_text("missing frontmatter")
    monkeypatch.chdir(root)
    arguments = [command] + (["--dry-run"] if command == "check" else [])
    result = CliRunner().invoke(app, arguments)
    assert result.exit_code == 1, result.output
    assert detail in result.output


def test_nested_dependency_paths_and_control_range(tmp_path: Path) -> None:
    (tmp_path / "stack.yml").touch()
    for nested in ("terms/.venv", "pipelines/node_modules", "jobs/.metrics_book/state"):
        folder = tmp_path / nested
        folder.mkdir(parents=True)
        ordinary = folder / "café.txt"
        ordinary.touch()
        require_project_files(tmp_path)
        for codepoint in [*range(1, 32), *range(127, 160)]:
            path = folder / f"bad{chr(codepoint)}name"
            path.touch()
            with pytest.raises(RefusalError):
                require_project_files(tmp_path)
            path.unlink()


def test_core_root_does_not_walk(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def unexpected_walk(*args: object, **kwargs: object) -> None:
        pytest.fail("A root without stack.yml must not walk project paths")

    monkeypatch.setattr(Path, "walk", unexpected_walk)
    require_project_files(tmp_path)
