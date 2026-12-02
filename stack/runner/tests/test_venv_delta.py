"""The jobs image installs the workspace packages as a delta over the
dependencies' venv; copied over that venv, the delta must give the full one."""

import importlib.util
import os
import shutil
from pathlib import Path
from types import ModuleType

import pytest
from runner_support import REPOSITORY


def load() -> ModuleType:
    path = REPOSITORY / "stack/runner/venv_delta.py"
    spec = importlib.util.spec_from_file_location("venv_delta", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def tree(root: Path) -> dict[str, tuple[int, str]]:
    entries = {}
    for path in sorted(root.rglob("*")):
        mode = path.lstat().st_mode
        if path.is_symlink():
            content = "-> " + str(path.readlink())
        elif path.is_dir():
            content = "dir"
        else:
            content = path.read_text()
        entries[str(path.relative_to(root))] = (mode, content)
    return entries


def venv(root: Path, files: dict[str, str]) -> Path:
    for name, content in files.items():
        (root / name).parent.mkdir(parents=True, exist_ok=True)
        (root / name).write_text(content)
    return root


def test_delta_over_the_base_gives_the_full_venv(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # The image build runs as root; here the owners are recorded instead.
    owners: dict[Path, tuple[int, int]] = {}

    def chown(path: Path, uid: int, gid: int) -> None:
        owners[Path(path)] = (uid, gid)

    monkeypatch.setattr(os, "chown", chown)
    monkeypatch.setattr(os, "lchown", chown)
    shared = {
        "pyvenv.cfg": "home = /usr/local/bin\n",
        "bin/python": "interpreter",
        "lib/site-packages/dep/__init__.py": "dep",
        "lib/site-packages/dep/__pycache__/__init__.pyc": "compiled dep",
    }
    base = venv(tmp_path / "base", shared)
    full = venv(
        tmp_path / "full",
        {
            **shared,
            "bin/mb": "#!/app/.venv/bin/python\n",
            "lib/site-packages/metrics_book/__init__.py": "core",
            "lib/site-packages/metrics_book-0.1.0.dist-info/RECORD": "record",
            # A namespace file another wheel also ships changes in place.
            "lib/site-packages/dep/__init__.py": "dep, reinstalled",
        },
    )
    (full / "bin/mb").chmod(0o755)
    (full / "lib/site-packages/dep").chmod(0o750)
    (full / "bin/python3").symlink_to("python")
    # A link to a directory is kept as a link and never followed.
    (full / "lib/site-packages/dep_link").symlink_to("dep")
    out = tmp_path / "delta"

    assert load().main(base, full, out) == 0

    delta = out / full.relative_to("/")
    assert set(tree(delta)) == {
        "bin",
        "bin/mb",
        "bin/python3",
        "lib",
        "lib/site-packages",
        "lib/site-packages/dep",
        "lib/site-packages/dep/__init__.py",
        "lib/site-packages/dep_link",
        "lib/site-packages/metrics_book",
        "lib/site-packages/metrics_book/__init__.py",
        "lib/site-packages/metrics_book-0.1.0.dist-info",
        "lib/site-packages/metrics_book-0.1.0.dist-info/RECORD",
    }
    # Every entry, and each ancestor outside the venv, takes its source's
    # owner and mode.
    made = [out, *out.rglob("*")]
    assert set(owners) == set(made)
    for path in made:
        source = Path("/") / path.relative_to(out)
        assert owners[path] == (source.lstat().st_uid, source.lstat().st_gid)
    assert (out / tmp_path.relative_to("/")).stat().st_mode == tmp_path.stat().st_mode
    applied = tmp_path / "applied"
    shutil.copytree(base, applied, symlinks=True)
    shutil.copytree(delta, applied, symlinks=True, dirs_exist_ok=True)
    assert tree(applied) == tree(full)


def test_a_file_the_full_venv_lost_is_refused(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    base = venv(tmp_path / "base", {"bin/python": "x", "lib/gone.py": "old"})
    full = venv(tmp_path / "full", {"bin/python": "x"})
    os.makedirs(full / "lib")

    assert load().main(base, full, tmp_path / "delta") == 1
    assert "lib/gone.py" in capsys.readouterr().err
    assert not (tmp_path / "delta").exists()
