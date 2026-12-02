import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
import testkit
from conventions_support import run_check

from metrics_book.checks.registry import checks_for, invocations
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.render import render
from metrics_book.project import load_project


@pytest.mark.parametrize("state", ["missing", "edited", "orphan", "invalid", "fresh"])
def test_conventions_check_validates_and_refuses_stale(
    tmp_path: Path, state: str
) -> None:
    generated = tmp_path / ".metrics_book/conventions.md"
    (tmp_path / "stack.yml").touch()
    generated.parent.mkdir()
    if state != "orphan":
        (tmp_path / "conventions.yml").write_text(
            "format: 1\nsql: {line_length: 100}\n"
        )
    if state in {"fresh", "edited"}:
        loaded = load_conventions(tmp_path)
        assert loaded is not None
        generated.write_text(render(loaded) + ("edited\n" if state == "edited" else ""))
    if state == "orphan":
        generated.write_text("Old guidance.\n")
    if state == "invalid":
        (tmp_path / "conventions.yml").write_text("format: 1\nsql: {line_length: 10}\n")
    result = run_check(tmp_path)
    assert result.returncode == (0 if state == "fresh" else 1), result.stderr
    assert not result.stderr
    if state == "fresh":
        assert result.stdout == ""
    else:
        refusal = json.loads(result.stdout)
        assert (
            refusal["code"]
            == f"conventions.{'invalid' if state == 'invalid' else 'stale'}"
        )
        assert refusal["field"] and refusal["rule"] and refusal["suggestion"]
        if state in {"missing", "edited", "orphan"}:
            assert (
                refusal["value"]
                == {
                    "missing": "missing",
                    "edited": "differs",
                    "orphan": "no conventions.yml",
                }[state]
            )


@pytest.mark.parametrize("source", ["conventions.yml", ".metrics_book/conventions.md"])
def test_required_check_is_discovered_without_changed_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, source: str
) -> None:
    project = load_project(testkit.project(tmp_path / "project", "conventions_fixture"))
    monkeypatch.chdir(project.root)
    path = project.root / source
    path.parent.mkdir(exist_ok=True)
    path.write_text("format: 1\n")
    check = next(c for c in checks_for([], all=False) if c.name == "conventions")
    assert check.required
    invocation = invocations(check, [])[0]
    result = subprocess.run(
        invocation.argv,
        cwd=tmp_path,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert result.returncode == 1 and not result.stderr
    assert json.loads(result.stdout)["code"] == "conventions.stale"


def test_ecommerce_without_conventions_keeps_checks_and_output(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = Path(__file__).resolve().parents[4] / "examples/ecommerce"
    monkeypatch.chdir(root)
    assert not (root / "conventions.yml").exists()
    assert not (root / ".metrics_book/conventions.md").exists()
    assert "conventions" not in {
        c.name for c in checks_for([Path("stack.yml")], all=False)
    }
    result = run_check(root)
    assert (result.returncode, result.stdout, result.stderr) == (0, "", "")


def test_model_import_keeps_loader_renderer_and_brand_unloaded() -> None:
    result = subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            "import json, sys; import metrics_book.conventions.model; "
            "print(json.dumps(sorted(sys.modules)))",
        ],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    assert result.returncode == 0, result.stderr
    modules = json.loads(result.stdout)
    assert not {
        "metrics_book.conventions.load",
        "metrics_book.conventions.render",
        "metrics_book.brand.assets",
    } & set(modules)


@pytest.mark.parametrize("invalid", [b"\xff", None])
def test_unreadable_generated_file_reports_the_read_failure(
    tmp_path: Path, invalid: bytes | None
) -> None:
    (tmp_path / "stack.yml").touch()
    (tmp_path / "conventions.yml").write_text("format: 1\n")
    generated = tmp_path / ".metrics_book/conventions.md"
    generated.parent.mkdir()
    if invalid is None:
        generated.mkdir()
    else:
        generated.write_bytes(invalid)
    result = run_check(tmp_path)
    assert result.returncode == 1 and not result.stderr
    refusal = json.loads(result.stdout)
    assert refusal["code"] == "conventions.invalid"
    assert refusal["value"] == (
        ".metrics_book/conventions.md" if invalid is None else "UnicodeDecodeError"
    )


@pytest.mark.parametrize("source", ["conventions.yml", ".metrics_book/conventions.md"])
def test_generated_fifo_is_refused_before_a_blocking_open(
    tmp_path: Path, source: str
) -> None:
    (tmp_path / "conventions.yml").write_text("format: 1\n")
    generated = tmp_path / ".metrics_book/conventions.md"
    generated.parent.mkdir()
    target = tmp_path / source
    if target.exists():
        target.unlink()
    os.mkfifo(target)
    subprocess.run(
        ["git", "init", "-q", str(tmp_path)], capture_output=True, check=True
    )
    script = """
import os, sys
from pathlib import Path
from metrics_book.conventions.check import check
from metrics_book.output.refusal import RefusalError
root = Path(sys.argv[1])
def guard(event, args):
    if event == "open" and str(args[0]).endswith(sys.argv[2]):
        assert args[2] & os.O_NONBLOCK, "blocking FIFO open"
sys.addaudithook(guard)
try:
    check(root)
except RefusalError as error:
    assert error.refusals[0].code == "conventions.invalid"
else:
    raise AssertionError("FIFO accepted")
"""
    result = subprocess.run(
        [sys.executable, "-c", script, str(tmp_path), source],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    assert result.returncode == 0, result.stderr


def test_nested_conventions_discovery_lists_git_files_once_per_root(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.checks.changes import all_files
    from metrics_book.checks.conventions import applies_to
    from metrics_book.conventions import nested

    root = testkit.project(tmp_path / "project", "conventions_fixture")
    calls = []

    def counted(home: Path) -> list[Path]:
        calls.append(home)
        return all_files(home)

    monkeypatch.setattr(nested, "all_files", counted)
    assert all(not applies_to(root / f"model{index}.sql") for index in range(20))
    assert calls == [root]
