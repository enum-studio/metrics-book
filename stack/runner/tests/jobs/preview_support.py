import base64
import fcntl
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from subprocess import Popen
from typing import TYPE_CHECKING

import httpx
import psycopg
import pytest
import testkit
from testkit import cache
from testkit.postgres import TEST_WAIT_SECONDS

from metrics_book.dev.test_resources import owned_arguments
from metrics_book.remote.key_material import generate_key

if TYPE_CHECKING:
    from metrics_book_runner.jobs.report_previews import BlockedRequestError

ROOT = Path(__file__).resolve().parents[4]
# The host's copy of the image's asset lock, written by prepare_preview_assets.
HOST_ASSETS = ROOT / ".metrics_book/state/preview-assets"


def prepare_semantic(environment: dict[str, str]) -> None:
    """testkit.semantic() in the environment the server's own calls have: they
    wait on its lock while this builds, then read the same entry."""
    cache.run(
        [
            sys.executable,
            str(ROOT / "apps/web/scripts/check_ui_project.py"),
            "api-semantic",
        ],
        cwd=ROOT,
        env=environment,
    )


def prepare_preview_assets(environment: dict[str, str]) -> None:
    state = ROOT / ".metrics_book/state/preview-fixture"
    state.mkdir(parents=True, exist_ok=True)
    with (state / "build.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        inputs = (
            subprocess.check_output(
                [
                    "git",
                    "ls-files",
                    "-z",
                    "apps/web",
                    "templates/ecommerce",
                    "stack/runner/src",
                    "packages/tokens",
                    "pnpm-lock.yaml",
                    "package.json",
                    "stack/runner/preview_assets.lock.json",
                    "stack/runner/fetch_preview_assets.py",
                ],
                cwd=ROOT,
            )
            .decode()
            .split("\0")
        )
        digest = hashlib.sha256()
        for name in sorted(filter(None, inputs)):
            if Path(name).suffix in {
                ".ts",
                ".tsx",
                ".css",
                ".json",
                ".yaml",
                ".yml",
                ".sql",
                ".mjs",
                ".html",
                ".svg",
                ".py",
            }:
                digest.update(name.encode())
                digest.update((ROOT / name).read_bytes())
        fingerprint = digest.hexdigest()
        stamp = state / "built.sha256"
        assets = HOST_ASSETS
        if (
            stamp.exists()
            and stamp.read_text() == fingerprint
            and (state / "dist/index.html").exists()
            and (assets / "lock.json").exists()
        ):
            return
        cache.run(
            [
                sys.executable,
                str(ROOT / "stack/runner/fetch_preview_assets.py"),
                str(ROOT / "stack/runner/preview_assets.lock.json"),
                str(assets),
            ],
        )
        shutil.copyfile(
            ROOT / "stack/runner/preview_assets.lock.json", assets / "lock.json"
        )
        cache.run(
            [
                "pnpm",
                "--filter",
                "@metrics-book/web",
                "exec",
                "node",
                "scripts/check-env.ts",
            ],
            cwd=ROOT,
            env=environment,
        )
        for options in (
            [],
            ["--config", "vite.preview.config.ts"],
            ["--config", "vite.page-preview.config.ts"],
        ):
            destination = (
                state
                / "dist"
                / (
                    "page-preview"
                    if "vite.page-preview.config.ts" in options
                    else "preview"
                    if options
                    else ""
                )
            )
            cache.run(
                [
                    "pnpm",
                    "--filter",
                    "@metrics-book/web",
                    "exec",
                    "vite",
                    "build",
                    *options,
                    "--outDir",
                    str(destination),
                ],
                cwd=ROOT,
                env=environment,
            )
        stamp.write_text(fingerprint)


IMAGE_ASSETS = Path("/opt/preview-assets")


def node_environment() -> dict[str, str]:
    """The environment the host's node tooling and anfra fixture run in."""
    environment = {
        "HOME": os.environ["HOME"],
        "PATH": "/opt/homebrew/opt/node@24/bin:"
        + os.defpath
        + ":"
        + os.environ.get("PATH", ""),
    }
    environment["PYTEST_XDIST_WORKER"] = os.environ.get("PYTEST_XDIST_WORKER", "main")
    # The anfra the child starts carries this session's labels, so the
    # session's cleanup and mb dev clean can remove it (anfra-fixture.ts).
    for variable in OWNERSHIP:
        if variable in os.environ:
            environment[variable] = os.environ[variable]
    return environment


def blocked_request(
    url: str, served: str, api: str, assets: Path
) -> "BlockedRequestError":
    """The image renderer's blocked answer, digested on the host as the job
    digests it. The image's asset folder exists only in the image, so its
    trusted origins are read from the host's copy of the same lock, which
    prepare_preview_assets writes."""
    from metrics_book_runner.jobs.report_previews import BlockedRequestError

    if assets == IMAGE_ASSETS:
        assets = HOST_ASSETS
        if not (assets / "lock.json").exists():
            prepare_preview_assets(node_environment())
    return BlockedRequestError(url.replace(served, api), api, assets)


WARM_RENDER = """
import json, sys
from pathlib import Path
from metrics_book_runner.jobs.report_previews import decoded_png, render_child
payload = json.loads(sys.stdin.read())
decoded_png(render_child(payload["api"], payload["token"], payload["path"], "light",
    Path("/opt/preview-assets"), datasets=("ecommerce_site",)))
"""


IMAGE_RENDER = """
import base64, json, sys
from pathlib import Path
from metrics_book_runner.jobs.report_previews import (
    BlockedRequestError, BlockNotDrawnError, render_child,
)
payload = json.loads(sys.stdin.read())
try:
    png = render_child(payload["api"], payload["token"], payload["path"],
        payload["theme"], Path("/opt/preview-assets"),
        datasets=tuple(payload["datasets"]),
        alert_rules=None if payload["alert_rules"] is None
            else tuple(payload["alert_rules"]),
        kind=payload.get("kind", "report"),
        output_format=payload["output_format"],
        filters=payload["filters"],
        timeout_seconds=payload["timeout_seconds"],
        block=payload.get("block"), width=payload.get("width"),
        window_width=payload.get("window_width"))
except BlockedRequestError as error:
    print(json.dumps({"blocked": error.url}))
except BlockNotDrawnError as error:
    print(json.dumps({"error": str(error), "blocks": list(error.blocks)}))
except ValueError as error:
    print(json.dumps({"error": str(error)}))
else:
    print(json.dumps({"png": base64.b64encode(png).decode()}))
"""


IMAGE_RENDER_BATCH = """
import base64, json, sys
from pathlib import Path
from metrics_book_runner.jobs.report_previews import (
    BlockedRequestError, render_batch_child,
)
payload = json.loads(sys.stdin.read())
answers = []
for result in render_batch_child(payload["api"], payload["token"], payload["targets"],
        Path("/opt/preview-assets"), timeout_seconds=payload["timeout_seconds"]):
    if isinstance(result, bytes):
        answers.append({"png": base64.b64encode(result).decode()})
    elif isinstance(result, BlockedRequestError):
        answers.append({"blocked": result.url})
    else:
        answers.append({"error": str(result)})
print(json.dumps(answers))
"""


@pytest.fixture(scope="module")
def image_render_child(
    runner_image: str, tmp_path_factory: pytest.TempPathFactory
) -> Iterator[Callable[..., bytes]]:
    """report_previews.render_child run in the jobs image, for a test that runs
    the preview or page export job in-process: on Linux the renderer's identity
    path needs the image's uid 1001 entry, which no host user can take. Each
    call keeps render_child's signature, its PNG, PDF or PowerPoint and its
    refusals."""
    from testkit import runner
    from testkit.postgres import container_name

    from metrics_book_runner.jobs.report_previews import TIMEOUT_SECONDS

    with runner.runner(
        runner_image,
        tmp_path_factory.mktemp("render"),
        name=f"{container_name()}_render",
        network="bridge",
        environment={},
    ) as renderer:

        def render(
            api: str,
            token: str,
            path: str,
            theme: str,
            assets: Path,
            *,
            datasets: tuple[str, ...] = (),
            alert_rules: tuple[str, ...] | None = None,
            kind: str = "report",
            output_format: str = "png",
            filters: dict[str, object] | None = None,
            timeout_seconds: float = TIMEOUT_SECONDS,
            block: str | None = None,
            width: int | None = None,
            window_width: int | None = None,
        ) -> bytes:
            served = re.sub(
                r"^http://(127\.0\.0\.1|localhost):",
                "http://host.docker.internal:",
                api,
            )
            done = renderer.identity(
                runner.PYTHON,
                "-I",
                "-c",
                IMAGE_RENDER,
                input=json.dumps(
                    {
                        "api": served,
                        "token": token,
                        "path": path,
                        "theme": theme,
                        "datasets": list(datasets),
                        "alert_rules": None
                        if alert_rules is None
                        else list(alert_rules),
                        "kind": kind,
                        "output_format": output_format,
                        "filters": filters,
                        "timeout_seconds": timeout_seconds,
                        "block": block,
                        "width": width,
                        "window_width": window_width,
                    }
                ),
                timeout=max(timeout_seconds, 0) + 60,
            )
            assert done.returncode == 0, done.stderr[-3000:]
            answer = json.loads(done.stdout)
            if "blocked" in answer:
                raise blocked_request(answer["blocked"], served, api, assets)
            if "blocks" in answer:
                from metrics_book_runner.jobs.report_previews import (
                    BlockNotDrawnError,
                )

                raise BlockNotDrawnError(answer["blocks"])
            if "error" in answer:
                raise ValueError(answer["error"])
            return base64.b64decode(answer["png"])

        def render_batch(
            api: str,
            token: str,
            targets: list[dict[str, object]],
            assets: Path,
            *,
            timeout_seconds: float,
        ) -> Iterator[bytes | Exception]:
            served = re.sub(
                r"^http://(127\.0\.0\.1|localhost):",
                "http://host.docker.internal:",
                api,
            )
            done = renderer.identity(
                runner.PYTHON,
                "-I",
                "-c",
                IMAGE_RENDER_BATCH,
                input=json.dumps(
                    {
                        "api": served,
                        "token": token,
                        "targets": targets,
                        "timeout_seconds": timeout_seconds,
                    }
                ),
                timeout=max(timeout_seconds, 0) + 60,
            )
            assert done.returncode == 0, done.stderr[-3000:]
            for answer in json.loads(done.stdout):
                if "blocked" in answer:
                    yield blocked_request(answer["blocked"], served, api, assets)
                elif "error" in answer:
                    yield ValueError(answer["error"])
                else:
                    yield base64.b64decode(answer["png"])

        # Keep the job on the host and the role batch behind the image's uid boundary.
        with pytest.MonkeyPatch.context() as patch:
            patch.setattr(
                "metrics_book_runner.jobs.report_previews.render_batch_child",
                render_batch,
            )
            yield render


OWNERSHIP = (
    "MB_TEST_DOCKER_CHECKOUT",
    "MB_TEST_DOCKER_RUN_ID",
    "MB_TEST_DOCKER_OWNER",
    "MB_CHECK_DOCKER_RUN_ID",
)


def warm_render(image: str, origin: str, token: str, name: str) -> None:
    """One real render in the jobs image, as production renders: on Linux the
    renderer's identity path needs the image's uid 1001 entry, which no host
    user can take."""
    from testkit.host import ADD_HOST
    from testkit.postgres import docker

    volume = name + "-marts"
    capabilities = ("SETUID", "SETGID", "KILL", "SETPCAP", "CHOWN")
    try:
        # Made here, not by the mount, so it carries the labels.
        docker("volume", "create", volume)
        result = subprocess.run(
            [
                "docker",
                "run",
                *owned_arguments(("run",))[1:],
                "--rm",
                "--interactive",
                f"--name={name}",
                "--user=0:0",
                "--cap-drop=ALL",
                *(f"--cap-add={capability}" for capability in capabilities),
                "--security-opt=no-new-privileges:true",
                "--read-only",
                "--tmpfs=/tmp:size=512m,mode=1777",
                "--memory=2560m",
                "--ulimit=core=1",
                "--cpus=2",
                "--pids-limit=2048",
                "--network=bridge",
                ADD_HOST,
                f"--mount=type=volume,source={volume},target=/data/marts",
                "--entrypoint=/app/.venv/bin/python3",
                image,
                "-I",
                "-m",
                "metrics_book_runner.identity",
                "/app/.venv/bin/python3",
                "-I",
                "-c",
                WARM_RENDER,
            ],
            input=json.dumps(
                {
                    "api": origin.replace("127.0.0.1", "host.docker.internal"),
                    "token": token,
                    "path": "fixtures/ecommerce/site/funnel.html",
                }
            ),
            capture_output=True,
            text=True,
            check=False,
            timeout=300,
        )
        assert result.returncode == 0, result.stderr[-3000:]
    finally:
        docker("volume", "rm", "--force", volume)


@pytest.fixture(scope="session")
def preview_server(
    docker_engine: None,
    tmp_path_factory: pytest.TempPathFactory,
) -> Iterator[dict[str, object]]:
    # CLI consumers also need the standalone runner helpers on the import path.
    for directory in (Path(__file__).parent, Path(__file__).parents[1]):
        if str(directory) not in sys.path:
            sys.path.append(str(directory))
    from jobs.preview_database_support import preview_database
    from testkit import ducklake
    from testkit.postgres import container_name, docker

    folder = (
        ROOT
        / ".metrics_book/state/preview-fixture"
        / f"{container_name()}-{os.getpid()}"
    )
    folder.mkdir(parents=True, exist_ok=True)
    key = generate_key()
    public = folder / "public.json"
    public.write_text(json.dumps(key.public_jwk))
    ready = folder / "ready.json"
    environment = node_environment()
    # The stack's catalog job builds on the host, so it reads the pinned DuckLake
    # extension from a folder as the jobs image does; a session fixture is outside
    # the per-test environment patch.
    environment["MB_DUCKDB_EXTENSION_DIR"] = str(ducklake.extension_directory())
    # The slow parts of a fresh checkout need nothing from each other, so they run
    # beside the database and the project's staging. The server's catalog seed is
    # the first to read the semantic build, and waits for it on its lock.
    pool = ThreadPoolExecutor(3)
    image = pool.submit(testkit.core_image, "jobs")
    semantic = pool.submit(prepare_semantic, dict(environment))
    assets = pool.submit(prepare_preview_assets, dict(environment))
    pool.shutdown(wait=False)
    environment["MB_PREVIEW_SPA_DIR"] = str(
        ROOT / ".metrics_book/state/preview-fixture/dist"
    )
    # startStack selects a free TCP port; only its assets are shared.
    log_path = (
        ROOT
        / ".metrics_book/state/preview-fixture"
        / f"{container_name()}-{os.getpid()}.log"
    )
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with (
        preview_database(ROOT, folder, environment) as database,
        log_path.open("w") as log,
    ):
        environment["MB_PREVIEW_NAMESPACE"] = database.dbname
        environment["MB_PREVIEW_DATABASE_URL"] = database.url("migrator")
        ready.unlink(missing_ok=True)
        assets.result()
        child = subprocess.Popen(
            [
                "apps/api/node_modules/.bin/tsx",
                "apps/web/scripts/report-preview-server.ts",
                str(ready),
                str(public),
            ],
            cwd=ROOT,
            env=environment,
            stdout=log,
            stderr=log,
            start_new_session=True,
        )
        server_pid: int | None = None
        try:
            while not semantic.done():
                assert child.poll() is None, log_path.read_text()[-3000:]
                time.sleep(0.25)
            semantic.result()
            deadline = time.monotonic() + 300
            while not ready.exists():
                assert child.poll() is None, log_path.read_text()[-3000:]
                assert time.monotonic() < deadline, "Preview fixture timed out"
                time.sleep(0.25)
            config = json.loads(ready.read_text())
            server_pid = int(config["server_pid"])
            config["key"] = key
            config["spa_dir"] = environment["MB_PREVIEW_SPA_DIR"]
            config["child"] = child
            config["server_log"] = log_path
            from metrics_book_runner.jobs.report_previews import token_for

            origin = str(config["origin"])
            # Anfra compiles lazily. A borrowed helper must be ready before a
            # test starts its real rendering and one-second health probes.
            warm_render(
                image.result(),
                origin,
                token_for(origin, origin, key, "viewer"),
                f"{container_name()}-preview-warm",
            )
            with httpx.Client(timeout=2, trust_env=False) as health:
                deadline = time.monotonic() + 30
                while health.get(origin + "/health").status_code != 200:
                    assert time.monotonic() < deadline, "Preview helper is not healthy"
                    time.sleep(0.2)
            with psycopg.connect(database.url("migrator")) as connection:
                connection.execute("delete from query_rate")
                connection.execute("delete from rate_limit")
                config["audit_after"] = connection.execute(
                    "select coalesce(max(id),0) from audit_event"
                ).fetchone()[0]
                config["seed_runs"] = [
                    str(row[0])
                    for row in connection.execute("select id from run").fetchall()
                ]
            yield config
        finally:
            try:
                if child.poll() is None:
                    if server_pid is None:
                        os.killpg(child.pid, signal.SIGTERM)
                    else:
                        # Let the server close anfra before its tsx wrapper exits.
                        os.kill(server_pid, signal.SIGTERM)
                child.wait(timeout=45)
            finally:
                if child.poll() is None:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait(timeout=10)
                name = database.dbname + "_anfra"
                if docker("ps", "--all", "--filter", f"name=^{name}$", "--quiet"):
                    docker("rm", "--force", name)


@pytest.fixture
def preview_stack(preview_server: dict[str, object]) -> dict[str, object]:
    config = dict(preview_server)
    child = config["child"]
    # The real class: the autouse mbr_lanes fixture swaps subprocess.Popen for a
    # new subclass in every test, after this session fixture started the server.
    assert isinstance(child, Popen)

    def fail(message: str) -> None:
        pytest.fail(f"{message}\n{Path(str(config['server_log'])).read_text()[-3000:]}")

    deadline = time.monotonic() + TEST_WAIT_SECONDS
    while True:
        if child.poll() is not None:
            fail(f"Preview server exited with code {child.returncode}")
        try:
            health = httpx.get(
                str(config["origin"]) + "/health",
                timeout=min(30, max(0.1, deadline - time.monotonic())),
                trust_env=False,
            )
        except httpx.HTTPError as error:
            answer = f"{type(error).__name__}: {error}"
        else:
            if health.status_code == 200:
                break
            answer = f"HTTP {health.status_code}: {health.text}"
        if time.monotonic() >= deadline:
            fail(f"Preview server /health failed ({answer})")
        time.sleep(0.2)
    with psycopg.connect(
        f"postgresql://migrator:migrator_test@127.0.0.1:{config['database_port']}/"
        f"{config['database_name']}"
    ) as connection:
        # Keep the seeded catalog and enrolled key; every consumer owns its work rows.
        connection.execute(
            "truncate report_preview, page_preview, query_result, query_result_row, "
            "query_result_link, query_execution"
        )
        connection.execute(
            "delete from run where id <> all(%s::uuid[])", (config["seed_runs"],)
        )
        connection.execute("delete from query_rate")
        connection.execute("delete from rate_limit")
        config["audit_after"] = connection.execute(
            "select coalesce(max(id),0) from audit_event"
        ).fetchone()[0]
    return config


@pytest.fixture
def trap():
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    class Trap(ThreadingHTTPServer):
        count = 0
        saw_authorization = False

    class Handler(BaseHTTPRequestHandler):
        server: Trap

        def do_GET(self) -> None:
            self.server.count += 1
            self.server.saw_authorization = bool(self.headers.get("authorization"))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"<!doctype html><title>Trap</title>")

        def log_message(self, format: str, *args: object) -> None:
            return

    server = Trap(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join()
