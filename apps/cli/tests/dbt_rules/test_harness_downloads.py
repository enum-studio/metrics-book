import json
import sys
from dataclasses import replace
from pathlib import Path

import pytest
from dbt_rules_support import write_project

from metrics_book.dbt_rules.harness import HarnessError, dev_harness

CHECKOUT = Path(__file__).resolve().parents[4]
DOWNLOADS = CHECKOUT / ".cache/dbt-downloads"


@pytest.mark.parametrize("valid_tmpdir", [True, False])
def test_failed_deps_removes_downloads(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, valid_tmpdir: bool
) -> None:
    project = write_project(tmp_path / "project", {})
    temporary = tmp_path / "temporary"
    temporary.mkdir()
    monkeypatch.chdir(project)
    with dev_harness(project) as harness:
        # The launcher supplies its own TMPDIR; exercise both child values.
        child = replace(
            harness,
            env={
                **harness.env,
                "TMPDIR": str(temporary if valid_tmpdir else temporary / "missing"),
            },
        )
        (project / "packages.yml").write_text("packages:\n  - local: ../missing\n")
        (project / "dbt_packages").mkdir()
        before_project = set(project.iterdir())
        before_temporary = set(temporary.iterdir())
        downloads = harness.env.get("DBT_DOWNLOADS_DIR")
        with pytest.raises(HarnessError, match="dbt deps exited"):
            child.dbt("deps")
    assert set(project.iterdir()) == before_project
    assert set(temporary.iterdir()) == before_temporary
    assert downloads is not None
    assert Path(downloads).parent == DOWNLOADS
    assert not Path(downloads).exists()


def test_harness_downloads_are_private_and_removed_on_interruption(
    tmp_path: Path,
) -> None:
    project = write_project(tmp_path / "first", {})
    other = write_project(tmp_path / "second", {})
    with pytest.raises(KeyboardInterrupt), dev_harness(project) as first:
        first_downloads = Path(first.env["DBT_DOWNLOADS_DIR"])
        assert first_downloads.is_dir()
        assert first_downloads.parent == DOWNLOADS
        with dev_harness(other) as second:
            second_downloads = Path(second.env["DBT_DOWNLOADS_DIR"])
            assert second_downloads.is_dir()
            assert second_downloads != first_downloads
        assert not second_downloads.exists()
        assert first_downloads.is_dir()
        raise KeyboardInterrupt
    assert not first_downloads.exists()


def test_missing_parent_tmpdir_uses_the_home_default(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = write_project(tmp_path / "project", {})
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.delenv("TMPDIR", raising=False)
    with dev_harness(project) as harness:
        result = harness.run(
            [
                sys.executable,
                "-c",
                "import os,json; print(json.dumps({"
                "name:os.environ[name] for name in ('TMPDIR','DBT_DOWNLOADS_DIR')}))",
            ],
            what="child environment",
        )
        values = json.loads(result.stdout)
        assert values["TMPDIR"] == str(home)
        assert Path(values["DBT_DOWNLOADS_DIR"]).is_dir()
