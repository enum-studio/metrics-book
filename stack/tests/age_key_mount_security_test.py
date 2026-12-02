"""Each sops container's own age key, mounted read-only by the core's compose file.

The operator names each key's host path in the host env file
(`API_AGE_KEY_FILE` and so on); compose mounts it at `/run/secrets/age.key`,
where `stack/secrets/with_secrets.sh` points sops. Unset, the mount is
`/dev/null`, so a project on the env or infisical provider starts unchanged.

Read the way `docker compose config` resolves every shipped combination, so
the test sees what `docker compose up` would run.
"""

import json
import os
import re
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

import pytest
from compose_security_test import (
    COMPOSE_FILE,
    DEV_OVERLAY,
    MB_BUILT_IMAGES,
    compose_config,
)

from metrics_book.secrets.keys import CONTAINER_KEY_PATH, AgeKey
from metrics_book.secrets.manifest import ENTRYPOINT_CONTAINERS

GATEWAY_OVERLAY = COMPOSE_FILE.parent / "compose.warehouse_gateway.yml"
VARIABLES = {
    container: str(AgeKey(container, Path(), "").compose_variable)
    for container in ENTRYPOINT_CONTAINERS
}
VM_KEYS = {
    container: Path(str(AgeKey(container, Path(), "").vm_path))
    for container in ENTRYPOINT_CONTAINERS
}
IDENTITY_VARIABLES = ("API_INFISICAL_IDENTITY_FILE", "JOBS_INFISICAL_IDENTITY_FILE")
# mb dev up sets each `:?` name; one value serves as password and subnet.
DEV_REQUIRED = {
    **dict.fromkeys(re.findall(r"\$\{(\w+):\?", DEV_OVERLAY.read_text()), "10.254.254"),
    "MB_API_PORT": "31234",
}
COMBINATIONS = {
    "base": (),
    "gateway": (GATEWAY_OVERLAY,),
    "dev": (DEV_OVERLAY,),
    "gateway_dev": (GATEWAY_OVERLAY, DEV_OVERLAY),
}


def resolved(
    variables: Mapping[str, str], overlays: Sequence[Path] = ()
) -> dict[str, Any]:
    result = compose_config({**MB_BUILT_IMAGES, **DEV_REQUIRED, **variables}, overlays)
    assert result.returncode == 0, result.stderr
    config: dict[str, Any] = json.loads(result.stdout)
    return config


def key_mounts(service: dict[str, Any]) -> list[dict[str, Any]]:
    return [m for m in service.get("volumes", []) if m["target"] == CONTAINER_KEY_PATH]


@pytest.fixture
def keys(tmp_path: Path) -> dict[str, Path]:
    return {container: tmp_path / "age" / f"{container}.key" for container in VARIABLES}


def key_variables(keys: Mapping[str, Path]) -> dict[str, str]:
    return {VARIABLES[owner]: str(path) for owner, path in keys.items()}


def foreign_binds(
    services: Mapping[str, dict[str, Any]], keys: Mapping[str, Path]
) -> set[tuple[str, str]]:
    """Each bind of a key, or of a folder above one, but the owner's own mount."""
    found = set()
    for name, service in services.items():
        for mount in service.get("volumes", []):
            if mount["type"] != "bind":
                continue
            source = Path(os.path.normpath(mount["source"]))
            for owner, key in keys.items():
                own = (name, source, mount["target"], mount.get("read_only")) == (
                    owner,
                    key,
                    CONTAINER_KEY_PATH,
                    True,
                )
                if key.is_relative_to(source) and not own:
                    found.add((name, mount["source"]))
    return found


def key_carriers(config: Mapping[str, Any]) -> set[tuple[str, str]]:
    """Each form beside a bind that can hand a host file to another container."""
    found = set()
    for kind in ("secrets", "configs"):
        for name, entry in config.get(kind, {}).items():
            if "file" in entry:
                found.add((kind, name))
    for name, volume in config.get("volumes", {}).items():
        if "device" in (volume.get("driver_opts") or {}):
            found.add(("volumes", name))
    for name, service in config["services"].items():
        if service.get("volumes_from"):
            found.add(("volumes_from", name))
    return found


def test_the_sops_containers_are_the_entrypoint_containers() -> None:
    assert set(VARIABLES) == set(ENTRYPOINT_CONTAINERS)


def test_each_sops_container_mounts_its_own_key_read_only(
    keys: dict[str, Path],
) -> None:
    for overlays in (COMBINATIONS["base"], COMBINATIONS["gateway"]):
        services = resolved(key_variables(keys), overlays)["services"]
        for container, host_path in keys.items():
            (mount,) = key_mounts(services[container])
            assert mount["type"] == "bind", container
            assert mount["source"] == str(host_path), container
            assert mount["read_only"] is True, container
            assert mount["bind"]["create_host_path"] is False, container


def test_no_other_container_mounts_an_age_key(keys: dict[str, Path]) -> None:
    # restore runs with_secrets.sh too, but leaves before any provider.
    for overlays in COMBINATIONS.values():
        config = resolved(key_variables(keys), overlays)
        for name, service in config["services"].items():
            if name not in VARIABLES:
                assert key_mounts(service) == [], name


@pytest.mark.parametrize("combination", COMBINATIONS)
def test_no_container_can_read_another_containers_key(
    combination: str, keys: dict[str, Path]
) -> None:
    config = resolved(key_variables(keys), COMBINATIONS[combination])
    services = config["services"]
    assert foreign_binds(services, keys) == set()
    # The paths mb secrets init prints, in case a file names them literally.
    assert foreign_binds(services, VM_KEYS) == set()
    # None ships, so each is refused whatever path it names.
    carriers = key_carriers(config)
    assert carriers == set(), (
        f"{combination}: {sorted(carriers)}: an age key reaches only its own"
        " container, through its own read-only bind"
    )


@pytest.mark.parametrize(
    "source",
    [
        "${JOBS_AGE_KEY_FILE:-/dev/null}/..",
        "/etc/metrics-book/age",
        "{folder}",
        "{folder}/api.key",
    ],
)
def test_a_bind_of_a_key_or_its_folder_is_found(
    source: str, keys: dict[str, Path], tmp_path: Path
) -> None:
    # The reviewer's mutations, as one more compose file over the shipped ones.
    mutation = tmp_path / "mutation.yml"
    bind = source.replace("{folder}", str(keys["api"].parent))
    mutation.write_text(f"services:\n  jobs:\n    volumes: ['{bind}:/run/keys:ro']\n")
    services = resolved(key_variables(keys), (mutation,))["services"]
    found = foreign_binds(services, keys) | foreign_binds(services, VM_KEYS)
    assert {name for name, _ in found} == {"jobs"}


@pytest.mark.parametrize(
    ("text", "carrier"),
    [
        (
            "secrets: {leak: {file: /etc/metrics-book/age/jobs.key}}\n"
            "services: {api: {secrets: [leak]}}",
            ("secrets", "leak"),
        ),
        (
            "configs: {leak: {file: /etc/metrics-book/age/jobs.key}}\n"
            "services: {api: {configs: [leak]}}",
            ("configs", "leak"),
        ),
        (
            "volumes: {leak: {driver_opts:"
            " {type: none, o: bind, device: /etc/metrics-book/age}}}\n"
            "services: {api: {volumes: ['leak:/run/keys:ro']}}",
            ("volumes", "leak"),
        ),
        ("services: {api: {volumes_from: [jobs]}}", ("volumes_from", "api")),
    ],
)
def test_a_key_handed_over_without_a_bind_is_found(
    text: str, carrier: tuple[str, str], keys: dict[str, Path], tmp_path: Path
) -> None:
    # The re-review's mutations: each hands api a key past every bind check.
    mutation = tmp_path / "mutation.yml"
    mutation.write_text(f"{text}\n")
    config = resolved(key_variables(keys), (mutation,))
    assert foreign_binds(config["services"], VM_KEYS) == set()
    assert key_carriers(config) == {carrier}


def test_dev_mounts_no_host_key_or_identity_whatever_the_environment_sets(
    tmp_path: Path,
) -> None:
    # mb dev hands .env.local to compose; under the env provider no owner check
    # runs, so the dev overlay binds /dev/null whatever a variable names.
    names = (*VARIABLES.values(), *IDENTITY_VARIABLES)
    variables = {name: str(tmp_path / name) for name in names}
    for overlays in (COMBINATIONS["dev"], COMBINATIONS["gateway_dev"]):
        services = resolved(variables, overlays)["services"]
        sources = {
            (name, mount["target"]): mount["source"]
            for name, service in services.items()
            for mount in service.get("volumes", [])
            if mount["target"].startswith("/run/secrets/")
        }
        assert len(sources) == len(names)
        assert set(sources.values()) == {"/dev/null"}


def test_unset_key_mounts_an_empty_file_so_other_providers_start() -> None:
    services = resolved({})["services"]
    for container in VARIABLES:
        (mount,) = key_mounts(services[container])
        assert mount["source"] == "/dev/null", container
        assert mount["read_only"] is True, container
