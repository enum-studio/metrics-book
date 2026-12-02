import shutil
from pathlib import Path
from types import ModuleType

import pytest
import yaml
from cli_support import argv, docker, resource_prefix


def run(command: str, *arguments: str) -> str:
    return docker(*argv(command), *arguments).strip()


@pytest.mark.parametrize("root_owned", [False, True])
def test_postgres_starts_without_root(
    subprocess: ModuleType, repo_root: Path, tmp_path: Path, root_owned: bool
) -> None:
    name = resource_prefix() + "-postgres-user"
    image = name + ":test"
    model = yaml.safe_load((repo_root / "stack/compose.yml").read_text())
    postgres = model["services"]["postgres"]
    shutil.copytree(
        repo_root / "stack/postgres/init",
        tmp_path / ".metrics_book/stack/postgres/init",
    )
    run(
        f"build --quiet --tag {image} --build-arg BASE_IMAGE={postgres['image']}",
        "--file",
        str(repo_root / "stack/project/postgres.Dockerfile"),
        str(tmp_path),
    )
    service = {
        key: postgres[key]
        for key in ("command", "healthcheck", "cap_drop", "security_opt")
    }
    service.update(
        image=image,
        container_name=name,
        init=True,
        network_mode="none",
        volumes=["data:/var/lib/postgresql" + (":nocopy" if root_owned else "")],
        environment={
            key: "synthetic_postgres_image_test" for key in postgres["environment"]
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

    ownership = "select datdba::regrole from pg_database where datname='metrics_book'"
    try:
        assert (
            run(f"run --rm --name {name}-uid --network none --entrypoint id {image} -u")
            == "999"
        )
        if root_owned:
            with pytest.raises(AssertionError, match="exited"):
                compose("up", "--wait", "--wait-timeout", "120")
            logs = subprocess.run(
                ["docker", "logs", name], capture_output=True, text=True, check=True
            )
            assert "Permission denied" in logs.stderr
            assert (
                run(
                    f"run --rm --name {name}-owner --user 0 --network none "
                    f"--volume {name}_data:/mount:nocopy --entrypoint stat {image} -c",
                    "%u %a",
                    "/mount",
                )
                == "0 755"
            )
            # Railway applies this variable as a runtime user override.
            service.update(user="0", cap_drop=[])
            service["environment"]["RAILWAY_RUN_UID"] = "0"
            config.write_text(
                yaml.safe_dump(
                    {"services": {"postgres": service}, "volumes": {"data": {}}}
                )
            )
        for _ in range(2):
            compose("up", "--wait", "--wait-timeout", "120")
            assert run(f"exec {name} psql -U postgres -Atc", ownership) == "migrator"
            assert run(f"exec {name} sh -c", 'stat -c "%u %a" "$PGDATA"') == "999 700"
            assert run(f"exec {name} stat -c", "%u %a", included) == "999 600"
            assert (
                run(f"exec {name} psql -U postgres -Atc", sender)
                == "sync_grant_consumer,sync_result_writer"
            )
            # Mode "sync" opts in no warehouse role; the final reject rule, not
            # the role's NOLOGIN, refuses it before any password is asked.
            refused = subprocess.run(
                [
                    "docker",
                    "exec",
                    name,
                    "psql",
                    "--host=127.0.0.1",
                    "--username=warehouse_export_reader",
                    "--dbname=warehouse",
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
        run("image rm", image)
