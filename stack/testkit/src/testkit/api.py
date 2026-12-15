"""The api from this checkout's source, serving a project: the only place a Python
test starts one outside a whole stack.

Postgres, Cerbos and anfra are the caller's. People sign in through the
development sign-in, and the first admin gives each its roles as People does."""

import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

import httpx

from metrics_book.dataset_catalog import catalog_json
from metrics_book.dev.brand_image import stage_brand
from metrics_book.model_domains_catalog import FILE as MODEL_DOMAINS_FILE
from metrics_book.model_domains_catalog import POLICY_READS_FILE
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project.domains import load_domains
from metrics_book.project.model_domains import model_domains_document
from metrics_book.project.policy_reads import policy_reads_document
from metrics_book.report_catalog import report_catalog_json
from testkit.cache import CHECKOUT
from testkit.postgres import Database

ADMIN = "admin@metrics-book.test"
READY_SECONDS = 120
API = CHECKOUT / "apps/api"


def bake(project: Path, destination: Path) -> Path:
    """A copy of project with what mb build bakes into the api image: its brand
    and its catalogs. It maps no restricted models, which takes a dbt manifest,
    so it refuses a project that restricts a domain."""
    domains = {name: each.restricted for name, each in load_domains(project).items()}
    assert not any(domains.values()), domains
    shutil.copytree(
        project,
        destination,
        ignore=shutil.ignore_patterns(".git", "target", "logs", "dbt_packages"),
    )
    shutil.copytree(stage_brand(destination), destination / "brand", dirs_exist_ok=True)
    catalog = destination / "catalog"
    catalog.mkdir()
    for name, text in {
        "datasets.json": catalog_json(project),
        "pages.json": page_catalog_json(project),
        "reports.json": report_catalog_json(project),
        MODEL_DOMAINS_FILE: json.dumps(model_domains_document({}, domains)),
        POLICY_READS_FILE: policy_reads_document(project),
    }.items():
        (catalog / name).write_text(text)
    return destination


@dataclass
class Api:
    url: str
    _signed_in: dict[str, httpx.Client] = field(default_factory=dict)

    def client(self, email: str = ADMIN) -> httpx.Client:
        """A client signed in as email, one per person."""
        if email not in self._signed_in:
            # The api closes an idle connection after one second; httpx keeps
            # one for five, and would send a request down a closed one.
            client = httpx.Client(
                base_url=self.url,
                headers={"Origin": self.url},
                timeout=60,
                limits=httpx.Limits(keepalive_expiry=0.5),
                trust_env=False,
            )
            signed_in = client.post("/api/auth/dev/sign-in", json={"email": email})
            assert signed_in.status_code == 200, signed_in.text
            self._signed_in[email] = client
        return self._signed_in[email]

    def add_person(self, email: str, roles: Sequence[str]) -> None:
        created = self.client().post(
            "/api/v1/admin/access/changes",
            json={
                "kind": "create",
                "email": email,
                "provider": "dev",
                "roles": list(roles),
                "attributes": {},
            },
        )
        assert created.status_code == 200, created.text

    def close(self) -> None:
        for client in self._signed_in.values():
            client.close()


@contextmanager
def server(
    project: Path, database: Database, *, cerbos_url: str, anfra_url: str, git_sha: str
) -> Iterator[Api]:
    """The api serving project, as bake() made it, once it answers /health."""
    development = {
        "PATH": os.environ["PATH"],
        "HOME": os.environ["HOME"],
        "NODE_ENV": "development",
        "ALLOW_DEV_SIGN_IN": "1",
        "DATABASE_ALLOWED_HOSTS": "127.0.0.1",
        "PROJECT_ROOT": str(project),
    }
    bootstrap(development | {"MIGRATOR_DATABASE_URL": database.url("migrator")})
    with tempfile.TemporaryDirectory(prefix="mb_api_") as directory:
        # No test of this reads a screen, so the app is an empty page.
        spa = Path(directory) / "spa"
        for page in (
            "index.html",
            "preview/preview.html",
            "page-preview/page-preview.html",
        ):
            (spa / page).parent.joinpath("assets").mkdir(parents=True)
            (spa / page).write_text("<!doctype html><title>Test</title>")
        log = Path(directory) / "api.log"
        url = f"http://127.0.0.1:{free_port()}"
        environment = development | {
            "ALLOW_ANONYMOUS_ACCESS": "0",
            "PORT": url.rsplit(":", 1)[1],
            "PUBLIC_BASE_URL": url,
            "DATABASE_URL": database.url("api_rw"),
            "AUDIT_DATABASE_URL": database.url("audit_writer"),
            "CERBOS_URL": cerbos_url,
            "ANFRA_URL": anfra_url,
            "SPA_DIR": str(spa),
            "GIT_SHA": git_sha,
            "LOG_LEVEL": "info",
            "AUTH_SECRET": secrets.token_hex(32),
        }
        with log.open("w") as output:
            # tsx's loader in this process, not its CLI: the CLI runs the api in
            # a child that a kill would miss.
            child = subprocess.Popen(
                ["node", "--import", "tsx", "src/main.ts"],
                cwd=API,
                env=environment,
                stdin=subprocess.DEVNULL,
                stdout=output,
                stderr=output,
            )
        api = Api(url)
        try:
            wait_for(url, child, log)
            yield api
        finally:
            api.close()
            child.terminate()
            try:
                child.wait(timeout=15)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
            # pytest shows it only for a test that failed.
            print("The api's log ends:\n" + log.read_text()[-4000:])


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def bootstrap(environment: Mapping[str, str]) -> None:
    """Stages the first admin, as a person does on the host."""
    done = subprocess.run(
        [
            str(Path(sys.executable).with_name("mb")),
            *("access", "bootstrap", "--email", ADMIN, "--provider", "dev"),
            *("--if-needed", "--json"),
        ],
        cwd=environment["PROJECT_ROOT"],
        env=dict(environment),
        capture_output=True,
        text=True,
        check=False,
        timeout=60,
    )
    assert done.returncode == 0, done.stdout + done.stderr


def wait_for(url: str, child: subprocess.Popen[bytes], log: Path) -> None:
    deadline = time.monotonic() + READY_SECONDS
    while True:
        assert child.poll() is None, "the api did not start"
        try:
            if httpx.get(url + "/health", trust_env=False).status_code == 200:
                return
        except httpx.TransportError:
            pass
        assert time.monotonic() < deadline, f"the api is not healthy: {log}"
        time.sleep(0.2)
