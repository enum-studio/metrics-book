import re
import sys
from pathlib import Path

import pytest
from infisical_security_test import Fake
from infisical_security_test import infisical as infisical
from secrets_support import Start

from metrics_book.secrets import SopsProvider


@pytest.mark.parametrize("container", ["api", "jobs"])
@pytest.mark.parametrize("provider", ["env", "sops", "infisical"])
@pytest.mark.parametrize(
    "scenario", ["inherited", "loaded", "replaced", "real", "missing"]
)
def test_loaded_monitoring_password_refuses_setup_placeholder(
    project: Path,
    keys_dir: Path,
    entrypoint: Start,
    infisical: Fake,
    repo_root: Path,
    container: str,
    provider: str,
    scenario: str,
) -> None:
    # test_monitoring_setup_placeholder_matches_startup_guard ties the guide's
    # placeholder to the entrypoint constant, so this tests the documented value.
    guide = (repo_root / "apps/docs/src/content/docs/deploy/vm.md").read_text()
    match = re.search(r"prep\(\).*?VICTORIAMETRICS_PASSWORD=([^ ]+)", guide)
    assert match is not None
    placeholder = match[1]
    real = "synthetic-monitoring-credential"
    unrelated = "synthetic-unrelated-database-credential"
    inherited = placeholder if scenario in {"inherited", "replaced"} else ""
    if scenario == "real":
        inherited = real
    loaded = (
        placeholder
        if scenario == "loaded"
        else real
        if scenario == "replaced"
        else None
    )
    variables = infisical.entry | {
        "MB_SECRETS_PROVIDER": provider,
        "PROJECT_ROOT": str(project),
        "SOPS_AGE_KEY_FILE": str(keys_dir / f"{container}.key"),
        "VICTORIAMETRICS_PASSWORD": inherited,
        "DATABASE_URL": unrelated,
        "EXPECTED_MONITORING_PASSWORD": loaded if loaded is not None else inherited,
    }
    if loaded is not None:
        if provider == "env":
            variables["VICTORIAMETRICS_PASSWORD"] = loaded
        elif provider == "sops":
            SopsProvider(project, keys_dir / f"{container}.key").set(
                container, "VICTORIAMETRICS_PASSWORD", loaded
            )
        else:
            infisical.hold(f"/{container}", VICTORIAMETRICS_PASSWORD=loaded)
    marker = project / "started"
    result = entrypoint(
        container,
        "--",
        sys.executable,
        "-c",
        "import os, pathlib, sys; pathlib.Path(sys.argv[1]).touch(); "
        "assert os.environ.get('VICTORIAMETRICS_PASSWORD', '') == "
        "os.environ['EXPECTED_MONITORING_PASSWORD']; print('started')",
        str(marker),
        **variables,
    )
    refused = scenario in {"inherited", "loaded"}
    assert result.returncode == int(refused), result.stderr
    assert marker.exists() is not refused
    if refused:
        assert result.stdout == ""
        assert "monitoring.password_placeholder:" in result.stderr
        assert "set VICTORIAMETRICS_PASSWORD" in result.stderr
        assert f"restart {container}" in result.stderr
        assert placeholder not in result.stderr
    else:
        assert result.stdout == "started\n"
    assert real not in result.stdout + result.stderr
    assert unrelated not in result.stdout + result.stderr
