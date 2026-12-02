import os
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).with_name("check_ui_project.py")
LOOPBACK_DATABASE = "host=127.0.0.1 port=1 dbname=test connect_timeout=1"


CONNECTIONS = [
    "postgresql://seed:do-not-log@192.0.2.1/test?connect_timeout=1",
    "host=database.invalid dbname=test connect_timeout=1",
    "host=2001:db8::1 dbname=test connect_timeout=1",
    "host=localhost hostaddr=192.0.2.1 dbname=test connect_timeout=1",
    "host=127.0.0.1,192.0.2.1 dbname=test connect_timeout=1",
    "host=/tmp dbname=test connect_timeout=1",
    "dbname=test connect_timeout=1",
    "not a connection string",
    "host=localhost service=mb_ui_guard_no_such_service connect_timeout=1",
    "host=127.0.0.1 hostaddr=::ffff:192.0.2.1 connect_timeout=1",
]
# Only the inbox seed reaches the api's role, for the guarded access functions.
CASES = [
    (command, variable)
    for command in ("seed", "seed-records", "inbox")
    for variable in ("DATABASE_URL", "MIGRATOR_DATABASE_URL")
] + [("inbox", "API_DATABASE_URL")]


@pytest.mark.parametrize(("command", "variable"), CASES)
@pytest.mark.parametrize("connection", CONNECTIONS)
def test_seed_refuses_a_non_loopback_database(
    command: str, variable: str, connection: str, tmp_path: Path
) -> None:
    result = subprocess.run(
        [
            sys.executable,
            str(SCRIPT),
            command,
            *{
                "seed": [str(tmp_path), str(tmp_path), "test"],
                "seed-records": [str(tmp_path), "sample"],
                "inbox": ["person"],
            }[command],
        ],
        env={
            **os.environ,
            "HOME": str(tmp_path),
            "PGSERVICE": "",
            "PGHOSTADDR": "",
            "DATABASE_URL": LOOPBACK_DATABASE,
            "MIGRATOR_DATABASE_URL": LOOPBACK_DATABASE,
            "API_DATABASE_URL": LOOPBACK_DATABASE,
            variable: connection,
        },
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    assert result.returncode == 1
    assert result.stderr.strip() == f"{variable} must point only to loopback hosts"
    assert "do-not-log" not in result.stdout + result.stderr
