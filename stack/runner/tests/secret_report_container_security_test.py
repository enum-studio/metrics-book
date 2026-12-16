"""A real jobs container reports on planted secrets, under each provider, and no
piece of one leaves it; when Postgres refuses the report its lanes run and stop as
ever (security tests 3 and 8 of docs/specs/2026-12-15-secrets-screen.md)."""

import json
from collections.abc import Iterator
from pathlib import Path

import psycopg
import pytest
from runner_support import GIT_SHA, clear_run_state, wait_until, write_project
from test_secret_reach_security_test import running_job
from testkit.planted import leaks, planted
from testkit.postgres import (
    TEST_WAIT_SECONDS,
    Database,
    container_name,
    container_network,
    docker,
    every_row,
    logs,
    planted_database,
)

from metrics_book.project import load_project
from metrics_book.secrets import load_manifest

pytestmark = pytest.mark.xdist_group("secret_report_container")
WORKER = ("worker", "--with-scheduler")
REVOKE_WRITE = (
    "revoke execute on function public.secret_report_write(text, text, jsonb)"
    " from jobs_rw"
)
GRANT_WRITE = (
    "grant execute on function public.secret_report_write(text, text, jsonb) to jobs_rw"
)


@pytest.fixture(scope="module")
def planted_server(docker_engine: None) -> Iterator[Database]:
    with planted_database(container_name() + "_planted") as database:
        yield database


@pytest.fixture(scope="module")
def network(planted_server: Database) -> Iterator[str]:
    with container_network(planted_server) as name:
        yield name


@pytest.fixture
def secrets(planted_server: Database, tmp_path: Path) -> dict[str, str]:
    """A planted value for every name the manifest gives jobs, its login real."""
    clear_run_state(planted_server)
    with psycopg.connect(planted_server.url("migrator"), autocommit=True) as owner:
        owner.execute("truncate secret_report, secret_report_item")
    project = load_project(write_project(tmp_path / "names"))
    names = load_manifest(project.root).applying_to(project.stack)
    return {
        **{name: planted(name) for name in names.environment_names("jobs")},
        "SOURCES__SHOP__TOKEN": planted("SOURCES__SHOP__TOKEN"),
        "DATABASE_URL": planted_server.container_url("jobs_rw"),
    }


def wait_for_probe(connection: psycopg.Connection) -> None:
    """The build lane took a request and ran it."""

    def status() -> str | None:
        row = connection.execute("select status from run where job = 'probe'")
        found = row.fetchone()
        return found[0] if found else None

    wait_until(
        lambda: status() not in (None, "running"), timeout_seconds=TEST_WAIT_SECONDS
    )
    assert status() == "passed"


@pytest.mark.parametrize("provider", ["env", "sops", "infisical"])
def test_a_jobs_container_reports_every_secret_and_no_piece_of_one_leaves(
    provider: str,
    planted_server: Database,
    network: str,
    secrets: dict[str, str],
    runner_image: str,
    tmp_path: Path,
) -> None:
    with (
        running_job(
            planted_server,
            tmp_path,
            runner_image,
            provider,
            WORKER,
            body="pass",
            extra_secrets=secrets,
            network=network,
        ) as (container, connection),
        psycopg.connect(planted_server.url("api_rw"), autocommit=True) as reader,
    ):
        wait_for_probe(connection)
        wait_until(
            lambda: (
                reader.execute("select 1 from secret_report").fetchone() is not None
            ),
            timeout_seconds=TEST_WAIT_SECONDS,
        )
        rows = reader.execute(
            "select name, state, hint, since is not null from secret_report_item "
            "where container = 'jobs'"
        ).fetchall()
        assert {name for name, *_ in rows} == set(secrets)
        # Only the vendor's own token shows four characters, and each has a date.
        assert {
            (state, hint, dated) for name, state, hint, dated in rows if hint is None
        } == {("set", None, True)}
        assert {name: hint for name, _, hint, _ in rows if hint is not None} == {
            "OPENAI_API_KEY": secrets["OPENAI_API_KEY"][-4:]
        }
        assert reader.execute(
            "select container, commit from secret_report"
        ).fetchall() == [("jobs", GIT_SHA)]
        # The login's password stands for its URL: the host and role are no secret.
        values = {**secrets, "DATABASE_URL": planted("jobs_rw")}
        places = {
            "a table": every_row(planted_server),
            "the jobs log": logs(container),
            "the Postgres log": logs(planted_server.container),
        }
        assert "SOURCES__SHOP__TOKEN" in places["a table"]
        assert leaks(values, places) == []


@pytest.mark.usefixtures("secrets")
def test_a_refused_report_leaves_no_hint_in_the_postgres_log(
    planted_server: Database,
) -> None:
    items = [{"name": "REFUSED_NAME", "state": "set", "hint": "Qz7Vx"}]
    with (
        psycopg.connect(planted_server.url("jobs_rw"), autocommit=True) as jobs,
        pytest.raises(psycopg.errors.CheckViolation) as refused,
    ):
        jobs.execute(
            "select public.secret_report_write(%s, %s, %s::jsonb)",
            ("a" * 40, "0001", json.dumps(items)),
        )
    # Docker collects the log a moment later; without the refusal's own line the
    # rest would prove nothing.
    wait_until(
        lambda: "secret_report.refused" in logs(planted_server.container),
        timeout_seconds=TEST_WAIT_SECONDS,
    )
    for said in (str(refused.value), logs(planted_server.container)):
        assert "Qz7Vx" not in said
        assert "REFUSED_NAME" not in said


def test_the_lanes_run_and_stop_when_postgres_refuses_the_report(
    planted_server: Database,
    network: str,
    secrets: dict[str, str],
    runner_image: str,
    tmp_path: Path,
) -> None:
    refused = "mbr: secrets.report_unavailable (InsufficientPrivilege)"
    with psycopg.connect(planted_server.url("migrator"), autocommit=True) as owner:
        owner.execute(REVOKE_WRITE.encode())
        try:
            with running_job(
                planted_server,
                tmp_path,
                runner_image,
                command=WORKER,
                body="pass",
                extra_secrets=secrets,
                network=network,
            ) as (container, connection):
                wait_for_probe(connection)
                wait_until(
                    lambda: refused in logs(container),
                    timeout_seconds=TEST_WAIT_SECONDS,
                )
                docker("stop", "--time=60", container, timeout=90)
                stopped = docker(
                    "inspect", "--format={{.State.ExitCode}}", container
                ).strip()
                # 137 is Docker's kill once the 60 seconds are over.
                assert stopped != "137"
                said = [
                    line
                    for line in logs(container).splitlines()
                    if "secrets.report" in line
                ]
                assert set(said) == {refused}
        finally:
            owner.execute(GRANT_WRITE.encode())
        assert owner.execute("select 1 from secret_report").fetchall() == []
