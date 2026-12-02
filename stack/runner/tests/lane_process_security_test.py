"""Project imports and build steps inspect their real Linux environments."""

from pathlib import Path

import pytest
from lane_environment_support import FIRST, SECOND, lane_project
from runner_support import wait_until
from sync_adapter_test_support import adapter_mount
from test_secret_reach_security_test import jobs_network, running_job
from testkit.postgres import Database
from uid_boundary_security_test import uid_image

__all__ = ["jobs_network", "uid_image"]
pytestmark = pytest.mark.usefixtures("registered_sync_adapter")


@pytest.mark.parametrize(
    "command", [("run", "probe"), ("worker",), ("worker", "--with-scheduler")]
)
def test_project_import_and_build_step_have_only_lane_secrets(
    database: Database, tmp_path: Path, uid_image: str, command: tuple[str, ...]
) -> None:
    excluded = (
        "DESTINATION__FIRST__TOKEN",
        "DESTINATION__UNDECLARED__API_KEY",
        "FUTURE_SECRET",
        "MB_TEST_SOURCE_TOKEN",
        "AUTH_SECRET",
        "SYNC_GRANT_DATABASE_URL",
        "SYNC_RESULT_WRITER_DATABASE_URL",
        "WAREHOUSE_EXPORT_READER_DATABASE_URL",
        "INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET",
    )
    check = (
        "import ctypes,os; from pathlib import Path\n"
        f"excluded = {excluded!r}\n"
        "assert not set(excluded) & os.environ.keys()\n"
        # The synthetic probe temporarily permits self-inspection, then restores
        # protection. Otherwise Linux refuses even this process's own proc file.
        "libc = ctypes.CDLL(None); previous = libc.prctl(3, 0, 0, 0, 0)\n"
        "assert previous in (0, 1) and libc.prctl(4, 1, 0, 0, 0) == 0\n"
        "try:\n"
        "    initial = {item.split(b'=', 1)[0].decode() for item in "
        "Path('/proc/self/environ').read_bytes().split(b'\\0') if item}\n"
        "finally:\n"
        "    assert libc.prctl(4, previous, 0, 0, 0) == 0\n"
        "assert not set(excluded) & initial\n"
    )
    step_check = check + (
        "assert not {'SOURCES__TEST__TOKEN', 'DATABASE_URL', 'OPENAI_API_KEY', "
        "'BACKUP_DATABASE_URL', 'GATUS_TOKEN'} & (os.environ.keys() | initial)\n"
    )
    script = check + (
        "import sys\n"
        "assert {'SOURCES__TEST__TOKEN', 'DATABASE_URL'} <= os.environ.keys()\n"
        "def run(context):\n"
        "    context.run_step('environment', 'dbt_build', "
        f"[sys.executable, '-I', '-c', {step_check!r}])\n"
    )
    with running_job(
        database,
        tmp_path,
        uid_image,
        command=command,
        scripts={"jobs/probe.py": script},
        extra_environment={
            **dict.fromkeys(excluded, "synthetic"),
            "SOURCES__TEST__TOKEN": "synthetic",
        },
        pids_limit=512,
        use_init=True,
        security_options=(adapter_mount(tmp_path),),
    ) as (_, connection):
        wait_until(
            lambda: (
                connection.execute(
                    "select status from run where job='probe' "
                    "and finished_at is not null"
                ).fetchone()
                is not None
            )
        )
        assert connection.execute(
            "select status from run where job='probe'"
        ).fetchone() == ("passed",)
        assert connection.execute(
            "select name,status from run_step "
            "where run_id=(select id from run where job='probe')"
        ).fetchall() == [("environment", "passed")]


def test_protected_sender_receives_only_the_selected_destination(
    database: Database, tmp_path: Path, uid_image: str
) -> None:
    definitions = lane_project(tmp_path / "definitions")
    probe = tmp_path / "sync.py"
    probe.write_text(
        "import os,sys\n"
        "from metrics_book_runner.identity import SYNC_PUBLIC_NAMES\n"
        "public = SYNC_PUBLIC_NAMES | {'HOME', 'TMPDIR', 'DLT_PROJECT_DIR', "
        "'DLT_LOCAL_DIR', 'LC_CTYPE'}\n"
        "assert os.environ.keys() - public == {sys.argv[1], "
        "'SYNC_GRANT_DATABASE_URL', 'SYNC_RESULT_WRITER_DATABASE_URL'}\n"
        "print('scoped')\n"
    )
    body = (
        "import os\nfrom metrics_book_runner.sync_worker import child_environment\n"
        "from metrics_book_runner.identity import start_sync\n"
        "assert not any(k.startswith('DESTINATION__') for k in os.environ)\n"
        "assert 'FUTURE_SECRET' not in os.environ\n"
        # Synthetic credentials exercise the handoff without granting project
        # jobs any real destination credential.
        f"os.environ.update(dict.fromkeys(({FIRST!r}, {SECOND!r}, "
        "'SYNC_GRANT_DATABASE_URL', 'SYNC_RESULT_WRITER_DATABASE_URL'), 'synthetic'))\n"
        f"for name, secret in [('first', {FIRST!r}), ('second', {SECOND!r})]:\n"
        "    child = start_sync([secret], state_uri='file:///private/state', "
        "environment=child_environment(context, name))\n"
        "    out, err = child.communicate(timeout=15)\n"
        "    assert child.returncode == 0 and out == b'scoped\\n', err\n"
    )
    with running_job(
        database,
        tmp_path,
        uid_image,
        body=body,
        scripts={"syncs.yml": (definitions / "syncs.yml").read_text()},
        extra_secrets=dict.fromkeys((FIRST, SECOND), "synthetic"),
        extra_environment={"FUTURE_SECRET": "synthetic"},
        pids_limit=512,
        use_init=True,
        security_options=(
            adapter_mount(tmp_path),
            "--tmpfs=/private:mode=0755",
            "--tmpfs=/private/state:uid=1003,gid=1003,mode=0700",
            f"--volume={probe}:/app/.venv/lib/python3.13/site-packages/metrics_book_runner/jobs/sync.py:ro",
        ),
    ) as (_, connection):
        wait_until(
            lambda: (
                connection.execute(
                    "select status from run where job='probe' "
                    "and finished_at is not null"
                ).fetchone()
                is not None
            )
        )
        assert connection.execute(
            "select status from run where job='probe'"
        ).fetchone() == ("passed",)
