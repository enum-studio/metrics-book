import json
import re
import subprocess
import tomllib
from collections.abc import Iterator
from pathlib import Path

import yaml
from packaging.requirements import Requirement
from packaging.version import InvalidVersion, Version

# An npm pin is an exact stable version, or a package of this workspace.
NPM_STABLE = re.compile(r"\d+\.\d+\.\d+")
NPM_FIELDS = (
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
)
JOBS_CONSTRAINTS = "apps/cli/src/metrics_book/assets/jobs_constraints.txt"


def tracked(repo_root: Path, pattern: str) -> list[Path]:
    listed = subprocess.run(
        ["git", "ls-files", pattern],
        cwd=repo_root,
        check=True,
        capture_output=True,
        text=True,
    )
    return [repo_root / line for line in listed.stdout.splitlines()]


def python_requirements(repo_root: Path) -> Iterator[tuple[str, str]]:
    """Every requirement a pyproject.toml or the shipped jobs constraints name."""
    for path in tracked(repo_root, "*pyproject.toml"):
        where = str(path.relative_to(repo_root))
        document = tomllib.loads(path.read_text())
        project = document.get("project") or {}
        uv = (document.get("tool") or {}).get("uv") or {}
        lists = [
            project.get("dependencies") or [],
            *(project.get("optional-dependencies") or {}).values(),
            *(document.get("dependency-groups") or {}).values(),
            (document.get("build-system") or {}).get("requires") or [],
            uv.get("constraint-dependencies") or [],
            uv.get("override-dependencies") or [],
        ]
        for listed in lists:
            for item in listed:
                if isinstance(item, str):
                    yield where, item
    for line in (repo_root / JOBS_CONSTRAINTS).read_text().splitlines():
        if line.strip() and not line.lstrip().startswith("#"):
            yield JOBS_CONSTRAINTS, line.split("#")[0].strip()


def is_prerelease(version: str) -> bool:
    """1.0rc1, 1.0.0-beta2 and 2.0.dev1 alike; a version that does not parse counts."""
    try:
        return Version(version.removesuffix(".*")).is_prerelease
    except InvalidVersion:
        return True


def test_a_stable_release_is_taken_without_a_wait(repo_root: Path) -> None:
    uv = tomllib.loads((repo_root / "pyproject.toml").read_text())["tool"]["uv"]
    pnpm = yaml.safe_load((repo_root / "pnpm-workspace.yaml").read_text())

    assert "exclude-newer" not in uv
    assert "prerelease" not in uv
    assert pnpm["minimumReleaseAge"] == 0
    assert "minimumReleaseAgeExclude" not in pnpm
    # What stands in for the wait: a version published with weaker trust than
    # an earlier release of its package is refused, on every install.
    assert pnpm["trustPolicy"] == "no-downgrade"
    assert "trustPolicyExclude" not in pnpm


def test_every_npm_pin_is_an_exact_stable_release(repo_root: Path) -> None:
    pnpm = yaml.safe_load((repo_root / "pnpm-workspace.yaml").read_text())
    loose: list[str] = [
        f"pnpm-workspace.yaml overrides: {name} {version}"
        for name, version in (pnpm.get("overrides") or {}).items()
        if not NPM_STABLE.fullmatch(str(version))
    ]
    for path in tracked(repo_root, "*package.json"):
        manifest = json.loads(path.read_text())
        for field in NPM_FIELDS:
            for name, version in (manifest.get(field) or {}).items():
                if not (
                    NPM_STABLE.fullmatch(version) or version.startswith("workspace:")
                ):
                    loose.append(f"{path.relative_to(repo_root)}: {name} {version}")

    assert loose == []


def test_every_python_requirement_names_a_stable_release(repo_root: Path) -> None:
    unstable: list[str] = []
    for where, text in python_requirements(repo_root):
        requirement = Requirement(text)
        if requirement.url or any(
            is_prerelease(spec.version) for spec in requirement.specifier
        ):
            unstable.append(f"{where}: {text}")

    assert unstable == []


def test_ci_selects_the_uv_version_the_workspace_requires(repo_root: Path) -> None:
    metadata = tomllib.loads((repo_root / "pyproject.toml").read_text())

    assert metadata["tool"]["uv"].get("required-version") == ">=0.12.8"
