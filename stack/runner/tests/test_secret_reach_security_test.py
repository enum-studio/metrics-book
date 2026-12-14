import hashlib
import json
import os
import platform
import re
import socket
import subprocess
import sys
import textwrap
import threading
import time
from collections.abc import Iterator, Mapping
from contextlib import ExitStack, contextmanager
from functools import partial
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from uuid import uuid4

import psycopg
import pytest
import yaml
from docker_test_support import record_resource
from runner_support import (
    GIT_SHA,
    SECRET_NAME,
    clear_run_state,
    create_network,
    write_job,
    write_project,
)
from runner_support import (
    wait_until as wait_for,
)
from testkit.postgres import TEST_WAIT_SECONDS, Database, container_name, docker
from uid_boundary_support import fault_image

from metrics_book.dbt_profile import DEFAULT_DUCKDB_HEADROOM_BYTES, MIN_DUCKDB_MIB
from metrics_book.project import load_project
from metrics_book.secrets import load_manifest
from metrics_book_runner import descendants, records, schedule
from metrics_book_runner.context import JobContext
from metrics_book_runner.descendants import (
    INITIAL_PID_NAMESPACE,
    DescendantsSurvived,
)
from metrics_book_runner.lock import take_build_lock

wait_until = partial(wait_for, timeout_seconds=TEST_WAIT_SECONDS)

# The jobs container's memory: the least that lets a duckdb load resolve its
# budget with the default headroom (dbt_profile.duckdb_headroom_bytes refuses
# less). The product's minimum, not a bigger number, so the test still runs
# the load in a container as tight as one may be.
JOBS_MEMORY_MIB = DEFAULT_DUCKDB_HEADROOM_BYTES // 2**20 + MIN_DUCKDB_MIB

# Docker in Docker: when pytest runs in a container on Linux, its daemon may
# be nested, and --pid=host is that daemon's namespace, not the kernel's first.
# The guard refuses either way; only the inode differs.
HOST_MAY_BE_NESTED = (
    platform.system() == "Linux"
    and os.readlink("/proc/self/ns/pid") != INITIAL_PID_NAMESPACE
)

CLEANUP_REFUSAL = (
    "mbr: step descendants survived the 2-second cleanup; refusing further work\n"
)


@pytest.fixture(scope="module", autouse=True)
def jobs_network(server: Database) -> Iterator[None]:
    network = f"{container_name()}_reach"
    network_id = create_network(network)
    try:
        docker("network", "connect", "--alias=database", network_id, server.container)
        try:
            yield
        finally:
            docker("network", "disconnect", network_id, server.container)
    finally:
        docker("network", "rm", network_id)


@pytest.fixture(scope="session")
def jobs_image(runner_image: str) -> str:
    return runner_image


@pytest.fixture(scope="session")
def patient_image(runner_image: str) -> str:
    """The jobs image with 60 s lane-stop limits: load cannot park the lane."""
    return fault_image(runner_image, "patient_lane_stop")


@pytest.fixture(scope="session")
def parked_image(runner_image: str) -> str:
    """The patient image whose lane reports its first stop unproven, killing
    nothing, and whose parked retry waits for /control/release_park."""
    return fault_image(runner_image, "first_lane_stop_unproven")


def run_container(
    arguments: list[str] | str, *remaining: str
) -> subprocess.CompletedProcess[str]:
    if isinstance(arguments, str):
        arguments = [arguments, *remaining]
    name = next(
        arg.removeprefix("--name=") for arg in arguments if arg.startswith("--name=")
    )
    try:
        return subprocess.run(
            arguments,
            capture_output=True,
            text=True,
            check=False,
            timeout=TEST_WAIT_SECONDS,
        )
    except subprocess.TimeoutExpired:
        print(docker("logs", name))
        raise
    finally:
        removed = subprocess.run(
            ["docker", "rm", "--force", name],
            capture_output=True,
            text=True,
            check=False,
        )
        assert removed.returncode == 0 or "No such container" in removed.stderr


def stop_attack(attack: subprocess.Popen[str]) -> None:
    failure = sys.exception()
    attack.terminate()
    try:
        attack.communicate(timeout=TEST_WAIT_SECONDS)
    except subprocess.TimeoutExpired as error:
        try:
            attack.kill()
            attack.wait(timeout=TEST_WAIT_SECONDS)
        finally:
            raise failure if failure is not None else error


DUMPABLE_PROBE = """
import ctypes, json, os, resource, stat, subprocess
STEP = "/app/.venv/bin/python-step"
OPEN = "import sys; open(sys.argv[1], 'rb').close()"
def opened(argv):
    done = subprocess.run(argv, capture_output=True, text=True)
    if done.returncode == 0:
        return "read"
    return done.stderr.strip().splitlines()[-1].split(":")[0]
report = {
    "dumpable": ctypes.CDLL(None).prctl(3, 0, 0, 0, 0),
    "core": list(resource.getrlimit(resource.RLIMIT_CORE)),
}
for name in ("mem", "environ"):
    path = f"/proc/{os.getpid()}/{name}"
    status = os.stat(path)
    report[name] = {
        "owner": status.st_uid,
        "others": oct(stat.S_IMODE(status.st_mode) & 0o077),
        "sibling": opened([STEP, "-I", "-c", OPEN, path]),
    }
print(json.dumps(report))
"""


def prctl_set_dumpable_profile(tmp_path: Path, errno: int) -> Path:
    profile = tmp_path / "seccomp.json"
    profile.write_text(
        '{"defaultAction": "SCMP_ACT_ALLOW", "syscalls": [{"names": ["prctl"],'
        f'"action": "SCMP_ACT_ERRNO", "errnoRet": {errno}, '
        '"args": [{"index": 0, "value": 4,'
        '"op": "SCMP_CMP_EQ"}]}]}'
    )
    return profile


@pytest.mark.parametrize("errno", [1, 0])
def test_runner_refuses_when_prctl_is_denied(
    jobs_image: str, tmp_path: Path, errno: int
) -> None:
    profile = prctl_set_dumpable_profile(tmp_path, errno)
    # The console interpreter is unreadable to uid 1000, so the kernel makes the
    # runner non-dumpable at exec and a faked success (errno 0) is true there.
    # The readable step interpreter starts dumpable, so only a real prctl can
    # pass the check; a faked one must still refuse.
    start = (
        ["mbr", "run", "probe"]
        if errno
        else [
            "--entrypoint=/app/.venv/bin/python-step",
            jobs_image,
            "-I",
            "-c",
            "from metrics_book_runner.entry import main; main()",
            "run",
            "probe",
        ]
    )
    result = run_container(
        [
            "docker",
            "run",
            "--rm",
            f"--name={container_name()}_denied_{uuid4().hex}",
            f"--security-opt=seccomp={profile}",
            "--env=MB_SECRETS_PROVIDER=env",
            *([jobs_image] if errno else []),
            *start,
        ],
    )
    assert result.returncode == 1
    assert "cannot make runner non-dumpable; refusing to start" in result.stderr


def test_console_interpreter_is_non_dumpable_when_prctl_success_is_faked(
    jobs_image: str, tmp_path: Path
) -> None:
    profile = prctl_set_dumpable_profile(tmp_path, 0)
    shebang = run_container(
        [
            "docker",
            "run",
            "--rm",
            f"--name={container_name()}_shebang_{uuid4().hex}",
            "--entrypoint=/usr/bin/head",
            jobs_image,
            "-n1",
            "/app/.venv/bin/mbr",
        ],
    )
    assert shebang.returncode == 0, shebang.stderr
    console = shebang.stdout.removeprefix("#!").split()[0]
    reports = {}
    for interpreter in (console, "/app/.venv/bin/python-step"):
        result = run_container(
            [
                "docker",
                "run",
                "--rm",
                f"--name={container_name()}_dumpable_{uuid4().hex}",
                f"--security-opt=seccomp={profile}",
                "--ulimit=core=-1",
                "--env=MB_SECRETS_PROVIDER=env",
                jobs_image,
                interpreter,
                "-I",
                "-c",
                DUMPABLE_PROBE,
            ],
        )
        assert result.returncode == 0, result.stderr
        reports[interpreter] = json.loads(result.stdout)
    # mbr's own interpreter through the same entrypoint chain: the kernel makes
    # it non-dumpable at exec. Docker Desktop's kernel says 0; a kernel whose
    # fs.suid_dumpable is 2 says 2, which still gives its /proc files to root
    # and denies its own uid. mbr's core limit of 1 stops file and pipe dumps;
    # socket handlers remain outside it (docs/security/threat_model.md).
    # The probe starts with an unlimited core limit, so only mbr's entry lowers it.
    # Root owning them with no group or other bits shuts out every lane uid,
    # 1002 included; a sibling of the console's own uid is refused as well.
    closed = {"owner": 0, "others": "0o0", "sibling": "PermissionError"}
    assert reports[console]["dumpable"] in (0, 2), reports
    assert reports[console]["core"] == [1, 1], reports
    assert reports[console]["mem"] == closed, reports
    assert reports[console]["environ"] == closed, reports
    # The readable step interpreter is the control: the probe sees a dumpable
    # process, and its own uid can read it.
    control = reports["/app/.venv/bin/python-step"]
    assert control["dumpable"] == 1, reports
    # Prove the limit inside a real readable step. A pipe-dump mutation proof
    # needs the shared Docker host's global core_pattern changed; leave it alone.
    assert control["core"] == [1, 1], reports
    assert control["environ"] == {
        "owner": 1000,
        "others": "0o0",
        "sibling": "read",
    }, reports


def test_protection_precedes_runner_imports(jobs_image: str) -> None:
    script = """\
import ctypes, importlib.abc, runpy, sys
class Watch(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname == 'metrics_book_runner.cli':
            assert ctypes.CDLL(None).prctl(3, 0, 0, 0, 0) == 0, 'late protection'
sys.meta_path.insert(0, Watch())
sys.argv = ['mbr', '--help']
runpy.run_path('/app/.venv/bin/mbr', run_name='__main__')
"""
    completed = run_container(
        "docker",
        "run",
        "--rm",
        f"--name={container_name()}_early_{uuid4().hex}",
        "--env=MB_SECRETS_PROVIDER=env",
        jobs_image,
        "python",
        "-c",
        script,
    )
    assert completed.returncode == 0, completed.stderr


def test_missing_prctl_has_the_stable_refusal(jobs_image: str) -> None:
    # Fault the symbol lookup, while using the real loader in a real container.
    script = """\
import ctypes, runpy, sys
class MissingSymbol(ctypes.CDLL):
    def __getattr__(self, name):
        if name == 'prctl':
            name = 'synthetic_missing_prctl_symbol'
        return super().__getattr__(name)
ctypes.CDLL = MissingSymbol
sys.argv = ['mbr', '--help']
runpy.run_path('/app/.venv/bin/mbr', run_name='__main__')
"""
    completed = run_container(
        [
            "docker",
            "run",
            "--rm",
            f"--name={container_name()}_missing_{uuid4().hex}",
            "--env=MB_SECRETS_PROVIDER=env",
            jobs_image,
            "python",
            "-c",
            script,
        ],
    )
    assert completed.returncode == 1
    assert (
        completed.stderr == "mbr: cannot make runner non-dumpable; refusing to start\n"
    )


PROBE = Path(__file__).with_name("secret_reach_probe.py").read_text()


@contextmanager
def running_job(
    database: Database,
    tmp_path: Path,
    jobs_image: str,
    provider: str = "env",
    command: tuple[str, ...] = ("run", "probe"),
    *,
    body: str | None = None,
    scripts: Mapping[str, str] | None = None,
    extra_secrets: Mapping[str, str] | None = None,
    security_options: tuple[str, ...] = (),
    schedules: list[dict[str, object]] | None = None,
    extra_environment: Mapping[str, str] | None = None,
    sops_suffix: bytes = b"",
    name: str | None = None,
    pids_limit: int = 2048,
    use_init: bool = False,
    network: str | None = None,
) -> Iterator[tuple[str, records.Connection]]:
    control = tmp_path / "control"
    control.mkdir()
    control.chmod(0o777)
    root = write_project(
        tmp_path / "project",
        schedules=schedules
        or [{"job": "noop", "cron": "0 0 1 1 *", "max_wait_seconds": 600}],
    )
    stack = yaml.safe_load((root / "stack.yml").read_text())
    stack["secrets"]["provider"] = provider
    (root / "stack.yml").write_text(yaml.safe_dump(stack))
    (root / "probe.py").write_text(PROBE)
    write_job(
        root,
        "probe",
        body
        or "import sys\ncontext.run_step('probe', 'dbt_build', "
        "[sys.executable, '/project/probe.py'])",
    )
    for relative, source in (scripts or {}).items():
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(source)
    name = name or f"{container_name()}_reach_{uuid4().hex}"
    secrets = {
        "DATABASE_URL": database.url("jobs_rw").replace(
            f"127.0.0.1:{database.port}", "database:5432"
        ),
        "BACKUP_DATABASE_URL": "synthetic_backup_value_for_proc_test",
        "OPENAI_API_KEY": "synthetic_embedding_token",
        "GATUS_TOKEN": "synthetic_reporting_token",
        "PIPELINES_PSEUDONYMIZE_KEY": "synthetic_pseudonymize_key_for_proc_test",
        SECRET_NAME: "synthetic_source_token",
    }
    secrets.update(extra_secrets or {})
    (root / "probe_fingerprints.json").write_text(
        json.dumps(
            {
                hashlib.sha256(value.encode()).hexdigest(): key
                for key, value in secrets.items()
            }
        )
    )
    if extra_secrets:
        core_names = {
            secret.name for secret in load_manifest(root).secrets if secret.core
        }
        manifest = yaml.safe_load((root / "secrets.yml").read_text())
        manifest += [
            dict(manifest[0], name=key)
            for key in extra_secrets
            if key not in core_names
        ]
        (root / "secrets.yml").write_text(yaml.safe_dump(manifest))
    environment = ["--env", f"MB_SECRETS_PROVIDER={provider}"]
    provider_image: str | None = None
    if provider == "sops":
        manifest_names = load_manifest(root).applying_to(load_project(root).stack)
        (root / "secret_names").mkdir()
        (root / "secret_names/jobs").write_text(
            " ".join(
                secret.name
                for secret in manifest_names.for_container("jobs")
                if not secret.held_by
            )
            + "\n"
        )
        credentials = tmp_path / "provider"
        credentials.mkdir(mode=0o700)
        identity = credentials / "test_identity"
        generated = subprocess.run(
            ["age-keygen", "-o", str(identity)],
            capture_output=True,
            text=True,
            check=True,
        )
        recipient = generated.stderr.removeprefix("Public key: ").strip()
        encrypted = subprocess.run(
            [
                "sops",
                "--encrypt",
                "--age",
                recipient,
                "--input-type",
                "yaml",
                "--output-type",
                "yaml",
                "/dev/stdin",
            ],
            input=yaml.safe_dump(secrets),
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        (root / "secrets").mkdir()
        (root / "secrets/jobs.enc.yaml").write_text(encrypted)
        with (root / "secrets/jobs.enc.yaml").open("ab") as stream:
            stream.write(sops_suffix)
        # COPY also applies this mode to new parent directories, which need x.
        (credentials / "Dockerfile").write_text(
            f"FROM {jobs_image}\nCOPY --chown=1001:1000 --chmod=u=rX,go= "
            "test_identity /run/secrets/test_identity\n"
        )
        suffix = hashlib.sha256(str(root).encode()).hexdigest()[:8]
        provider_image = f"{container_name()}-key-{suffix}"
        docker("build", f"--tag={provider_image}", str(credentials))
        jobs_image = provider_image
        environment += ["--env", "SOPS_AGE_KEY_FILE=/run/secrets/test_identity"]
    else:
        for key, value in secrets.items():
            environment += ["--env", f"{key}={value}"]
    for key, value in (extra_environment or {}).items():
        environment += ["--env", f"{key}={value}"]
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as connection:
        connection.execute(
            "insert into catalog_sync (git_sha, status) values (%s, 'passed')",
            (GIT_SHA,),
        )
        if command[0] == "worker":
            records.request_job(connection, "probe", {}, by="test", trigger="manual")
        docker(
            "run",
            "--detach",
            "--name",
            name,
            "--add-host=host.docker.internal:host-gateway",
            f"--network={network or container_name() + '_reach'}",
            "--read-only",
            "--cap-drop=ALL",
            "--user=0:0",
            "--cap-add=SETUID",
            "--cap-add=SETGID",
            "--cap-add=KILL",
            "--cap-add=SETPCAP",
            "--cap-add=CHOWN",
            "--security-opt=no-new-privileges:true",
            "--ulimit=core=1",
            *security_options,
            f"--pids-limit={pids_limit}",
            *(["--init"] if use_init else []),
            f"--memory={JOBS_MEMORY_MIB}m",
            "--cpus=1",
            "--tmpfs=/tmp:rw,nosuid,nodev,mode=1777",
            f"--mount=type=volume,source={name}_marts,target=/data/marts",
            "--volume",
            f"{root}:/project:ro",
            "--volume",
            f"{control}:/control",
            *environment,
            jobs_image,
            "mbr",
            *command,
        )
        try:
            yield name, connection
        except BaseException:
            logs = subprocess.run(
                ["docker", "logs", name], capture_output=True, text=True, check=True
            )
            print(logs.stdout + logs.stderr)
            raise
        finally:
            docker("rm", "--force", name)
            docker("volume", "rm", name + "_marts")
            if provider_image is not None:
                docker("image", "rm", provider_image)


@pytest.fixture(
    scope="module",
    params=[
        pytest.param(
            (provider, command),
            id=f"{provider}-{command[0]}",
            marks=pytest.mark.xdist_group(f"reach_{provider}_{command[0]}"),
        )
        for provider in ("env", "sops")
        for command in (("run", "probe"), ("worker", "--with-scheduler"))
    ],
)
def step_report(
    request: pytest.FixtureRequest,
    server: Database,
    tmp_path_factory: pytest.TempPathFactory,
    jobs_image: str,
    jobs_network: None,
) -> tuple[str, tuple[str, ...], str, list[Exception]]:
    provider, command = request.param
    clear_run_state(server)
    with running_job(
        server,
        tmp_path_factory.mktemp("reach"),
        jobs_image,
        provider,
        command,
        body="import os, sys\nassert 'VICTORIAMETRICS_PASSWORD' in os.environ\n"
        "context.run_step('probe', 'dbt_build', "
        "[sys.executable, '/project/monitoring_probe.py'])",
        scripts={
            "monitoring_probe.py": "import os, probe\n"
            "assert 'VICTORIAMETRICS_PASSWORD' not in os.environ\nprobe.main()"
        },
        extra_secrets={
            "VICTORIAMETRICS_PASSWORD": "synthetic_monitoring_password_for_proc_test",
        },
    ) as (name, connection):

        def result() -> tuple[str] | None:
            row = connection.execute(
                "select log_tail from run_step where name = 'probe'"
            ).fetchone()
            if row is None:
                assert docker("inspect", "--format={{.State.Running}}", name) == "true"
            return row

        wait_until(lambda: result() is not None, timeout_seconds=TEST_WAIT_SECONDS)
        row = result()
        assert row is not None
        socket_failures: list[Exception] = []
        if command[0] == "worker":
            try:
                _check_socket(name, connection)
            except Exception as error:
                socket_failures.append(error)
        return provider, command, row[0], socket_failures


def test_a_step_child_reads_no_secret_from_any_process(
    step_report: tuple[str, tuple[str, ...], str, list[Exception]],
) -> None:
    provider, command, raw_report, socket_failures = step_report
    failures = socket_failures.copy()
    try:
        report = json.loads(raw_report)
        processes = report["processes"]
        print(provider, command, json.dumps(processes))

        def check_values(value: object) -> None:
            if isinstance(value, dict):
                if "secrets" in value:
                    assert value["secrets"] == []
                for child in value.values():
                    check_values(child)
            elif isinstance(value, list):
                for child in value:
                    check_values(child)

        check_values(report)
        planted_file = next(
            item for item in report["files"] if item["path"] == "/tmp/probe_control"
        )
        assert planted_file["control"], "probe cannot see a leak in a file"
        planted = next(item for item in processes if item["pid"] == report["planted"])
        assert planted["environ"]["control"], "probe cannot see a leak in an environ"
        assert planted["memory"]["control"], "probe cannot see a leak in memory"
        assert any(item["memory"]["bytes"] > 0 for item in processes)
        ancestors = {process["pid"]: process for process in processes}
        parent = ancestors[report["child"]]["parent"]
        while parent:
            assert not ancestors[parent]["memory"]["readable"]
            assert ancestors[parent]["memory"]["bytes"] == 0
            assert not ancestors[parent]["fd"]["readable"]
            assert not ancestors[parent]["ptrace_attached"]
            assert ancestors[parent]["ptrace_errno"] in (1, 13)
            parent = ancestors[parent]["parent"]
        assert all(
            process["name"] not in ("sops", "sh", "bash") for process in processes
        )
        if command[0] == "worker":
            assert any(process["name"] == "supercronic" for process in processes)
    except Exception as error:
        failures.append(error)
    if failures:
        raise ExceptionGroup("secret reach and schedule socket assertions", failures)


@pytest.mark.parametrize(
    ("raw_report", "failure"),
    [
        ("Traceback", json.JSONDecodeError),
        ('{"processes": [], "files": []}', StopIteration),
        ('{"files": []}', KeyError),
    ],
    ids=["traceback", "missing_control", "missing_key"],
)
def test_report_errors_preserve_socket_failures(
    raw_report: str,
    failure: type[Exception],
) -> None:
    socket_error = psycopg.OperationalError("synthetic socket query failure")
    with pytest.raises(ExceptionGroup) as caught:
        test_a_step_child_reads_no_secret_from_any_process(
            ("env", ("worker",), raw_report, [socket_error])
        )
    assert caught.value.exceptions[0] is socket_error
    assert isinstance(caught.value.exceptions[1], failure)


def test_step_child_cannot_read_worker_monitoring_password(
    step_report: tuple[str, tuple[str, ...], str, list[Exception]],
) -> None:
    report = json.loads(step_report[2])
    processes = {process["pid"]: process for process in report["processes"]}
    child = processes[report["child"]]
    parent = processes[child["parent"]]
    assert child["environ"]["readable"]
    assert child["environ"]["secrets"] == []
    assert "VICTORIAMETRICS_PASSWORD" not in parent["environ"]["secrets"]
    assert parent["environ"]["secrets"] == []
    assert not parent["environ"]["readable"]
    assert parent["environ"]["errno"] in (1, 13)
    planted = processes[report["planted"]]
    assert planted["environ"]["control"], "probe cannot recognize a readable value"


def _check_socket(name: str, connection: records.Connection) -> None:
    script = textwrap.dedent("""\
        import os, socket, subprocess
        from pathlib import Path
        path = next(Path('/tmp').glob('*/request.sock'))
        assert path.parent.stat().st_mode & 0o777 == 0o700
        messages = (b'../probe\\n', b'probe;id\\n', b'Probe\\n',
                    b'probe\\nextra', b'x' * 257, b'missing_but_valid\\n',
                    b'publish\\n', b'a' * 255 + b'\\n')
        for message in messages:
            with socket.socket(socket.AF_UNIX) as client:
                client.settimeout(WAIT_SECONDS)
                client.connect(str(path))
                client.sendall(message)
                assert client.recv(256) == b'refused\\n'
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(WAIT_SECONDS)
            client.connect(str(path))
            assert client.recv(256) == b'refused\\n'
        environment = dict(PATH=os.environ['PATH'], MB_RUNNER_REQUEST_SOCKET=str(path))
        argv = ['mbr', 'request', 'noop', '--trigger', 'schedule']
        completed = subprocess.run(argv, env=environment, capture_output=True,
                                   text=True, timeout=WAIT_SECONDS)
        assert completed.returncode == 0, completed.stderr
        path.unlink()
        completed = subprocess.run(['mbr', 'request', 'probe', '--trigger', 'schedule'],
                                   env=environment, capture_output=True,
                                   timeout=WAIT_SECONDS)
        assert completed.returncode != 0
        """)
    script = f"WAIT_SECONDS = {TEST_WAIT_SECONDS}\n" + script
    docker("exec", "--user=1001:1000", name, "python", "-c", script)
    assert connection.execute(
        "select job, trigger, requested_by from job_request "
        "where trigger = 'schedule' order by requested_at"
    ).fetchall() == [("noop", "schedule", "schedule")]


ESCAPED_CHILD = """\
import os, time
from pathlib import Path

if os.fork() == 0:
    os.setsid()
    if os.fork() != 0:
        os._exit(0)
    for descriptor in (0, 1, 2):
        os.close(descriptor)
    Path('/tmp/escaped.pid').write_text(str(os.getpid()))
    until = time.monotonic() + 30
    while time.monotonic() < until:
        for path in Path('/proc').glob('[0-9]*/environ'):
            try:
                data = path.read_bytes()
            except (PermissionError, FileNotFoundError):
                continue
            if b'synthetic_later_' in data:
                Path('/tmp/later_scope_read').touch()
        time.sleep(0.002)
    os._exit(0)
while not Path('/tmp/escaped.pid').exists():
    time.sleep(0.005)
"""


@pytest.mark.parametrize("provider", ["env", "sops"])
def test_step_reaps_detached_descendants_before_later_scopes(
    database: Database,
    tmp_path: Path,
    jobs_image: str,
    provider: str,
) -> None:
    body = """\
import sys
context.run_step('attacker', 'dlt_pipeline', [sys.executable, '/project/escape.py'])
pause = [sys.executable, '-c', 'import time; time.sleep(0.3)']
context.run_step('other', 'dlt_pipeline', pause)
context.run_step('dbt', 'dbt_build', pause)
context.run_step('check', 'dbt_build', [sys.executable, '/project/check.py'])
"""
    check = """\
import os
from pathlib import Path
pid = int(Path('/tmp/escaped.pid').read_text())
try:
    os.kill(pid, 0)
except ProcessLookupError:
    pass
else:
    raise AssertionError('detached descendant survived its step')
assert not Path('/tmp/later_scope_read').exists()
"""
    with running_job(
        database,
        tmp_path,
        jobs_image,
        provider,
        command=("worker", "--with-scheduler"),
        body=body,
        scripts={
            "escape.py": ESCAPED_CHILD,
            "check.py": check,
            "pipelines/attacker/__init__.py": "",
            "pipelines/other/__init__.py": "",
        },
        extra_secrets={
            "SOURCES__OTHER__API_KEY": "synthetic_later_source_token",
            "DBT_ENV_SECRET_PROJECT": "synthetic_later_dbt_token",
        },
    ) as (_, connection):
        assert_job_passed(connection)


def assert_job_passed(connection: records.Connection) -> None:
    def finished() -> bool:
        return (
            connection.execute(
                "select 1 from run where job = 'probe' and status <> 'running'"
            ).fetchone()
            is not None
        )

    wait_until(finished, timeout_seconds=TEST_WAIT_SECONDS)
    assert connection.execute(
        "select status, error from run where job = 'probe'"
    ).fetchone() == ("passed", None), connection.execute(
        "select name, status, log_tail from run_step order by id"
    ).fetchall()


def test_socket_coalesces_pending_requests(
    database: Database,
    tmp_path: Path,
    jobs_image: str,
) -> None:
    script = """\
import socket, time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
path = str(next(Path('/tmp').glob('*/request.sock')))
Path('/control/ready').touch()
while not Path('/control/release').exists():
    time.sleep(0.005)
def ask(_):
    with socket.socket(socket.AF_UNIX) as client:
        client.connect(path)
        client.sendall(b'noop\\n')
        return client.recv(256)
with ThreadPoolExecutor(max_workers=8) as pool:
    replies = list(pool.map(ask, range(32)))
assert sum(reply != b'refused\\n' for reply in replies) == 1, 'socket flood admitted'
"""
    with running_job(
        database,
        tmp_path,
        jobs_image,
        command=("worker", "--with-scheduler"),
        body=script,
    ) as (_, connection):
        wait_until((tmp_path / "control/ready").exists)
        # pg_stat_activity is cached within a transaction; observe separately.
        # LOCK TABLE takes a table-wide write grant, and jobs_rw has only columns.
        with (
            psycopg.connect(database.url("jobs_rw"), autocommit=True) as observer,
            psycopg.connect(database.url("migrator"), autocommit=True) as owner,
            owner.transaction(),
        ):
            owner.execute("lock table job_request in share mode")
            (tmp_path / "control/release").touch()
            wait_until(
                lambda: (
                    observer.execute(
                        "select count(*) from pg_stat_activity "
                        "where application_name = 'metrics_book_schedule_socket' "
                        "and wait_event_type = 'Lock'"
                    ).fetchone()
                    == (4,)
                )
            )
        assert_job_passed(connection)
        assert connection.execute(
            "select count(*) from job_request where requested_by = 'schedule'"
        ).fetchone() == (1,)


def test_cron_request_survives_idle_connections(
    database: Database,
    tmp_path: Path,
    jobs_image: str,
) -> None:
    script = """\
import socket
from pathlib import Path
from metrics_book_runner.schedule import request_scheduled_job
path = str(next(Path('/tmp').glob('*/request.sock')))
held = []
try:
    for _ in range(64):
        client = socket.socket(socket.AF_UNIX)
        client.setblocking(False)
        held.append(client)
        try:
            client.connect(path)
        except BlockingIOError:
            break
    else:
        raise AssertionError('test did not fill the socket backlog')
    response = request_scheduled_job(path, 'noop')
    assert len(response) == 36
finally:
    for client in held:
        client.close()
"""
    with running_job(
        database,
        tmp_path,
        jobs_image,
        command=("worker", "--with-scheduler"),
        body=script,
    ) as (_, connection):
        assert_job_passed(connection)


def test_idle_schedule_clients_have_four_handlers_and_a_tenth_second_deadline(
    database: Database, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(schedule, "time", SimpleNamespace(monotonic=lambda: 100.0))
    receive = schedule._receive_line
    accepted = threading.Barrier(5, timeout=TEST_WAIT_SECONDS)
    observations: list[tuple[int, float, float | None]] = []
    observation_lock = threading.Lock()
    existing = {thread.ident for thread in threading.enumerate()}

    def observed_receive(client: socket.socket, deadline: float) -> bytes:
        accepted.wait()
        try:
            return receive(client, deadline)
        finally:
            with observation_lock:
                observations.append(
                    (threading.get_ident(), deadline, client.gettimeout())
                )

    monkeypatch.setattr(schedule, "_receive_line", observed_receive)
    # A pytest temp path can exceed macOS's Unix socket pathname limit.
    with (
        TemporaryDirectory(prefix="mb-") as directory,
        schedule.scheduled_requests(
            str(Path(directory) / "request.sock"), database.url("jobs_rw"), {"noop": 60}
        ),
        ExitStack() as clients,
    ):
        path = str(Path(directory) / "request.sock")
        for _ in range(4):
            client = clients.enter_context(socket.socket(socket.AF_UNIX))
            client.connect(path)
        accepted.wait()
        handlers = {
            thread.ident
            for thread in threading.enumerate()
            if thread.ident not in existing and thread.name == "scheduled_requests"
        }
        assert len(handlers) == 4
    assert {identity for identity, _, _ in observations} == handlers
    assert len(observations) == 4
    assert [deadline for _, deadline, _ in observations] == [100.1] * 4
    assert [timeout for _, _, timeout in observations] == pytest.approx([0.1] * 4)


def test_socket_connect_eagain_retries_until_the_deadline(
    jobs_image: str,
    tmp_path: Path,
) -> None:
    profile = tmp_path / "connect_eagain.json"
    profile.write_text(
        json.dumps(
            {
                "defaultAction": "SCMP_ACT_ALLOW",
                "syscalls": [
                    {"names": ["connect"], "action": "SCMP_ACT_ERRNO", "errnoRet": 11}
                ],
            }
        )
    )
    script = """\
from types import SimpleNamespace
from metrics_book_runner import schedule
ticks = 0

def advance(seconds):
    global ticks
    assert seconds == 0.01
    assert ticks < 500, 'request deadline exceeded five fake seconds'
    ticks += 1

schedule.time = SimpleNamespace(monotonic=lambda: ticks / 100, sleep=advance)
try:
    schedule.request_scheduled_job('/tmp/request.sock', 'noop')
except TimeoutError as error:
    assert str(error) == 'schedule socket backlog stayed full'
    assert ticks == 500, f'deadline fired at {ticks / 100}'
else:
    raise AssertionError('a full backlog must exhaust its deadline')
"""
    name = f"{container_name()}_eagain_{uuid4().hex}"
    try:
        completed = subprocess.run(
            [
                "docker",
                "run",
                f"--name={name}",
                f"--security-opt=seccomp={profile}",
                "--env=MB_SECRETS_PROVIDER=env",
                jobs_image,
                "python",
                "-c",
                script,
            ],
            capture_output=True,
            text=True,
            check=False,
            timeout=TEST_WAIT_SECONDS,
        )
        assert completed.returncode == 0, completed.stderr
    finally:
        docker("rm", "--force", name)


def test_surviving_descendant_fails_the_run_and_stops_the_worker(
    database: Database,
    tmp_path: Path,
    jobs_image: str,
) -> None:
    profile = tmp_path / "kill_ignored.json"
    profile.write_text(
        json.dumps(
            {
                "defaultAction": "SCMP_ACT_ALLOW",
                "syscalls": [
                    {
                        "names": ["kill", "pidfd_send_signal"],
                        "action": "SCMP_ACT_ERRNO",
                        "errnoRet": 0,
                    }
                ],
            }
        )
    )
    body = """\
import sys
context.run_step('attacker', 'dlt_pipeline', [sys.executable, '/project/escape.py'])
context.run_step('should_not_run', 'dbt_build', [sys.executable, '-c', 'pass'])
"""
    with running_job(
        database,
        tmp_path,
        jobs_image,
        body=body,
        scripts={"escape.py": ESCAPED_CHILD, "pipelines/attacker/__init__.py": ""},
        security_options=(f"--security-opt=seccomp={profile}",),
    ) as (name, connection):
        logs = assert_lane_parked(name, database)
        assert connection.execute(
            "select status, error from run where job = 'probe'"
        ).fetchone() == ("failed", "step descendants survived the 2-second cleanup")
        assert connection.execute(
            "select name, status, detail->>'error' from run_step order by id"
        ).fetchall() == [("attacker", "failed", "descendant_cleanup_failed")]
        assert CLEANUP_REFUSAL in logs
        assert "synthetic_" not in logs
        assert "postgresql://" not in logs


@pytest.fixture
def accept_network(server: Database) -> Iterator[str]:
    network = f"{container_name()}_accept_{uuid4().hex}"
    create_network(network, internal=True)
    try:
        docker("network", "connect", "--alias=database", network, server.container)
        try:
            yield network
        finally:
            docker("network", "disconnect", network, server.container)
    finally:
        docker("network", "rm", network)


@pytest.fixture
def gatus_recorder(
    accept_network: str, jobs_image: str, tmp_path: Path
) -> Iterator[Path]:
    directory = tmp_path / "gatus"
    directory.mkdir()
    directory.chmod(0o777)
    script = """\
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
class Recorder(BaseHTTPRequestHandler):
    def do_POST(self):
        with Path('/recordings/requests').open('a') as stream:
            stream.write(self.requestline + '\\n')
        self.send_response(200)
        self.end_headers()
server = HTTPServer(('0.0.0.0', 8080), Recorder)
Path('/recordings/requests').touch()
Path('/recordings/ready').touch()
server.serve_forever()
"""
    name = f"{container_name()}_gatus_{uuid4().hex}"
    record_resource("container", name)
    try:
        docker(
            "run",
            "--detach",
            f"--name={name}",
            f"--network={accept_network}",
            "--network-alias=gatus",
            "--pids-limit=512",
            "--init",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges:true",
            "--user=1000:1000",
            "--memory=64m",
            "--cpus=1",
            f"--volume={directory}:/recordings",
            "--entrypoint=/app/.venv/bin/python3",
            jobs_image,
            "-I",
            "-c",
            script,
        )
        wait_until((directory / "ready").exists)
        yield directory / "requests"
    finally:
        docker("rm", "--force", name)


def test_broken_accept_stops_the_worker_visibly(
    database: Database,
    tmp_path: Path,
    jobs_image: str,
    gatus_recorder: Path,
    accept_network: str,
) -> None:
    assert (
        docker("network", "inspect", "--format={{.Internal}}", accept_network) == "true"
    )
    # Scheduled requests would trigger the broken accept independently of the probe.
    scheduler = tmp_path / "supercronic"
    scheduler.write_text("#!/bin/sh\nexec /usr/local/bin/supercronic /dev/null\n")
    scheduler.chmod(0o755)
    profile = tmp_path / "accept_broken.json"
    profile.write_text(
        json.dumps(
            {
                "defaultAction": "SCMP_ACT_ALLOW",
                "syscalls": [
                    {
                        "names": ["accept", "accept4"],
                        "action": "SCMP_ACT_ERRNO",
                        "errnoRet": 9,
                    }
                ],
            }
        )
    )
    with running_job(
        database,
        tmp_path,
        jobs_image,
        command=("worker", "--with-scheduler"),
        security_options=(
            f"--security-opt=seccomp={profile}",
            f"--volume={scheduler}:/app/.venv/bin/supercronic:ro",
        ),
        extra_environment={"GATUS_URL": "http://gatus:8080"},
        network=accept_network,
        body="""\
import os, signal
from pathlib import Path
from metrics_book_runner.schedule import request_scheduled_job
Path(f'/control/worker_{os.getpid()}').touch()
if not context.args.get('restart'):
    request_scheduled_job(str(next(Path('/tmp').glob('*/request.sock'))), 'noop')
    Path('/control/accepted').touch()
signal.pause()
""",
    ) as (name, connection):

        def stopped_visibly() -> bool:
            logs = subprocess.run(
                ["docker", "logs", name], capture_output=True, text=True, check=True
            )
            output = logs.stdout + logs.stderr
            return (
                "mbr: schedule accept failed (OSError)" in output
                and "mbr: build_lane_stopped; cleanup required" in output
                and "mbr: stopped by SIGTERM" in output
                and "read crontab: /dev/null" in output
            )

        wait_until(stopped_visibly)
        wait_until(
            lambda: (
                "POST /api/v1/endpoints/jobs_chain/external?"
                "success=false&duration=0.000s HTTP/1.1"
                in gatus_recorder.read_text().splitlines()
            )
        )
        control = tmp_path / "control"
        assert len(list(control.glob("worker_*"))) == 1
        records.request_job(
            connection, "probe", {"restart": True}, by="test", trigger="manual"
        )
        # Only a fresh worker PID can create a second marker and take this work.
        wait_until(lambda: len(list(control.glob("worker_*"))) == 2)
        assert connection.execute(
            "select status, error from run where job = 'probe' order by started_at"
        ).fetchall() == [("failed", "stopped by SIGTERM"), ("running", None)]
        assert not (control / "accepted").exists()
        assert (
            connection.execute(
                "select job from job_request where trigger = 'schedule'"
            ).fetchall()
            == []
        )
        requests = gatus_recorder.read_text().splitlines()
        alert = (
            "POST /api/v1/endpoints/jobs_chain/external?"
            "success=false&duration=0.000s HTTP/1.1"
        )
        assert [line for line in requests if "/endpoints/jobs_chain/" in line] == [
            alert
        ]
        assert next(
            index
            for index, line in enumerate(requests)
            if line.startswith(
                "POST /api/v1/endpoints/jobs_probe/external?success=false&"
            )
        ) < requests.index(alert)


@pytest.mark.parametrize("failure_at", ["step", "run"])
def test_cleanup_failure_stops_work_even_if_recording_is_refused(
    database: Database,
    tmp_path: Path,
    jobs_image: str,
    failure_at: str,
) -> None:
    profile = tmp_path / "kill_ignored.json"
    profile.write_text(
        json.dumps(
            {
                "defaultAction": "SCMP_ACT_ALLOW",
                "syscalls": [
                    {
                        "names": ["kill", "pidfd_send_signal"],
                        "action": "SCMP_ACT_ERRNO",
                        "errnoRet": 0,
                        "args": [{"index": 1, "value": 9, "op": "SCMP_CMP_EQ"}],
                    }
                ],
            }
        )
    )
    body = """\
import sys
context.run_step('attacker', 'dlt_pipeline', [sys.executable, '/project/escape.py'])
context.run_step('should_not_run', 'dbt_build', [sys.executable, '-c', 'pass'])
"""
    with psycopg.connect(database.url("migrator"), autocommit=True) as owner:
        owner.execute("""create function reject_cleanup_record() returns trigger
            language plpgsql as $$ begin
            if TG_TABLE_NAME = 'run_step' then
                if NEW.detail->>'error' = 'descendant_cleanup_failed' then
                    raise exception 'synthetic recording refusal'
                        using errcode = '23514';
                end if;
            elsif NEW.job = 'probe' and NEW.status = 'failed' then
                raise exception 'synthetic recording refusal'
                        using errcode = '23514';
            end if;
            return NEW;
            end $$""")
        try:
            if failure_at == "step":
                owner.execute(
                    "create trigger reject_cleanup_record before insert on run_step "
                    "for each row execute function reject_cleanup_record()"
                )
            else:
                owner.execute(
                    "create trigger reject_cleanup_record before update on run "
                    "for each row execute function reject_cleanup_record()"
                )
            try:
                with running_job(
                    database,
                    tmp_path,
                    jobs_image,
                    body=body,
                    command=("worker", "--with-scheduler"),
                    scripts={
                        "escape.py": ESCAPED_CHILD,
                        "pipelines/attacker/__init__.py": "",
                    },
                    security_options=(f"--security-opt=seccomp={profile}",),
                ) as (name, connection):
                    records.request_job(
                        connection, "noop", {}, by="test", trigger="manual"
                    )
                    logs = assert_lane_parked(name, database)
                    assert CLEANUP_REFUSAL in logs
                    assert "synthetic_" not in logs
                    assert "postgresql://" not in logs
                    assert connection.execute(
                        "select job from run order by started_at"
                    ).fetchall() == [("probe",)]
                    expected = "failed" if failure_at == "step" else "running"
                    assert connection.execute(
                        "select status from run where job = 'probe'"
                    ).fetchone() == (expected,)
            finally:
                if failure_at == "step":
                    owner.execute("drop trigger reject_cleanup_record on run_step")
                else:
                    owner.execute("drop trigger reject_cleanup_record on run")
        finally:
            owner.execute("drop function reject_cleanup_record()")


REAPER_OPTIONS = (
    "--user=0:0",
    "--cap-drop=ALL",
    "--cap-add=SETUID",
    "--cap-add=SETGID",
    "--cap-add=KILL",
    "--cap-add=SETPCAP",
    "--cap-add=CHOWN",
    "--security-opt=no-new-privileges:true",
)


def load_processes(name: str) -> list[int]:
    script = """
import json
from pathlib import Path
found = []
for path in Path('/proc').iterdir():
    if not path.name.isdecimal():
        continue
    try:
        status = (path / 'status').read_bytes()
    except (FileNotFoundError, ProcessLookupError):
        continue
    uid = next(line for line in status.splitlines() if line.startswith(b'Uid:'))
    if int(uid.split()[1]) in (1000, 1002):
        found.append(int(path.name))
print(json.dumps(found))
"""
    found: list[int] = json.loads(docker("exec", name, "python", "-I", "-c", script))
    return found


def assert_no_load_processes(name: str) -> None:
    assert load_processes(name) == []


def assert_lane_parked(name: str, database: Database) -> str:
    def logs() -> str:
        result = subprocess.run(
            ["docker", "logs", name], capture_output=True, text=True, check=True
        )
        return result.stdout + result.stderr

    wait_until(lambda: "build lane stopped; quiescent=false" in logs())
    with psycopg.connect(database.url("jobs_rw"), autocommit=True) as competing:
        assert not take_build_lock(competing, 0)
    docker("exec", name, "test", "-d", "/proc/1")
    assert load_processes(name), "fault injection left no live target"
    return logs()


WORKER_JOB = """\
import os, sys
from pathlib import Path
print(f'worker pid={os.getpid()}', file=sys.stderr, flush=True)
if context.args.get('attack', False):
    context.run_step('attacker', 'dbt_build', [sys.executable, '/project/chain.py'])
elif context.args.get('later', False):
    print(f'later taken by pid={os.getpid()}', file=sys.stderr, flush=True)
    context.run_step('later', 'dbt_build', [sys.executable, '-c', 'pass'])
else:
    Path('/control/worker_ready').touch()
"""
MOVING_CHAIN = """\
import os, time
from pathlib import Path
if os.fork() == 0:
    os.setsid()
    for fd in (0, 1, 2):
        os.close(fd)
    while True:
        child = os.fork()
        if child > 0:
            os._exit(0)
        if child < 0:
            time.sleep(.001)
        Path('/control/chain_alive').touch()
while not Path('/control/chain_alive').exists():
    time.sleep(.001)
"""


def only_broadcast_kills(tmp_path: Path) -> Path:
    """Positive-pid and process-group SIGKILLs fail silently; kill(-1) stays real.

    The kernel reads kill's pid as 32 bits and Python passes it that way, so -1
    is 0xFFFFFFFF in the 64-bit register seccomp compares, and a process group's
    negated id is below it. Comparing with a 64-bit -1 would match the broadcast.
    """
    profile = tmp_path / "selective_kill.json"
    profile.write_text(
        json.dumps(
            {
                "defaultAction": "SCMP_ACT_ALLOW",
                "syscalls": [
                    {
                        "names": ["kill", "pidfd_send_signal"],
                        "action": "SCMP_ACT_ERRNO",
                        "errnoRet": 0,
                        "args": [
                            {"index": 0, "value": 0xFFFFFFFF, "op": "SCMP_CMP_LT"},
                            {"index": 1, "value": 9, "op": "SCMP_CMP_EQ"},
                        ],
                    }
                ],
            }
        )
    )
    return profile


def attack_through_exec(name: str) -> subprocess.Popen[str]:
    return subprocess.Popen(
        ["docker", "exec", name, "mbr", "run", "probe", "--args", '{"attack":true}'],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )


# The refusal's own budget, from the attacking step's start to the exec's exit.
# Its fixed waits are the step's 2-second cleanup and the 2-second targeted
# pass, reapers and final reap in descendants.py; it took about 5 seconds at a
# load of 17 on one CPU. The old 15 seconds for the whole exec left the refusal
# about 12 on a quiet host, so it gets no more than that now.
REFUSAL_SECONDS = 12


def noop_run_seconds(name: str) -> float:
    """How long a whole `mbr run` of a job that does nothing takes through docker
    exec on this host: interpreters, project, records and exit, no cleanup."""
    began = time.monotonic()
    docker("exec", name, "mbr", "run", "noop")
    return time.monotonic() - began


def refused_through_exec(
    attack: subprocess.Popen[str], startup_seconds: float
) -> tuple[float, str]:
    """Waits for the exec and returns the seconds from the attacking step's start
    to its exit, and its stderr. The whole exec has the measured startup plus the
    refusal's budget, so a hang before the step fails too."""
    assert attack.stdout is not None and attack.stderr is not None
    stdout, stderr = attack.stdout, attack.stderr
    lines: list[tuple[float, str]] = []

    def read() -> None:
        for line in stderr:
            lines.append((time.monotonic(), line))

    # Drain stdout too, so a full pipe cannot block the exec.
    readers = [
        threading.Thread(target=read, daemon=True),
        threading.Thread(target=stdout.read, daemon=True),
    ]
    for reader in readers:
        reader.start()
    attack.wait(timeout=startup_seconds + REFUSAL_SECONDS)
    ended = time.monotonic()
    for reader in readers:
        reader.join(TEST_WAIT_SECONDS)
    # The job prints this line just before it starts the attacking step.
    started = [at for at, line in lines if line.startswith("worker pid=")]
    assert len(started) == 1, lines
    return ended - started[0], "".join(line for _, line in lines)


def request_attack_then_later(
    connection: records.Connection, job: str, arguments: Mapping[str, object]
) -> None:
    with connection.transaction():
        records.request_job(connection, job, arguments, by="test", trigger="manual")
        # Both requests must be visible before the attack starts. now() is shared
        # by this transaction, so break its queue-order tie without UUID ordering.
        connection.execute(
            "insert into job_request (job, args, requested_by, trigger, requested_at) "
            "values ('probe', %s::jsonb, 'test', 'manual', "
            "now() + interval '1 microsecond')",
            ('{"later":true}',),
        )


@pytest.mark.parametrize("via_exec", [False, True])
def test_cleanup_failure_kills_the_container_uid(
    database: Database, tmp_path: Path, patient_image: str, via_exec: bool
) -> None:
    with running_job(
        database,
        tmp_path,
        patient_image,
        command=("worker", "--with-scheduler"),
        body=WORKER_JOB,
        scripts={"chain.py": MOVING_CHAIN},
        security_options=(f"--security-opt=seccomp={only_broadcast_kills(tmp_path)}",),
    ) as (name, connection):
        wait_until((tmp_path / "control/worker_ready").exists)
        if via_exec:
            # Startup scales with the host's load; the refusal must not. Measure
            # startup here and give the refusal its budget from the step's start.
            startup_seconds = noop_run_seconds(name)
            attack = attack_through_exec(name)
        else:
            request_attack_then_later(connection, "probe", {"attack": True})
        try:
            if via_exec:
                refusal_seconds, stderr = refused_through_exec(attack, startup_seconds)
                assert refusal_seconds <= REFUSAL_SECONDS, stderr
                assert attack.returncode == 1
                assert_no_load_processes(name)
                docker("exec", name, "test", "-d", "/proc/1")
            else:
                assert_contained_with_only_the_attacker(name, connection, "probe")
            failed = connection.execute(
                "select status, error from run where job = 'probe' "
                "and status = 'failed'"
            ).fetchall()
            assert failed == [
                ("failed", "step descendants survived the 2-second cleanup")
            ]
            if via_exec:
                assert connection.execute("select name from run_step").fetchall() == [
                    ("attacker",)
                ]
        finally:
            if via_exec:
                # Only the local docker client; container teardown owns its children.
                stop_attack(attack)


def test_parked_lane_exits_only_after_its_own_retry_proves_cleanup(
    database: Database, tmp_path: Path, parked_image: str
) -> None:
    # The first stop kills nothing, so the moving chain is still alive when the
    # parked lane's own retry has to stop it. The retry waits for the test.
    with running_job(
        database,
        tmp_path,
        parked_image,
        command=("worker", "--with-scheduler"),
        body=WORKER_JOB,
        scripts={"chain.py": MOVING_CHAIN},
        security_options=(f"--security-opt=seccomp={only_broadcast_kills(tmp_path)}",),
    ) as (name, connection):
        wait_until((tmp_path / "control/worker_ready").exists)
        request_attack_then_later(connection, "probe", {"attack": True})
        # Parked: the lock is held, the chain is alive and the lane has not exited.
        logs = assert_lane_parked(name, database)
        assert "mbr: build lane process" not in logs
        (tmp_path / "control/release_park").touch()
        assert_contained_with_only_the_attacker(name, connection, "probe", parked=True)


def test_cleanup_failure_holds_the_build_lock_until_the_broadcast(
    database: Database, tmp_path: Path, jobs_image: str
) -> None:
    # A report no one answers outlasts the worker's lock poll, so a lock let go
    # with the run's record would hand the next step to the survivor.
    silent_monitor = """\
import socket, time
from pathlib import Path
server = socket.socket()
server.bind(('127.0.0.1', 8080))
server.listen()
Path('/control/monitor_listening').touch()
__import__('signal').pause()
"""
    with running_job(
        database,
        tmp_path,
        jobs_image,
        command=("worker", "--with-scheduler"),
        body=WORKER_JOB.replace(
            "    context.run_step('later'",
            "    import time\n"
            "    Path('/control/later_started').touch()\n"
            "    while not Path('/control/release_later').exists():\n"
            "        time.sleep(.005)\n"
            "    context.run_step('later'",
        ),
        scripts={"chain.py": MOVING_CHAIN},
        security_options=(f"--security-opt=seccomp={only_broadcast_kills(tmp_path)}",),
        extra_environment={"GATUS_URL": "http://127.0.0.1:8080"},
    ) as (name, connection):
        wait_until((tmp_path / "control/worker_ready").exists)
        docker("exec", "--detach", name, "python", "-c", silent_monitor)
        wait_until((tmp_path / "control/monitor_listening").exists)
        attack = attack_through_exec(name)
        try:
            wait_until((tmp_path / "control/chain_alive").exists)
            records.request_job(
                connection, "probe", {"later": True}, by="test", trigger="manual"
            )
            wait_until(
                lambda: (
                    connection.execute(
                        "select id from run where status = 'failed'"
                    ).fetchone()
                    is not None
                )
            )
            with psycopg.connect(database.url("jobs_rw"), autocommit=True) as competing:
                assert not take_build_lock(competing, 0)
            assert not (tmp_path / "control/later_started").exists()
            assert connection.execute("select name from run_step").fetchall() == [
                ("attacker",)
            ]
            attack.communicate(timeout=30)
            assert attack.returncode == 1
            assert_no_load_processes(name)
            logs = subprocess.run(
                ["docker", "logs", name], capture_output=True, check=True
            )
            assert (logs.stdout + logs.stderr).count(b"queue paused") == 1
            (tmp_path / "control/release_later").touch()
            wait_until(
                lambda: (
                    connection.execute(
                        "select status from run_step where name = 'later'"
                    ).fetchone()
                    == ("passed",)
                )
            )
        finally:
            # Only the local docker client; container teardown owns its children.
            stop_attack(attack)


def assert_contained_with_only_the_attacker(
    name: str, connection: records.Connection, job: str, *, parked: bool = False
) -> str:
    """Only a fresh lane may take queued work after proven cleanup.

    A quiet stop exits at once. A parked lane alerts, retries its own cleanup
    and exits only once that retry proves the lane quiet. The supervisor
    alerts once more as it records either exit.
    """
    wait_until(
        lambda: (
            connection.execute(
                "select status from run_step where name = 'later'"
            ).fetchall()
            == [("passed",)]
        )
    )
    output = ""
    worker = re.compile(r"worker pid=(\d+)")
    stop = re.compile(r"build lane stopped; quiescent=(true|false)")
    restart = re.compile(r"mbr: build lane restarted after proven cleanup; pid=(\d+)")
    alert = "mbr: build_lane_stopped; cleanup required"

    def exit_line(pid: str) -> str:
        return f"mbr: build lane process {pid} exited 1"

    def asserted_lines_logged() -> bool:
        # The lane and its supervisor write these lines; wait for each one the
        # assertions below read, not for the last of them.
        nonlocal output
        logs = subprocess.run(
            ["docker", "logs", name], capture_output=True, text=True, check=True
        )
        output = logs.stderr
        failed = worker.search(output)
        return (
            failed is not None
            and exit_line(failed[1]) in output
            and stop.search(output) is not None
            and restart.search(output) is not None
            and "later taken by pid=" in output
        )

    wait_until(asserted_lines_logged)
    failed_pid = worker.search(output)
    stopped = stop.search(output)
    restarted = restart.search(output)
    assert failed_pid is not None and stopped is not None and restarted is not None
    assert failed_pid[1] != restarted[1]
    exited = output.index(exit_line(failed_pid[1]))
    assert stopped.end() < exited < restarted.start()
    assert stopped[1] == ("false" if parked else "true"), output
    assert output.count(alert, stopped.end(), exited) == (2 if parked else 1), output
    assert "Traceback" not in output[stopped.end() : exited], output
    assert restarted.end() < output.index(f"later taken by pid={restarted[1]}")
    assert CLEANUP_REFUSAL in output
    assert_no_load_processes(name)
    assert docker("inspect", "--format={{.State.Running}}", name) == "true"
    # A load records that it began, before the attacker runs.
    began = [("load_started", "passed", None)] if job == "load" else []
    assert connection.execute(
        "select name, run_step.status, detail->>'error' from run_step "
        "join run on run.id = run_step.run_id where run.status = 'failed' "
        "order by run_step.id"
    ).fetchall() == [*began, ("attacker", "failed", "descendant_cleanup_failed")]
    assert connection.execute("select name from run_step order by id").fetchall() == [
        *[(step,) for step, _, _ in began],
        ("attacker",),
        ("later",),
    ]
    assert connection.execute(
        "select job, error from run where status = 'failed'"
    ).fetchall() == [(job, "step descendants survived the 2-second cleanup")]
    assert connection.execute(
        "select count(*) from job_request where taken_at is null"
    ).fetchone() == (0,)
    return output


FILLING_PIPELINE = """\
import os
from pathlib import Path
folder = Path(os.environ['DLT_DATA_DIR']).parent
if os.fork() == 0:
    os.setsid()
    for fd in (0, 1, 2):
        os.close(fd)
    while True:
        if os.fork() > 0:
            os._exit(0)
        for index in range(20):
            (folder / f'{os.getpid()}_{index}').touch()
os._exit(0)
"""


def test_failed_cleanup_stops_work_when_a_full_temporary_folder_replaces_it(
    database: Database, tmp_path: Path, patient_image: str
) -> None:
    with running_job(
        database,
        tmp_path,
        patient_image,
        command=("worker", "--with-scheduler"),
        body=WORKER_JOB,
        scripts={"pipelines/attacker/__init__.py": FILLING_PIPELINE},
        security_options=(f"--security-opt=seccomp={only_broadcast_kills(tmp_path)}",),
    ) as (name, connection):
        wait_until((tmp_path / "control/worker_ready").exists)
        request_attack_then_later(connection, "load", {})
        logs = assert_contained_with_only_the_attacker(name, connection, "load")
        # The folder really did replace the exception this test is about.
        assert "Directory not empty" in logs


CATCHING_JOB = """\
import sys
def run(context):
    for step in ('attacker', 'later_in_job'):
        try:
            context.run_step(step, 'dbt_build', [sys.executable, '/project/chain.py'])
        except BaseException as error:
            print(f'{step} ended with {type(error).__name__}', flush=True)
"""
THREADED_JOB = """\
import sys, threading
def run(context):
    thread = threading.Thread(
        target=context.run_step,
        args=('attacker', 'dbt_build', [sys.executable, '/project/chain.py']),
    )
    thread.start()
    thread.join()
"""
STOPPED_JOB = """\
import os, signal, sys
def run(context):
    try:
        context.run_step('attacker', 'dbt_build', [sys.executable, '/project/chain.py'])
    except BaseException:
        os.kill(os.getpid(), signal.SIGTERM)
"""


@pytest.mark.parametrize(
    "job",
    [CATCHING_JOB, THREADED_JOB, STOPPED_JOB],
    ids=["catches_base_exception", "thread", "stopped_after_catching"],
)
def test_failed_cleanup_stops_work_when_the_job_loses_the_exception(
    database: Database, tmp_path: Path, patient_image: str, job: str
) -> None:
    with running_job(
        database,
        tmp_path,
        patient_image,
        command=("worker", "--with-scheduler"),
        body=WORKER_JOB,
        scripts={"chain.py": MOVING_CHAIN, "jobs/loses_it.py": job},
        security_options=(f"--security-opt=seccomp={only_broadcast_kills(tmp_path)}",),
    ) as (name, connection):
        wait_until((tmp_path / "control/worker_ready").exists)
        request_attack_then_later(connection, "loses_it", {})
        assert_contained_with_only_the_attacker(name, connection, "loses_it")


def test_no_child_starts_once_a_containment_failure_is_set(
    context: JobContext, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A real failure outlives the process, which here is every other test's too.
    monkeypatch.setattr(descendants, "_failures", [])
    first = "step descendants survived the 2-second cleanup"
    thread = threading.Thread(target=DescendantsSurvived, args=(first,))
    thread.start()
    thread.join()
    DescendantsSurvived("step descendant could not be stopped")
    started = tmp_path / "started"
    touch = ["touch", str(started)]
    with pytest.raises(DescendantsSurvived) as refused:
        context.run_step("later", "dbt_build", touch)
    assert str(refused.value) == first
    with pytest.raises(DescendantsSurvived):
        context.run_pipeline(
            "later", "backup", [touch, ["cat"]], [{}, {}], timeout_seconds=5
        )
    assert not started.exists()
    assert context.connection.execute("select name from run_step").fetchall() == []
    # Refusing leaves it set.
    with pytest.raises(DescendantsSurvived):
        context.run_step("later", "dbt_build", touch)


def test_exec_waits_for_a_stray_step_before_finishing(
    database: Database, tmp_path: Path, jobs_image: str
) -> None:
    job = """\
import sys, threading, time
from pathlib import Path
def run(context):
    thread = threading.Thread(
        target=context.run_step,
        args=('attacker', 'dbt_build', [sys.executable, '/project/chain.py']),
    )
    thread.start()
    while not Path('/control/chain_alive').exists():
        time.sleep(.005)
    Path('/control/job_returned').touch()
"""
    chain = (
        MOVING_CHAIN
        + """\
while not Path('/control/job_returned').exists():
    time.sleep(.005)
"""
    )
    with running_job(
        database,
        tmp_path,
        jobs_image,
        command=("worker", "--with-scheduler"),
        body=WORKER_JOB,
        scripts={"chain.py": chain, "jobs/stray.py": job},
        security_options=(f"--security-opt=seccomp={only_broadcast_kills(tmp_path)}",),
    ) as (name, connection):
        wait_until((tmp_path / "control/worker_ready").exists)
        attack = subprocess.Popen(
            ["docker", "exec", name, "mbr", "run", "stray"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            wait_until((tmp_path / "control/job_returned").exists)
            attack.communicate(timeout=15)
            assert attack.returncode == 1
            assert_no_load_processes(name)
            docker("exec", name, "test", "-d", "/proc/1")
            assert connection.execute(
                "select status, error from run where job = 'stray'"
            ).fetchall() == [
                ("failed", "step descendants survived the 2-second cleanup")
            ]
            assert connection.execute(
                "select name, status, detail->>'error' from run_step"
            ).fetchall() == [("attacker", "failed", "descendant_cleanup_failed")]
        finally:
            stop_attack(attack)


def denied_signals(tmp_path: Path) -> Path:
    profile = tmp_path / "denied_signals.json"
    profile.write_text(
        '{"defaultAction":"SCMP_ACT_ALLOW","syscalls":['
        '{"names":["kill","pidfd_send_signal"],"action":"SCMP_ACT_ERRNO","errnoRet":1}]}'
    )
    return profile


@pytest.mark.parametrize("uid", [1000, 1002, 1003])
def test_the_broadcast_stays_inside_a_container(
    jobs_image: str, uid: int, tmp_path: Path
) -> None:
    script = """
import os, subprocess, sys
from metrics_book_runner.identity import lane_command
from metrics_book_runner.descendants import INITIAL_PID_NAMESPACE, pid_namespace_is_own
assert NESTED or os.readlink('/proc/self/ns/pid') == INITIAL_PID_NAMESPACE
assert not pid_namespace_is_own()
result = subprocess.run(lane_command(int(sys.argv[1]), [sys.executable, '-I', '-m',
    'metrics_book_runner.lane_reaper', sys.argv[1]]),
    capture_output=True, check=False)
assert result.returncode == 1
assert result.stderr.strip() == b'lane_reaper_identity_refused'
"""
    docker(
        "run",
        "--rm",
        f"--name={container_name()}_guard_{uid}",
        "--pid=host",
        f"--security-opt=seccomp={denied_signals(tmp_path)}",
        *REAPER_OPTIONS,
        "--env=MB_SECRETS_PROVIDER=env",
        jobs_image,
        "python",
        "-I",
        "-c",
        f"NESTED = {HOST_MAY_BE_NESTED!r}\n" + script,
        str(uid),
    )


def test_the_broadcast_accepts_having_no_other_process(jobs_image: str) -> None:
    script = """
from metrics_book_runner.descendants import stop_other_processes
from metrics_book_runner.protection import protect_process
protect_process()
for lane in ('build', 'sync'):
    result = stop_other_processes(lane=lane)
    assert result.quiescent and result.error is None and not result.survivors
"""
    docker(
        "run",
        "--rm",
        f"--name={container_name()}_empty_lane",
        *REAPER_OPTIONS,
        "--env=MB_SECRETS_PROVIDER=env",
        jobs_image,
        "python",
        "-I",
        "-c",
        script,
    )


def test_the_initial_pid_namespace_is_the_kernels_own(jobs_image: str) -> None:
    # Reads only. Never run the broadcast itself under --pid=host.
    completed = run_container(
        "docker",
        "run",
        "--rm",
        f"--name={container_name()}_host_pid_{uuid4().hex}",
        "--pid=host",
        "--env=MB_SECRETS_PROVIDER=env",
        jobs_image,
        "python",
        "-c",
        "import os; from metrics_book_runner.descendants import "
        "pid_namespace_is_own as own; "
        "print(os.readlink('/proc/self/ns/pid'), own())",
    )
    assert completed.returncode == 0, completed.stderr
    namespace, own = completed.stdout.split()
    assert HOST_MAY_BE_NESTED or namespace == INITIAL_PID_NAMESPACE
    # Whichever namespace the host's is, it is never the container's own.
    assert own == "False"


@pytest.mark.parametrize(
    ("first_pipeline", "second_pipeline"),
    [(False, False), (False, True), (True, False), (True, True)],
    ids=["steps", "step_pipeline", "pipeline_step", "pipelines"],
)
def test_concurrent_steps_are_refused(
    database: Database,
    tmp_path: Path,
    jobs_image: str,
    first_pipeline: bool,
    second_pipeline: bool,
) -> None:
    body = """\
import sys, threading, time
from pathlib import Path
errors = []
def first():
    try:
        FIRST_STEP
    except BaseException as error:
        errors.append(type(error).__name__)
thread = threading.Thread(target=first)
thread.start()
try:
    while not Path('/control/step_ready').exists():
        time.sleep(.005)
    try:
        SECOND_STEP
    except RuntimeError as error:
        assert str(error) == 'concurrent_run_step: a job runs one step at a time'
    else:
        raise AssertionError('concurrent step admitted')
finally:
    Path('/control/release').touch()
    thread.join(WAIT_SECONDS)
assert not thread.is_alive()
assert not errors, errors
context.run_step('after', 'dbt_build', [sys.executable, '-c', 'pass'])
"""
    body = f"WAIT_SECONDS = {TEST_WAIT_SECONDS}\n" + body
    for placeholder, name, script, pipeline in (
        ("FIRST_STEP", "first", "'/project/hold.py'", first_pipeline),
        ("SECOND_STEP", "second", "'-c', 'pass'", second_pipeline),
    ):
        command = f"[sys.executable, {script}]"
        call = (
            f"context.run_pipeline('{name}', 'backup', "
            f"[{command}, [sys.executable, '-c', 'import sys; sys.stdin.read()']], "
            f"[{{}}, {{}}], timeout_seconds={TEST_WAIT_SECONDS})"
            if pipeline
            else f"context.run_step('{name}', 'dbt_build', {command})"
        )
        body = body.replace(placeholder, call)
    hold = """\
import time
from pathlib import Path
Path('/control/step_ready').touch()
while not Path('/control/release').exists():
    time.sleep(.005)
"""
    with running_job(
        database, tmp_path, jobs_image, body=body, scripts={"hold.py": hold}
    ) as (_, connection):
        assert_job_passed(connection)
        assert connection.execute("select name, status from run_step").fetchall() == [
            ("first", "passed"),
            ("after", "passed"),
        ]


def test_exited_main_does_not_wait_for_descendants_stdout(
    database: Database, tmp_path: Path, jobs_image: str
) -> None:
    script = """\
import os, time
if os.fork() == 0:
    os.setsid()
    __import__('signal').pause()
    os._exit(0)
print('main finished', flush=True)
"""
    with running_job(database, tmp_path, jobs_image, scripts={"probe.py": script}) as (
        _,
        connection,
    ):
        wait_until(
            lambda: (
                connection.execute(
                    "select status from run where job = 'probe'"
                ).fetchone()
                == ("passed",)
            ),
            timeout_seconds=TEST_WAIT_SECONDS,
        )
        assert connection.execute("select log_tail from run_step").fetchone() == (
            "main finished\n",
        )


def test_proc_scan_fails_closed_when_descriptors_are_exhausted(jobs_image: str) -> None:
    script = """\
import errno, os, resource, subprocess, sys
from metrics_book_runner.descendants import descendant_ids, DescendantsSurvived
child = subprocess.Popen([sys.executable, '-c', 'import signal; signal.pause()'])
assert child.pid in descendant_ids(set())
resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))
held = []
try:
    while True:
        held.append(os.open('/dev/null', os.O_RDONLY))
except OSError as error:
    assert error.errno == errno.EMFILE
try:
    try:
        descendant_ids(set())
    except DescendantsSurvived as error:
        assert str(error) == 'step descendants could not be inspected'
    else:
        raise AssertionError('proc scan failed open')
finally:
    for fd in held:
        os.close(fd)
    child.kill()
    child.wait()
"""
    completed = run_container(
        "docker",
        "run",
        "--rm",
        f"--name={container_name()}_proc_full_{uuid4().hex}",
        "--env=MB_SECRETS_PROVIDER=env",
        jobs_image,
        "python",
        "-c",
        script,
    )
    assert completed.returncode == 0, completed.stderr


def test_subreaper_denial_names_containment_in_the_startup_refusal(
    jobs_image: str, tmp_path: Path
) -> None:
    profile = tmp_path / "subreaper_denied.json"
    profile.write_text(
        json.dumps(
            {
                "defaultAction": "SCMP_ACT_ALLOW",
                "syscalls": [
                    {
                        "names": ["prctl"],
                        "action": "SCMP_ACT_ERRNO",
                        "errnoRet": 1,
                        "args": [{"index": 0, "value": 36, "op": "SCMP_CMP_EQ"}],
                    }
                ],
            }
        )
    )
    result = run_container(
        "docker",
        "run",
        "--rm",
        f"--name={container_name()}_subreaper_denied_{uuid4().hex}",
        f"--security-opt=seccomp={profile}",
        "--env=MB_SECRETS_PROVIDER=env",
        jobs_image,
        "mbr",
        "--help",
    )
    assert result.returncode == 1, result.stderr
    assert "cannot contain step descendants" in result.stderr
    assert "child subreaper support" in result.stderr
    assert "cannot make runner non-dumpable" not in result.stderr


def test_root_start_refuses_zero_hard_core_limit_before_secrets(
    jobs_image: str,
) -> None:
    # Railway applies no Compose ulimits: the root identity stage must refuse
    # before with_secrets.sh or a provider tool holds a secret, dumpable.
    result = run_container(
        "docker",
        "run",
        "--rm",
        f"--name={container_name()}_core_zero_{uuid4().hex}",
        "--read-only",
        "--cap-drop=ALL",
        "--user=0:0",
        *(
            f"--cap-add={cap}"
            for cap in ("SETUID", "SETGID", "KILL", "SETPCAP", "CHOWN")
        ),
        "--security-opt=no-new-privileges:true",
        "--ulimit=core=0",
        "--env=MB_SECRETS_PROVIDER=env",
        jobs_image,
        "mbr",
        "--help",
    )
    assert result.returncode == 1, result.stderr
    assert result.stdout == ""
    assert result.stderr == (
        "mbr: inherited hard RLIMIT_CORE is 0; cannot block pipe core dumps; "
        "start the container with --ulimit core=1 (Compose: ulimits: core: 1), "
        "or raise the hard core limit above 0 in the container runtime or for "
        "this login; refusing to start\n"
    )


def test_subreaper_requires_the_kernel_children_file(jobs_image: str) -> None:
    # Install a real syscall filter after imports, simulating missing proc entries.
    script = """\
import ctypes, errno, platform
from metrics_book_runner.protection import enable_subreaper
class Filter(ctypes.Structure):
    _fields_ = [('code', ctypes.c_ushort), ('jt', ctypes.c_ubyte),
                ('jf', ctypes.c_ubyte), ('k', ctypes.c_uint)]
class Program(ctypes.Structure):
    _fields_ = [('len', ctypes.c_ushort), ('filter', ctypes.POINTER(Filter))]
number = 56 if platform.machine() == 'aarch64' else 257
rules = (Filter * 4)(Filter(0x20, 0, 0, 0), Filter(0x15, 0, 1, number),
                     Filter(0x06, 0, 0, 0x50000 | errno.ENOENT),
                     Filter(0x06, 0, 0, 0x7fff0000))
libc = ctypes.CDLL(None, use_errno=True)
assert libc.prctl(38, 1, 0, 0, 0) == 0
assert libc.prctl(22, 2, ctypes.byref(Program(4, rules)), 0, 0) == 0
try:
    enable_subreaper()
except OSError as error:
    assert error.errno == errno.ENOENT
    assert error.filename.endswith('/children')
else:
    raise AssertionError('startup accepted a kernel without proc children')
"""
    completed = run_container(
        "docker",
        "run",
        "--rm",
        f"--name={container_name()}_proc_missing_{uuid4().hex}",
        "--env=MB_SECRETS_PROVIDER=env",
        jobs_image,
        "python",
        "-c",
        script,
    )
    assert completed.returncode == 0, completed.stderr


def test_stale_socket_ticks_do_not_suppress_a_fresh_tick(
    database: Database, tmp_path: Path, jobs_image: str
) -> None:
    body = """\
import time
from pathlib import Path
Path('/control/busy').touch()
while not Path('/control/release').exists():
    time.sleep(.01)
"""
    with running_job(
        database,
        tmp_path,
        jobs_image,
        command=("worker",),
        body=body,
        schedules=[{"job": "noop", "cron": "* * * * *", "max_wait_seconds": 60}],
    ) as (name, connection):
        wait_until((tmp_path / "control/busy").exists)
        script = """\
from pathlib import Path
from metrics_book_runner.schedule import request_scheduled_job
print(request_scheduled_job(str(next(Path('/tmp').glob('*/request.sock'))), 'noop'))
"""
        with psycopg.connect(database.url("migrator"), autocommit=True) as owner:
            first = docker(
                "exec", "--user=1001:1000", name, "python", "-c", script
            ).strip()
            # At the next minute the first tick has waited its whole 60 seconds.
            owner.execute(
                "update job_request set requested_at = clock_timestamp() "
                "- interval '60 seconds' where id = %s",
                (first,),
            )
            second = docker(
                "exec", "--user=1001:1000", name, "python", "-c", script
            ).strip()
            # At 150 seconds of busy work, the first two minute ticks are stale.
            owner.execute(
                "update job_request set requested_at = clock_timestamp() "
                "- interval '150 seconds' where id = %s",
                (first,),
            )
            owner.execute(
                "update job_request set requested_at = clock_timestamp() "
                "- interval '90 seconds' where id = %s",
                (second,),
            )
            fresh = docker(
                "exec", "--user=1001:1000", name, "python", "-c", script
            ).strip()
        assert len({first, second, fresh}) == 3
        assert connection.execute("select job, status from run").fetchall() == [
            ("probe", "running")
        ]
        (tmp_path / "control/release").touch()
        wait_until(
            lambda: (
                connection.execute(
                    "select r.status from job_request j join run r on r.id = j.run_id "
                    "where j.id = %s",
                    (fresh,),
                ).fetchone()
                == ("passed",)
            ),
            timeout_seconds=TEST_WAIT_SECONDS,
        )
        assert connection.execute(
            "select status from run where job = 'noop' and trigger = 'schedule' "
            "order by started_at"
        ).fetchall() == [("skipped",), ("skipped",), ("passed",)]
        assert connection.execute(
            "select count(*) from run where status = 'running'"
        ).fetchone() == (0,)


def test_socket_refusal_logs_are_bounded(
    database: Database, tmp_path: Path, jobs_image: str
) -> None:
    body = """\
import socket
from pathlib import Path
path = str(next(Path('/tmp').glob('*/request.sock')))
for _ in range(200):
    with socket.socket(socket.AF_UNIX) as client:
        client.connect(path)
        client.sendall(b'publish\\n')
        assert client.recv(256) == b'refused\\n'
"""
    with running_job(
        database,
        tmp_path,
        jobs_image,
        command=("worker", "--with-scheduler"),
        body=body,
    ) as (name, connection):
        assert_job_passed(connection)
        logs = subprocess.run(
            ["docker", "logs", name], capture_output=True, text=True, check=True
        )
        refused = [
            line
            for line in (logs.stdout + logs.stderr).splitlines()
            if "scheduled request refused" in line
        ]
        assert len(refused) == 1, len(refused)
        assert "count=1" in refused[0]


LEAVING_PIPELINE = """\
import tempfile
from pathlib import Path

import dlt


@dlt.source
def source():
    # Mode 0700 and the child's own: the worker cannot enter it.
    Path(tempfile.mkdtemp(), 'kept').write_text('x')

    @dlt.resource
    def rows():
        yield [{'id': 1, 'email': 'someone@example.com'}]

    return rows
"""


def test_a_load_leaves_nothing_in_its_scratch_even_a_sources_private_folder(
    database: Database, tmp_path: Path, jobs_image: str
) -> None:
    volume = f"{container_name()}_build_{uuid4().hex}"
    try:
        with running_job(
            database,
            tmp_path,
            jobs_image,
            command=("run", "load"),
            scripts={
                "pipelines/leaving/__init__.py": LEAVING_PIPELINE,
                # Passes only if the key reaches this child.
                "pipelines/leaving/pipeline.yml": "resources:\n"
                "  rows: {pseudonymize: [email]}\n",
            },
            security_options=(
                f"--mount=type=volume,source={volume},target=/data/build",
            ),
            extra_environment={
                "LOAD_SCRATCH_URI": "file:///data/build/scratch",
                "BUILD_DISK_FLOOR_BYTES": "0",
            },
        ) as (name, connection):
            docker("wait", name)
            assert connection.execute(
                "select status, error from run where job = 'load'"
            ).fetchall() == [("passed", None)]
            left = docker(
                "run",
                "--rm",
                "--user=0:0",
                "--entrypoint=find",
                f"--mount=type=volume,source={volume},target=/data/build",
                jobs_image,
                "/data/build/scratch",
                "-printf",
                "%u %m %P\\n",
            )
            assert left.split() == ["worker", "2750"]
    finally:
        docker("volume", "rm", "--force", volume)
