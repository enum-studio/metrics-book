from pathlib import Path
from types import ModuleType

import yaml
from cli_support import argv, docker, resource_prefix


def run(command: str, *arguments: str) -> str:
    return docker(*argv(command), *arguments).strip()


def test_postgres_admits_only_the_logins_the_operator_opted_in(
    subprocess: ModuleType, repo_root: Path, tmp_path: Path
) -> None:
    """The postgres service as compose.yml declares it, started twice on one volume."""
    name = resource_prefix() + "-postgres-user"
    model = yaml.safe_load((repo_root / "stack/compose.yml").read_text())
    postgres = model["services"]["postgres"]
    service = {
        key: postgres[key]
        for key in (
            "image",
            "command",
            "healthcheck",
            "cap_drop",
            "cap_add",
            "security_opt",
            "init",
        )
    }
    service.update(
        container_name=name,
        network_mode="none",
        volumes=[
            "data:/var/lib/postgresql",
            f"{repo_root / 'stack/postgres/init'}:/docker-entrypoint-initdb.d:ro",
        ],
        environment={
            key: "synthetic_postgres_start_test" for key in postgres["environment"]
        },
    )
    service["environment"]["MB_DELIVERY_ROLES"] = "sync"
    # Only postgres and root can write PGDATA; /tmp let any process plant rules.
    included = "/var/lib/postgresql/18/docker/metrics-book-sender-hba.conf"
    sender = (
        "select string_agg(array_to_string(user_name, ','), ';') "
        f"from pg_hba_file_rules where file_name = '{included}' and error is null"
    )
    config = tmp_path / "compose.yml"
    config.write_text(
        yaml.safe_dump({"services": {"postgres": service}, "volumes": {"data": {}}})
    )

    def compose(*arguments: str) -> None:
        docker("compose", "--project-name", name, "--file", str(config), *arguments)

    def query(statement: str) -> str:
        return run(f"exec {name} psql -U postgres -Atc", statement)

    try:
        for _ in range(2):
            compose("up", "--wait", "--wait-timeout", "120")
            assert (
                query(
                    "select datname || ' ' || datdba::regrole from pg_database "
                    "where datname not in ('postgres', 'template0', 'template1')"
                )
                == "metrics_book migrator"
            )
            assert (
                query(
                    "select string_agg(rolname, ',' order by rolname) from pg_roles "
                    "where rolcanlogin"
                )
                == "api_rw,audit_writer,backup_reader,jobs_rw,migrator,postgres,"
                "postgres_exporter"
            )
            assert run(f"exec {name} sh -c", 'stat -c "%U %a" "$PGDATA"') == (
                "postgres 700"
            )
            assert run(f"exec {name} stat -c", "%U %a", included) == "postgres 600"
            assert query(sender) == "sync_grant_consumer,sync_result_writer"
            # The one role a migration needs and nothing uses. The final reject
            # rule, not its NOLOGIN, refuses it before any password is asked.
            refused = subprocess.run(
                [
                    "docker",
                    "exec",
                    name,
                    "psql",
                    "--host=127.0.0.1",
                    "--username=warehouse_export_reader",
                    "--dbname=metrics_book",
                    "--no-password",
                    "--command=select 1",
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            assert refused.returncode != 0
            assert "pg_hba.conf rejects connection" in refused.stderr
            assert run("inspect --format", "{{.HostConfig.Init}}", name) == "true"
            compose("stop")
    finally:
        compose("down", "--volumes")
