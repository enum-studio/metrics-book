import shutil
import subprocess
import sys
from pathlib import Path

from metrics_book.dbt_rules import downloads
from metrics_book.dbt_rules.downloads import downloads_environment


def test_installed_cli_does_not_create_a_download_cache() -> None:
    with downloads_environment(None) as environment:
        assert environment == {}


def test_installed_module_has_no_core_checkout(tmp_path: Path) -> None:
    module = (
        tmp_path
        / "venv/lib/python3.13/site-packages/metrics_book/dbt_rules/downloads.py"
    )
    module.parent.mkdir(parents=True)
    shutil.copyfile(downloads.__file__, module)
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "import runpy,sys; print(runpy.run_path(sys.argv[1])['core_checkout']())",
            str(module),
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    assert result.stdout.strip() == "None"
    assert not (tmp_path / ".cache").exists()


def test_downloads_cleanup_preserves_other_runs(tmp_path: Path) -> None:
    with downloads_environment(tmp_path) as first:
        first_path = Path(first["DBT_DOWNLOADS_DIR"])
        (first_path / "partial").write_text("unfinished download")
        with downloads_environment(tmp_path) as second:
            second_path = Path(second["DBT_DOWNLOADS_DIR"])
            assert first_path != second_path
            assert first_path.is_dir() and second_path.is_dir()
        assert first_path.is_dir() and not second_path.exists()
    assert not first_path.exists()
