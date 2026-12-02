import importlib
import inspect
import subprocess
from pathlib import Path

import pytest
from cli_support import FakeRunner

import metrics_book.init
from metrics_book.project import load_project


@pytest.mark.parametrize(
    "module_path",
    [
        "project_check/test_checks_off",
        "project_check/test_project_files_check",
        "project_check/test_fmt_in_a_project",
        "semantic_rules/test_semantic_check",
        "dev/developer_keys_security_test",
    ],
)
def test_project_fixtures_share_initialization_and_keep_independent_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, module_path: str
) -> None:
    folder, module_name = module_path.split("/")
    monkeypatch.syspath_prepend(str(Path(__file__).parent / folder))
    module = importlib.import_module(module_name)
    factory = inspect.unwrap(module.project)
    monkeypatch.setenv("MB_TEST_CACHE", str(tmp_path / "snapshots"))
    initializations = 0
    git = metrics_book.init._git

    def counting_git(root: Path, *arguments: str) -> None:
        nonlocal initializations
        initializations += arguments[:1] == ("init",)
        git(root, *arguments)

    monkeypatch.setattr(metrics_book.init, "_git", counting_git)
    roots = []
    for name in ("first", "second"):
        with pytest.MonkeyPatch.context() as patch:
            arguments = {
                "tmp_path": tmp_path / name,
                "monkeypatch": patch,
                "fake_runner": FakeRunner(),
            }
            root = factory(
                **{key: arguments[key] for key in inspect.signature(factory).parameters}
            )
            assert isinstance(root, Path)
            assert load_project(root).root == root.resolve()
            roots.append(root)

    assert initializations == 1
    for root in roots:
        assert (root / ".git").is_dir()
        top = subprocess.check_output(
            ["git", "-C", str(root), "rev-parse", "--show-toplevel"], text=True
        )
        assert Path(top.strip()).resolve() == root.resolve()
    first, second = roots
    untouched = (second / "stack.yml").read_bytes()
    (first / "stack.yml").write_text("changed in one case\n")
    subprocess.run(["git", "-C", str(first), "add", "stack.yml"], check=True)
    assert (second / "stack.yml").read_bytes() == untouched
    assert (
        subprocess.check_output(
            ["git", "-C", str(second), "diff", "--cached", "--name-only"], text=True
        )
        == ""
    )
