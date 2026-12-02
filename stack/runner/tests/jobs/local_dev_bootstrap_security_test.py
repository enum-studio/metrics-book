from collections.abc import Iterator

import psycopg
import pytest
from jobs.backup_security_test import fresh_recovery_server
from testkit.postgres import Database, migrate

from metrics_book.output.refusal import RefusalError
from metrics_book.project import Project
from metrics_book.project.local_access import local_claim

pytestmark = pytest.mark.xdist_group("local_dev_bootstrap")


@pytest.fixture(scope="module")
def bootstrap_server(server: Database) -> Iterator[Database]:
    with fresh_recovery_server() as isolated:
        migrate(isolated)
        with psycopg.connect(isolated.url("postgres"), autocommit=True) as connection:
            connection.execute(
                "create database bootstrap_template template metrics_book "
                "allow_connections false"
            )
        yield isolated


@pytest.fixture
def database(bootstrap_server: Database) -> Iterator[Database]:
    # Claims are sticky: clone the untouched template, never reuse claim state.
    with psycopg.connect(
        bootstrap_server.url("postgres"), dbname="postgres", autocommit=True
    ) as connection:
        connection.execute("drop database metrics_book with (force)")
        connection.execute(
            "create database metrics_book template bootstrap_template owner migrator"
        )
        connection.execute("revoke all on database metrics_book from public")
        connection.execute(
            "grant connect on database metrics_book to api_rw, audit_writer, "
            "jobs_rw, backup_reader, postgres_exporter"
        )
    yield bootstrap_server


def test_local_bootstrap_stages_one_claim_without_a_git_assignment(
    database: Database, project: Project, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("MIGRATOR_DATABASE_URL", database.url("migrator"))
    monkeypatch.setenv("NODE_ENV", "test")
    monkeypatch.setenv("ALLOW_DEV_SIGN_IN", "1")
    first = local_claim("dev@metrics-book.test", "dev", reason=None, dry_run=False)
    assert first.details["affected_count"] == 1
    with pytest.raises(RefusalError) as caught:
        local_claim("dev@metrics-book.test", "dev", reason=None, dry_run=False)
    assert caught.value.refusals[0].field == "access_bootstrap_pending_check"
    with psycopg.connect(database.url("migrator")) as connection:
        assert connection.execute(
            "select email,provider,roles,state from access_assignment"
        ).fetchall() == [("dev@metrics-book.test", "dev", ["admin"], "pending")]
        assert connection.execute("select count(*) from session").fetchone() == (0,)
        assert connection.execute(
            "select initialized from access_state"
        ).fetchone() == (False,)
        assert connection.execute(
            "select action from audit_event where action='access_bootstrap'"
        ).fetchall() == [("access_bootstrap",)]
    assert not (project.root / "access/assignments.yml").exists()


@pytest.mark.parametrize(
    ("mode", "allowed", "expected"),
    [("production", "1", 1), ("test", "0", 1), ("development", "1", 0)],
)
def test_dev_container_bootstrap_checks_locks_and_is_idempotent(
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
    mode: str,
    allowed: str,
    expected: int,
) -> None:
    import subprocess
    from pathlib import Path

    from metrics_book.dev.access import BOOTSTRAP

    monkeypatch.setenv("NODE_ENV", mode)
    monkeypatch.setenv("ALLOW_DEV_SIGN_IN", allowed)
    monkeypatch.setenv("MIGRATOR_DATABASE_URL", database.url("migrator"))
    root = Path(__file__).resolve().parents[4]
    for _ in range(2):
        result = subprocess.run(
            [
                "node",
                "--input-type=module",
                "--eval",
                BOOTSTRAP,
                "test:local-operator:1000",
            ],
            cwd=root / "apps/api",
            capture_output=True,
            check=False,
        )
        assert result.returncode == expected, result.stderr.decode()
    with psycopg.connect(database.url("migrator")) as connection:
        assert connection.execute(
            "select count(*) from access_assignment where email='dev@metrics-book.test'"
        ).fetchone() == (int(expected == 0),)
        assert connection.execute("select count(*) from session").fetchone() == (0,)


def test_dev_bootstrap_never_recovers_an_initialized_deployment(
    database: Database,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import subprocess
    from pathlib import Path

    from metrics_book.dev.access import BOOTSTRAP

    with psycopg.connect(database.url("migrator")) as connection:
        connection.execute("""insert into "user"
            (id,name,email,provider,email_verified_at_sign_in,updated_at)
            values ('dev-anchor','Anchor','anchor@example.com','dev',true,now())""")
        connection.execute("""insert into access_assignment
            (email,provider,roles,created_by,accepted_user_id,accepted_at)
            values ('anchor@example.com','dev',array['admin'],'operator',
            'dev-anchor',now())""")
        connection.execute("set role access_owner")
        connection.execute("""update access_assignment set state='revoked',
            revoked_at=now() where email='dev@metrics-book.test' """)
        connection.execute("reset role")
        before = connection.execute("select count(*) from audit_event").fetchone()
    monkeypatch.setenv("NODE_ENV", "development")
    monkeypatch.setenv("ALLOW_DEV_SIGN_IN", "1")
    monkeypatch.setenv("MIGRATOR_DATABASE_URL", database.url("migrator"))
    result = subprocess.run(
        [
            "node",
            "--input-type=module",
            "--eval",
            BOOTSTRAP,
            "test:local-operator:1000",
        ],
        cwd=Path(__file__).resolve().parents[4] / "apps/api",
        capture_output=True,
        check=False,
    )
    assert result.returncode == 1
    with psycopg.connect(database.url("migrator")) as connection:
        assert connection.execute(
            "select count(*) from access_assignment where claim_kind='recovery'"
        ).fetchone() == (0,)
        assert (
            connection.execute("select count(*) from audit_event").fetchone() == before
        )


def test_first_admin_command_is_repeatable_only_under_both_development_locks(
    database: Database,
    project: Project,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import json
    import subprocess
    import sys

    monkeypatch.setenv("MIGRATOR_DATABASE_URL", database.url("migrator"))
    monkeypatch.setenv("NODE_ENV", "development")
    monkeypatch.setenv("ALLOW_DEV_SIGN_IN", "1")
    command = [
        sys.executable,
        "-m",
        "metrics_book",
        "access",
        "bootstrap",
        "--email",
        "dev@metrics-book.test",
        "--provider",
        "dev",
        "--if-needed",
        "--json",
    ]
    for count in (1, 0):
        result = subprocess.run(
            command, cwd=project.root, capture_output=True, text=True, check=False
        )
        assert result.returncode == 0, result.stderr
        assert json.loads(result.stdout)["affected_count"] == count
    for mode, flag in (("production", "1"), ("development", "0")):
        monkeypatch.setenv("NODE_ENV", mode)
        monkeypatch.setenv("ALLOW_DEV_SIGN_IN", flag)
        refused = subprocess.run(
            command, cwd=project.root, capture_output=True, text=True, check=False
        )
        assert refused.returncode == 1
    with psycopg.connect(database.url("migrator")) as connection:
        assert connection.execute("select count(*) from session").fetchone() == (0,)
        assert connection.execute(
            "select count(*) from access_assignment"
        ).fetchone() == (1,)
        assert connection.execute(
            "select count(*) from audit_event where action='access_bootstrap'"
        ).fetchone() == (1,)
