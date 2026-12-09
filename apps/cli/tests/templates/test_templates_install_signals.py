import signal
from pathlib import Path

import pytest
from templates_support import UTILS, UTILS_EDIT, install, run_templates
from test_templates_remove_signals import interrupt, make_signal_project
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.dbt_rules.harness import dev_harness
from metrics_book.templates.fills import FILLS, read_fills
from metrics_book.templates.lock import read_lock


def test_install_retry_after_sigkill_keeps_the_fill_but_cannot_claim_ownership(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = make_signal_project(tmp_path, monkeypatch, installed=False, aliased=False)
    assert (
        interrupt(root, "kill", FILLS, "after", command="install").returncode
        == -signal.SIGKILL
    )
    assert install(root).exit_code == 0
    assert read_fills((root / FILLS).read_text())
    assert not any(
        edit.startswith("fill:") for edit in read_lock(root)["ecommerce"].edits
    )
    monkeypatch.chdir(root)
    checked = CliRunner().invoke(app, ["check", "--json"])
    assert checked.exit_code == 0, checked.output
    with dev_harness(root / "transform") as harness:
        assert harness.dbt("parse").returncode == 0
    assert run_templates("remove", root).exit_code == 0
    assert read_fills((root / FILLS).read_text())
    with dev_harness(root / "transform") as harness:
        assert harness.dbt("parse").returncode == 0


def test_install_retry_cannot_claim_a_hub_package_that_already_landed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = make_signal_project(
        tmp_path, monkeypatch, installed=False, hub_packages=(UTILS,)
    )
    assert (
        interrupt(
            root, "kill", "transform/packages.yml", "after", command="install"
        ).returncode
        == -signal.SIGKILL
    )
    assert install(root).exit_code == 0
    assert UTILS_EDIT not in read_lock(root)["ecommerce"].edits
    assert run_templates("remove", root).exit_code == 0
    assert "dbt-labs/dbt_utils" in (root / "transform/packages.yml").read_text()
