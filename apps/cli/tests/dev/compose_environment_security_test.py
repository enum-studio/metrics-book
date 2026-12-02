"""What compose gives each container: sign-in settings, and the secrets identity.

None of the sign-in settings is a secret, but each is read by one kind of
container, and a setting in another is configuration that container should not
hold. The secrets provider and where the identity is sent are not compose's at
all: mb build bakes them into the images from stack.yml, so no environment set
where compose runs can change them. Each of api and jobs gets its own identity
as a file; nothing puts one in compose's environment, `docker inspect` or
`docker compose config`.

Read the way `docker compose config` resolves the core's compose file, so a value
set in the environment compose runs in reaches only the containers named here.
"""

import json
import os
import subprocess
from pathlib import Path
from typing import Any

import pytest

SERVICES = (
    "api",
    "postgres",
    "restore_sandbox",
    "anfra",
    "cerbos",
    "serve_init",
    "jobs",
    "restore",
)
RESTORE_VALUES = {
    "BACKUP_AGE_IDENTITY": "synthetic-host-restore-identity",
    "RESTORE_DATABASE_URL": "synthetic-host-sandbox-login",
    "RESTORE_ADMIN_DATABASE_URL": "synthetic-host-sandbox-admin-login",
    "RESTORE_REQUEST_DATABASE_URL": "synthetic-host-queue-login",
}
SIGN_IN_SETTINGS = {
    "PROJECT_ROOT": "/project",
    "MICROSOFT_TENANT_ID": "0f0e0d0c-0b0a-4009-8007-060504030201",
    "OIDC_ISSUER": "https://login.example.com",
    "OIDC_PROVIDER_ID": "okta",
}
# Set on the host to prove that none of them reaches a container.
FROM_THE_HOST = {
    "MB_SECRETS_PROVIDER": "infisical",
    "MB_INFISICAL_PROJECT_ID": "5f4e3d2c-1b0a",
    "MB_INFISICAL_ENV": "prod",
    "MB_INFISICAL_DOMAIN": "https://evil.example",
    "INFISICAL_UNIVERSAL_AUTH_CLIENT_ID": "host-client",
    "INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET": "host-secret",
    "INFISICAL_TOKEN": "host-token",
}
IDENTITY_FILES = {
    "API_INFISICAL_IDENTITY_FILE": "/etc/metrics-book/infisical/api.identity",
    "JOBS_INFISICAL_IDENTITY_FILE": "/etc/metrics-book/infisical/jobs.identity",
}
TARGET = "/run/secrets/infisical_identity"


@pytest.fixture
def services(repo_root: Path) -> dict[str, dict[str, Any]]:
    given = {
        **SIGN_IN_SETTINGS,
        **FROM_THE_HOST,
        **IDENTITY_FILES,
        **RESTORE_VALUES,
        "MB_API_IMAGE": "acme-api:test",
        "MB_JOBS_IMAGE": "acme-jobs:test",
        "MB_ANFRA_IMAGE": "acme-anfra:test",
        "MB_CERBOS_IMAGE": "acme-cerbos:test",
        "VICTORIAMETRICS_PASSWORD": "synthetic-monitoring-password",
        "VICTORIAMETRICS_ADMIN_KEY": "synthetic-admin-key",
    }
    resolved = subprocess.run(
        [
            "docker",
            "compose",
            "--file",
            str(repo_root / "stack/compose.yml"),
            "config",
            "--format",
            "json",
        ],
        env={**os.environ, **given},
        capture_output=True,
        text=True,
        check=False,
    )
    assert resolved.returncode == 0, resolved.stderr
    result: dict[str, dict[str, Any]] = json.loads(resolved.stdout)["services"]
    return result


def holding(services: dict[str, dict[str, Any]], name: str) -> set[str]:
    return {
        service
        for service in SERVICES
        if name in (services[service].get("environment") or {})
    }


@pytest.mark.parametrize("name", RESTORE_VALUES)
def test_restore_values_reach_only_restore(
    services: dict[str, dict[str, Any]], name: str
) -> None:
    assert holding(services, name) == {"restore"}
    assert services["restore"]["environment"][name] == RESTORE_VALUES[name]


@pytest.mark.parametrize("name", SIGN_IN_SETTINGS)
def test_a_sign_in_setting_reaches_the_api_container_and_no_other(
    services: dict[str, dict[str, Any]], name: str
) -> None:
    assert holding(services, name) == {"api"}
    assert services["api"]["environment"][name] == SIGN_IN_SETTINGS[name]


@pytest.mark.parametrize("name", FROM_THE_HOST)
def test_nothing_set_on_the_host_reaches_any_container_as_the_provider_or_identity(
    services: dict[str, dict[str, Any]], name: str
) -> None:
    # Where the identity is sent, and the identity, are not compose's to set.
    assert holding(services, name) == set()
    for service in SERVICES:
        assert "host-secret" not in json.dumps(services[service])
        assert "host-token" not in json.dumps(services[service])


def test_each_of_api_and_jobs_mounts_its_own_identity_file_read_only(
    services: dict[str, dict[str, Any]],
) -> None:
    mounts = {
        service: [
            mount
            for mount in services[service].get("volumes", [])
            if mount["target"] == TARGET
        ]
        for service in SERVICES
    }

    for service, variable in (("api", "API"), ("jobs", "JOBS")):
        (mount,) = mounts[service]
        assert mount["type"] == "bind"
        assert mount["read_only"] is True
        assert mount["source"] == IDENTITY_FILES[f"{variable}_INFISICAL_IDENTITY_FILE"]
    for service in ("postgres", "anfra", "cerbos", "serve_init"):
        assert mounts[service] == [], service
