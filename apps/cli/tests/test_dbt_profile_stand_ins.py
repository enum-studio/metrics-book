import json
import re
import subprocess
from pathlib import Path

import pytest
import yaml
from testkit.dbt import run_dbt

from metrics_book import dbt_profile


@pytest.mark.parametrize("kind", ["duckdb", "postgres", "bigquery", "snowflake"])
def test_stand_in_parses_offline(kind: str, tmp_path: Path, repo_root: Path) -> None:
    target = dbt_profile.stand_in_target(kind)
    dockerfile = (repo_root / "stack/project/jobs.Dockerfile").read_text()
    case = re.search(r'case "\$WAREHOUSE_TYPE" in\n.*?\nesac', dockerfile, re.DOTALL)
    assert case is not None
    result = subprocess.run(
        ["sh", "-c", case[0] + '\nprintf "%s" "$target"'],
        env={"WAREHOUSE_TYPE": kind},
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert yaml.safe_load("{" + result.stdout + "}") == target
    dbt_profile.write_profile(tmp_path, target, "parse")
    (tmp_path / "dbt_project.yml").write_text(
        "name: stand_in\nversion: '1.0'\nconfig-version: 2\nprofile: metrics_book\n"
    )
    models = tmp_path / "models"
    models.mkdir()
    (models / "probe.sql").write_text("select 1 as value\n")
    result = run_dbt(
        "parse",
        "--no-partial-parse",
        "--project-dir",
        str(tmp_path),
        "--profiles-dir",
        str(tmp_path),
        environment={
            "HOME": str(tmp_path),
            "HTTPS_PROXY": "http://127.0.0.1:9",
            "HTTP_PROXY": "http://127.0.0.1:9",
            "ALL_PROXY": "http://127.0.0.1:9",
            "NO_PROXY": "",
            "DBT_SEND_ANONYMOUS_USAGE_STATS": "False",
        },
        check=False,
        timeout=120,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    manifest = json.loads((tmp_path / "target/manifest.json").read_text())
    assert manifest["metadata"]["adapter_type"] == kind
    assert "model.stand_in.probe" in manifest["nodes"]
