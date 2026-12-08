import re
import runpy
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[4]
SCRIPT = ROOT / "apps/cli/scripts/sync_pypi_readme.py"


def sync() -> dict[str, Any]:
    return runpy.run_path(str(SCRIPT))


def test_the_pypi_page_is_the_readme_rendered_for_this_version() -> None:
    script = sync()
    wanted = script["render"]((ROOT / "README.md").read_text(), script["version"]())
    command = "uv run python apps/cli/scripts/sync_pypi_readme.py"
    assert (ROOT / "apps/cli/PYPI.md").read_text() == wanted, (
        f"apps/cli/PYPI.md is stale: run {command}"
    )


def test_the_wheel_reads_the_pypi_page() -> None:
    pyproject = (ROOT / "apps/cli/pyproject.toml").read_text()
    assert re.search(r'^readme = "PYPI.md"$', pyproject, re.MULTILINE)


def test_every_path_points_at_the_release_tag_and_exists() -> None:
    script = sync()
    tag = f"v{script['version']()}"
    readme = (
        '<picture>\n  <source srcset="docs/a-dark.png">\n'
        '  <img src="docs/a-light.png" width="800" alt="A">\n</picture>\n'
        "[guide](docs/guide.md), [up](#run-it), [site](https://example.com/), "
        '[mail](mailto:a@example.com), [titled](./NOTICE "Notice")[^note]\n'
    )
    page = script["render"](readme, script["version"]())
    assert "<picture>" not in page and "srcset" not in page
    assert f'src="{script["RAW"]}/{tag}/docs/a-light.png"' in page
    assert f"]({script['GITHUB']}/blob/{tag}/docs/guide.md)" in page
    assert f"]({script['GITHUB']}/blob/{tag}/README.md#run-it)" in page
    assert "](https://example.com/)" in page and "](mailto:a@example.com)" in page
    assert f'({script["GITHUB"]}/blob/{tag}/NOTICE "Notice")[^note]' in page

    real = (ROOT / "apps/cli/PYPI.md").read_text()
    for prefix in (f"{script['RAW']}/{tag}/", f"{script['GITHUB']}/blob/{tag}/"):
        for path in re.findall(re.escape(prefix) + r'([^)"#\s]+)', real):
            assert (ROOT / path).exists(), f"{path} is linked from the PyPI page"
    assert not re.search(r'src="(?!https://)', real)
    assert not re.search(r"\]\((?!https?://|mailto:)", real)


def test_the_runner_image_copies_the_readme_the_wheel_reads() -> None:
    # The image builds the CLI from its own files, so it needs the readme
    # pyproject.toml names, or hatchling stops the build.
    pyproject = (ROOT / "apps/cli/pyproject.toml").read_text()
    readme = re.search(r'^readme = "([^"]+)"$', pyproject, re.MULTILINE)
    assert readme
    wanted = f"apps/cli/{readme.group(1)}"
    dockerfile = (ROOT / "stack/runner/Dockerfile").read_text()
    # The build stage copies it; the dependencies stage leaves it out, so a
    # readme edit keeps the third-party layers cached.
    build = dockerfile.split("\nFROM deps AS build\n", 1)[1].split("\nFROM ", 1)[0]
    copied = re.search(r"^COPY (.+) apps/cli/$", build, re.M)
    assert copied and wanted in copied.group(1).split()
    deps = dockerfile.split(" AS deps\n", 1)[1].split("\nFROM ", 1)[0]
    assert wanted not in deps
    allowed = (ROOT / "stack/runner/Dockerfile.dockerignore").read_text().splitlines()
    assert f"!{wanted}" in allowed
