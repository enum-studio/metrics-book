"""Measure admission in the real production API image under its release limits."""

import json
import subprocess
from pathlib import Path

from runner_support import REPOSITORY
from testkit.postgres import container_name


def test_production_api_admission_deadline(
    project_images,
    database,
    testkit_postgres_network: str,
    testkit_host_address: str,
    tmp_path: Path,
) -> None:
    _, api, _, _ = project_images
    script = Path(__file__).with_name("sync_api_pressure.mjs")
    result = subprocess.run(
        [
            "node",
            str(REPOSITORY / "apps/api/node_modules/tsx/dist/cli.mjs"),
            str(script),
        ],
        input=json.dumps(
            {
                "image": api,
                "name": container_name() + "-api-pressure",
                "root": str(tmp_path),
                "admin": database.url("migrator"),
                "jobs": database.url("jobs_rw"),
                "api": database.url("api_rw"),
                "audit": database.url("audit_writer"),
                # What the api container is given: Postgres on the worker
                # network, and host listeners where host-gateway reaches them.
                "network": testkit_postgres_network,
                "databaseHost": database.network_alias,
                "containerApi": database.container_url("api_rw"),
                "containerAudit": database.container_url("audit_writer"),
                "listen": testkit_host_address,
            }
        ),
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    measured = json.loads(result.stdout.splitlines()[-1])
    print("production API admission " + json.dumps(measured, sort_keys=True))
