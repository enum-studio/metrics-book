"""The publisher login's refusals and when publish needs it, with no server."""

import secrets
from typing import Any

import psycopg
import pytest

from metrics_book_runner.warehouses import WarehouseRefusal
from metrics_book_runner.warehouses.postgres import (
    PostgresWarehouse,
    publisher_connect_refusal,
)

VARIABLE = "WAREHOUSE_PUBLISHER_DATABASE_URL"
PROVISION_STEPS = (
    "Run `mb secrets provision --host-env /etc/metrics-book/<stack>.env` "
    "(replace <stack> with the deployment's name; with provider env add "
    "`--compose-override /etc/metrics-book/<stack>.override.yml`; add "
    "`--postgres-host <host>` if the warehouse host is not postgres; with "
    "infisical, which provision refuses, set WAREHOUSE_PUBLISHER_PASSWORD "
    "in the host env file and WAREHOUSE_PUBLISHER_DATABASE_URL in its jobs "
    "folder with user warehouse_publisher on the warehouse URL's host, port "
    "and database, using the host file's WAREHOUSE_PUBLISHER_PASSWORD). "
)
COMPOSE_STEPS = (
    "Use `dc` from the VM guide, step 3, with this deployment's project name, "
    "host env file and overrides. "
)
LOGIN_STEPS = (
    PROVISION_STEPS
    + COMPOSE_STEPS
    + "Recreate both with `dc up -d --wait --force-recreate postgres jobs`. "
    "On a volume made before this login existed, run "
    "`dc exec postgres psql --username=postgres --dbname=metrics_book --no-psqlrc`, "
    "then `\\getenv publisher_password WAREHOUSE_PUBLISHER_PASSWORD` and "
    "`alter role warehouse_publisher login password :'publisher_password';`. "
    "Keep values off command lines and out of history."
)
ROLE_STEPS = (
    "Remove the wrong URL before provisioning again. With sops, run "
    "`mb secrets remove WAREHOUSE_PUBLISHER_DATABASE_URL --container jobs`. "
    "With provider env, delete the JOBS_WAREHOUSE_PUBLISHER_DATABASE_URL line "
    "from the host env file. "
    + PROVISION_STEPS
    + COMPOSE_STEPS
    + "Recreate jobs with `dc up -d --wait --force-recreate jobs`. "
    "Keep values off command lines and out of history."
)


def warehouse(publisher_url: str | None = None) -> PostgresWarehouse:
    password = secrets.token_hex(8)
    return PostgresWarehouse(
        url=f"postgresql://warehouse:{password}@db.invalid:5432/warehouse",
        publisher_url=publisher_url,
    )


def refusal(target: PostgresWarehouse) -> WarehouseRefusal:
    with pytest.raises(WarehouseRefusal) as refused, target._publisher():
        pytest.fail("the publisher session opened")
    return refused.value


def test_missing_publisher_login_is_a_refusal(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv(VARIABLE, raising=False)
    refused = refusal(warehouse())
    assert refused.code == "publisher_login_unavailable"
    assert refused.field == VARIABLE
    assert refused.value == "missing"
    # mb secrets set refuses this host-held name, so the steps never name it.
    assert refused.suggestion == LOGIN_STEPS


def test_server_refusal_names_its_class_and_no_credential(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    password = secrets.token_hex(8)
    url = f"postgresql://warehouse_publisher:{password}@db.invalid:5432/warehouse"

    def refuse(*_: Any, **__: Any) -> None:
        raise psycopg.OperationalError(
            f'connection failed: password authentication failed for "{password}"'
        )

    monkeypatch.setattr(psycopg, "connect", refuse)
    refused = refusal(warehouse(url))
    assert refused.code == "publisher_login_unavailable"
    assert refused.field == VARIABLE
    assert refused.value == "password_rejected"
    assert password not in str(refused)
    assert "db.invalid" not in str(refused)
    assert refused.__cause__ is None
    assert refused.__suppress_context__


@pytest.mark.parametrize(
    ("message", "reason"),
    [
        ('FATAL:  password authentication failed for user "x"', "password_rejected"),
        ('FATAL:  role "x" is not permitted to log in', "login_not_permitted"),
    ],
)
def test_login_failures_keep_the_login_steps(message: str, reason: str) -> None:
    refused = publisher_connect_refusal(psycopg.OperationalError(message))
    assert (refused.code, refused.field, refused.value) == (
        "publisher_login_unavailable",
        VARIABLE,
        reason,
    )
    assert refused.suggestion == LOGIN_STEPS


@pytest.mark.parametrize(
    ("error", "reason", "advice"),
    [
        (
            psycopg.OperationalError(
                'FATAL:  permission denied for database "warehouse"\n'
                "DETAIL:  User does not have CONNECT privilege."
            ),
            "connect_privilege",
            "04_publication.sql",
        ),
        (
            psycopg.OperationalError(
                'FATAL:  too many connections for database "warehouse"'
            ),
            "connection_limit",
            "connection limit",
        ),
        (
            psycopg.OperationalError(
                'FATAL:  too many connections for role "warehouse_publisher"'
            ),
            "role_connection_limit",
            "alter role warehouse_publisher connection limit -1",
        ),
        (
            psycopg.OperationalError(
                "FATAL:  remaining connection slots are reserved for roles "
                "with the SUPERUSER attribute"
            ),
            "connection_limit",
            "max_connections",
        ),
        (
            psycopg.OperationalError("FATAL:  sorry, too many clients already"),
            "connection_limit",
            "max_connections",
        ),
        (
            psycopg.OperationalError(
                'FATAL:  pg_hba.conf rejects connection for host "10.0.0.2"'
            ),
            "hba_rejected",
            "pg_hba.conf",
        ),
        (
            psycopg.OperationalError(
                'connection to server at "postgres" (10.0.0.2), port 5432 failed: '
                "Connection refused"
            ),
            "unreachable",
            "dc ps postgres",
        ),
        (
            psycopg.OperationalError(
                'could not translate host name "postgres" to address'
            ),
            "unreachable",
            "dc ps postgres",
        ),
        (
            psycopg.errors.ConnectionTimeout("connection timeout expired"),
            "unreachable",
            "dc ps postgres",
        ),
        (psycopg.OperationalError("SSL SYSCALL error"), "OperationalError", "rerun"),
    ],
)
def test_other_connect_failures_get_their_own_code(
    error: psycopg.OperationalError, reason: str, advice: str
) -> None:
    refused = publisher_connect_refusal(error)
    assert (refused.code, refused.field, refused.value) == (
        "publisher_connect_failed",
        VARIABLE,
        reason,
    )
    assert advice in str(refused.suggestion)
    assert "WAREHOUSE_PUBLISHER_PASSWORD" not in str(refused.suggestion)
    assert "10.0.0.2" not in str(refused)


@pytest.mark.parametrize(
    ("url", "value"),
    [
        ("postgresql://warehouse:{password}@db.invalid:5432/warehouse", "user"),
        (
            "postgresql://warehouse_publisher:{password}@other.invalid:5432/warehouse",
            "server",
        ),
        (
            "postgresql://warehouse_publisher:{password}@db.invalid:5432/metrics_book",
            "server",
        ),
    ],
)
def test_publisher_url_naming_another_login_or_server_is_a_refusal(
    url: str, value: str
) -> None:
    password = secrets.token_hex(8)
    refused = refusal(warehouse(url.format(password=password)))
    assert (refused.code, refused.field, refused.value) == (
        "publisher_role",
        VARIABLE,
        value,
    )
    assert refused.suggestion == ROLE_STEPS
    assert password not in str(refused)
    assert "other.invalid" not in str(refused)


class Session:
    """A publisher session a database default turned into another login."""

    isolation_level: psycopg.IsolationLevel | None = None

    def __enter__(self) -> "Session":
        return self

    def __exit__(self, *_: object) -> None:
        return None

    def execute(self, _query: str) -> "Session":
        return self

    def fetchone(self) -> tuple[bool]:
        return (False,)


def test_publisher_session_changed_by_a_default_is_a_refusal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    password = secrets.token_hex(8)
    url = f"postgresql://warehouse_publisher:{password}@db.invalid:5432/warehouse"
    monkeypatch.setattr(psycopg, "connect", lambda *_, **__: Session())
    refused = refusal(warehouse(url))
    assert (refused.code, refused.field, refused.value) == (
        "publisher_role",
        VARIABLE,
        "session",
    )
    assert "alter database warehouse reset role" in str(refused.suggestion)
    assert COMPOSE_STEPS in str(refused.suggestion)
    assert "dc exec postgres psql" in str(refused.suggestion)
    assert password not in str(refused)


class Owner:
    """The owner session's answer to whether the run's schema is sealed."""

    def __init__(self, sealed: bool) -> None:
        self.sealed, self.commits = sealed, 0
        self.queries: list[tuple[str, tuple[str, ...]]] = []

    def execute(self, query: str, parameters: tuple[str, ...]) -> "Owner":
        self.queries.append((query, parameters))
        return self

    def fetchone(self) -> tuple[bool]:
        return (self.sealed,)

    def commit(self) -> None:
        self.commits += 1


def test_run_without_sync_marts_publishes_without_the_publisher(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv(VARIABLE, raising=False)
    owner = Owner(sealed=False)
    run = "01234567-89ab-4def-8123-456789abcdef"
    assert warehouse()._seal(owner, run, None, ()) is False
    [(query, parameters)] = owner.queries
    assert parameters == ("marts__0123456789ab",)
    assert "operator(pg_catalog.=)" in query and "search_path" not in query
    assert owner.commits == 1, "no transaction stays open across the seal"


def test_sealed_run_without_sync_marts_still_needs_the_publisher(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv(VARIABLE, raising=False)
    owner = Owner(sealed=True)
    with pytest.raises(WarehouseRefusal, match="publisher_login_unavailable"):
        warehouse()._seal(owner, "01234567-89ab-4def-8123-456789abcdef", None, ())
