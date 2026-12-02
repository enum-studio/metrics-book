import tomllib
from pathlib import Path


def test_python_resolution_requires_a_one_day_release_age(repo_root: Path) -> None:
    from metrics_book.python_packages_lock import MINIMUM_RELEASE_AGE

    metadata = tomllib.loads((repo_root / "pyproject.toml").read_text())

    assert metadata["tool"]["uv"].get("exclude-newer") == "24 hours"
    assert metadata["tool"]["uv"]["exclude-newer"] == MINIMUM_RELEASE_AGE


def test_ci_selects_the_uv_version_that_supports_the_age_policy(
    repo_root: Path,
) -> None:
    metadata = tomllib.loads((repo_root / "pyproject.toml").read_text())

    assert metadata["tool"]["uv"].get("required-version") == ">=0.12.8"
