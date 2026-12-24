"""The dev overlay, resolved the way `docker compose up` would, without starting it."""

import json
import os
import re
import subprocess
from dataclasses import replace
from ipaddress import ip_network
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.dev.identity import derive_dev_identity
from metrics_book.dev.images import project_images
from metrics_book.dev.stack import PASSWORD_NAMES, ROLE_PASSWORD_NAMES, open_stack
from metrics_book.dev.workspace import locate

PASSWORDS = {
    **{name: f"test-only-{name.lower()}" for name in PASSWORD_NAMES},
    "BACKUP_AGE_IDENTITY": "test-only-restore-identity",
    "BACKUP_AGE_RECIPIENT": "test-only-public-recipient",
}
ROLE_PASSWORDS = {name: PASSWORDS[name] for name in ROLE_PASSWORD_NAMES}
BUILT = {
    "MB_API_IMAGE": "acme-api:test",
    "MB_JOBS_IMAGE": "acme-jobs:test",
    "MB_ANFRA_IMAGE": "acme-anfra:test",
    "MB_CERBOS_IMAGE": "acme-cerbos:test",
    "MB_DEV_SUBNET_PREFIX": "10.254.254",
}


def test_dev_networks_use_small_checkout_specific_subnets(
    acme: Path, overlay: Path
) -> None:
    opened = open_stack(locate(acme), project_images("acme", "test"))
    resolved = resolve(acme, overlay, {**PASSWORDS, **opened.environment()})
    assert resolved.returncode == 0, resolved.stderr
    networks = json.loads(resolved.stdout)["networks"]
    subnets = [
        ip_network(network["ipam"]["config"][0]["subnet"])
        for network in networks.values()
    ]
    prefix = opened.environment()["MB_DEV_SUBNET_PREFIX"]
    assert networks["monitoring_ingest"]["ipam"]["config"][0]["subnet"] == (
        f"{prefix}.112/28"
    )
    # The egress network is inactive until the monitoring profile is enabled.
    configured = yaml.safe_load(overlay.read_text())["networks"]
    assert configured["monitoring_egress"]["ipam"]["config"][0]["subnet"] == (
        "${MB_DEV_SUBNET_PREFIX:?mb dev up sets MB_DEV_SUBNET_PREFIX}.128/28"
    )
    assert len(set(subnets)) == len(networks)
    assert all(subnet.prefixlen == 28 for subnet in subnets)
    assert all(subnet.subnet_of(ip_network("10.0.0.0/8")) for subnet in subnets)
    for name, network in networks.items():
        assert network.get("internal", False) == (
            name not in {"edge", "egress", "monitoring_egress"}
        )

    other = replace(opened, identity=derive_dev_identity(acme / "another"))
    another = resolve(acme, overlay, {**PASSWORDS, **other.environment()})
    assert another.returncode == 0, another.stderr
    other_subnets = [
        ip_network(network["ipam"]["config"][0]["subnet"])
        for network in json.loads(another.stdout)["networks"].values()
    ]
    assert all(
        not first.overlaps(second) for first in subnets for second in other_subnets
    )


def resolve(
    project: Path, overlay: Path | None, environment: dict[str, str]
) -> subprocess.CompletedProcess[str]:
    files = [project / "compose.yml", *([overlay] if overlay else [])]
    return subprocess.run(
        [
            "docker",
            "compose",
            "--project-directory",
            str(project),
            *(option for file in files for option in ("--file", str(file))),
            "config",
            "--format",
            "json",
        ],
        env={**os.environ, **BUILT, **environment},
        capture_output=True,
        text=True,
        check=False,
    )


@pytest.fixture
def overlay(repo_root: Path) -> Path:
    return repo_root / "stack/dev/compose.dev.yml"


def test_dev_monitoring_subnets_keep_their_separate_ranges(overlay: Path) -> None:
    networks = yaml.safe_load(overlay.read_text())["networks"]
    assert networks["monitoring_ingest"]["ipam"]["config"] == [
        {
            "subnet": "${MB_DEV_SUBNET_PREFIX:?mb dev up sets "
            "MB_DEV_SUBNET_PREFIX}.112/28"
        }
    ]
    assert networks["monitoring_egress"]["ipam"]["config"] == [
        {
            "subnet": "${MB_DEV_SUBNET_PREFIX:?mb dev up sets "
            "MB_DEV_SUBNET_PREFIX}.128/28"
        }
    ]


@pytest.fixture
def dev_services(acme: Path, overlay: Path) -> dict[str, dict[str, Any]]:
    resolved = resolve(acme, overlay, {**PASSWORDS, "MB_API_PORT": "31234"})
    assert resolved.returncode == 0, resolved.stderr
    services: dict[str, dict[str, Any]] = json.loads(resolved.stdout)["services"]
    return services


def test_the_dev_sign_in_is_on_and_the_secrets_come_from_the_environment(
    dev_services: dict[str, dict[str, Any]],
) -> None:
    api = dev_services["api"]["environment"]

    assert api["NODE_ENV"] == "development"
    assert api["ALLOW_DEV_SIGN_IN"] == "1"
    assert api["PUBLIC_BASE_URL"] == "http://localhost:31234"
    assert (
        dev_services["jobs"]["environment"]["PUBLIC_BASE_URL"] == api["PUBLIC_BASE_URL"]
    )
    for service in ("api", "jobs", "serve_init", "anfra", "restore"):
        assert dev_services[service]["environment"]["MB_SECRETS_PROVIDER"] == "env"


def test_dev_backups_use_the_images_private_worker_owned_volume(
    dev_services: dict[str, dict[str, Any]],
) -> None:
    (backup,) = [
        mount
        for mount in dev_services["jobs"]["volumes"]
        if mount["target"] == "/data/backups"
    ]
    assert backup["type"] == "volume"
    assert backup["source"] == "dev_backups"
    assert not backup.get("read_only")


def test_the_kit_render_writes_a_volume_only_jobs_mounts(
    dev_services: dict[str, dict[str, Any]], repo_root: Path
) -> None:
    holders = {
        name: mount
        for name, service in dev_services.items()
        for mount in service.get("volumes", [])
        if mount.get("source") == "dev_kit_preview"
        or mount["target"] == "/data/kit-preview"
        or "kit-preview" in str(mount.get("source"))
    }
    assert set(holders) == {"jobs"}
    assert holders["jobs"]["type"] == "volume"
    # A new volume takes the folder's owner and mode from the image.
    core = (repo_root / "stack/runner/Dockerfile").read_text()
    assert "/data/kit-preview /project" in core
    assert "chown 1001:1000 /data/kit-preview && chmod 0700 /data/kit-preview" in core


def test_dev_restore_reads_the_backups_jobs_writes_read_only(
    dev_services: dict[str, dict[str, Any]],
) -> None:
    (backup, sandbox) = dev_services["restore"]["volumes"]
    assert backup["type"] == "volume"
    assert backup["source"] == "dev_backups"
    assert backup["target"] == "/data/backups"
    assert backup["read_only"] is True
    assert sandbox["type"] == "volume"
    assert sandbox["source"] == "restore_pgdata"
    assert sandbox["target"] == "/sandbox"
    assert sandbox["read_only"] is True


def test_dev_restore_holds_the_identity_for_the_recipient_jobs_encrypts_to(
    dev_services: dict[str, dict[str, Any]],
) -> None:
    jobs = dev_services["jobs"]["environment"]
    restore = dev_services["restore"]["environment"]
    assert jobs["BACKUP_AGE_RECIPIENT"] == PASSWORDS["BACKUP_AGE_RECIPIENT"]
    assert restore["BACKUP_AGE_IDENTITY"] == PASSWORDS["BACKUP_AGE_IDENTITY"]
    assert "BACKUP_AGE_IDENTITY" not in jobs


def test_each_container_gets_the_url_of_its_own_role(
    dev_services: dict[str, dict[str, Any]],
) -> None:
    def url(role: str, password: str, database: str) -> str:
        return f"postgres://{role}:test-only-{password}@postgres:5432/{database}"

    api = dev_services["api"]["environment"]
    jobs = dev_services["jobs"]["environment"]
    assert api["DATABASE_URL"] == url("api_rw", "api_rw_password", "metrics_book")
    assert api["MIGRATOR_DATABASE_URL"] == url(
        "migrator", "migrator_password", "metrics_book"
    )
    assert jobs["DATABASE_URL"] == url("jobs_rw", "jobs_rw_password", "metrics_book")
    assert jobs["BACKUP_DATABASE_URL"] == url(
        "backup_reader", "backup_reader_password", "metrics_book"
    )
    assert jobs["WAREHOUSE_DATABASE_URL"] == url(
        "warehouse", "warehouse_password", "warehouse"
    )
    reader = url("warehouse_reader", "warehouse_reader_password", "warehouse")
    assert jobs["WAREHOUSE_READER_DATABASE_URL"] == reader
    # serve_init writes anfra's data-source file, which names the reader alone.
    serve_init = dev_services["serve_init"]["environment"]
    logins = {
        name: value
        for name, value in serve_init.items()
        if str(value).startswith("postgres://")
    }
    assert logins == {"WAREHOUSE_READER_DATABASE_URL": reader}
    assert "MIGRATOR_DATABASE_URL" not in jobs


def test_anfra_gets_the_readers_password_and_nothing_of_the_owners(
    dev_services: dict[str, dict[str, Any]],
) -> None:
    anfra = dev_services["anfra"]["environment"]

    assert anfra["PGPASSWORD"] == "test-only-warehouse_reader_password"
    assert not {"WAREHOUSE_PASSWORD", "WAREHOUSE_DATABASE_URL"} & set(anfra)


def test_sample_data_is_generated_at_scale_1(
    dev_services: dict[str, dict[str, Any]],
) -> None:
    assert (
        dev_services["jobs"]["environment"]["SOURCES__SAMPLE_ECOMMERCE__SCALE"] == "1"
    )


def test_postgres_gets_its_first_start_passwords_from_the_same_environment(
    dev_services: dict[str, dict[str, Any]],
) -> None:
    postgres = dev_services["postgres"]["environment"]
    sandbox_names = {"RESTORE_OWNER_PASSWORD", "RESTORE_ADMIN_PASSWORD"}
    live = {k: v for k, v in ROLE_PASSWORDS.items() if k not in sandbox_names}

    assert {name: postgres[name] for name in live} == live
    assert "AUTH_SECRET" not in postgres
    assert not sandbox_names & set(postgres)


def test_the_sandbox_gets_its_first_start_passwords_from_the_same_environment(
    dev_services: dict[str, dict[str, Any]],
) -> None:
    sandbox = dev_services["restore_sandbox"]["environment"]

    assert sandbox["POSTGRES_PASSWORD"] == PASSWORDS["RESTORE_ADMIN_PASSWORD"]
    assert sandbox["RESTORE_OWNER_PASSWORD"] == PASSWORDS["RESTORE_OWNER_PASSWORD"]
    assert "AUTH_SECRET" not in sandbox


def test_the_api_gets_its_auth_secret_from_the_same_environment(
    dev_services: dict[str, dict[str, Any]],
) -> None:
    assert dev_services["api"]["environment"]["AUTH_SECRET"] == "test-only-auth_secret"
    for service in ("jobs", "serve_init", "anfra", "restore"):
        assert "AUTH_SECRET" not in dev_services[service]["environment"], service


def test_the_overlay_changes_only_environment_access_bind_and_private_backups(
    acme: Path, overlay: Path, dev_services: dict[str, dict[str, Any]]
) -> None:
    base = resolve(acme, None, {**PASSWORDS, "MB_API_PORT": "31234"})
    assert base.returncode == 0, base.stderr
    plain: dict[str, dict[str, Any]] = json.loads(base.stdout)["services"]

    assert dev_services.keys() == plain.keys()
    for name, service in dev_services.items():
        dev = {key: value for key, value in service.items() if key != "environment"}
        base = {
            key: value for key, value in plain[name].items() if key != "environment"
        }
        if name == "api":
            # Beside the environment, the api gets one thing: the project's
            # access files, read-only, in the folder PROJECT_ROOT names.
            *kept, access = dev.pop("volumes")
            assert kept == base.pop("volumes", [])
            assert (
                access["type"],
                access["source"],
                access["target"],
                access["read_only"],
            ) == ("bind", str(acme / "access"), "/project/access", True)
        if name == "jobs":
            # And jobs one more: the kit render's volume, where only
            # kit_preview writes. No folder of the host.
            *kept, shots = dev.pop("volumes")
            dev["volumes"] = kept
            assert (shots["type"], shots["source"], shots["target"]) == (
                "volume",
                "dev_kit_preview",
                "/data/kit-preview",
            )
            assert not shots.get("read_only")
            assert service["environment"]["KIT_PREVIEW_URI"] == (
                "file:///data/kit-preview"
            )
            assert "KIT_PREVIEW_URI" not in plain[name].get("environment", {})
            # The mark the runner asks for before it starts with no sender.
            assert service["environment"]["MB_DEV_STACK"] == "1"
            assert "MB_DEV_STACK" not in plain[name].get("environment", {})
        if name in {"jobs", "restore"}:
            for mounts in (dev["volumes"], base["volumes"]):
                mounts[:] = [m for m in mounts if m["target"] != "/data/backups"]
        assert dev == base, name
    assert set(yaml.safe_load(overlay.read_text())["services"]) == {
        "api",
        "jobs",
        "serve_init",
        "anfra",
        "postgres_exporter",
        "restore",
    }


def test_the_overlay_writes_no_password_only_references_to_them(
    overlay: Path,
) -> None:
    text = overlay.read_text()
    urls = re.findall(r"postgres(?:ql)?://\w+:([^@]+)@", text)

    assert len(urls) == 15
    assert all(password.startswith("${") for password in urls)
    assert re.findall(r"PGPASSWORD: (.+)", text) == [
        "${WAREHOUSE_READER_PASSWORD:?mb dev up writes the passwords}"
    ]
    assert re.findall(r"AUTH_SECRET: (.+)", text) == [
        "${AUTH_SECRET:?mb dev up writes the passwords}"
    ]


def test_without_the_ports_and_passwords_compose_stops_and_says_who_sets_them(
    acme: Path, overlay: Path
) -> None:
    no_port = resolve(acme, overlay, PASSWORDS)
    no_passwords = resolve(acme, overlay, {"MB_API_PORT": "31234"})

    assert "mb dev up sets MB_API_PORT" in no_port.stderr
    assert "mb dev up writes the passwords" in no_passwords.stderr


def test_the_developers_keys_reach_api_and_jobs_and_no_other(
    acme: Path, overlay: Path
) -> None:
    (acme / ".env.local").write_text("SOURCES__SHOPIFY__ACCESS_TOKEN=test-only-token\n")

    resolved = resolve(acme, overlay, {**PASSWORDS, "MB_API_PORT": "31234"})

    assert resolved.returncode == 0, resolved.stderr
    services = json.loads(resolved.stdout)["services"]
    for service in ("api", "jobs"):
        environment = services[service]["environment"]
        assert environment["SOURCES__SHOPIFY__ACCESS_TOKEN"] == "test-only-token"
    for service in ("postgres", "anfra", "cerbos", "serve_init", "restore"):
        assert "SOURCES__SHOPIFY__ACCESS_TOKEN" not in services[service].get(
            "environment", {}
        )


def test_serve_init_and_anfra_are_given_no_env_file(overlay: Path) -> None:
    # Neither reads a project's secret: core.yml and a project's secrets.yml
    # name none for them, so the developer's .env.local stays out of both.
    services = yaml.safe_load(overlay.read_text())["services"]
    for service in ("serve_init", "anfra", "restore"):
        assert "env_file" not in services[service], service


@pytest.mark.parametrize("scale", ["0.1", "1"])
def test_dev_jobs_respect_the_requested_sample_scale(
    acme: Path, overlay: Path, scale: str
) -> None:
    resolved = resolve(
        acme,
        overlay,
        {
            **PASSWORDS,
            **BUILT,
            "MB_API_PORT": "8000",
            "SOURCES__SAMPLE_ECOMMERCE__SCALE": scale,
        },
    )
    assert resolved.returncode == 0, resolved.stderr
    assert (
        json.loads(resolved.stdout)["services"]["jobs"]["environment"][
            "SOURCES__SAMPLE_ECOMMERCE__SCALE"
        ]
        == scale
    )
