"""Session scope gives every pytest worker its own shared services."""

import secrets
from collections.abc import Iterator

import pytest

from testkit import host
from testkit.cerbos import Cerbos, start_cerbos
from testkit.postgres import (
    MAINTENANCE_ROLES,
    PASSWORDS,
    Database,
    container_network,
    docker,
    start_database,
)


@pytest.fixture(scope="session")
def testkit_postgres(docker_engine: None) -> Iterator[Database]:
    original_passwords = PASSWORDS.copy()
    for role in MAINTENANCE_ROLES:
        PASSWORDS[role] = secrets.token_hex(24)
    try:
        database = start_database()
        try:
            yield database
        finally:
            docker("rm", "--force", "--volumes", database.container)
    finally:
        PASSWORDS.clear()
        PASSWORDS.update(original_passwords)


@pytest.fixture(scope="session")
def testkit_postgres_network(testkit_postgres: Database) -> Iterator[str]:
    """A network on which containers reach testkit_postgres at container_url()."""
    with container_network(testkit_postgres) as network:
        yield network


@pytest.fixture(scope="session")
def testkit_cerbos(
    docker_engine: None, tmp_path_factory: pytest.TempPathFactory
) -> Iterator[Cerbos]:
    with start_cerbos(tmp_path_factory.getbasetemp().resolve()) as cerbos:
        yield cerbos


@pytest.fixture(scope="session")
def testkit_host_address(docker_engine: None) -> str:
    """Where a host listener binds so containers started with host.ADD_HOST
    reach it as host.docker.internal."""
    return host.listen_address()
