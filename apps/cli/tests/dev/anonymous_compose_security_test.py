import json
import os
import subprocess
from pathlib import Path

import pytest


@pytest.mark.parametrize("flag", [None, "1"])
def test_anonymous_flag_is_closed_by_default_and_only_reaches_api(
    repo_root: Path, flag: str | None
) -> None:
    given = {
        "PATH": os.environ["PATH"],
        "HOME": os.environ["HOME"],
        "VICTORIAMETRICS_PASSWORD": "synthetic-monitoring-password",
        "VICTORIAMETRICS_ADMIN_KEY": "synthetic-monitoring-admin",
        **{
            f"MB_{kind}_IMAGE": "fixture:test"
            for kind in ("API", "JOBS", "ANFRA", "CERBOS")
        },
    }
    if flag is not None:
        given["ALLOW_ANONYMOUS_ACCESS"] = flag
    result = subprocess.run(
        [
            "docker",
            "compose",
            "--env-file",
            "/dev/null",
            "-f",
            str(repo_root / "stack/compose.yml"),
            "config",
            "--format",
            "json",
        ],
        env=given,
        capture_output=True,
        text=True,
        check=True,
    )
    services = json.loads(result.stdout)["services"]
    assert services["api"]["environment"]["ALLOW_ANONYMOUS_ACCESS"] == (flag or "0")
    assert all(
        "ALLOW_ANONYMOUS_ACCESS" not in service.get("environment", {})
        for name, service in services.items()
        if name != "api"
    )
