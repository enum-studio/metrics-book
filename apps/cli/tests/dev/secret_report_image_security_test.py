"""A project's real api image reports on planted secrets, under each provider, and
no piece of one leaves it (security test 3 of
docs/specs/2026-12-15-secrets-screen.md). It starts as production starts it: the
secrets entrypoint, the migration, then the server."""

import shutil
import time
from collections.abc import Callable, Iterator
from pathlib import Path

import psycopg
import pytest
import testkit
from cli_support import resource_prefix
from dev_support import COMMIT
from project_images_security_test import API_USER, core, project_images, tag
from testkit.cerbos import Cerbos
from testkit.planted import leaks, planted
from testkit.postgres import (
    Database,
    container_name,
    container_network,
    docker,
    every_row,
    logs,
    planted_database,
)
from testkit.providers import infisical_layer, sops_file

from metrics_book.dev.images import CoreImages
from metrics_book.project import load_project
from metrics_book.secrets import load_manifest

__all__ = ["core", "tag"]
pytestmark = pytest.mark.xdist_group("secret_report_image")
LOGINS = {
    "DATABASE_URL": "api_rw",
    "MIGRATOR_DATABASE_URL": "migrator",
    "AUDIT_DATABASE_URL": "audit_writer",
}
HINTED = {
    "GOOGLE_CLIENT_SECRET",
    "MICROSOFT_CLIENT_SECRET",
    "OPENAI_API_KEY",
    "GITHUB_REVIEW_TOKEN",
}


@pytest.fixture(scope="module")
def root(tmp_path_factory: pytest.TempPathFactory) -> Path:
    root = tmp_path_factory.mktemp("reporting") / "project"
    shutil.copytree(Path(__file__).resolve().parents[4] / "examples/ecommerce", root)
    stack = root / "stack.yml"
    before = stack.read_text()
    changed = before
    for shipped, wanted in (
        # oidc would look for its issuer at start.
        ("  providers: []", "  providers: [google, microsoft]"),
        # A sops project would not build without its stored names. Each test
        # names the provider its container starts with.
        ("  provider: sops", "  provider: env"),
    ):
        assert changed.count(shipped) == 1
        changed = changed.replace(shipped, wanted)
    stack.write_text(changed)
    return root


@pytest.fixture(scope="module")
def api_image(root: Path, core: CoreImages, tag: str) -> Iterator[str]:
    built = project_images(root, core, "reporting", tag, services=("api", "jobs"))
    yield built["api"]
    docker("rmi", "--force", *built.values())


@pytest.fixture(scope="module")
def server(docker_engine: None) -> Iterator[Database]:
    # The api's own migration step fills it, so no migration may have run.
    name = container_name() + "_reporting"
    with planted_database(name, migrated=False) as database:
        yield database


@pytest.fixture(scope="module")
def network(server: Database, testkit_cerbos: Cerbos) -> Iterator[str]:
    cerbos = testkit_cerbos.container
    with container_network(server) as name:
        docker("network", "connect", "--alias=cerbos", name, cerbos)
        try:
            yield name
        finally:
            docker("network", "disconnect", "--force", name, cerbos)


def wait_until(condition: Callable[[], bool], seconds: float) -> None:
    deadline = time.monotonic() + seconds
    while not condition():
        assert time.monotonic() < deadline, "timed out"
        time.sleep(0.2)


def provided(
    provider: str, values: dict[str, str], image: str, folder: Path
) -> tuple[str, dict[str, str]]:
    """The image and settings that start the api with values from provider."""
    if provider == "env":
        return image, values
    folder.mkdir()
    if provider == "infisical":
        layer, settings = infisical_layer(values, folder, API_USER)
    else:
        (folder / "api.enc.yaml").write_text(sops_file(values, folder / "age.key"))
        own = f"COPY --chown={API_USER} --chmod=u=rX,go="
        layer = (
            f"{own} age.key /run/secrets/age.key\n"
            f"{own} api.enc.yaml /project/secrets/api.enc.yaml\n"
        )
        settings = {}
    return testkit.image(f"FROM {image}\n{layer}", context=folder, base=image), settings


@pytest.mark.parametrize("provider", ["env", "sops", "infisical"])
def test_the_api_reports_every_secret_and_no_piece_of_one_leaves(
    provider: str,
    root: Path,
    api_image: str,
    server: Database,
    network: str,
    testkit_cerbos: Cerbos,
    tmp_path: Path,
) -> None:
    project = load_project(root)
    names = load_manifest(root).applying_to(project.stack).environment_names("api")
    values = {name: planted(name) for name in names} | {
        name: server.container_url(role) for name, role in LOGINS.items()
    }
    image, settings = provided(provider, values, api_image, tmp_path / "provider")
    environment = {
        **settings,
        "MB_SECRETS_PROVIDER": provider,
        "DATABASE_ALLOWED_HOSTS": server.network_alias,
        "PUBLIC_BASE_URL": "http://localhost:3000",
        "TRUSTED_PROXIES": "127.0.0.1",
        "CERBOS_URL": "http://cerbos:3592",
        # Nothing answers there. The api starts without its query engine.
        "ANFRA_URL": "http://anfra:7878",
        "MICROSOFT_TENANT_ID": "00000000-0000-4000-8000-000000000000",
    }
    container = f"{resource_prefix()}-reporting-{provider}"
    docker(
        "run",
        "--detach",
        f"--name={container}",
        f"--network={network}",
        "--init",
        "--read-only",
        "--tmpfs=/tmp:size=64m",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges:true",
        "--pids-limit=512",
        "--memory=1g",
        *(f"--env={name}={value}" for name, value in environment.items()),
        image,
    )
    try:

        def listening() -> bool:
            assert docker("inspect", "--format={{.State.Running}}", container) == "true"
            return '"msg":"listening"' in logs(container)

        wait_until(listening, 180)
        with psycopg.connect(server.url("api_rw"), autocommit=True) as reader:

            def reported() -> bool:
                rows = reader.execute("select name, state from secret_report_item")
                return {name for name, state in rows if state == "set"} == set(names)

            wait_until(reported, 60)
            assert reader.execute(
                "select container, commit from secret_report"
            ).fetchall() == [("api", COMMIT)]
            rows = reader.execute(
                "select name, hint, since is not null from secret_report_item"
            ).fetchall()
        assert {name: hint for name, hint, _ in rows if hint is not None} == {
            name: values[name][-4:] for name in HINTED
        }
        # The server starts without the migrator's login, so it cannot date it.
        assert {name for name, _, dated in rows if not dated} == {
            "MIGRATOR_DATABASE_URL"
        }
        # A login's password stands for its URL: the host and role are no secret.
        searched = values | {name: planted(role) for name, role in LOGINS.items()}
        places = {
            "a table": every_row(server),
            "the api log": logs(container),
            "the Postgres log": logs(server.container),
            "the Cerbos log": logs(testkit_cerbos.container),
        }
        assert "secrets.report_unavailable" not in places["the api log"]
        assert leaks(searched, places) == []
        # The next provider's report must be its own.
        with psycopg.connect(server.url("migrator"), autocommit=True) as owner:
            owner.execute("truncate secret_report, secret_report_item")
    except BaseException:
        print(logs(container))
        raise
    finally:
        docker("rm", "--force", "--volumes", container)
