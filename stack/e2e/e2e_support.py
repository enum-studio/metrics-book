"""The stack of a throwaway copy of examples/ecommerce, run the way mb dev runs it."""

import atexit
import errno
import fcntl
import hashlib
import importlib
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import uuid
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import ExitStack, contextmanager, suppress
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

import httpx
import pytest
import testkit
import yaml
from docker_test_support import (
    assert_no_run_resources,
    record_resource,
    remove_image_tags,
    run_directory,
)
from e2e_selection import (
    CASE_GROUPS,
    MAIN_GROUPS,
    OPERATIONS_GROUPS,
    case_groups,
    chain_scale,
    split_case_group,
    warehouses,
    without_previews,
)
from testkit.names import checkout_id, label
from testkit.projects import IDENTITY
from testkit.records import install_customer_notes

from metrics_book.checks.changes import changed_files
from metrics_book.checks.e2e_proofs import PROOFS, proof_decisions
from metrics_book.checks.tools import words
from metrics_book.dbt_packages import package_git_environment
from metrics_book.dev.identity import FIRST_PORT, PORT_COUNT, derive_dev_identity
from metrics_book.dev.images import build_images, project_images, validate_project_build
from metrics_book.dev.process import SubprocessExecutor
from metrics_book.dev.stack import Stack, existing_stack
from metrics_book.dev.test_resources import (
    cleanup_resources,
    owned_arguments,
    owner_gone,
)
from metrics_book.dev.workspace import locate
from metrics_book.init.compose import project_compose
from metrics_book.perf.format import format_rules
from metrics_book.project import load_project
from metrics_book.remote.device import begin_login, poll_login
from metrics_book.sizing import ANFRA_PROCESSES_MAX, JOBS, POSTGRES

# scale_1 builds at the smallest host's limits: jobs' and Postgres's.
SMALLEST_HOST_PINS = {
    JOBS.pin_memory: f"{JOBS.floor_memory_mib}m",
    POSTGRES.pin_memory: f"{POSTGRES.floor_memory_mib}m",
}

CORE_ROOT = Path(__file__).resolve().parents[2]
OWNER_RECORD = "owner"
MB = Path(sys.executable).with_name("mb")
# At scale 1 a chain run takes minutes; this is the point where waiting longer
# says nothing more.
RUN_TIMEOUT_SECONDS = 1800
POLL_SECONDS = 0.5
# Publish refuses while any uid 1000 process is alive in jobs, so reads that can
# overlap a run (run_job and settled poll through them) run as the worker's uid.
OUTSIDE_BUILD_LANE = "1001:1000"
SERVED_MARTS = "marts"
# Sample scale and the day the goldens were approved for: the state of every
# chain whose subject is not volume.
SAMPLE_ENVIRONMENT = {
    "SOURCES__SAMPLE_ECOMMERCE__SCALE": "0.1",
    "SOURCES__SAMPLE_ECOMMERCE__END_DATE": "2026-10-24",
}


# E2e proves real samples; controlled-clock security tests prove collector caps.
# Copy only the collector's time binding so subprocess and sample timestamps
# retain their real clocks (test architecture principle 8).
# The test host's own crash dump settings are not the stack's subject, and a
# Mac has no /proc/sys: the collector reads planted settings, safe by default.
HOST_INVENTORY = """
import runpy, sys, tempfile
from pathlib import Path
from types import SimpleNamespace
collector = runpy.run_path(sys.argv[1])
namespace = collector['collect'].__globals__
namespace['time'] = SimpleNamespace(
    **{**vars(namespace['time']), 'monotonic': lambda: 0.0})
with tempfile.TemporaryDirectory() as sysctl:
    for name, value in (('fs/suid_dumpable', sys.argv[4]),
                        ('kernel/core_pattern', sys.argv[5])):
        (Path(sysctl) / name).parent.mkdir(exist_ok=True)
        (Path(sysctl) / name).write_text(value + chr(10))
    namespace['PROC_SYS'] = Path(sysctl)
    collected = collector['collect'](Path(sys.argv[2]), sys.argv[3])
raise SystemExit(0 if collected else 1)
"""


def worker() -> str:
    """The pytest-xdist worker this process is, or main without xdist."""
    return os.environ.get("PYTEST_XDIST_WORKER", "main")


def e2e_name(*parts: str) -> str:
    """A Docker or state name of this checkout and worker, so neither another
    checkout nor another worker of this run can reach it."""
    parts_digest = hashlib.sha256(
        json.dumps([checkout_id(CORE_ROOT), worker(), *parts]).encode()
    ).hexdigest()[:12]
    # Keep the full run ID for leak detection and leave room for service suffixes.
    return label("mb_e2e", parts_digest, os.environ["MB_TEST_DOCKER_RUN_ID"])


def stack_port() -> int:
    """A free api port that no other worker of this run can choose.

    Ports come in blocks of 64 and a worker takes the one at its own index in
    a block, from this checkout's block on, skipping a port another program
    holds. Parallel pytest processes can share a worker index. A loopback UDP
    socket leases the number until process exit while Docker binds it on TCP.
    """
    digest = int(hashlib.sha256(str(CORE_ROOT).encode()).hexdigest()[:8], 16)
    index = int(worker().removeprefix("gw")) if worker() != "main" else 0
    blocks = PORT_COUNT // 64
    assert index < 64, "more than 64 workers"
    for step in range(blocks):
        port = FIRST_PORT + 64 * ((digest + step) % blocks) + index
        lease = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            lease.bind(("127.0.0.1", port))
            with socket.socket() as probe:
                probe.bind(("127.0.0.1", port))
        except OSError:
            lease.close()
            continue
        atexit.register(lease.close)
        return port
    raise AssertionError(f"no free api port for worker {worker()}")


ANFRA_CALL = """
import json, sys, urllib.error, urllib.request
request = urllib.request.Request(
    f"http://anfra:7878/api/core.{sys.argv[1]}",
    data=sys.argv[2].encode(),
    headers={"Content-Type": "application/json", "Accept": "application/json"},
    method="POST",
)
try:
    with urllib.request.urlopen(request, timeout=600) as response:
        print(json.dumps({"status": response.status, "answer": json.load(response)}))
except urllib.error.HTTPError as error:
    print(json.dumps({"status": error.code, "answer": json.load(error)}))
"""

READ_SQL = """
import json, os, sys
import psycopg
from psycopg.rows import dict_row
with psycopg.connect(
    os.environ[sys.argv[1]], row_factory=dict_row,
    options="-c default_transaction_read_only=on",
) as connection:
    rows = connection.execute(sys.argv[2], json.loads(sys.argv[3])).fetchall()
    print(json.dumps(rows, default=str))
"""

# Waits in the jobs container on one connection until the query returns a row,
# and prints whether it did before the deadline. One exec covers the whole
# wait. Polling from the host cost a compose ps, a docker inspect and a compose
# exec of Python every POLL_SECONDS for as long as a chain ran: the scale 1 group,
# the longest chain of a full run, spent 404 host CPU-seconds where groups with
# a 0.1 DuckDB chain spent about 170 (12-CPU test VM, 8 December 2026).
WAIT_SQL = """
import json, os, sys, time
import psycopg
deadline = time.monotonic() + float(sys.argv[4])
with psycopg.connect(
    os.environ[sys.argv[1]], autocommit=True,
    options="-c default_transaction_read_only=on",
) as connection:
    while not connection.execute(sys.argv[2], json.loads(sys.argv[3])).fetchone():
        if time.monotonic() >= deadline:
            print(json.dumps(False))
            break
        time.sleep(float(sys.argv[5]))
    else:
        print(json.dumps(True))
"""

SAVE_LOGIN = """
import json, sys
from metrics_book.remote.store import (
    LoginToken, WriteToken, login_lock, write_login, write_write_token,
)
token = json.load(sys.stdin)
origin = sys.argv[1]
with login_lock(origin):
    if 'ops:write' in token['scope'].split():
        write_write_token(origin, WriteToken(token['access_token'], token['expires_at'],
            token['scope']))
    else:
        write_login(origin, LoginToken(**token))
"""


def commit_project(root: Path) -> None:
    top = Path(run(["git", "rev-parse", "--show-toplevel"], cwd=root).strip())
    if top.resolve() != root.resolve():
        raise RuntimeError(f"Disposable project {root} must own its Git root: {top}")
    run(["git", "add", "--all"], cwd=root)
    run(
        [
            "git",
            "commit",
            "--quiet",
            "--allow-empty",
            "--message",
            "Update the test project",
        ],
        cwd=root,
        env=IDENTITY,
    )


@contextmanager
def docker_builds(*, exclusive: bool = False) -> Iterator[None]:
    """Every build of this run holds this lock shared; the host inventory alone.

    host_metrics.py bounds each Docker call at 60 s, as in production, where
    no build runs beside it. Here other workers build, so the inventory waits
    until none of this run's builds is going, and builds wait for it.
    """
    lock = CORE_ROOT / ".metrics_book/state/e2e/docker-builds.lock"
    lock.parent.mkdir(parents=True, exist_ok=True)
    with lock.open("a") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH)
        yield


def write_manifest(directory: Path, commit: str, images: Sequence[str]) -> None:
    """Write a commit's image tags whole.

    A stopped worker must not leave a truncated manifest for the sweep, which
    reads only *.json, so the file is written under another suffix and renamed.
    """
    directory.mkdir(parents=True, exist_ok=True)
    written = directory / f"{commit}.json.{os.getpid()}.partial"
    written.write_text(json.dumps(list(images)))
    written.replace(directory / f"{commit}.json")


def record_project_images(root: Path) -> tuple[str, ...]:
    commit = run(["git", "rev-parse", "HEAD"], cwd=root).strip()
    images = tuple(
        project_images(load_project(root).stack.name, commit).environment().values()
    )
    write_manifest(run_folder() / "image-tags", commit, images)
    for image in images:
        record_resource("image", image)
    return images


def remove_run_tags(root: Path, *, checkout: Path | None = None) -> bool:
    """Remove a run folder's project tags, then the folder; False when Docker refused.

    A tag a dead worker's container still uses is refused. The manifests and
    the folder stay then, so a later session's sweep finds the run again. A
    manifest that is not a list of tags raises ValueError.
    """
    try:
        for manifest in sorted((root / "image-tags").glob("*.json")):
            images = json.loads(manifest.read_text())
            if not isinstance(images, list) or not all(
                isinstance(image, str) for image in images
            ):
                raise ValueError(f"{manifest} is not a list of image tags")
            remove_image_tags(*images, checkout=checkout)
    except subprocess.CalledProcessError as refusal:
        print(
            f"Kept image tags: docker {' '.join(map(str, refusal.cmd[1:]))} "
            f"exited {refusal.returncode}; a later session removes them",
            file=sys.stderr,
        )
        return False
    shutil.rmtree(root)
    run = root.parent if root.parent.parent == prebuilt_folder() else root
    if run != root:
        try:
            run.rmdir()
        except OSError as error:
            if error.errno not in {errno.ENOTEMPTY, errno.ENOENT}:
                raise
    if not run.exists():
        builds = prebuilt_folder().parent / "builds" / run.name
        if builds.exists():
            shutil.rmtree(builds)
    return True


def prebuilt_folder() -> Path:
    return CORE_ROOT / ".metrics_book/state/e2e/prebuilt"


def core_image_cache() -> Path:
    return (
        CORE_ROOT
        / ".metrics_book/state/e2e/builds"
        / os.environ["MB_E2E_RUN_ID"]
        / "core"
    )


def run_folder() -> Path:
    root = prebuilt_folder() / os.environ["MB_E2E_RUN_ID"]
    group = os.environ.get("MB_E2E_CHECK_GROUP")
    return root / group if group else root


def timings_folder() -> Path:
    return CORE_ROOT / ".metrics_book/state/e2e/timings"


def write_timing(record: Mapping[str, object]) -> None:
    """Append one line in one write, so lines from several workers never mix."""
    folder = timings_folder()
    folder.mkdir(parents=True, exist_ok=True)
    descriptor = os.open(
        folder / f"{os.environ['MB_E2E_RUN_ID']}.jsonl",
        os.O_WRONLY | os.O_APPEND | os.O_CREAT,
        0o644,
    )
    try:
        line = (json.dumps(record) + "\n").encode()
        if os.write(descriptor, line) != len(line):
            raise OSError(f"wrote part of a timing line to {folder}")
    finally:
        os.close(descriptor)


def prune_timings() -> None:
    current = timings_folder() / f"{os.environ['MB_E2E_RUN_ID']}.jsonl"
    older = sorted(
        (path for path in timings_folder().glob("*.jsonl") if path != current),
        key=lambda path: path.stat().st_mtime,
        reverse=True,
    )
    for path in older[19:]:
        path.unlink()


def claim_run() -> None:
    """Record the controller as the owner of this run's folder.

    Only the controller claims it: workers end before it, so a worker's pid
    would make a live run look finished.
    """
    prebuilt_folder().mkdir(parents=True, exist_ok=True)
    with (prebuilt_folder().parent / "sweep.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        run_folder().mkdir(parents=True, exist_ok=True)
        record = run_folder() / OWNER_RECORD
        try:
            with record.open("x") as owner:
                owner.write(str(os.getpid()))
        except FileExistsError as error:
            raise RuntimeError(
                f"{run_folder().name} already claimed by owner pid {record.read_text()}"
            ) from error


def remove_prebuilt() -> None:
    """Remove this run's project tags after every consumer has released its stack."""
    if not run_folder().exists():
        return
    with (prebuilt_folder().parent / "sweep.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if run_folder().exists():
            remove_run_tags(run_folder())


@contextmanager
def owned_run() -> Iterator[None]:
    """A script's stacks, owned like a pytest session's and gone afterwards.

    The script puts the checkout, stack/e2e and stack/testkit/src on its path
    before it imports this module, as pytest's pythonpath does for tests.
    """
    # A fresh id each time: an inherited one belongs to another run's manifest.
    for name in ("MB_TEST_DOCKER_RUN_ID", "MB_E2E_RUN_ID"):
        os.environ[name] = uuid.uuid4().hex
    os.environ["MB_TEST_DOCKER_CHECKOUT"] = str(CORE_ROOT.resolve())
    os.environ["MB_TEST_DOCKER_OWNER"] = str(os.getpid())
    cleanup_resources(CORE_ROOT)
    try:
        try:
            yield
        except BaseException:
            # The script's own error matters more than what it left behind.
            remove_prebuilt()
            raise
        remove_prebuilt()
        directory = run_directory()
        assert_no_run_resources(os.environ["MB_TEST_DOCKER_RUN_ID"], directory)
        if directory.exists():
            shutil.rmtree(directory)
    finally:
        cleanup_resources(CORE_ROOT, os.environ["MB_TEST_DOCKER_RUN_ID"])


def sweep_finished_runs() -> None:
    """Remove the tags of earlier runs whose controller process is gone.

    A folder with no owner record, or a live or unreadable owner, stays. Only
    tags labelled with this checkout are removed. Removing by tag is safe
    because a tag names its copy's commit, and that commit holds the run id
    (make_project writes test-run-id), so no other run makes the same tag.
    One bad folder is reported and kept, never stops the session, and a
    sweep already going in another session is left to finish alone.
    """
    runs = prebuilt_folder()
    runs.mkdir(parents=True, exist_ok=True)
    with (runs.parent / "sweep.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        for record in sorted((*runs.glob("*/owner"), *runs.glob("*/*/owner"))):
            root = record.parent
            if root == run_folder() or root.is_symlink() or root.parent.is_symlink():
                continue
            try:
                try:
                    owner = (root / OWNER_RECORD).read_text().strip()
                except FileNotFoundError:
                    continue
                if owner_gone(owner):
                    remove_run_tags(root, checkout=CORE_ROOT)
            except (OSError, ValueError, RuntimeError) as error:
                print(f"Kept {root}: {error}", file=sys.stderr)


def record_stack_resources(root: Path) -> None:
    compose = yaml.safe_load((root / "compose.yml").read_text())
    overlay = yaml.safe_load((CORE_ROOT / "stack/dev/compose.dev.yml").read_text())
    project = derive_dev_identity(root).project_name
    for service, definition in compose["services"].items():
        # Compose names the containers of a service that has no name of its own.
        names = (
            [definition["container_name"]]
            if "container_name" in definition
            else [f"{project}-{service}-{n + 1}" for n in range(ANFRA_PROCESSES_MAX)]
        )
        for name in names:
            record_resource("container", name)
    for kind, key in (("network", "networks"), ("volume", "volumes")):
        definitions = {**compose[key], **overlay.get(key, {})}
        for name, definition in definitions.items():
            if not definition.get("external", False):
                record_resource(kind, definition.get("name", f"{project}_{name}"))


def docker_endpoint(*, timeout: float | None = None) -> str:
    """Resolve Docker before the fixture switches to its credential-free home."""
    configured = os.environ.get("DOCKER_HOST")
    if configured:
        return configured
    completed = subprocess.run(
        ["docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
        capture_output=True,
        text=True,
        check=False,
        timeout=timeout,
    )
    if completed.returncode:
        pytest.fail("the caller's Docker context could not be resolved")
    endpoint = completed.stdout.strip()
    if not endpoint:
        pytest.fail("the caller's Docker context has no endpoint")
    return endpoint


def api_startup_categories(output: str) -> list[str]:
    """Classify captured startup output without returning any log content."""
    lowered = output.lower()
    patterns = {
        "api_refused_startup": ("the api will not start",),
        "authorizer_slow": ("cerbos has not answered yet",),
        "authorizer_unavailable": ("cerbos could not decide",),
        "sync_startup_refused": ("sync_startup_refused",),
        "sync_worker_stopped": ("sync_worker_stopped",),
        "sync_definition_changed": ("sync.definition_changed",),
        "sync_unavailable": ("sync.unavailable",),
        "sync_lane_busy": ("sync_lane_not_quiescent",),
        "action_worker_stopped": ("action_worker_stopped",),
        "action_lane_busy": ("action_lane_not_quiescent",),
        "action_child_failed": ("action_send_failed",),
        "action_child_timeout": ("action_send_timeout",),
        "action_environment_refused": (
            "action_environment_declarations_required",
            "action_credential_names",
        ),
        "api_listening": ('"msg":"listening"',),
        "database_authentication": ("password authentication failed",),
        "database_permission": ("permission denied", "insufficient_privilege"),
        "database_connection": (
            "econnrefused",
            "connection refused",
            "connect_timeout",
        ),
        "database_timeout": (
            "timeout exceeded when trying to connect",
            "connection terminated",
            "query read timeout",
            "statement timeout",
            "lock timeout",
        ),
        "database_missing_relation": ("does not exist", "undefined_table"),
        "database_constraint": ("violates check constraint", "23514"),
        "database_migration": ("drizzlequeryerror", "migration failed"),
        "delivery_project_mismatch": ("delivery.project_mismatch",),
        "delivery_configuration": ("delivery.configuration_invalid",),
        "project_file_missing": ("not found in /project", "enoent"),
        "page_catalog_invalid": ("catalog/pages.json is missing or malformed",),
        "dataset_catalog_invalid": ("catalog/datasets.json is missing or malformed",),
        "runtime_import": (
            "err_module_not_found",
            "err_package_path_not_exported",
            "cannot find module",
        ),
        "runtime_type": (
            "typeerror:",
            "syntaxerror:",
        ),
        "out_of_memory": (
            "heap out of memory",
            "allocation failed",
        ),
        "required_configuration": (
            "is required",
            "must be set",
        ),
    }
    matched = sorted(
        name
        for name, clues in patterns.items()
        if any(clue in lowered for clue in clues)
    )
    return matched or ["unclassified_output" if output.strip() else "no_log_output"]


def api_startup_diagnostics(
    root: Path, *, service: Literal["api", "jobs"] = "api"
) -> dict[str, object]:
    """Keep closed state and failure categories before disposable containers vanish."""
    summary: dict[str, object] = {"service": service}
    try:
        # Compose's declared container name is enough; never inspect Config.Env.
        document = yaml.safe_load((root / "compose.yml").read_text())
        name = document["services"][service]["container_name"]
        if (
            not isinstance(name, str)
            or re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,255}", name) is None
        ):
            return {**summary, "probe": "invalid_container_name"}
        result = subprocess.run(
            [
                "docker",
                "inspect",
                "--format",
                "{{.State.Status}}|{{.State.ExitCode}}|{{.State.OOMKilled}}|"
                "{{if .State.Health}}{{.State.Health.Status}}{{end}}",
                name,
            ],
            capture_output=True,
            text=True,
            check=False,
            timeout=5,
        )
        try:
            if result.returncode != 0:
                return {**summary, "probe": "container_unavailable"}
            parts = result.stdout.strip().split("|")
            if len(parts) == 4:
                state, exit_code, oom, health = parts
                if state in {
                    "created",
                    "running",
                    "paused",
                    "restarting",
                    "removing",
                    "exited",
                    "dead",
                }:
                    summary["state"] = state
                if (
                    exit_code.isdecimal()
                    and len(exit_code) <= 3
                    and int(exit_code) <= 255
                ):
                    summary["exit_code"] = int(exit_code)
                if oom in {"true", "false"}:
                    summary["oom_killed"] = oom == "true"
                if health in {"starting", "healthy", "unhealthy"}:
                    summary["health"] = health
        finally:
            del result
        result = subprocess.run(
            ["docker", "logs", "--tail", "80", name],
            capture_output=True,
            text=True,
            check=False,
            timeout=5,
        )
        try:
            # Tail by characters first to bound encoding work, then by UTF-8
            # bytes: an eighty-line Docker tail may contain arbitrarily long lines.
            summary["categories"] = api_startup_categories(
                result.stdout[-65536:]
                .encode("utf-8")[-65536:]
                .decode("utf-8", "ignore")
                + result.stderr[-65536:]
                .encode("utf-8")[-65536:]
                .decode("utf-8", "ignore")
            )
        finally:
            # Pytest must never retain raw captured logs in failure locals.
            del result
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        yaml.YAMLError,
        subprocess.TimeoutExpired,
    ):
        summary["probe"] = "diagnostic_unavailable"
    return summary


def api_start_history(root: Path, *, wait: float = 180) -> dict[str, object] | None:
    """After a failed start: whether Docker brought the api back, and each step's time.

    Seconds, counts and closed categories only, never a word of the log.
    """
    try:
        document = yaml.safe_load((root / "compose.yml").read_text())
        name = document["services"]["api"]["container_name"]
        if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,255}", name) is None:
            return None
        begun = time.monotonic()
        form = "{{.RestartCount}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}"
        while True:
            state = subprocess.run(
                ["docker", "inspect", "--format", form, name],
                capture_output=True,
                text=True,
                check=True,
                timeout=5,
            ).stdout.strip()
            restarts, _, health = state.partition("|")
            waited = round(time.monotonic() - begun)
            if health == "healthy" or waited >= wait:
                break
            time.sleep(2)
        lines = subprocess.run(
            ["docker", "logs", "--timestamps", "--tail", "400", name],
            capture_output=True,
            text=True,
            check=True,
            timeout=10,
        )
        steps: list[tuple[datetime, str]] = []
        for line in (lines.stdout[-262144:] + "\n" + lines.stderr[-262144:]).split(
            "\n"
        ):
            stamp, _, rest = line.partition(" ")
            found = re.fullmatch(r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\.\d+Z", stamp)
            if found:
                at = datetime.fromisoformat(found[1])
                steps += [(at, each) for each in api_startup_categories(rest)]
        del lines
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        yaml.YAMLError,
        subprocess.SubprocessError,
    ):
        return None
    steps.sort()
    named = [step for step in steps if step[1] != "unclassified_output"]
    first = steps[0][0] if steps else None
    return {
        "restarts": int(restarts) if restarts.isdecimal() else None,
        "healthy_after_seconds": waited if health == "healthy" else None,
        "log_seconds": round((steps[-1][0] - first).total_seconds()) if first else 0,
        "steps": [
            [round((at - first).total_seconds()), each]
            for at, each in named[:40]
            if first
        ],
    }


def dev_up(root: Path, *, with_monitoring: bool = False) -> None:
    record_stack_resources(root)
    record_project_images(root)
    argv = [str(MB), "dev", "up", "--core", str(CORE_ROOT)]
    with docker_builds():
        try:
            run([*argv, *(["--with-monitoring"] if with_monitoring else [])], cwd=root)
        except CommandError as failure:
            summary = api_startup_diagnostics(root)
            state = CORE_ROOT / ".metrics_book/state/e2e/startup"
            failure.add_note("Safe API startup diagnostic: " + json.dumps(summary))
            history = api_start_history(root)
            if history is not None:
                failure.add_note("Safe API start history: " + json.dumps(history))
            try:
                state.mkdir(parents=True, exist_ok=True)
                (state / f"{uuid.uuid4().hex}.json").write_text(
                    json.dumps(summary) + "\n"
                )
            except OSError:
                failure.add_note("Safe API startup diagnostic artifact unavailable")
            raise


def prebuilt_root(group: str, warehouse: str) -> Path:
    """A group's committed copy whose images the session built before any stack."""
    return run_folder() / f"{group}_{warehouse}/ecommerce_{warehouse}"


def build_marker(group: str, warehouse: str) -> Path:
    return run_folder() / "builds" / f"{group}_{warehouse}"


def mark_build(group: str, warehouse: str, **record: object) -> None:
    marker = build_marker(group, warehouse)
    marker.parent.mkdir(parents=True, exist_ok=True)
    temporary = marker.with_suffix(".tmp")
    temporary.write_text(json.dumps(record))
    temporary.replace(marker)


def wait_for_images(group: str, warehouse: str) -> None:
    """Wait for the controller's build of this group, if it builds one."""
    marker = build_marker(group, warehouse)
    while marker.exists():
        record = json.loads(marker.read_text())
        if record["state"] == "ready":
            break
        if record["state"] == "failed":
            raise RuntimeError(
                f"{warehouse} {group} image build failed: {record['error']}"
            )
        if time.time() >= record["deadline"]:
            raise TimeoutError(
                f"{warehouse} {group} image build exceeded the check deadline"
            )
        time.sleep(POLL_SECONDS)


@contextmanager
def prebuild_slot(slots: int) -> Iterator[None]:
    folder = core_image_cache().parent
    folder.mkdir(parents=True, exist_ok=True)
    with ExitStack() as handles:
        locks = [
            handles.enter_context((folder / f"slot-{i}").open("a"))
            for i in range(slots)
        ]
        while True:
            for lock in locks:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    continue
                try:
                    yield
                finally:
                    fcntl.flock(lock, fcntl.LOCK_UN)
                return
            time.sleep(POLL_SECONDS)


def prebuild(
    group: str, warehouse: str, prepare: Callable[[Path], None] | None
) -> None:
    """Make a group's copy and build its images, core and project, up front.

    Its containers are named once a worker copies it: the commit, and so the
    image tags, stay the same in the copy, so mb dev up's build there finds
    every layer and tag built.
    """
    parent = prebuilt_root(group, warehouse).parent
    parent.mkdir(parents=True)
    root = make_project(
        parent, warehouse, group=group, name_containers=False, prepare=prepare
    )
    record_project_images(root)
    workspace = locate(root, CORE_ROOT)
    validate_project_build(workspace.project)
    build_images(
        workspace,
        SubprocessExecutor(),
        core_cache=core_image_cache(),
    )


def set_container_names(
    root: Path, group: str, warehouse: str, startup_manifest: str | None = None
) -> None:
    compose_file = root / "compose.yml"
    compose = yaml.safe_load(compose_file.read_text())
    if startup_manifest is not None:
        manifest = root.parent / "startup-manifest.json"
        manifest.write_text(startup_manifest)
        manifest.chmod(0o644)
        compose["services"]["jobs"]["volumes"].append(
            f"{manifest}:/project/transform/target/manifest.json:ro"
        )
    for name, service in compose["services"].items():
        # mb sizing gives anfra several processes on a larger host, and compose
        # refuses one name for several containers.
        if "replicas" not in service.get("deploy", {}):
            service["container_name"] = e2e_name(group, warehouse, name)
    compose_file.write_text(yaml.safe_dump(compose, sort_keys=False))


@contextmanager
def clean_copy(
    root: Path, *, base: str | None = None, head: str | None = None
) -> Iterator[Path]:
    """A clone of root's last commit with the compose.yml mb writes.

    A running stack's compose.yml names its containers after the test group,
    and cerbos_compile and anfra_validate refuse a compose mb did not write.
    The clone also leaves out the stack's untracked probes and observations.
    A project's plain mb check checks what changed since main, so with base
    the clone's main is base and the changes since it sit on a branch, as in
    a pull request; without base, only flags such as --all check anything.
    With head, root is not committed and the clone is that commit. The clone
    is complete when this yields, so root may move on, but a caller that
    commits to root meanwhile must clone before it does: git clone --local
    fails when a temporary object file vanishes mid-copy.
    """
    if head is None:
        commit_project(root)
    with tempfile.TemporaryDirectory(dir=CORE_ROOT / ".metrics_book/state/e2e") as path:
        clean = Path(path) / "project"
        run(["git", "clone", "--quiet", "--local", str(root), str(clean)])
        if head is not None:
            run(["git", "reset", "--quiet", "--hard", head], cwd=clean)
        if base is not None:
            run(["git", "switch", "--quiet", "--create", "change"], cwd=clean)
            run(["git", "branch", "--force", "main", base], cwd=clean)
            # mb check measures from the closer of the two mains, and the one
            # cloned from root already holds the change.
            run(["git", "update-ref", "refs/remotes/origin/main", base], cwd=clean)
        (clean / "compose.yml").write_text(
            project_compose(
                load_project(clean).stack.name,
                syncs_enabled=(clean / "syncs.yml").is_file(),
            )
        )
        commit_project(clean)
        yield clean


def local(root: Path, *arguments: str) -> Any:
    result = json.loads(run([str(MB), *arguments, "--json"], cwd=root))
    if arguments[0] == "fmt" and (root / "test-monitoring").is_dir():
        from monitoring_timing import render_test_monitoring

        render_test_monitoring(root)
    return result


class CommandError(Exception):
    """A docker or mb command exited non-zero; the message carries its output."""


def run(
    argv: list[str],
    *,
    cwd: Path = CORE_ROOT,
    env: Mapping[str, str] | None = None,
    stdin: str | None = None,
    timeout: float | None = None,
) -> str:
    if argv[0] == "docker":
        argv = ["docker", *owned_arguments(tuple(argv[1:]))]
    env = {**os.environ, **(env or {})}
    if argv[0] == "git":
        env = package_git_environment(env)
    try:
        completed = subprocess.run(
            argv,
            cwd=cwd,
            env=env,
            input=stdin,
            capture_output=True,
            text=True,
            check=False,
            timeout=timeout,
        )
    finally:
        # Failure diagnostics must never retain an environment with credentials.
        del env, stdin
    if completed.returncode != 0:
        output = (completed.stdout + completed.stderr).strip().splitlines()
        raise CommandError(
            f"{' '.join(argv[:6])} ... exited with {completed.returncode}:\n"
            + "\n".join(output[-60:])
        )
    return completed.stdout


@dataclass(frozen=True)
class JobRun:
    id: str
    job: str
    status: str
    error: str | None
    wall_seconds: float


@dataclass(frozen=True)
class Handoff:
    """What a module leaves on a group's stack for the next module."""

    runs: frozenset[str]
    served: str | None
    sha: str

    def problems(self, observed: "Observed") -> list[str]:
        """Each way the stack differs from this handoff, worded for the failure."""
        found = []
        if observed.runs - self.runs:
            found.append(f"runs nobody handed on: {sorted(observed.runs - self.runs)}")
        if self.runs - observed.runs:
            found.append(f"handed-on runs missing: {sorted(self.runs - observed.runs)}")
        if observed.unfinished:
            found.append(f"unfinished requests or runs: {sorted(observed.unfinished)}")
        if observed.jobs:
            found.append(f"job metadata (up to 16 rows): {json.dumps(observed.jobs)}")
        if observed.served != self.served:
            found.append(f"serves {observed.served}, handed on {self.served}")
        shas = {observed.sha, observed.head, observed.catalog_sha or observed.sha}
        if shas != {self.sha}:
            found.append(
                f"jobs built from {observed.sha}, project at {observed.head}, "
                f"catalog of {observed.catalog_sha}; handed on {self.sha}"
            )
        return found


@dataclass(frozen=True)
class Observed:
    runs: frozenset[str]
    unfinished: frozenset[str]
    served: str | None
    sha: str
    head: str
    catalog_sha: str | None
    jobs: tuple[dict[str, Any], ...] = ()


class E2eStack:
    """One project's running stack, and the ways the test reads it."""

    def __init__(
        self, root: Path, warehouse: str, credential_root: Path, group: str = "stack"
    ) -> None:
        self.root = root
        self.warehouse = warehouse
        self.credential_root = credential_root
        self.group = group
        self.up_seconds = 0.0
        self.job_timings: list[dict[str, object]] = []
        # Runs a test asked for and waited on; any other run is a leftover.
        self.started: set[str] = set()
        self.chain_runs: set[str] = set()
        self._signed_in: dict[str, httpx.Client] = {}
        self._write_identities: dict[str, str] = {}
        self._stack: Stack = existing_stack(
            locate(root, CORE_ROOT), SubprocessExecutor()
        )
        self.project_name = self._stack.identity.project_name
        self.jobs_image = self._stack.images.jobs

    @property
    def url(self) -> str:
        return self._stack.url

    def compose(
        self, *arguments: str, stdin: str | None = None, timeout: float | None = None
    ) -> str:
        return run(
            list(self._stack.compose(*arguments)),
            cwd=self.root,
            env=self._stack.environment(),
            stdin=stdin,
            timeout=timeout,
        )

    def signed_in_client(self, email: str) -> httpx.Client:
        """Return the stack's reusable API client for a fixture identity."""
        if email not in self._signed_in:
            # The api closes an idle connection after one second
            # (keepAliveTimeout in apps/api/src/config.ts); httpx keeps one for
            # five, so a pooled connection is dropped before the server can
            # close it under a request.
            client = httpx.Client(
                base_url=self.url,
                headers={"Origin": self.url},
                timeout=600,
                limits=httpx.Limits(keepalive_expiry=0.5),
            )
            response = client.post("/api/auth/dev/sign-in", json={"email": email})
            assert response.status_code == 200
            self._signed_in[email] = client
        return self._signed_in[email]

    def close_clients(self) -> None:
        for client in self._signed_in.values():
            client.close()

    def containers(self, *, timeout: float | None = None) -> list[dict[str, Any]]:
        """Every container as `docker compose ps --all` reports it: anfra has one
        for each process mb sizing gave it."""
        lines = self.compose(
            "ps", "--all", "--no-trunc", "--format", "json", timeout=timeout
        ).splitlines()
        return [json.loads(line) for line in lines]

    def services(self, *, timeout: float | None = None) -> dict[str, dict[str, Any]]:
        """One container of each service."""
        return {entry["Service"]: entry for entry in self.containers(timeout=timeout)}

    def networks(self) -> dict[str, dict[str, Any]]:
        """The networks by their name in compose.yml, as docker inspects them."""
        names = run(
            [
                "docker",
                "network",
                "ls",
                "--filter",
                f"label=com.docker.compose.project={self.project_name}",
                "--format",
                "{{.Name}}",
            ]
        ).split()
        inspected = json.loads(run(["docker", "network", "inspect", *names]))
        return {
            network["Labels"]["com.docker.compose.network"]: network
            for network in inspected
        }

    def sql(
        self,
        user: str,
        database: str,
        query: str,
        parameters: Sequence[object] = (),
    ) -> list[dict[str, Any]]:
        """Use fixture logins with bound values.

        Migrator queries use $1 placeholders.
        """
        if (user, database) == ("migrator", "metrics_book"):
            migrated: list[dict[str, Any]] = json.loads(
                self.compose(
                    "exec",
                    "-T",
                    "api",
                    "node",
                    "--input-type=module",
                    "-e",
                    """
import pg from 'pg';
const client = new pg.Client({connectionString: process.env.MIGRATOR_DATABASE_URL});
await client.connect();
try {
    const result = await client.query(process.argv[1], JSON.parse(process.argv[2]));
    console.log(JSON.stringify(result.rows));
} finally { await client.end(); }
""",
                    query,
                    json.dumps(parameters),
                )
            )
            return migrated
        variable = {
            ("jobs_rw", "metrics_book"): "DATABASE_URL",
            ("sync_grant_consumer", "metrics_book"): "SYNC_GRANT_DATABASE_URL",
        }[user, database]
        rows: list[dict[str, Any]] = self.jobs_python(
            READ_SQL,
            variable,
            query,
            json.dumps(parameters),
            user=OUTSIDE_BUILD_LANE,
        )
        return rows

    def jobs_python(
        self,
        script: str,
        *arguments: str,
        service: str = "jobs",
        worker: bool = False,
        user: str = "1000:1000",
    ) -> Any:
        """What script prints as JSON, run by the jobs container's Python: as
        user, by default the owner of the shared stores, or as the worker when
        worker is set. Root holds no DAC override, so it reads neither store."""
        identity = ["-m", "metrics_book_runner.identity", "python"] if worker else []
        exec_user = [] if worker else ["--user", user]
        return json.loads(
            self.compose(
                "exec",
                "-T",
                *exec_user,
                service,
                "python",
                *identity,
                "-",
                *arguments,
                stdin=script,
            )
        )

    def cli(
        self, *arguments: str, identity: str = "admin", group: str = "ops"
    ) -> tuple[int, Any]:
        environment = {
            name: os.environ[name]
            for name in ("PATH", "LANG", "TZ")
            if name in os.environ
        }
        environment["HOME"] = str(self.credential_root / identity)
        completed = subprocess.run(
            [str(MB), group, *arguments, "--url", self.url, "--json"],
            cwd=CORE_ROOT,
            env=environment,
            text=True,
            capture_output=True,
            timeout=RUN_TIMEOUT_SECONDS,
            check=False,
        )
        return completed.returncode, json.loads(completed.stdout)

    def login(self, email: str, identity: str, *, write: bool = True) -> None:
        home = self.credential_root / identity
        home.mkdir(mode=0o700)
        for scope in (None, "ops:write") if write else (None,):
            self._login_grant(email, identity, scope)

    def _login_grant(self, email: str, identity: str, scope: str | None) -> None:
        client = self.signed_in_client(email)
        challenge = begin_login(self.url, scopes=scope)
        review = client.post("/device", data={"user_code": challenge.user_code})
        if review.status_code == 429:
            delay = int(review.headers["retry-after"])
            assert 0 <= delay <= 600
            # The server's own interval is what is waited for here.
            time.sleep(delay + 1)
            # A fresh challenge keeps the server's wait out of its lifetime.
            challenge = begin_login(self.url, scopes=scope)
            review = client.post("/device", data={"user_code": challenge.user_code})
        assert review.status_code == 200, (review.status_code, "review")
        approved = client.post(
            "/device", data={"user_code": challenge.user_code, "decision": "approve"}
        )
        assert approved.status_code == 200, (approved.status_code, "approve")
        token = poll_login(self.url, challenge, refreshable=scope is None)
        run(
            [sys.executable, "-I", "-c", SAVE_LOGIN, self.url],
            env={"HOME": str(self.credential_root / identity)},
            stdin=json.dumps(asdict(token)),
        )
        if scope == "ops:write":
            self._write_identities[identity] = email

    def approve_write(self, identity: str = "admin") -> None:
        self._login_grant(self._write_identities[identity], identity, "ops:write")

    def warehouse_sql(self, query: str) -> Any:
        return self.jobs_python(
            """
import json, sys
from metrics_book.project import load_project
from metrics_book_runner.warehouses import load_warehouse
warehouse = load_warehouse(load_project().stack.warehouse)
with warehouse.prune_session(write=True) as connection:
    cursor = connection.execute(sys.argv[1])
    rows = cursor.fetchall() if sys.argv[1].lower().startswith('select') else []
print(json.dumps(rows, default=str))
""",
            query,
            worker=True,
        )

    def monitor(self, query: str) -> Any:
        return self.jobs_python(
            """
import base64, json, os, sys, urllib.parse, urllib.request
credential = 'metrics_book:' + os.environ['VICTORIAMETRICS_PASSWORD']
auth = base64.b64encode(credential.encode()).decode()
url = 'http://victoriametrics:8428/api/v1/query?'
request = urllib.request.Request(
    url + urllib.parse.urlencode({'query': sys.argv[1]}),
    headers={'Authorization': 'Basic ' + auth})
with urllib.request.urlopen(request, timeout=300) as response:
    print(json.dumps(json.load(response)['data']['result']))
""",
            query,
            service="phase_7_probe",
        )

    def wait_metric(
        self,
        query: str,
        expected: float | None = None,
        *,
        positive: bool = False,
        timeout: float = 300,
    ) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            points = self.monitor(query)
            if points and all(
                float(p["value"][1]) > 0
                if positive
                else float(p["value"][1]) == expected
                for p in points
            ):
                return
            time.sleep(0.5)
        raise AssertionError(f"metric did not reach its expected value: {query}")

    def require_host_samples(self) -> None:
        self.wait_metric(
            'last_over_time(metrics_book_container_start_time_seconds{service="jobs"}[2m])',
            positive=True,
            timeout=90,
        )

    def refresh(self) -> None:
        if (self.root / "test-monitoring").is_dir():
            from monitoring_timing import render_test_monitoring

            render_test_monitoring(self.root)
        commit_project(self.root)
        dev_up(self.root, with_monitoring=self._stack.with_monitoring)
        self._stack = existing_stack(locate(self.root, CORE_ROOT), SubprocessExecutor())
        self.jobs_image = self._stack.images.jobs

    def collect_host(
        self, *, suid_dumpable: int = 0, core_pattern: str = "core"
    ) -> None:
        """Wait until VictoriaMetrics holds the newest host inventory.

        It reads through phase_7_probe, which only Phase 7's stacks declare.
        """
        directory = self.root / ".metrics_book/stack/monitoring/textfiles"
        for attempt in range(3):
            try:
                with docker_builds(exclusive=True):
                    run(
                        [
                            sys.executable,
                            "-I",
                            "-c",
                            HOST_INVENTORY,
                            str(CORE_ROOT / "stack/monitoring/host_metrics.py"),
                            str(directory),
                            self.project_name,
                            str(suid_dumpable),
                            core_pattern,
                        ],
                        env={"NODE_TEXTFILE_DIRECTORY": str(directory)},
                        timeout=330,
                    )
                timestamp = next(
                    float(line.split()[1])
                    for line in (directory / "metrics_book_host.prom")
                    .read_text()
                    .splitlines()
                    if line.startswith("metrics_book_host_inventory_timestamp_seconds ")
                )
                self.wait_metric(
                    "metrics_book_host_inventory_timestamp_seconds",
                    timestamp,
                    timeout=90,
                )
                self.wait_metric("metrics_book_host_inventory_failed", 0, timeout=90)
                # Inventory timestamps have whole-second precision, so two
                # collections in one second must also wait for their settings.
                self.wait_metric(
                    "metrics_book_host_suid_dumpable", suid_dumpable, timeout=90
                )
                self.wait_metric(
                    "metrics_book_host_core_handler",
                    int(core_pattern.startswith(("|", "@"))),
                    timeout=90,
                )
                return
            except subprocess.TimeoutExpired:
                raise AssertionError(
                    "Host inventory collector exceeded its 330 s e2e harness timeout; "
                    "check the Docker daemon"
                ) from None
            except CommandError as error:
                if attempt == 2:
                    raise
                print(
                    f"Host inventory attempt {attempt + 1} failed: {error}",
                    file=sys.stderr,
                )
                time.sleep(0.5)

    def inspect_safe(self, container: str) -> Any:
        return json.loads(
            run(
                [
                    "docker",
                    "inspect",
                    "--format",
                    '{"ports":{{json .HostConfig.PortBindings}},'
                    '"mounts":{{json .Mounts}}}',
                    container,
                ]
            )
        )

    def ops_paths(self) -> list[tuple[str, str]]:
        document = json.loads((CORE_ROOT / "apps/api/openapi.json").read_text())
        examples = {"{sha}": "a" * 40, "{job}": "ops_disk"}
        return [
            (
                method.upper(),
                re.sub(
                    r"\{[^}]+\}",
                    lambda match: examples.get(
                        match.group(), "50f0d235-7495-4000-8000-000000000002"
                    ),
                    path.removeprefix("/api/v1"),
                ),
            )
            for path, operations in document["paths"].items()
            if path.startswith("/api/v1/ops/") and not path.endswith("/metrics")
            for method in operations
            if method in {"get", "post"}
        ]

    def wait_api(self) -> None:
        deadline = time.monotonic() + 300
        while time.monotonic() < deadline:
            try:
                with httpx.Client(timeout=300) as client:
                    if client.get(self.url + "/health").status_code == 200:
                        return
            except httpx.TransportError:
                pass
            time.sleep(0.5)
        raise AssertionError("API did not become healthy")

    def anfra(self, op: str, body: Mapping[str, object]) -> dict[str, Any]:
        """anfra's answer to core.<op>, asked from a throwaway container on the
        query network, the one the api reaches anfra through."""
        answer: dict[str, Any] = self.probe(
            ANFRA_CALL, op, json.dumps(body), network=self.networks()["query"]["Name"]
        )
        return answer

    def probe(self, script: str, *arguments: str, network: str) -> Any:
        return json.loads(
            run(
                [
                    *words(
                        "docker run --rm --init --pids-limit=32 --interactive "
                        "--read-only --cap-drop=ALL "
                        "--security-opt=no-new-privileges --memory=64m --cpus=0.25 "
                        "--user=1000:1000"
                    ),
                    "--name",
                    e2e_name(self.group, self.warehouse, "probe"),
                    "--network",
                    network,
                    "--entrypoint",
                    "python",
                    self.jobs_image,
                    "-",
                    *arguments,
                ],
                stdin=script,
            )
        )

    def run_job(self, job: str, *, trigger: str = "manual") -> JobRun:
        """Asks for a run of job through mbr request and waits until it ends.

        A worker that dies mid-run leaves its run running until the next run
        fails it, so a restart of jobs ends the wait at once, with its log.
        """
        restarts = self.jobs_restarts()
        arguments = ["--expect", self.served_run()] if job == "rollback" else []
        output = self.compose(
            "exec",
            "-T",
            "jobs",
            "mbr",
            "request",
            job,
            "--by",
            "e2e",
            "--trigger",
            trigger,
            *arguments,
        )
        request_id = str(uuid.UUID(output.strip()))

        def requested() -> dict[str, Any]:
            (row,) = self.sql(
                "jobs_rw",
                "metrics_book",
                "select run.id, run.job, run.status, run.error, "
                "extract(epoch from run.finished_at - run.started_at) as wall_seconds "
                "from job_request left join run on run.id = job_request.run_id "
                "where job_request.id = %s",
                (request_id,),
            )
            if job == "chain" and row["id"] is not None:
                self.chain_runs.add(row["id"])
            return row

        # A restart of jobs ends the exec, and so the wait, at once.
        ended = False
        try:
            ended = self.wait_for_row(
                "select 1 from job_request join run on run.id = job_request.run_id "
                "where job_request.id = %s and run.status <> 'running'",
                (request_id,),
            )
        except CommandError:
            # Docker may count the restart a moment after the exec ends.
            settle = time.monotonic() + 10
            while self.jobs_restarts() == restarts:
                if time.monotonic() >= settle:
                    raise
                time.sleep(POLL_SECONDS)
        if self.jobs_restarts() != restarts:
            log = self.compose("logs", "--no-color", "--tail", "60", "jobs")
            with suppress(CommandError):
                # A crash-looping jobs refuses the exec; the log says why.
                requested()
            raise CommandError(
                f"jobs restarted during the {job} run of request {request_id}, "
                f"which stays running; the end of its log:\n{log}"
            )
        row = requested()
        if not ended or row["status"] in (None, "running"):
            raise TimeoutError(
                f"the {job} run asked for by request {request_id} did not end within "
                f"{RUN_TIMEOUT_SECONDS} s"
            )
        self.started.add(row["id"])
        self.record_timing(
            row["id"], row["job"], row["status"], float(row["wall_seconds"])
        )
        return JobRun(
            row["id"],
            row["job"],
            row["status"],
            row["error"],
            float(row["wall_seconds"]),
        )

    def wait_for_row(
        self,
        query: str,
        parameters: Sequence[object] = (),
        *,
        seconds: float = RUN_TIMEOUT_SECONDS,
    ) -> bool:
        """Whether query, read every POLL_SECONDS on one connection inside the
        jobs container, returned a row within seconds. Reads as the worker's
        uid, as sql() does, so a publish is never refused for it."""
        ended: bool = json.loads(
            self.compose(
                "exec",
                "-T",
                "--user",
                OUTSIDE_BUILD_LANE,
                "jobs",
                "python",
                "-",
                "DATABASE_URL",
                query,
                json.dumps(parameters),
                str(seconds),
                str(POLL_SECONDS),
                stdin=WAIT_SQL,
                timeout=seconds + 120,
            )
        )
        return ended

    def run_here(self, job: str, environment: Mapping[str, str]) -> JobRun:
        """mbr run job as a process of its own in the jobs container.

        The variables reach this run only. A queued run inherits the worker's
        environment, including the group's scale through the dev overlay.
        """
        before = self.observe().runs
        flags = [
            word for item in environment.items() for word in ("-e", "=".join(item))
        ]
        self.compose("exec", "-T", *flags, "jobs", "mbr", "run", job)
        self.started |= self.observe().runs - before
        (row,) = self.sql(
            "jobs_rw",
            "metrics_book",
            "select id, job, status, error, "
            "extract(epoch from finished_at - started_at) as wall_seconds "
            "from run where job = %s and trigger <> 'schedule' "
            "order by started_at desc limit 1",
            (job,),
        )
        assert row["id"] in self.started - before, row
        self.record_timing(row["id"], job, row["status"], float(row["wall_seconds"]))
        return JobRun(
            row["id"], job, row["status"], row["error"], float(row["wall_seconds"])
        )

    def observe(self, expected_runs: frozenset[str] | None = None) -> Observed:
        """Runs, unfinished work, what is served and which commit everything is of.

        Scheduled runs are left out: the operations stack asks for a noop every
        minute on its own. Sample unexpected job metadata from the same database
        snapshot at a handoff, since a request may finish between two reads.
        """
        (row,) = self.sql(
            "jobs_rw",
            "metrics_book",
            """
            with expected as (select %s::uuid[] as ids),
            observed_runs as (
                select id, job, trigger, status from run where trigger <> 'schedule'
            ),
            unfinished_requests as (
                select id, job, trigger, taken_at, run_id from job_request
                where completed_at is null and trigger <> 'schedule'
            ),
            metadata as (
                select 'run' as kind, id, left(job, 80) as job, trigger, status,
                       null::uuid as run_id
                from observed_runs cross join expected
                where expected.ids is not null
                  and (status = 'running' or not (id = any(expected.ids)))
                union all
                select 'request', id, left(job, 80), trigger,
                       case when taken_at is null then 'queued' else 'taken' end,
                       run_id
                from unfinished_requests cross join expected
                where expected.ids is not null
            )
            select coalesce((select json_agg(id) from observed_runs), '[]') as runs,
                   coalesce((select json_agg(id) from (
                       select id from observed_runs where status = 'running'
                       union all select id from unfinished_requests
                   ) unfinished), '[]') as unfinished,
                   coalesce((select json_agg(sample order by kind, id) from (
                       select * from metadata order by kind, id limit 16
                   ) sample), '[]') as jobs,
                   (select git_sha from catalog_sync where status = 'passed'
                    order by started_at desc limit 1) as catalog_sha
            """,
            (None if expected_runs is None else sorted(expected_runs),),
        )
        return Observed(
            runs=frozenset(row["runs"]),
            unfinished=frozenset(row["unfinished"]),
            jobs=tuple(row["jobs"]),
            served=self.served(),
            sha=self.jobs_python(
                "import json, os; print(json.dumps(os.environ['GIT_SHA']))",
                user=OUTSIDE_BUILD_LANE,
            ),
            head=run(["git", "rev-parse", "HEAD"], cwd=self.root).strip(),
            catalog_sha=row["catalog_sha"],
        )

    def settled(self) -> Observed:
        """The state once every run and request has ended."""
        deadline = time.monotonic() + RUN_TIMEOUT_SECONDS
        while (observed := self.observe()).unfinished:
            # The unfinished work observe() reads, waited on in one exec.
            remaining = deadline - time.monotonic()
            assert remaining > 0 and self.wait_for_row(
                "select 1 where not exists (select 1 from run "
                "where status = 'running' and trigger <> 'schedule') "
                "and not exists (select 1 from job_request "
                "where completed_at is null and trigger <> 'schedule')",
                seconds=remaining,
            ), f"unfinished: {observed.unfinished}"
        return observed

    def served(self) -> str | None:
        """served_run; an unpublished catalog is named .unpublished."""
        return self.served_run()

    def jobs_restarts(self) -> int:
        container = self.services()["jobs"]["ID"]
        return int(
            run(["docker", "inspect", "--format", "{{.RestartCount}}", container])
        )

    def record_timing(
        self, run_id: str, job: str, status: str, wall_seconds: float
    ) -> None:
        # Each step's wall time goes with its run, so a slow chain says where.
        self.job_timings.append(
            {
                "name": job,
                "status": status,
                "wall_seconds": wall_seconds,
                "steps": [
                    [step["name"], step["kind"], step["wall_ms"]]
                    for step in self.steps(run_id)
                ],
            }
        )

    def steps(self, run_id: str) -> list[dict[str, Any]]:
        return self.sql(
            "jobs_rw",
            "metrics_book",
            "select name, kind, started_at, wall_ms, status, peak_rss_bytes, detail "
            "from run_step "
            "where run_id = %s order by id",
            (run_id,),
        )

    def served_run(self) -> str:
        """The run whose marts anfra reads now."""
        path = self.jobs_python(
            """
import json, os, yaml
from pathlib import Path
manifest = Path.from_uri(os.environ['ANFRA_CONFIG_URI']) / 'data_sources.yml'
print(json.dumps(yaml.safe_load(manifest.read_text())['data_sources']['serve']['connection']['path']))
""",
            user=OUTSIDE_BUILD_LANE,
        )
        return served_run_of(Path(path.split("?")[0]))


def served_run_of(path: Path) -> str:
    """The run of a file the manifest names: its tables, `<run>/.serve/serve.duckdb`,
    or its views, `serve-<run>.duckdb`."""
    if path.parent.name == ".serve":
        return path.parent.parent.name
    return path.stem.removeprefix("serve-")


def make_project(
    parent: Path,
    warehouse: str,
    *,
    group: str = "stack",
    name_containers: bool = True,
    warehouse_settings: Mapping[str, object] | None = None,
    startup_manifest: str | None = None,
    prepare: Callable[[Path], None] | None = None,
) -> Path:
    """A committed copy of examples/ecommerce on the given warehouse.

    mb build tags images with the project's commit, so the copy is a repository
    of its own. Its schedules are emptied: the hourly chain would otherwise
    take a run of its own in the middle of the test whenever an hour turns.
    prepare edits the copy inside that repository, before the last commit.
    """
    root = parent / f"ecommerce_{warehouse}"
    testkit.example(root)
    (root / "backups").mkdir(mode=0o700)
    # Edited as text: a YAML round trip would turn the key `off` into false.
    stack_file = root / "stack.yml"
    text = re.sub(
        r"^(warehouse:\n  type: )\w+",
        rf"\g<1>{warehouse}",
        stack_file.read_text(),
        flags=re.M,
    )
    text = re.sub(r"^schedules:\n(?:[ -].*\n)*", "schedules: []\n", text, flags=re.M)
    if warehouse_settings is not None:
        text = text.replace(
            "  settings: {}", "  settings: " + json.dumps(dict(warehouse_settings))
        )
    stack_file.write_text(text)
    (root / "test-run-id").write_text(
        ":".join((os.environ["MB_E2E_RUN_ID"], group, warehouse))
    )
    # Only the disposable project declares the account; the checked-in example
    # has no machine credentials or account until its owner declares one.
    accounts_file = root / "access/service_accounts.yml"
    accounts = yaml.safe_load(accounts_file.read_text())
    accounts.append(
        {
            "name": "e2e_connector",
            "owner": "dev@metrics-book.test",
            "roles": ["sales_viewer"],
            "attributes": {},
            "credential_kinds": ["api_key"],
            "max_key_age_days": 1,
        }
    )
    accounts_file.write_text(yaml.safe_dump(accounts, sort_keys=False))
    if name_containers:
        set_container_names(root, group, warehouse, startup_manifest)
    stack = load_project(root).stack
    if (stack.warehouse.type, stack.schedules) != (warehouse, ()):
        raise ValueError(f"{stack_file} did not take the edit:\n{text}")
    # As mb init does: a project's plain mb check diffs against main.
    run(["git", "init", "--quiet", "--initial-branch=main"], cwd=root)
    if prepare is not None:
        prepare(root)
    format_rules(root, write=True)
    commit_project(root)
    return root


@contextmanager
def running_stack(
    warehouse: str,
    *,
    group: str,
    project_factory: Callable[..., Path] | None = None,
    startup_manifest: str | None = None,
    prepare: Callable[[Path], None] | None = None,
    with_monitoring: bool = False,
) -> Iterator[E2eStack]:
    """mb dev up on a fresh copy of the example, and everything gone afterwards.

    The copy lives in a folder named after this checkout, worker and group, and
    the compose project is a hash of its path. The api gets a port no other
    worker can choose. Teardown runs `mb dev reset`, which is `mb dev down` that
    also removes the volumes: they are named after the copy's path, which no
    later run uses again.
    """
    state = CORE_ROOT / ".metrics_book/state/e2e"
    state.mkdir(parents=True, exist_ok=True)
    parent = Path(tempfile.mkdtemp(prefix=e2e_name(group) + "_", dir=state))
    timing: dict[str, object] = {
        "kind": "stack",
        "group": group,
        "warehouse": warehouse,
        "worker": os.environ.get("PYTEST_XDIST_WORKER", "controller"),
        "started_at": datetime.now(UTC).isoformat(),
        "image_wait_seconds": 0.0,
        "up_seconds": 0.0,
        "open_seconds": 0.0,
        "jobs": [],
    }
    root: Path | None = None
    chosen = os.environ.get("MB_DEV_PORT")
    scale_name = "SOURCES__SAMPLE_ECOMMERCE__SCALE"
    chosen_scale = os.environ.get(scale_name)
    os.environ[scale_name] = chain_scale(group)
    # scale_1 proves the full-volume build at the smallest jobs and Postgres
    # limits shipped, an 8 GiB host's, whatever the machine running it: mb dev
    # up's sizing takes the shell's pins first, and Postgres's settings follow.
    chosen_pins = {name: os.environ.pop(name, None) for name in SMALLEST_HOST_PINS}
    if group == "scale_1":
        os.environ.update(SMALLEST_HOST_PINS)
    os.environ["MB_DEV_PORT"] = str(stack_port())
    try:
        waiting = time.monotonic()
        try:
            wait_for_images(group, warehouse)
        finally:
            timing["image_wait_seconds"] = time.monotonic() - waiting
        if project_factory is not None:
            root = (
                project_factory(parent, warehouse)
                if startup_manifest is None
                else project_factory(
                    parent, warehouse, startup_manifest=startup_manifest
                )
            )
            if prepare is not None:
                prepare(root)
        elif prebuilt_root(group, warehouse).is_dir():
            root = parent / f"ecommerce_{warehouse}"
            shutil.copytree(prebuilt_root(group, warehouse), root, symlinks=True)
            set_container_names(root, group, warehouse, startup_manifest)
        else:
            root = make_project(
                parent,
                warehouse,
                group=group,
                startup_manifest=startup_manifest,
                prepare=prepare,
            )
        started = time.monotonic()
        try:
            dev_up(root, with_monitoring=with_monitoring)
        finally:
            timing["up_seconds"] = time.monotonic() - started
        # The credential store refuses every git ancestor, including the core.
        with tempfile.TemporaryDirectory(prefix=e2e_name(group, "auth") + "_") as home:
            stack = E2eStack(root, warehouse, Path(home).resolve(), group)
            stack.up_seconds = time.monotonic() - started
            timing["jobs"] = stack.job_timings
            opened = time.monotonic()
            try:
                yield stack
            finally:
                timing["open_seconds"] = time.monotonic() - opened
                stack.close_clients()
    finally:
        teardown_started = time.monotonic()
        try:
            try:
                if root is not None:
                    tear_down(root)
            finally:
                timing["teardown_seconds"] = time.monotonic() - teardown_started
                shutil.rmtree(parent)
                if chosen_scale is None:
                    del os.environ[scale_name]
                else:
                    os.environ[scale_name] = chosen_scale
                for name, value in chosen_pins.items():
                    os.environ.pop(name, None)
                    if value is not None:
                        os.environ[name] = value
                if chosen is None:
                    del os.environ["MB_DEV_PORT"]
                else:
                    os.environ["MB_DEV_PORT"] = chosen
        finally:
            write_timing(timing)


def tear_down(root: Path) -> None:
    """Remove this stack and its volumes, retaining cached image tags."""
    run([str(MB), "dev", "reset"], cwd=root)


SUMMARY = pytest.StashKey[list[str]]()
STACKS = pytest.StashKey["GroupStacks"]()
CORE_TAGS = pytest.StashKey[list[str]]()
WAREHOUSES = ("duckdb",)


@dataclass(frozen=True)
class Group:
    # In the order they run. A module that commits to the project, refreshes
    # images or switches a service runs last, so no module after it sees that.
    modules: tuple[str, ...]
    # The module whose prepare(root) edits the copy before its commit.
    prepare: str | None = None
    with_monitoring: bool = False
    record_notes: bool = False
    # Off where no test of the group reads a stored preview (without_previews).
    previews: bool = True

    def prepare_copy(self) -> Callable[[Path], None] | None:
        if self.prepare is None and not self.record_notes and self.previews:
            return None

        def prepare(root: Path) -> None:
            if self.record_notes:
                # make_project commits these bytes before image tags are chosen.
                install_customer_notes(root)
            if self.prepare is not None:
                prepare_module: Callable[[Path], None] = importlib.import_module(
                    self.prepare
                ).prepare
                prepare_module(root)
            if not self.previews:
                # Last, because main's prepare turns them on.
                without_previews(root)

        return prepare


GROUPS = {
    # Main's parts build the same project copy, each with its own stack and chain.
    **{
        name: Group(
            modules,
            "template_previews_security_test",
            with_monitoring=True,
            record_notes=True,
            previews=name == "main",
        )
        for name, modules in MAIN_GROUPS.items()
    },
    "anfra_upgrade": Group(
        ("test_anfra_upgrade",),
        "template_previews_security_test",
        with_monitoring=True,
        record_notes=True,
        previews=False,
    ),
    # A copy that starts at format 3 and is upgraded by mb upgrade (prepare).
    "format_upgrade": Group(
        ("test_format_4_upgrade",),
        "test_format_4_upgrade",
        previews=False,
    ),
    "scale_1": Group(
        (
            "test_dbt_memory_bound",
            "volume_previews_security_test",
        ),
        "volume_previews_security_test",
        with_monitoring=True,
    ),
    "bootstrap_failure": Group(("test_end_to_end",), "bootstrap_prepare"),
    # Refreshes images, commits and edits budgets throughout. Sample scale
    # survives every dev up through the group's job environment.
    **{
        name: Group(("test_phase_7",), "test_phase_7", with_monitoring=True)
        for name in OPERATIONS_GROUPS
    },
}
# A case group builds what the group its cases left builds.
GROUPS.update({name: GROUPS[origin] for name, (origin, _) in CASE_GROUPS.items()})
# The fixture through which each group module's tests reach their stack.
FIXTURES = {
    "test_end_to_end": "stack",
    "test_conventions": "stack",
    "template_previews_security_test": "stack",
    "preview_store_security_test": "stack",
    "test_dbt_memory_bound": "stack",
    "volume_previews_security_test": "stack",
    "test_semantic_filters": "stack",
    "policy_tags_security_test": "stack",
    "test_anfra_upgrade": "stack",
    "test_format_4_upgrade": "stack",
    "test_phase_eight_screens": "screens",
    "test_phase_7": "phase_7",
}
# A module stack whose lifecycle is the subject: one per module.
OWN_MODULES = (
    "test_demo_project",
    "test_upgrade_from_wheel",
    "test_navigation_preview",
    "test_app_press",
    "test_demo_with_app",
    "apps_preview_security_test",
)
# Tests that start a stack of their own, each one its own xdist unit.
OWN_STACKS = (
    "test_a_broken_manifest_at_the_start_stops_neither_jobs_nor_the_next_publish",
    "test_removing_the_template_leaves_a_project_that_passes_every_check",
)
OWN_GROUPS = dict(
    zip(
        OWN_STACKS,
        ("bootstrap_failure", "template_removal"),
        strict=True,
    )
)


def module_name(item: pytest.Item) -> str:
    return item.module.__name__ if isinstance(item, pytest.Function) else ""


def module_group(module: str, warehouse: str) -> str | None:
    """The group of a module's stack on a warehouse, before any case leaves it."""
    return next(
        (
            name
            for name, group in GROUPS.items()
            if name not in CASE_GROUPS
            and module in group.modules
            and warehouse in WAREHOUSES
        ),
        None,
    )


def stack_group(module: str, warehouse: str, test: str | None = None) -> str:
    """The group of a module's stack on a warehouse, or of one of its cases."""
    group = module_group(module, warehouse)
    if group is None:
        raise ValueError(f"no group runs {module} on {warehouse}")
    return group if test is None else split_case_group(group, test)


def stack_groups(module: str, warehouse: str, test: str) -> tuple[str, ...]:
    """Every group a module's case runs in on a warehouse."""
    group = module_group(module, warehouse)
    if group is None:
        raise ValueError(f"no group runs {module} on {warehouse}")
    return case_groups(group, test)


def splits_cases(module: str, warehouse: str) -> bool:
    """Whether some case of the module leaves its group on this warehouse."""
    group = module_group(module, warehouse)
    return any(origin == group for origin, _ in CASE_GROUPS.values())


def group_key(item: pytest.Item) -> tuple[str, str] | None:
    """The group and warehouse of a test that runs on a group's stack."""
    fixture = FIXTURES.get(module_name(item))
    if not isinstance(item, pytest.Function) or fixture not in item.fixturenames:
        return None
    parameter = item.callspec.params[fixture]
    if isinstance(parameter, tuple):
        group, warehouse = parameter
        return str(group), str(warehouse)
    return stack_group(module_name(item), str(parameter)), str(parameter)


class GroupStacks:
    """The open stack of each group, and what each module handed on."""

    def __init__(self) -> None:
        self.open: dict[tuple[str, str], tuple[E2eStack, ExitStack]] = {}
        self.handoff: dict[tuple[str, str], Handoff] = {}
        # A group whose stack did not start fails its later modules at once.
        self.failed: dict[tuple[str, str], str] = {}
        self.last_of_module: set[int] = set()
        self.last_of_group: set[int] = set()
        self.timings: list[str] = []
        self.chains: dict[tuple[str, str], JobRun] = {}

    def start(self, key: tuple[str, str], module: str) -> E2eStack:
        if key in self.failed:
            pytest.fail(f"the stack did not start for {self.failed[key]}", False)
        if key not in self.open:
            group = GROUPS[key[0]]
            exits = ExitStack()
            self.failed[key] = module
            stack = exits.enter_context(
                running_stack(
                    key[1],
                    group=key[0],
                    prepare=group.prepare_copy(),
                    with_monitoring=group.with_monitoring,
                )
            )
            del self.failed[key]
            self.open[key] = stack, exits
            # A fresh stack's worker runs the catalog for its commit on its own.
            settling = time.monotonic()
            observed = stack.settled()
            self.timings.append(
                f"{key[1]:<8} {key[0]} stack: mb dev up {stack.up_seconds:.0f} s, "
                f"settled in {time.monotonic() - settling:.0f} s"
            )
            self.handoff[key] = Handoff(observed.runs, observed.served, observed.head)
        stack = self.open[key][0]
        handoff = self.handoff[key]
        problems = handoff.problems(stack.observe(handoff.runs))
        if problems:
            pytest.fail(
                f"{module} found the {key[0]} {key[1]} stack in a state no module "
                "handed on:\n  " + "\n  ".join(problems),
                pytrace=False,
            )
        return stack

    def hand_on(self, key: tuple[str, str]) -> None:
        stack = self.open[key][0]
        observed = stack.observe()
        self.handoff[key] = Handoff(
            self.handoff[key].runs | stack.started, observed.served, observed.sha
        )

    def close(self, key: tuple[str, str]) -> None:
        stack, exits = self.open.pop(key)
        if key[0] in OPERATIONS_GROUPS:
            self.timings.append(
                f"{stack.warehouse} {stack.group}: 1 stack start, "
                f"{len(stack.chain_runs)} chain jobs"
            )
        exits.close()


def selected_groups(config: pytest.Config) -> list[tuple[str, str]]:
    """The groups whose modules the command line names, by file or folder."""
    here = Path(__file__).parent
    paths = [Path(arg.split("::")[0]).resolve() for arg in config.args]
    decisions = proof_decisions(
        changed_files(CORE_ROOT), release=os.environ.get("MB_E2E_UPGRADES") == "full"
    )
    selected = [
        (name, warehouse)
        for name, group in GROUPS.items()
        if any(
            here.is_relative_to(path) or path.stem in group.modules for path in paths
        )
        for warehouse in sorted(
            {
                w
                for module in group.modules
                if module + ".py" not in decisions or decisions[module + ".py"]["ran"]
                for w in warehouses(module)
            }
        )
        if name in OPERATIONS_GROUPS
        or name == "bootstrap_failure"
        or any(
            stack_group(module, warehouse) == CASE_GROUPS.get(name, (name,))[0]
            for module in group.modules
            if warehouse in warehouses(module)
            and any(here.is_relative_to(path) or path.stem == module for path in paths)
        )
    ]

    bucket = config.getoption("e2e_group", default=None)
    if bucket:
        selected = [
            key for key in selected if "_".join(key) == bucket or key[0] == bucket
        ]

    if any("::" not in arg for arg in config.args):
        return selected
    return [
        (name, warehouse)
        for name, warehouse in selected
        if name not in OPERATIONS_GROUPS
        or any(
            arg.split("::")[-1].split("[")[0] in OPERATIONS_GROUPS[name]
            and ("[" not in arg or arg.endswith(f"[{warehouse}]"))
            for arg in config.args
        )
    ]


def pytest_ignore_collect(collection_path: Path) -> bool | None:
    if collection_path.name in PROOFS:
        if collection_path.stem == os.environ.get("MB_E2E_CHECK_GROUP"):
            return None
        decisions = proof_decisions(
            changed_files(CORE_ROOT),
            release=os.environ.get("MB_E2E_UPGRADES") == "full",
        )
        if not decisions[collection_path.name]["ran"]:
            return True
    return None


def group_stack(request: pytest.FixtureRequest) -> E2eStack:
    """The stack of the requesting module's group, checked for leftovers."""
    module = request.module.__name__
    if isinstance(request.param, tuple):
        return request.config.stash[STACKS].start(request.param, module)
    group = stack_group(module, request.param)
    return request.config.stash[STACKS].start((group, request.param), module)


def timed(request: pytest.FixtureRequest, stack: E2eStack, job: str) -> JobRun:
    run = stack.run_job(job)
    request.config.stash[SUMMARY].append(
        f"{stack.warehouse:<8} {run.job:<8} {run.status:<7} {run.wall_seconds:7.1f} s"
        f"  {stack.group}: {time_by_kind(stack.steps(run.id))}"
    )
    return run


def time_by_kind(steps: list[dict[str, Any]], shown: int = 6) -> str:
    """Where a run's time went, the longest kinds of step first. Steps run side by
    side, so the kinds may add up to more than the run."""
    spent: dict[str, float] = {}
    for step in steps:
        spent[step["kind"]] = (
            spent.get(step["kind"], 0.0) + (step["wall_ms"] or 0) / 1000
        )
    longest = sorted(spent.items(), key=lambda kind: -kind[1])[:shown]
    return ", ".join(f"{kind} {seconds:.0f} s" for kind, seconds in longest)


def shared_chain(request: pytest.FixtureRequest, stack: E2eStack) -> JobRun:
    chains = request.config.stash[STACKS].chains
    key = (stack.group, stack.warehouse)
    if key not in chains:
        # Every module in these groups shares the same seeded records and chain.
        if GROUPS[stack.group].record_notes:
            stack.sql(
                "migrator",
                "metrics_book",
                """
                with added as (
                    insert into record(type,entity_key,created_by,created_by_kind)
                    values ('customer_note','cus_000001','test','person'),
                           ('customer_note','customer_missing','test','person')
                    returning id
                )
                insert into record_version(record_id,version,fields,author)
                select id,1,'{"note":"Called the customer"}'::jsonb,'test' from added
            """,
            )
        chains[key] = timed(request, stack, "chain")
    return chains[key]
