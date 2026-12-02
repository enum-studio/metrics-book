import shutil
import subprocess
from pathlib import Path

import pytest
import testkit
from testkit import cache, wheels


@pytest.fixture
def source(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    root = tmp_path / "source"
    package = root / "apps/cli"
    package.mkdir(parents=True)
    (root / "pyproject.toml").write_text(
        '[tool.uv.workspace]\nmembers = ["apps/cli"]\n'
    )
    (package / "pyproject.toml").write_text(
        '[project]\nname = "metrics-book"\nversion = "0.0.0"\n'
        '[project.scripts]\nmb = "metrics_book:main"\n'
        '[build-system]\nrequires = ["hatchling==1.32.4"]\n'
        'build-backend = "hatchling.build"\n'
        '[tool.hatch.build.targets.wheel]\npackages = ["src/metrics_book"]\n'
    )
    (package / "hatch_build.py").write_text("")
    module = package / "src/metrics_book"
    module.mkdir(parents=True)
    (module / "__init__.py").write_text('def main():\n    print("installed")\n')
    (module / "templates").mkdir()
    shutil.copyfile(
        cache.CHECKOUT / "apps/cli/src/metrics_book/templates/generated.py",
        module / "templates/generated.py",
    )
    (root / "templates").mkdir()
    (root / "templates/example.txt").write_text("a")
    (root / "stack/runner").mkdir(parents=True)
    (root / "stack/runner/pyproject.toml").write_text("# runner\n")
    (root / "uv.lock").write_text("# lock\n")
    monkeypatch.setenv("MB_TEST_CACHE", str(tmp_path / "cache"))
    return root


def test_unchanged_sources_build_and_install_once(
    source: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    builds = []
    run = subprocess.run

    def counted(*args: object, **kwargs: object) -> object:
        if args[0][:2] == ["uv", "build"]:
            builds.append(1)
        return run(*args, **kwargs)

    monkeypatch.setattr(subprocess, "run", counted)
    first = testkit.wheel(source)
    second = testkit.wheel(source)
    assert builds == [1]
    assert first == second
    assert first.wheel.is_file()
    assert (
        run([str(first.mb)], check=True, capture_output=True).stdout == b"installed\n"
    )


def test_bundled_template_changes_the_key(source: Path) -> None:
    before = wheels._key(source)
    (source / "templates/example.txt").write_text("b")
    assert wheels._key(source) != before


@pytest.mark.parametrize(
    "relative", ["apps/api/openapi.json", "apps/docs/src/content/docs/changelog.md"]
)
def test_bundled_public_document_changes_the_key(source: Path, relative: str) -> None:
    manifest = source / "apps/cli/src/metrics_book/assets/public_documents.py"
    manifest.parent.mkdir()
    shutil.copyfile(cache.CHECKOUT / manifest.relative_to(source), manifest)
    document = source / relative
    document.parent.mkdir(parents=True)
    document.write_text("first\n")
    before = wheels._key(source)
    document.write_text("second\n")
    assert wheels._key(source) != before


def test_unbundled_e2e_source_keeps_the_key(source: Path) -> None:
    before = wheels._key(source)
    (source / "stack/e2e").mkdir()
    (source / "stack/e2e/conftest.py").write_text("# unrelated\n")
    assert wheels._key(source) == before


def test_files_a_build_leaves_in_templates_keep_the_key(source: Path) -> None:
    before = wheels._key(source)
    output = source / "templates/shop/transform/target"
    output.mkdir(parents=True)
    (output / "run_results.json").write_text("{}")
    (source / "templates/__pycache__").mkdir()
    (source / "templates/__pycache__/x.pyc").write_bytes(b"0")
    assert wheels._key(source) == before


def test_readme_and_workspace_settings_change_the_key(source: Path) -> None:
    manifest = source / "apps/cli/pyproject.toml"
    manifest.write_text(
        manifest.read_text().replace(
            'version = "0.0.0"\n', 'version = "0.0.0"\nreadme = "README.md"\n'
        )
    )
    (source / "apps/cli/README.md").write_text("one")
    before = wheels._key(source)
    (source / "apps/cli/README.md").write_text("two")
    after_readme = wheels._key(source)
    (source / ".python-version").write_text("3.13\n")
    assert len({before, after_readme, wheels._key(source)}) == 3
