"""mb secrets provision builds the logins compose builds, and puts each where the
provider's containers read it."""

import hashlib
import json
import os
import stat
import time
from pathlib import Path
from types import ModuleType

import psycopg
import pytest
import yaml
from cli_support import docker, resource_prefix
from secrets_support import Mb, names_held, stack_yml

from metrics_book.assets import ASSETS
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project import load_project
from metrics_book.secrets import load_manifest, provider_for
from metrics_book.secrets.errors import SecretsError
from metrics_book.secrets.providers import SopsProvider
from metrics_book.secrets.provision import (
    HOST_NAMES,
    ROLE_URLS,
    host_name,
    role_url,
    stopped,
)

GENERATED = {
    ("api", "AUTH_SECRET"),
    *(
        (container, "VICTORIAMETRICS_PASSWORD")
        for container in ("api", "jobs", "victoriametrics", "vmalert")
    ),
    ("victoriametrics", "VICTORIAMETRICS_ADMIN_KEY"),
    ("jobs", "SYNC_MASKING_KEY"),
    ("jobs", "PIPELINES_PSEUDONYMIZE_KEY"),
}
# What a postgres warehouse needs and a duckdb one does not.
WAREHOUSE_LOGINS = {
    ("jobs", "WAREHOUSE_DATABASE_URL"),
    ("jobs", "WAREHOUSE_PUBLISHER_DATABASE_URL"),
    ("jobs", "WAREHOUSE_READER_DATABASE_URL"),
    ("jobs", "WAREHOUSE_DIAGNOSTICS_DATABASE_URL"),
    ("jobs", "BENCHMARK_WAREHOUSE_DATABASE_URL"),
    ("serve_init", "WAREHOUSE_READER_DATABASE_URL"),
    ("anfra", "PGPASSWORD"),
}
# Read before the fixtures move HOME, which the Docker CLI finds its context under.
DOCKER_CONFIG = os.environ.get("DOCKER_CONFIG", str(Path.home() / ".docker"))


def host_lines(path: Path) -> dict[str, str]:
    return dict(line.split("=", 1) for line in path.read_text().splitlines())


def test_the_logins_are_the_ones_the_dev_overlay_builds(repo_root: Path) -> None:
    services = yaml.safe_load((repo_root / "stack/dev/compose.dev.yml").read_text())
    logins = {
        (container, name): value
        for container, service in services["services"].items()
        for name, value in service.get("environment", {}).items()
        if any(f"${{{password}:" in str(value) for password in HOST_NAMES)
    }

    assert {(each.container, each.name) for each in ROLE_URLS} == set(logins)
    for each in ROLE_URLS:
        placeholder = f"${{{each.password}:?mb dev up writes the passwords}}"
        expected = logins[(each.container, each.name)].replace(placeholder, "pass")
        assert role_url(each, "pass", each.server) == expected, each


def test_each_login_is_a_core_secret_of_its_container(tmp_path: Path) -> None:
    (tmp_path / "secrets.yml").write_text("")
    manifest = load_manifest(tmp_path)

    undeclared = [
        (each.container, each.name)
        for each in ROLE_URLS
        if each.container not in getattr(manifest.get(each.name), "used_by", ())
    ]
    assert undeclared == []


@pytest.mark.parametrize("provider", ["env", "sops"])
@pytest.mark.parametrize(
    "host,allowed",
    [
        ("postgres", None),
        ("postgres.railway.internal", "postgres.railway.internal"),
        ("::1", "::1"),
    ],
)
def test_provision_allows_the_operator_database_host(
    project: Path,
    keys_dir: Path,
    tree: Path,
    mb: Mb,
    provider: str,
    host: str,
    allowed: str | None,
) -> None:
    (project / "stack.yml").write_text(stack_yml(provider))
    path = tree / "operator-host"
    override = (
        ("--compose-override", str(tree / "override.yml")) if provider == "env" else ()
    )
    arguments = (
        "provision",
        "--host-env",
        str(path),
        "--postgres-host",
        host,
        *override,
        "--json",
    )
    first = mb(*arguments)
    assert first.exit_code == 0, first.stdout
    actual_host = host_lines(path).get("DATABASE_ALLOWED_HOSTS")
    assert actual_host == allowed
    document = json.loads(first.stdout)
    assert ("DATABASE_ALLOWED_HOSTS" in document["generated"]) == (allowed is not None)
    if allowed is not None:
        again = mb(*arguments)
        assert again.exit_code == 0, again.stdout
        assert "DATABASE_ALLOWED_HOSTS" in json.loads(again.stdout)["kept"]
        actual_host = host_lines(path).get("DATABASE_ALLOWED_HOSTS")
        assert actual_host == allowed


def test_provision_preserves_the_operator_database_host_list(
    project: Path, tree: Path, mb: Mb
) -> None:
    (project / "stack.yml").write_text(stack_yml("env"))
    path = tree / "operator-host"
    allowed = "postgres,DB.EXAMPLE,127.0.0.1,::1,db-host"
    path.write_text(f"DATABASE_ALLOWED_HOSTS={allowed}\n")
    result = mb(
        "provision",
        "--host-env",
        str(path),
        "--compose-override",
        str(tree / "override.yml"),
        "--postgres-host",
        "Db.Example",
        "--json",
    )
    assert result.exit_code == 0, result.stdout
    actual_hosts = host_lines(path).get("DATABASE_ALLOWED_HOSTS")
    assert actual_hosts == allowed
    assert "DATABASE_ALLOWED_HOSTS" in json.loads(result.stdout)["kept"]


@pytest.mark.parametrize("provider", ["env", "sops"])
@pytest.mark.parametrize(
    "host,allowed,bad_position",
    [
        ("db.example", "POSTGRES", None),
        ("::1", "postgres", None),
        ("postgres", "db.example", None),
    ]
    + [
        ("postgres", allowed, position)
        for allowed, position in (
            ("", 1),
            ("postgres,", 2),
            (",postgres", 1),
            ("postgres,,db.example", 2),
            ("postgres,/tmp/db", 2),
            ("postgres,db:5432", 2),
            ("postgres,db_host", 2),
            ("postgres,-db", 2),
            ("postgres,db-", 2),
            ("postgres,db..example", 2),
            ("postgres,[::1]", 2),
            ("postgres,1::2::3", 2),
            ("postgres,::ffff:127.0.0.1", 2),
            ("postgres," + "a" * 64, 2),
            ("postgres," + ".".join(["a" * 63] * 4), 2),
            ("postgres,po\u017ftgres", 2),
            ("postgres,po\u0131tgres", 2),
            ("postgres,db.example,bad_host", 3),
        )
    ],
)
@pytest.mark.parametrize("extra", [(), ("--dry-run",)])
def test_provision_refuses_an_invalid_operator_database_host_list(
    project: Path,
    tree: Path,
    mb: Mb,
    provider: str,
    host: str,
    allowed: str,
    bad_position: int | None,
    extra: tuple[str, ...],
) -> None:
    (project / "stack.yml").write_text(stack_yml(provider))
    path, override = tree / "operator-host", tree / "override.yml"
    password = "synthetic-host-refusal-password"
    original = f"API_RW_PASSWORD={password}\nDATABASE_ALLOWED_HOSTS={allowed}\n"
    path.write_text(original)
    arguments = ("--compose-override", str(override)) if provider == "env" else ()

    result = mb(
        *("provision", "--host-env", str(path), "--postgres-host", host),
        *arguments,
        *extra,
        "--json",
    )

    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert (refusal["code"], refusal["field"], refusal["value"]) == (
        codes.SECRETS_DATABASE_ALLOWED_HOSTS,
        "DATABASE_ALLOWED_HOSTS",
        host.strip("[]").lower(),
    )
    assert "DATABASE_ALLOWED_HOSTS" in refusal["suggestion"]
    assert host.strip("[]").lower() in refusal["suggestion"]
    if bad_position is not None:
        assert f"entry {bad_position}" in refusal["rule"]
        entry = allowed.split(",")[bad_position - 1]
        if entry:
            assert entry not in json.dumps(
                json.loads(result.stdout), ensure_ascii=False
            )
            assert entry not in result.stderr
    assert password not in result.stdout
    assert password not in result.stderr
    assert path.read_text() == original
    assert not override.exists()
    assert not (project / "secrets").exists()


def test_sops_sets_each_login_and_makes_every_generated_name(
    project: Path, keys_dir: Path, tree: Path, mb: Mb
) -> None:
    (project / "stack.yml").write_text(stack_yml("sops", warehouse="postgres"))
    host = tree / "host.env"

    result = mb("provision", "--host-env", str(host), "--json")

    assert result.exit_code == 0, result.stdout
    document = json.loads(result.stdout)
    logins = {(each.container, each.name) for each in ROLE_URLS}
    assert {
        (each["container"], each["name"]) for each in document["provider_set"]
    } == logins | GENERATED
    assert all(name in names_held(project, c) for c, name in logins | GENERATED)
    assert document["skipped"] == []
    # Names first: a failed assert on host_lines(host) itself would print values.
    names = set(host_lines(host))
    assert names == set(document["generated"]) == set(HOST_NAMES)
    login = ROLE_URLS[0]
    password = host_lines(host)[login.password]
    expected = hashlib.sha256(role_url(login, password, "postgres").encode())
    digest = provider_for(load_project(project)).digest(login.container, login.name)
    assert digest == expected.hexdigest(), "the login holds the host file's password"


def test_sops_keeps_every_login_the_provider_already_holds(
    project: Path, keys_dir: Path, tree: Path, mb: Mb
) -> None:
    (project / "stack.yml").write_text(stack_yml("sops", warehouse="postgres"))
    assert mb("provision", "--host-env", str(tree / "first.env")).exit_code == 0
    login = ROLE_URLS[0]
    provider = provider_for(load_project(project))
    before = provider.digest(login.container, login.name)

    # A mistyped --host-env: every password in the new file differs from Postgres's.
    result = mb("provision", "--host-env", str(tree / "typo.env"), "--json")

    assert result.exit_code == 0, result.stdout
    document = json.loads(result.stdout)
    assert document["provider_set"] == []
    kept = {(each["container"], each["name"]) for each in document["provider_kept"]}
    assert kept == {(each.container, each.name) for each in ROLE_URLS}
    unchanged = provider.digest(login.container, login.name) == before
    assert unchanged, "a re-run replaced a login the provider held"


def test_env_writes_qualified_names_and_shares_a_value_already_there(
    project: Path, tree: Path, mb: Mb
) -> None:
    (project / "stack.yml").write_text(stack_yml("env"))
    host, override = tree / "host.env", tree / "override.yml"
    # Written by hand, as P9's Dokploy guide tells a person to.
    host.write_text("VICTORIAMETRICS_PASSWORD=sharedfake\n")

    result = mb(
        *("provision", "--host-env", str(host), "--compose-override", str(override)),
        *("--postgres-host", "::1", "--json"),
    )

    assert result.exit_code == 0, result.stdout
    document = json.loads(result.stdout)
    skipped = {(each["container"], each["name"]) for each in document["skipped"]}
    assert skipped == WAREHOUSE_LOGINS
    assert document["provider_set"] == []
    assert document["kept"] == ["VICTORIAMETRICS_PASSWORD"]
    values = host_lines(host)
    names = set(values)
    assert names == {*document["generated"], *document["kept"]}
    assert names == {
        "BACKUP_AGE_IDENTITY",
        "JOBS_BACKUP_AGE_RECIPIENT",
        "DATABASE_ALLOWED_HOSTS",
        *HOST_NAMES,
        *(host_name(c, name) for c, name in GENERATED),
        *(
            host_name(each.container, each.name)
            for each in ROLE_URLS
            if (each.container, each.name) not in WAREHOUSE_LOGINS
        ),
    }
    assert {"API_DATABASE_URL", "JOBS_DATABASE_URL", "API_AUTH_SECRET"} <= names
    # Compose already passes a native container's names from the host by name.
    native = {"DATA_SOURCE_NAME", "RESTORE_DATABASE_URL", "VICTORIAMETRICS_PASSWORD"}
    assert native <= names
    shared = {
        values[f"{prefix}VICTORIAMETRICS_PASSWORD"] for prefix in ("", "API_", "JOBS_")
    } == {"sharedfake"}
    assert shared, "a container got its own VICTORIAMETRICS_PASSWORD"
    bracketed = "@[::1]:5432/metrics_book" in values["API_DATABASE_URL"]
    assert bracketed, "API_DATABASE_URL does not hold [::1] as its host"


def test_a_provider_refusal_names_the_host_file_it_wrote(
    project: Path, tree: Path, mb: Mb
) -> None:
    # No mb secrets init, so sops has no configuration to encrypt with.
    host = tree / "host.env"

    result = mb("provision", "--host-env", str(host), "--json")

    assert result.exit_code == 1
    document = json.loads(result.stdout)
    assert document["changed"] == [str(host)]
    refusal = document["refusals"][0]
    assert refusal["code"] == codes.SECRETS_REFUSED
    assert "a re-run sets what is missing" in refusal["rule"]
    names = set(host_lines(host))
    assert names == set(HOST_NAMES)


def test_a_usage_refusal_after_writes_stays_a_usage_refusal() -> None:
    refusal = Refusal(codes.USAGE, "--host-env", None, "a file path", "pass one")
    error = RefusalError([refusal], "used wrongly", 2, details={"path": "x"})

    result = stopped(error, ["host.env"])

    assert result.exit_code == 2
    assert result.message == "used wrongly"
    assert result.details == {"path": "x"}
    assert result.changed == ("host.env",)
    assert result.refusals[0].rule.startswith("a file path Written before")


@pytest.mark.parametrize("mode", [None, 0o644])
def test_dry_run_lists_names_paths_and_modes_and_writes_nothing(
    mode: int | None, project: Path, tree: Path, mb: Mb
) -> None:
    (project / "stack.yml").write_text(stack_yml("env", warehouse="postgres"))
    host, override = tree / "host.env", tree / "override.yml"
    if mode is not None:
        host.write_text("")
        host.chmod(mode)

    result = mb(
        *("provision", "--host-env", str(host), "--compose-override"),
        *(str(override), "--dry-run", "--json"),
    )

    assert result.exit_code == 0, result.stdout
    document = json.loads(result.stdout)
    assert document["dry_run"] is True
    assert document["changed"] == []
    assert document["host_env"] == str(host)
    assert (document["host_env_mode"], document["host_env_mode_written"]) == (
        None if mode is None else "0644",
        "0600",
    )
    assert document["compose_override"] == str(override)
    assert set(HOST_NAMES) <= set(document["generated"])
    assert host.exists() == (mode is not None) and not override.exists()
    if mode is not None:
        assert (host.read_text(), stat.S_IMODE(host.stat().st_mode)) == ("", mode)


@pytest.mark.parametrize(("provider", "override"), [("sops", True), ("env", False)])
def test_the_compose_override_goes_with_env_alone(
    provider: str, override: bool, project: Path, tree: Path, mb: Mb
) -> None:
    (project / "stack.yml").write_text(stack_yml(provider))
    given = ("--compose-override", str(tree / "override.yml")) if override else ()

    result = mb("provision", "--host-env", str(tree / "host.env"), *given, "--json")

    assert result.exit_code == 2
    refusal = json.loads(result.stdout)["refusals"][0]
    assert (refusal["code"], refusal["field"], refusal["value"]) == (
        codes.USAGE_CONFLICT,
        "--compose-override",
        given[1] if given else None,
    )
    assert list(tree.glob("*.env")) == list(tree.glob("*.yml")) == []


def test_infisical_is_refused(project: Path, tree: Path, mb: Mb) -> None:
    settings = {
        "project_id": "0b5e7c1a-4f2d-4e8b-9a61-3c2f8d7e6b10",
        "environment": "prod",
        "domain": "https://secrets.example.com",
    }
    (project / "stack.yml").write_text(stack_yml("infisical", **settings))

    result = mb("provision", "--host-env", str(tree / "host.env"), "--json")

    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == codes.SECRETS_PROVISION_UNSUPPORTED
    assert refusal["suggestion"] == (
        "Set each name with infisical; mb secrets list --json lists them"
    )
    assert not (tree / "host.env").exists()


def test_each_login_reaches_a_server_made_from_the_host_file(
    subprocess: ModuleType,
    project: Path,
    tree: Path,
    mb: Mb,
    monkeypatch: pytest.MonkeyPatch,
    repo_root: Path,
) -> None:
    monkeypatch.setenv("DOCKER_CONFIG", DOCKER_CONFIG)
    (project / "stack.yml").write_text(stack_yml("env", warehouse="postgres"))
    host, override = tree / "host.env", tree / "override.yml"
    result = mb(
        *("provision", "--host-env", str(host), "--compose-override", str(override)),
        *("--postgres-host", "127.0.0.1"),
    )
    assert result.exit_code == 0, result.stdout
    names = set(host_lines(host))
    services = yaml.safe_load(override.read_text())["services"]
    assert set(services) == {"api", "jobs", "serve_init", "anfra"}
    assert services["api"]["environment"]["DATABASE_URL"] == (
        "${API_DATABASE_URL:?mb secrets provision writes this}"
    )
    for container, service in services.items():
        for name, value in service["environment"].items():
            line = host_name(container, name)
            assert line in names
            assert value == f"${{{line}:?mb secrets provision writes this}}"
    compose = yaml.safe_load((ASSETS / "compose.yml").read_text())
    name = f"{resource_prefix()}-provision-postgres"
    bootstrap = tree / "postgres.env"
    values = host_lines(host)
    bootstrap.write_text("".join(f"{key}={values[key]}\n" for key in HOST_NAMES))
    bootstrap.chmod(0o600)
    docker(
        *("run", "--detach", f"--name={name}", "--publish=127.0.0.1::5432"),
        f"--env-file={bootstrap}",
        f"--volume={ASSETS / 'stack/postgres/init'}:/docker-entrypoint-initdb.d:ro",
        # In memory, so nothing outlives the test.
        "--tmpfs=/var/lib/postgresql",
        compose["services"]["postgres"]["image"],
        *("postgres", "-c", "hba_file=/docker-entrypoint-initdb.d/pg_hba.conf"),
    )
    try:
        port = int(docker("port", name, "5432/tcp").rsplit(":", 1)[1])
        deadline = time.monotonic() + 90
        # Over TCP, which the image opens only once the init scripts have run.
        while subprocess.run(
            ["docker", "exec", name, "pg_isready", "--host=127.0.0.1"],
            capture_output=True,
            check=False,
        ).returncode:
            assert time.monotonic() < deadline, f"{name} was not ready in 90s"
            time.sleep(0.5)
        values = host_lines(host)
        refused = []
        # restore_sandbox is another server: the live pg_hba.conf turns its two
        # roles away, and there postgres has RESTORE_ADMIN_PASSWORD, not this one.
        for each in (each for each in ROLE_URLS if each.server == "postgres"):
            value = values[host_name(each.container, each.name)]
            login = {"conninfo": value}
            if each.form == "password":
                login = {"host": "127.0.0.1", "user": each.role, "password": value}
                login["dbname"] = each.database
            # The error is not shown: its frames would carry the login's password.
            try:
                with psycopg.connect(**login, port=port, connect_timeout=10) as db:
                    user = db.execute("select current_user").fetchone()
            except psycopg.OperationalError:
                user = None
            if user != (each.role,):
                refused.append(f"{each.container} {each.name}")
        assert refused == []
    finally:
        docker("rm", "--force", name)


def test_a_provider_refusal_after_one_set_names_every_file_written(
    project: Path, keys_dir: Path, tree: Path, mb: Mb, monkeypatch: pytest.MonkeyPatch
) -> None:
    (project / "stack.yml").write_text(stack_yml("sops", warehouse="postgres"))
    host = tree / "host.env"
    real = SopsProvider.set
    calls: list[str] = []

    def second_refuses(
        self: SopsProvider, container: str, name: str, value: str
    ) -> None:
        calls.append(container)
        if len(calls) == 2:
            raise SecretsError("sops refused the second value.")
        real(self, container, name, value)

    monkeypatch.setattr(SopsProvider, "set", second_refuses)

    result = mb("provision", "--host-env", str(host), "--json")

    assert result.exit_code == 1
    document = json.loads(result.stdout)
    first = provider_for(load_project(project)).file(calls[0])
    assert document["changed"] == [str(host), str(first)]
    refusal = document["refusals"][0]
    assert (refusal["code"], refusal["field"]) == (
        codes.SECRETS_REFUSED,
        "secrets.provider",
    )
    assert str(host) in refusal["rule"]
    assert str(first) in refusal["rule"]
