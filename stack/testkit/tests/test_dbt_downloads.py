import json
from pathlib import Path

import pytest
from testkit import cache
from testkit.dbt import run_dbt


@pytest.mark.parametrize("missing", [False, True])
def test_dbt_downloads_are_removed_after_success_or_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, missing: bool
) -> None:
    project = tmp_path / "project"
    project.mkdir()
    (project / "dbt_project.yml").write_text("name: download_test\n")
    package = tmp_path / "package"
    if not missing:
        package.mkdir()
        (package / "dbt_project.yml").write_text("name: local_package\n")
    (project / "packages.yml").write_text("packages:\n  - local: ../package\n")
    inherited = tmp_path / "inherited"
    monkeypatch.setenv("DBT_DOWNLOADS_DIR", str(inherited))
    result = run_dbt(
        "--debug", "--log-format", "json", "deps", cwd=project, check=False
    )
    events = [json.loads(line) for line in result.stdout.splitlines()]
    event = next(e for e in events if e["info"]["name"] == "DepsSetDownloadDirectory")
    downloads = Path(event["data"]["path"])
    assert downloads.parent == cache.CHECKOUT / ".cache/dbt-downloads"
    assert not downloads.exists()
    assert not inherited.exists()
    assert (result.returncode != 0) == missing
