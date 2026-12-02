"""The Python tools mb runs and the configs it hands them: shipped in the CLI,
pinned exactly, and equal to what the core itself uses."""

import re
import runpy
import tomllib
from pathlib import Path
from typing import Any

import pytest

from metrics_book.checks.tools import CONFIG

TOOLS = ("ruff", "shandy-sqlfmt", "sqlfluff", "yamllint")
PIN = re.compile(r"(?P<name>[A-Za-z0-9_.-]+)==(?P<version>[0-9][^\s;]*)")
SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "sync_assets.py"

# A config the core keeps at its root, and the name of its copy in the CLI.
COPIES = {
    "ruff.toml": "ruff_config.toml",
    ".sqlfluff": "sqlfluff.cfg",
    ".yamllint.yml": "yamllint.yml",
}


def pins(requirements: list[str]) -> dict[str, str]:
    return {
        found["name"]: found["version"]
        for requirement in requirements
        if (found := PIN.fullmatch(requirement.replace(" ", "")))
    }


def test_each_tool_is_a_runtime_dependency_of_the_cli_pinned_exactly(
    repo_root: Path,
) -> None:
    cli = tomllib.loads((repo_root / "apps/cli/pyproject.toml").read_text())

    assert set(TOOLS) <= pins(cli["project"]["dependencies"]).keys()


def test_the_dev_group_takes_the_tools_from_the_cli_and_pins_none_of_them_again(
    repo_root: Path,
) -> None:
    root = tomllib.loads((repo_root / "pyproject.toml").read_text())
    developed = root["dependency-groups"]["dev"]
    names = {re.split(r"[=<>!~\[;\s]", entry, maxsplit=1)[0] for entry in developed}

    assert "metrics-book" in names
    assert not set(TOOLS) & names
    assert root["tool"]["uv"]["sources"]["metrics-book"] == {"workspace": True}


@pytest.mark.parametrize(("source", "copy"), COPIES.items())
def test_a_shipped_config_equals_the_file_the_core_keeps_at_its_root(
    repo_root: Path, source: str, copy: str
) -> None:
    assert (CONFIG / copy).read_text() == (repo_root / source).read_text()


def test_the_shipped_sqlfmt_config_has_the_line_length_of_the_cores(
    repo_root: Path,
) -> None:
    root = tomllib.loads((repo_root / "pyproject.toml").read_text())
    shipped = tomllib.loads((CONFIG / "sqlfmt.toml").read_text())

    assert shipped["tool"]["sqlfmt"] == {
        "line_length": root["tool"]["sqlfmt"]["line_length"]
    }


def test_the_sync_script_writes_and_checks_every_shipped_config() -> None:
    sync: dict[str, Any] = runpy.run_path(str(SCRIPT))

    assert {path.name for path in CONFIG.iterdir()} == {
        *COPIES.values(),
        "gitleaks_config.toml",
        "gitleaks_history.toml",
        "hadolint.yml",
        "osv_scanner.toml",
        "scanner_ignore",
        "sqlfmt.toml",
        "trivy_config.yaml",
        "trivyignore.yaml",
        "zizmor.yml",
    }
    assert set(sync["expected_assets"]()) >= set(CONFIG.iterdir())
    assert CONFIG in sync["ASSET_FOLDERS"]
