from collections.abc import Iterator
from pathlib import Path

import psycopg
import pytest
import testkit
from jobs.backup_security_test import fresh_recovery_server
from testkit.postgres import Database, migrate

from metrics_book.project import load_database_project, load_project
from metrics_book.templates.install import install_template
from metrics_book.templates.library import find_template, installed_templates
from metrics_book.templates.remove import remove_template


@pytest.fixture
def database(server: Database) -> Iterator[Database]:
    # Access state must not change the admission boundary of later restore tests.
    with fresh_recovery_server() as isolated:
        migrate(isolated)
        yield isolated


@pytest.mark.parametrize("warehouse", ["duckdb", "postgres"])
def test_template_lifecycle_preserves_database_access_without_assignments_file(
    database: Database, tmp_path: Path, warehouse: str
) -> None:
    project = load_project(
        testkit.project(tmp_path / "template_project", "template_project")
    )
    (project.root / "access/assignments.yml").unlink(missing_ok=True)
    stack = project.root / "stack.yml"
    stack.write_text(stack.read_text().replace("type: duckdb", f"type: {warehouse}"))
    project = load_database_project(project.root)
    with psycopg.connect(database.url("migrator")) as connection:
        connection.execute(
            """insert into access_assignment(domain,provider,roles,created_by)
               values (%s,%s,%s,%s)""",
            (f"{warehouse}.template.example.com", "dev", ["viewer"], "template test"),
        )
        before = connection.execute(
            "select to_jsonb(a) from access_assignment a order by id"
        ).fetchall()
        state = connection.execute("select * from access_state").fetchall()
        audit = connection.execute("select count(*) from audit_event").fetchone()
    library = installed_templates()
    template = find_template("ecommerce")
    assert install_template(project, template, library).changed
    assert remove_template(project, template, False, library, keep_data=True).removed
    assert load_database_project(project.root).stack.name == "template_project"
    assert not (project.root / "access/assignments.yml").exists()
    with psycopg.connect(database.url("migrator")) as connection:
        assert (
            connection.execute(
                "select to_jsonb(a) from access_assignment a order by id"
            ).fetchall()
            == before
        )
        assert connection.execute("select * from access_state").fetchall() == state
        assert (
            connection.execute("select count(*) from audit_event").fetchone() == audit
        )
