import json
from pathlib import Path
from uuid import uuid4

import pytest
import yaml
from dev_support import FakeExecutor
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.sizing import POSTGRES_SETTINGS


@pytest.fixture
def project(acme: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    (acme / "access/assignments.yml").unlink()
    monkeypatch.chdir(acme)
    return acme


@pytest.mark.parametrize(
    ("warehouse", "provider", "code", "field"),
    [
        ("duckdb", "env", "postgres", "warehouse.type"),
        ("postgres", "sops", "env", "secrets.provider"),
    ],
)
def test_railway_refuses_before_any_docker_call(
    project: Path,
    executor: FakeExecutor,
    warehouse: str,
    provider: str,
    code: str,
    field: str,
) -> None:
    stack = project / "stack.yml"
    stack.write_text(
        stack.read_text()
        .replace("type: duckdb", f"type: {warehouse}")
        .replace("provider: sops", f"provider: {provider}")
    )
    result = CliRunner().invoke(app, ["build", "--target", "railway", "--json"])
    assert result.exit_code == 1, result.output
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == f"build.target_requires_{code}"
    assert refusal["field"] == field
    assert executor.calls == []


def test_railway_builds_five_images_with_platform_and_no_password_arguments(
    project: Path,
    executor: FakeExecutor,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    password = uuid4().hex
    monkeypatch.setenv("WAREHOUSE_PASSWORD", password)
    stack = project / "stack.yml"
    stack.write_text(
        stack.read_text()
        .replace("type: duckdb", "type: postgres")
        .replace("provider: sops", "provider: env")
    )
    result = CliRunner().invoke(
        app, ["build", "--target", "railway", "--platform", "linux/amd64", "--json"]
    )
    assert result.exit_code == 0, result.output
    details = json.loads(result.stdout)
    assert len(details["images"]) == 5
    assert "RAILWAY_RUN_UID=0" in " ".join(details["railway"])
    builds = executor.runs()
    assert len(builds) == 5
    for call in builds:
        argv = call.argv
        assert argv[:2] == ("docker", "build")
        assert argv[argv.index("--platform") + 1] == "linux/amd64"
        for index, flag in enumerate(argv):
            if flag == "--build-arg":
                value = argv[index + 1].split("=", 1)[1]
                assert "password" not in value
                assert password not in value
        filename = Path(argv[argv.index("--file") + 1]).name
        if filename == "anfra.Dockerfile":
            assert argv[argv.index("--target") + 1] == "railway"
    assert (
        Path(builds[-1].argv[builds[-1].argv.index("--file") + 1]).name
        == "postgres.Dockerfile"
    )
    compose = yaml.safe_load((project / "compose.yml").read_text())
    assert "BASE_IMAGE=" + compose["services"]["postgres"]["image"] in builds[-1].argv


def without_sizing(command: list[str]) -> list[str]:
    """Compose's Postgres command less the memory settings `mb sizing` writes.

    Railway has no `mb sizing`, and the image's CMD cannot read a variable: a shell
    in front of it would skip the entrypoint's first start. A fixed value there would
    also win over one an operator sets in the database. So the image leaves them to
    Postgres, whose own defaults compose falls back to. Any other difference fails.
    """
    settings = [
        f"{name}=${{{variable}:-{default}}}"
        for name, (variable, default) in POSTGRES_SETTINGS.items()
    ]
    start = command.index(settings[0]) - 1
    end = start + 2 * len(settings)
    assert command[start:end] == [part for each in settings for part in ("-c", each)]
    return command[:start] + command[end:]


def test_postgres_and_cerbos_start_with_the_compose_arguments(
    repo_root: Path,
) -> None:
    compose = yaml.safe_load((repo_root / "stack/compose.yml").read_text())
    for service in ("postgres", "cerbos", "anfra"):
        text = (repo_root / f"stack/project/{service}.Dockerfile").read_text()
        command = next(
            line.removeprefix("CMD ")
            for line in text.splitlines()
            if line.startswith("CMD ")
        )
        expected = compose["services"][service]["command"]
        if service == "postgres":
            expected = without_sizing(expected)
        assert json.loads(command) == expected

    anfra = (repo_root / "stack/project/anfra.Dockerfile").read_text()
    assert "ENV ANFRA_HIDE_ERROR_CAUSES=0" in anfra
    for relative in (
        "stack/project/anfra.Dockerfile",
        "apps/cli/src/metrics_book/dev/shipped/project/anfra.Dockerfile",
    ):
        settings = next(
            line
            for line in (repo_root / relative).read_text().splitlines()
            if line.startswith("ENV ANFRA_HIDE_ERROR_CAUSES=")
        )
        assert "ANFRA_QUERY_CACHE_ENABLED=0" in settings.split()[1:]


def test_postgres_healthcheck_replays_compose_access_owner_check(
    repo_root: Path,
) -> None:
    compose = yaml.safe_load((repo_root / "stack/compose.yml").read_text())
    text = (repo_root / "stack/project/postgres.Dockerfile").read_text()
    line = next(line for line in text.splitlines() if line.startswith("HEALTHCHECK "))
    settings, command = line.split(" CMD ", 1)

    assert command == " ".join(
        compose["services"]["postgres"]["healthcheck"]["test"][1:]
    )
    health = compose["services"]["postgres"]["healthcheck"]
    assert "--interval=" + health["interval"] in settings
    assert "--timeout=" + health["timeout"] in settings
    assert "--retries=" + str(health["retries"]) in settings
    assert "--start-period=" + health["start_period"] in settings
