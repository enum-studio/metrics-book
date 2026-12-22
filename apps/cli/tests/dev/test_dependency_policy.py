import json
import re
import subprocess
import tomllib
from pathlib import Path

import yaml

# A version with a pre-release part: 2.0.0-beta.2 for npm, 2.0b1, 2.0rc1 or
# 2.0.dev1 for Python.
NPM_PRERELEASE = re.compile(r"\d+\.\d+\.\d+-")
PYTHON_PRERELEASE = re.compile(r"[=~<>]=?\s*\d+(\.\d+)*(a|b|rc|\.dev)\d*")


def tracked(repo_root: Path, pattern: str) -> list[Path]:
    listed = subprocess.run(
        ["git", "ls-files", pattern],
        cwd=repo_root,
        check=True,
        capture_output=True,
        text=True,
    )
    return [repo_root / line for line in listed.stdout.splitlines()]


def test_a_stable_release_is_taken_without_a_wait(repo_root: Path) -> None:
    uv = tomllib.loads((repo_root / "pyproject.toml").read_text())["tool"]["uv"]
    pnpm = yaml.safe_load((repo_root / "pnpm-workspace.yaml").read_text())

    assert "exclude-newer" not in uv
    assert pnpm["minimumReleaseAge"] == 0
    assert "minimumReleaseAgeExclude" not in pnpm


def test_every_direct_pin_is_a_stable_release(repo_root: Path) -> None:
    pinned: list[str] = []
    for path in tracked(repo_root, "*package.json"):
        manifest = json.loads(path.read_text())
        for field in ("dependencies", "devDependencies", "optionalDependencies"):
            for name, version in (manifest.get(field) or {}).items():
                if NPM_PRERELEASE.search(version):
                    pinned.append(f"{path.relative_to(repo_root)}: {name} {version}")
    for path in tracked(repo_root, "*pyproject.toml"):
        project = tomllib.loads(path.read_text())
        groups = project.get("dependency-groups") or {}
        requirements = [
            *(project.get("project") or {}).get("dependencies", []),
            *(item for group in groups.values() for item in group),
        ]
        for requirement in requirements:
            if isinstance(requirement, str) and PYTHON_PRERELEASE.search(requirement):
                pinned.append(f"{path.relative_to(repo_root)}: {requirement}")

    assert pinned == []


def test_ci_selects_the_uv_version_the_workspace_requires(repo_root: Path) -> None:
    metadata = tomllib.loads((repo_root / "pyproject.toml").read_text())

    assert metadata["tool"]["uv"].get("required-version") == ">=0.12.8"
