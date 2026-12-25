"""Lane launches admit named inputs and keep destination credentials in sync."""

import json
import os
import shutil
import signal
import sys
import sysconfig
import venv
from collections.abc import Iterator
from pathlib import Path

import pytest
import yaml
from lane_environment_support import (
    FIRST,
    SECOND,
    SOURCE,
    install_lane_probe,
    lane_lifeline,
    lane_project,
)
from runner_support import REPOSITORY
from sync_adapter_test_support import write_adapter_registry

from metrics_book.project import load_project
from metrics_book.project.pipelines import PSEUDONYMIZE_KEY
from metrics_book_runner import disk_floor
from metrics_book_runner.cli import supervise
from metrics_book_runner.jobs import load
from metrics_book_runner.lane_environment import lane_environment

pytestmark = pytest.mark.usefixtures("registered_sync_adapter")


@pytest.fixture(scope="module")
def lane_registry(tmp_path_factory: pytest.TempPathFactory) -> Path:
    import metrics_book

    root = tmp_path_factory.mktemp("lane_registry")
    venv.EnvBuilder(symlinks=True).create(root)
    packages = root / Path(sysconfig.get_path("purelib")).relative_to(sys.prefix)
    assert metrics_book.__file__ is not None
    shutil.copytree(Path(metrics_book.__file__).parent, packages / "metrics_book")
    (packages / "dependencies.pth").write_text(
        f"import site; site.addsitedir({sysconfig.get_path('purelib')!r})\n"
    )
    write_adapter_registry(packages / "metrics_book/project/sync_adapters.py")
    console = root / "bin/mbr"
    original = Path(sys.executable).with_name("mbr").read_text()
    console.write_text(f"#!{root / 'bin/python'}\n" + original.split("\n", 1)[1])
    console.chmod(0o755)
    return console


@pytest.fixture
def registered_mbr(lane_registry: Path) -> Iterator[Path]:
    # install_lane_probe copies the runner before editing it for each test.
    packages = lane_registry.parent.parent / Path(
        sysconfig.get_path("purelib")
    ).relative_to(sys.prefix)
    try:
        yield lane_registry
    finally:
        runner = packages / "metrics_book_runner"
        if runner.exists():
            shutil.rmtree(runner)


def test_scheduler_builder_admits_only_its_socket_and_runtime() -> None:
    source = dict.fromkeys(
        (
            "PATH",
            "TZ",
            "MB_RUNNER_REQUEST_SOCKET",
            FIRST,
            "DATABASE_URL",
            "FUTURE_SECRET",
        ),
        "synthetic",
    )
    assert lane_environment("scheduler", None, source) == {
        **dict.fromkeys(("PATH", "TZ", "MB_RUNNER_REQUEST_SOCKET"), "synthetic"),
        "MB_LANE": "scheduler",
    }


@pytest.mark.parametrize(
    "command",
    ["worker", "sync-worker", "action-worker", "feeds-worker", "observe-schedules"],
)
@pytest.mark.parametrize("with_project", [True, False])
def test_supervisor_launches_only_the_lane_inputs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, command: str, with_project: bool
) -> None:
    root = lane_project(tmp_path / "project")
    common = {
        "PATH": os.defpath,
        "PROJECT_ROOT": str(root),
        "GIT_SHA": "a" * 40,
        "DATABASE_URL": "synthetic",
        "LC_CTYPE": "C",
        "VICTORIAMETRICS_PASSWORD": "synthetic",
    }
    build = {
        SOURCE: "synthetic",
        "BACKUP_DATABASE_URL": "synthetic",
        # The lake's location, its catalog bound and the build floor reach the
        # jobs lane alone (D14 of docs/specs/2026-12-09-ducklake-marts.md).
        "LAKE_URI": "file:///lake",
        "LAKE_CATALOG_MAX_BYTES": "1073741824",
        "BUILD_DISK_FLOOR_BYTES": "1073741824",
        # DuckDB's budget is read in the build lane (dbt_profile).
        "DUCKDB_HEADROOM_BYTES": "1073741824",
    }
    serving = {"MARTS_URI": "file:///marts", "ANFRA_CONFIG_URI": "file:///serving"}
    reporting = {"GATUS_TOKEN": "synthetic"}
    sync = dict.fromkeys(
        (FIRST, SECOND, "SYNC_GRANT_DATABASE_URL", "SYNC_RESULT_WRITER_DATABASE_URL"),
        "synthetic",
    )
    unrelated = dict.fromkeys(
        (
            "FUTURE_SECRET",
            "AUTH_SECRET",
            "INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET",
            "DESTINATION__UNDECLARED__TOKEN",
        ),
        "synthetic",
    )
    if not with_project:
        del common["PROJECT_ROOT"]
    path = tmp_path / "names.json"
    probe = (
        "import json,os,signal,sys,time; from pathlib import Path\n"
        "from metrics_book_runner import entry\n"
        "Path(sys.argv[1]).write_text(json.dumps(sorted(os.environ)))\n"
        "while True:\n"
        "    os.kill(os.getppid(), signal.SIGTERM); time.sleep(.01)\n"
    )
    handlers = {sig: signal.getsignal(sig) for sig in (signal.SIGINT, signal.SIGTERM)}
    try:
        # A child can run before supervise installs its forwarding handler.
        signal.signal(signal.SIGTERM, lambda *_: None)
        with monkeypatch.context() as patched:
            patched.chdir(tmp_path)
            patched.setattr(
                os,
                "environ",
                {**common, **build, **sync, **reporting, **serving, **unrelated},
            )
            status = supervise(
                [[sys.executable, "-I", "-c", probe, str(path), command]],
                **({"project": load_project(root)} if with_project else {}),
            )
    finally:
        for sig, handler in handlers.items():
            signal.signal(sig, handler)
    assert status == 143
    expected = set(common) | (
        set(build)
        if command == "worker"
        # What it loads with, and no source's secret and no backup's login.
        else set(build) - {SOURCE, "BACKUP_DATABASE_URL"}
        if command == "feeds-worker"
        else set(sync)
        if command == "sync-worker"
        else set()
    )
    if command == "action-worker":
        # The login that takes a send, and no other: not even jobs' own.
        expected -= {"DATABASE_URL"}
        expected.add("SYNC_GRANT_DATABASE_URL")
    elif command != "observe-schedules":
        expected.update(reporting)
    if not with_project:
        expected.difference_update({SOURCE, FIRST, SECOND})
        if command == "worker":
            expected.discard("BACKUP_DATABASE_URL")
    if command != "action-worker":
        expected.update(serving if command != "sync-worker" else {"MARTS_URI"})
    expected.add("MB_LANE")
    # macOS adds its own process bookkeeping outside the lane policy.
    assert set(json.loads(path.read_text())) - {"__CF_USER_TEXT_ENCODING"} == expected


@pytest.mark.parametrize(
    "command,argv,locale",
    [
        ("worker", ("worker",), None),
        ("run", ("run", "probe"), None),
        ("sync-worker", ("sync-worker", "--state-uri", "file:///state"), None),
        ("action-worker", ("action-worker",), None),
        ("observe-schedules", ("observe-schedules",), None),
        ("worker", ("--", "worker"), None),
        ("run", ("--", "run", "probe"), None),
        ("worker", ("worker", "--with-scheduler", "--no-with-scheduler"), None),
        ("sync-worker", ("sync-worker", "--state-uri", "--help"), None),
        ("worker", ("worker",), "C"),
        ("run", ("run", "probe"), "C"),
        ("sync-worker", ("sync-worker", "--state-uri", "file:///state"), "C"),
    ],
)
def test_direct_lane_exec_discards_the_initial_environment(
    tmp_path: Path,
    command: str,
    argv: tuple[str, ...],
    locale: str | None,
    registered_mbr: Path,
) -> None:
    import subprocess

    root = lane_project(tmp_path / "project")
    common = {
        "PATH": os.defpath,
        "PROJECT_ROOT": str(root),
        "GIT_SHA": "a" * 40,
        "DATABASE_URL": "invalid",
        **({"LC_ALL": locale} if locale is not None else {}),
    }
    expected = {FIRST, SECOND} if command == "sync-worker" else set()
    expected_names = (
        set(common) - ({"DATABASE_URL"} if command == "action-worker" else set())
        | {"MB_LANE"}
        | ({"LC_CTYPE"} if locale is None else set())
        | (
            {SOURCE, "BACKUP_DATABASE_URL"}
            if command in ("worker", "run")
            else expected
        )
    )
    install_lane_probe(
        registered_mbr,
        "def enter_lane(command):\n"
        "    _original_enter_lane(command)\n"
        "    destinations = {k for k in os.environ if k.startswith('DESTINATION__')}\n"
        f"    assert destinations == {expected!r}\n"
        "    names = os.environ.keys() - {'__CF_USER_TEXT_ENCODING'}\n"
        f"    assert names == {expected_names!r}\n"
        "    assert sys.orig_argv[1:5] == ['-I', '-m', 'metrics_book_runner.entry', "
        "'--mb-lane-arguments-fd']\n"
        "    assert len(sys.orig_argv) == 8\n"
        "    assert sys.orig_argv[6] == '--mb-lane-lifeline-fd'\n"
        "    import subprocess\n"
        "    probe = 'import os,sys\\nfor fd in map(int, sys.argv[1:]):\\n' "
        "'    try: os.fstat(fd)\\n    except OSError: continue\\n' "
        "'    raise AssertionError(\"private descriptor inherited\")'\n"
        "    subprocess.run([sys.executable, '-I', '-c', probe, "
        "sys.orig_argv[5], sys.orig_argv[7]], close_fds=False, check=True)\n"
        + (
            f"    assert sys._getframe(1).f_locals['state_uri'] == {argv[-1]!r}\n"
            if command == "sync-worker"
            else ""
        )
        + "    print('clean')\n"
        "    raise SystemExit(0)\n",
    )
    result = subprocess.run(
        [str(registered_mbr), *argv],
        env={
            **common,
            FIRST: "synthetic",
            SECOND: "synthetic",
            SOURCE: "synthetic",
            "BACKUP_DATABASE_URL": "synthetic",
            "AUTH_SECRET": "synthetic",
            "FUTURE_SECRET": "synthetic",
        },
        capture_output=True,
        check=False,
        text=True,
        timeout=20,
    )
    assert (result.returncode, result.stdout) == (0, "clean\n"), result.stderr


@pytest.mark.parametrize("marker", [None, "build", "sync", ""])
def test_lane_child_refuses_a_reinjected_name_without_another_child(
    tmp_path: Path, marker: str | None, registered_mbr: Path
) -> None:
    import subprocess

    root = lane_project(tmp_path / "project")
    count = tmp_path / "count"
    install_lane_probe(
        registered_mbr,
        "from pathlib import Path\n"
        f"path = Path({str(count)!r})\n"
        "count = int(path.read_text()) + 1 if path.exists() else 1\n"
        "path.write_text(str(count))\n"
        "if count == 3: raise SystemExit('lane_child_repeated')\n"
        "os.environ['FUTURE_SECRET'] = 'synthetic'\n",
    )
    result = subprocess.run(
        [str(registered_mbr), "worker"],
        env={
            "PATH": os.defpath,
            "PROJECT_ROOT": str(root),
            **({"MB_LANE": marker} if marker is not None else {}),
        },
        capture_output=True,
        text=True,
        check=False,
        timeout=20,
    )
    assert result.returncode == 1
    assert "lane_environment_refused" in result.stderr
    assert "FUTURE_SECRET" in result.stderr
    assert "synthetic" not in result.stderr
    changed = ["MB_LANE"] if marker not in (None, "build") else []
    assert f"changed={changed!r}" in result.stderr
    assert count.read_text() == ("2" if marker is None else "1")


@pytest.mark.parametrize("warehouse", ["duckdb", "postgres", "bigquery", "snowflake"])
def test_build_admits_only_configured_warehouse_credentials(
    tmp_path: Path, warehouse: str
) -> None:
    from dataclasses import replace

    import yaml

    from metrics_book.project import WarehouseConfig
    from metrics_book.secrets.manifest import CORE_MANIFEST, read_entries

    project = load_project(lane_project(tmp_path / "project"))
    credentials = {
        "DESTINATION__DUCKDB__CREDENTIALS__TOKEN",
        "DESTINATION__POSTGRES__CREDENTIALS__PASSWORD",
    }
    manifest = project.root / "secrets.yml"
    entries = yaml.safe_load(manifest.read_text())
    entries.extend(dict(entries[0], name=name) for name in credentials)
    manifest.write_text(yaml.safe_dump(entries))
    project = replace(
        project, stack=replace(project.stack, warehouse=WarehouseConfig(warehouse, {}))
    )
    names = {
        s.name
        for s in read_entries(CORE_MANIFEST, core=True)
        if "jobs" in s.used_by and s.name.startswith(("WAREHOUSE_", "BENCHMARK_"))
    }
    names.update(credentials)
    expected = {
        "duckdb": {"DESTINATION__DUCKDB__CREDENTIALS__TOKEN"},
        "postgres": {
            "WAREHOUSE_DATABASE_URL",
            "WAREHOUSE_PUBLISHER_DATABASE_URL",
            "WAREHOUSE_READER_DATABASE_URL",
            "WAREHOUSE_DIAGNOSTICS_DATABASE_URL",
            "BENCHMARK_WAREHOUSE_DATABASE_URL",
            "DESTINATION__POSTGRES__CREDENTIALS__PASSWORD",
        },
        "bigquery": {
            "WAREHOUSE_BIGQUERY_CREDENTIALS_JSON",
            "WAREHOUSE_BIGQUERY_READER_CREDENTIALS_JSON",
        },
        "snowflake": {
            "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY",
            "WAREHOUSE_SNOWFLAKE_READER_PRIVATE_KEY",
        },
    }
    environment = lane_environment("build", project, dict.fromkeys(names, "synthetic"))
    assert environment.keys() & names == expected[warehouse]
    # The feeds worker loads and does no more: it has the login of its load child.
    loads = {
        "duckdb": {"DESTINATION__DUCKDB__CREDENTIALS__TOKEN"},
        "postgres": {
            "WAREHOUSE_DATABASE_URL",
            "DESTINATION__POSTGRES__CREDENTIALS__PASSWORD",
        },
        "bigquery": {"WAREHOUSE_BIGQUERY_CREDENTIALS_JSON"},
        "snowflake": {"WAREHOUSE_SNOWFLAKE_PRIVATE_KEY"},
    }
    environment = lane_environment("feeds", project, dict.fromkeys(names, "synthetic"))
    assert environment.keys() & names == loads[warehouse]


def test_only_the_postgres_build_lane_receives_the_publisher_login(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from dataclasses import replace

    from metrics_book.project import WarehouseConfig
    from metrics_book_runner.warehouses import load_warehouse
    from metrics_book_runner.warehouses.postgres import (
        PUBLISHER_URL_VARIABLE,
        PostgresWarehouse,
    )

    project = load_project(lane_project(tmp_path / "project"))
    project = replace(
        project, stack=replace(project.stack, warehouse=WarehouseConfig("postgres", {}))
    )
    source = {
        "WAREHOUSE_DATABASE_URL": "postgresql://warehouse:synthetic@localhost/warehouse",
        PUBLISHER_URL_VARIABLE: (
            "postgresql://warehouse_publisher:synthetic@localhost/warehouse"
        ),
    }
    build = lane_environment("build", project, source)
    assert build[PUBLISHER_URL_VARIABLE] == source[PUBLISHER_URL_VARIABLE]
    for lane in ("sync", "actions", "feeds", "observer", "scheduler"):
        assert PUBLISHER_URL_VARIABLE not in lane_environment(lane, project, source)
    assert PUBLISHER_URL_VARIABLE not in lane_environment("build", None, source)
    # The factory runs in the worker, without opening a database session.
    with monkeypatch.context() as patched:
        patched.setattr(os, "environ", build)
        warehouse = load_warehouse(project.stack.warehouse)
    assert isinstance(warehouse, PostgresWarehouse)
    assert warehouse.publisher_url == source[PUBLISHER_URL_VARIABLE]


def test_every_core_jobs_secret_has_an_explicit_lane_decision(tmp_path: Path) -> None:
    from dataclasses import replace

    from metrics_book.project import WarehouseConfig
    from metrics_book.secrets.manifest import CORE_MANIFEST, read_entries
    from metrics_book_runner.lane_environment import (
        BUILD_SECRETS,
        MONITORING_SECRETS,
        NO_LANE,
        SYNC_ACCESS_NAMES,
        SYNC_MASKING_NAMES,
        SYNC_READER_NAMES,
        warehouse_build_names,
    )

    project = load_project(lane_project(tmp_path / "project"))
    jobs = {
        s.name for s in read_entries(CORE_MANIFEST, core=True) if "jobs" in s.used_by
    }
    admitted: set[str] = set()
    decided = (
        set(
            BUILD_SECRETS
            | MONITORING_SECRETS
            | SYNC_ACCESS_NAMES
            | SYNC_READER_NAMES
            | SYNC_MASKING_NAMES
        )
        | NO_LANE.keys()
    )
    for warehouse in ("duckdb", "postgres", "bigquery", "snowflake"):
        for search in ("openai", "gemini"):
            configured = replace(
                project,
                stack=replace(
                    project.stack,
                    warehouse=WarehouseConfig(warehouse, {}),
                    search_provider=search,
                ),
            )
            decided.update(warehouse_build_names(configured.stack.warehouse))
            for lane in ("build", "sync", "actions", "feeds", "observer", "scheduler"):
                admitted.update(
                    lane_environment(
                        lane, configured, dict.fromkeys(jobs, "synthetic")
                    ).keys()
                    & jobs
                )
    assert jobs <= decided
    assert not admitted & NO_LANE.keys()
    assert admitted | NO_LANE.keys() == jobs
    assert all(NO_LANE.values())


def test_lane_entry_refuses_an_unset_console_context(
    capsys: pytest.CaptureFixture[str],
) -> None:
    from metrics_book_runner.lane_environment import enter_lane

    with pytest.raises(SystemExit) as refused:
        enter_lane("worker")
    assert refused.value.code == 1
    assert capsys.readouterr().err == "mbr: lane_entry_required\n"


@pytest.mark.parametrize("lane", ["build", "sync", "actions", "feeds", "observer"])
def test_python_lanes_preserve_image_runtime_flags(lane: str) -> None:
    flags = {
        **dict.fromkeys(("PYTHONUNBUFFERED", "PYTHONDONTWRITEBYTECODE"), "1"),
        # The jobs image's DuckDB allocator policy (stack/runner/Dockerfile).
        "DUCKDB_JE_MALLOC_CONF": "dirty_decay_ms:0,muzzy_decay_ms:0",
    }
    assert lane_environment(lane, None, {**flags, "FUTURE_SECRET": "synthetic"}) == {
        **flags,
        "MB_LANE": lane,
    }


@pytest.mark.parametrize("platform", ["darwin", "linux"])
def test_os_bookkeeping_is_public_only_on_macos(platform: str) -> None:
    import subprocess

    script = (
        "import importlib,sys\n"
        "from metrics_book_runner import lane_environment as policy\n"
        f"sys.platform = {platform!r}\n"
        "importlib.reload(policy)\n"
        f"expected = {platform == 'darwin'!r}\n"
        "name = '__CF_USER_TEXT_ENCODING'\n"
        "assert (name in policy.PUBLIC) == expected\n"
        "for lane in ('build', 'sync', 'actions', 'feeds', 'observer'):\n"
        "    result = policy.lane_environment(lane, None, "
        "{name: 'synthetic', 'FUTURE_SECRET': 'synthetic'})\n"
        "    assert result == ({name: 'synthetic', 'MB_LANE': lane} "
        "if expected else {'MB_LANE': lane})\n"
    )
    result = subprocess.run(
        [sys.executable, "-I", "-c", script],
        capture_output=True,
        text=True,
        check=False,
        timeout=20,
    )
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize(
    "payload,marker",
    [
        pytest.param(payload, marker, id=f"{name}-{marker}")
        for name, payload in (
            ("empty", b""),
            ("not-json", b"synthetic"),
            ("object", b"{}"),
            ("non-string", b"[1]"),
            ("truncated", b'["synthetic"'),
            ("oversized", b'["' + b"x" * 65536 + b'"]'),
            ("nested", b"[" * 16000),
        )
        for marker in (False, True)
    ]
    + [pytest.param(b'["--help"]', False, id="missing-marker")],
)
def test_bad_lane_arguments_pipe_refuses(payload: bytes, marker: bool) -> None:
    import subprocess

    reader, writer = os.pipe()
    with (
        lane_lifeline() as lifeline,
        os.fdopen(reader, "rb") as pipe,
        os.fdopen(writer, "wb", buffering=0) as output,
        subprocess.Popen(
            [
                sys.executable,
                "-I",
                "-m",
                "metrics_book_runner.entry",
                "--mb-lane-arguments-fd",
                str(pipe.fileno()),
                "--mb-lane-lifeline-fd",
                str(lifeline),
            ],
            pass_fds=(pipe.fileno(), lifeline),
            env={"MB_LANE": "build"} if marker else {},
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        ) as child,
    ):
        pipe.close()
        try:
            output.write(payload)
            output.close()
        except BrokenPipeError:
            output.close()
        stdout, stderr = child.communicate(timeout=20)
    assert child.returncode == 1
    refusal = json.loads(stderr.splitlines()[-1])
    assert refusal["code"] == "lane.arguments_invalid"
    assert refusal["field"] == "lane.arguments.pipe"
    assert refusal["rule"] and refusal["suggestion"]
    assert stdout == b""
    assert b"synthetic" not in stderr and b"x" * 100 not in stderr
    assert b"Traceback" not in stderr


# The child reads the whole value, then exits: the 60,000-byte value proves full
# delivery, and the short cases prove every exit status on the same wait branch.
@pytest.mark.parametrize(
    "status,value",
    [
        *((status, "value with spaces") for status in (0, 1, 75, -signal.SIGTERM)),
        (0, "x" * 60000),
    ],
    ids=["short-0", "short-1", "short-75", "short-sigterm", "pipe-buffer-0"],
)
def test_direct_lane_preserves_status_and_arguments(
    tmp_path: Path, registered_mbr: Path, status: int, value: str
) -> None:
    import subprocess

    root = lane_project(tmp_path / "project")
    arguments = json.dumps({"key": value})
    install_lane_probe(
        registered_mbr,
        "def enter_lane(command):\n"
        "    _original_enter_lane(command)\n"
        "    assert sys.orig_argv[1:3] == ['-I', '-m']\n"
        "    import inspect, signal\n"
        "    arguments = inspect.currentframe().f_back.f_locals\n"
        "    assert arguments['job'] == 'probe'\n"
        "    assert arguments['trigger'] == 'bench'\n"
        f"    assert arguments['arguments'] == {arguments!r}\n"
        "    assert arguments['max_wait_seconds'] == 7\n"
        "    print('arguments-received', flush=True)\n"
        + (
            "    os.kill(os.getpid(), signal.SIGTERM)\n"
            if status < 0
            else f"    raise SystemExit({status})\n"
        ),
    )
    result = subprocess.run(
        [
            str(registered_mbr),
            "run",
            "probe",
            "--trigger",
            "bench",
            "--args",
            arguments,
            "--max-wait-seconds",
            "7",
        ],
        env={"PROJECT_ROOT": str(root)},
        capture_output=True,
        check=False,
        timeout=20,
    )
    assert result.returncode == (128 - status if status < 0 else status), result.stderr
    assert result.stdout == b"arguments-received\n"
    assert result.stderr.count(b"mbr: prctl unavailable;") == (sys.platform != "linux")


@pytest.mark.parametrize(
    "signum", [signal.SIGTERM, signal.SIGINT, signal.SIGHUP, signal.SIGQUIT]
)
def test_parent_forwards_signals(
    tmp_path: Path, registered_mbr: Path, signum: int
) -> None:
    import subprocess

    root = lane_project(tmp_path / "project")
    install_lane_probe(
        registered_mbr,
        "def enter_lane(command):\n"
        "    _original_enter_lane(command)\n"
        "    import signal, time\n"
        f"    signal.signal({signum}, lambda *_: sys.exit(75))\n"
        "    print(os.getppid(), flush=True)\n"
        "    print(os.getpid(), flush=True)\n"
        "    while True: time.sleep(.01)\n",
    )
    with subprocess.Popen(
        [str(registered_mbr), "worker"],
        env={"PROJECT_ROOT": str(root)},
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    ) as parent:
        child_pid = None
        try:
            assert parent.stdout is not None
            assert parent.stdout.readline() == f"{parent.pid}\n"
            child_pid = int(parent.stdout.readline())
            parent.send_signal(signum)
            _, stderr = parent.communicate(timeout=20)
        finally:
            for pid in (child_pid, parent.pid):
                if pid is not None:
                    try:
                        os.killpg(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        parent.poll()
    assert parent.returncode == 75, stderr


def test_terminal_sigint_reaches_child_once_and_allows_cleanup(
    tmp_path: Path, registered_mbr: Path
) -> None:
    import subprocess

    root = lane_project(tmp_path / "project")
    install_lane_probe(
        registered_mbr,
        "def enter_lane(command):\n"
        "    _original_enter_lane(command)\n"
        "    import signal, time\n"
        "    import json\n"
        "    hits, cleaned = [], False\n"
        "    def stop(*_):\n"
        "        hits.append(True)\n"
        "        raise InterruptedError\n"
        "    signal.signal(signal.SIGINT, stop)\n"
        "    try:\n"
        "        try:\n"
        "            print(os.getpid(), flush=True)\n"
        "            signal.pause()\n"
        "        except InterruptedError:\n"
        "            time.sleep(.5)\n"
        "            cleaned = True\n"
        "    finally: print(json.dumps([len(hits), cleaned]), flush=True)\n"
        "    raise SystemExit(130)\n",
    )
    with subprocess.Popen(
        [str(registered_mbr), "worker"],
        env={"PROJECT_ROOT": str(root)},
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        start_new_session=True,
    ) as parent:
        child_pid = None
        try:
            assert parent.stdout is not None
            child_pid = int(parent.stdout.readline())
            os.killpg(parent.pid, signal.SIGINT)
            stdout, stderr = parent.communicate(timeout=20)
            assert parent.returncode == 130, stderr
            assert json.loads(stdout) == [1, True]
        finally:
            for pid in (child_pid, parent.pid):
                if pid is not None:
                    try:
                        os.killpg(pid, signal.SIGKILL)
                    except ProcessLookupError:
                        parent.poll()


@pytest.mark.parametrize("status", [75, -signal.SIGTERM])
@pytest.mark.parametrize("payload_size", [1, 60000], ids=["close", "write"])
def test_early_child_death_preserves_status_without_traceback(
    tmp_path: Path, registered_mbr: Path, status: int, payload_size: int
) -> None:
    import subprocess

    root = lane_project(tmp_path / "project")
    runner = install_lane_probe(registered_mbr, "")
    entry = runner / "entry.py"
    entry.write_text(
        entry.read_text().replace(
            "        reader.close()", "        reader.close()\n        child.wait()"
        )
    )
    protection = runner / "protection.py"
    protection.write_text(
        protection.read_text() + "\nif 'MB_LANE' in os.environ:\n"
        "    import signal\n"
        "    os.close(int(sys.argv[-1]))\n"
        + (
            f"    os._exit({status})\n"
            if status >= 0
            else "    os.kill(os.getpid(), signal.SIGTERM)\n"
        )
    )
    result = subprocess.run(
        [
            str(registered_mbr),
            "run",
            "probe",
            "--args",
            json.dumps({"key": "x" * payload_size}),
        ],
        env={"PROJECT_ROOT": str(root)},
        capture_output=True,
        check=False,
        timeout=20,
    )
    assert result.returncode == (status if status >= 0 else 128 - status), result.stderr
    assert result.stdout == b""
    assert b"Traceback" not in result.stderr


def test_parent_size_refusal_measures_encoded_bytes(
    tmp_path: Path, registered_mbr: Path
) -> None:
    import subprocess

    root = lane_project(tmp_path / "project")
    arguments = ["run", "probe", "--args", json.dumps({"key": "é" * 12000})]
    result = subprocess.run(
        [str(registered_mbr), *arguments],
        env={"PROJECT_ROOT": str(root)},
        capture_output=True,
        text=True,
        check=False,
        timeout=20,
    )
    refusal = json.loads(result.stderr.splitlines()[-1])
    assert result.returncode == 1
    assert refusal["code"] == "lane.arguments_invalid"
    assert refusal["field"] == "lane.arguments.pipe"
    assert refusal["value"] == len(json.dumps(arguments).encode()) > 65536
    assert refusal["suggestion"] == "Pass job arguments of at most 65536 encoded bytes"
    assert result.stdout == "" and "é" not in result.stderr


@pytest.mark.parametrize(
    "arguments",
    [[], ["0", "extra"], ["synthetic"]],
    ids=["argc2", "argc4", "non-integer"],
)
def test_lane_arguments_descriptor_syntax_refuses(arguments: list[str]) -> None:
    import subprocess

    with lane_lifeline() as lifeline:
        if arguments == ["synthetic"]:
            arguments = [*arguments, "--mb-lane-lifeline-fd", str(lifeline)]
        result = subprocess.run(
            [
                sys.executable,
                "-I",
                "-m",
                "metrics_book_runner.entry",
                "--mb-lane-arguments-fd",
                *arguments,
            ],
            pass_fds=(lifeline,),
            env={"MB_LANE": "build"},
            capture_output=True,
            check=False,
            timeout=20,
        )
    assert result.returncode == 1
    refusal = json.loads(result.stderr.splitlines()[-1])
    assert refusal["code"] == "lane.arguments_invalid"
    assert refusal["field"] == "lane.arguments.pipe"
    assert b"synthetic" not in result.stderr and b"Traceback" not in result.stderr


def test_lane_arguments_regular_file_refuses(tmp_path: Path) -> None:
    import subprocess

    path = tmp_path / "arguments.json"
    path.write_text('["--help"]')
    with path.open("rb") as pipe, lane_lifeline() as lifeline:
        result = subprocess.run(
            [
                sys.executable,
                "-I",
                "-m",
                "metrics_book_runner.entry",
                "--mb-lane-arguments-fd",
                str(pipe.fileno()),
                "--mb-lane-lifeline-fd",
                str(lifeline),
            ],
            pass_fds=(pipe.fileno(), lifeline),
            env={"MB_LANE": "build"},
            capture_output=True,
            check=False,
            timeout=20,
        )
    assert result.returncode == 1
    assert json.loads(result.stderr.splitlines()[-1])["field"] == "lane.arguments.pipe"
    assert b"--help" not in result.stderr and b"Traceback" not in result.stderr


def test_linux_lane_arguments_fifo_mode_refuses(runner_image: str) -> None:
    from testkit.postgres import container_name, docker

    script = """
import json, os, subprocess, sys
reader, writer = os.pipe()
life_reader, life_writer = os.pipe()
os.fchmod(reader, 0o640)
with subprocess.Popen([sys.executable, '-I', '-m', 'metrics_book_runner.entry',
    '--mb-lane-arguments-fd', str(reader),
    '--mb-lane-lifeline-fd', str(life_reader)], pass_fds=(reader, life_reader),
    env={'MB_LANE': 'build'}, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
    os.close(reader)
    try: os.write(writer, b'["--help"]')
    except BrokenPipeError: child.wait()
    os.close(writer)
    stdout, stderr = child.communicate(timeout=20)
assert child.returncode == 1, stderr
refusal = json.loads(stderr.splitlines()[-1])
assert refusal['code'] == 'lane.arguments_invalid'
assert refusal['field'] == 'lane.arguments.pipe'
assert not stdout and b'--help' not in stderr and b'Traceback' not in stderr
print('checked')
"""
    assert (
        docker(
            "run",
            "--rm",
            "--init",
            "--pids-limit=512",
            f"--name={container_name()}_lane_mode",
            "--user=1001:1000",
            "--entrypoint=python",
            runner_image,
            "-I",
            "-c",
            script,
        ).strip()
        == "checked"
    )


def test_linux_lane_child_stops_when_parent_is_killed(runner_image: str) -> None:
    from testkit.postgres import container_name, docker

    child = """
import importlib.abc, signal, sys
from metrics_book_runner import entry
class Hold(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname == 'metrics_book_runner.cli':
            print('ready', flush=True)
            signal.pause()
sys.meta_path.insert(0, Hold())
sys.argv = ['mbr', '--mb-lane-arguments-fd', sys.argv[1],
            '--mb-lane-lifeline-fd', sys.argv[2]]
entry.main()
"""
    parent = f"""
import os, subprocess, sys
reader, writer = os.pipe()
life_reader, life_writer = os.pipe()
child = subprocess.Popen([sys.executable, '-I', '-c', {child!r}, str(reader),
    str(life_reader)], pass_fds=(reader, life_reader),
    env={{'MB_LANE': 'build'}}, stdout=subprocess.PIPE, text=True)
os.close(reader)
os.write(writer, b'["--help"]')
os.close(writer)
assert child.stdout.readline() == 'ready\\n'
print(child.pid, flush=True)
child.wait()
"""
    script = f"""
import os, signal, subprocess, sys
from metrics_book_runner.protection import protect_process
protect_process()
signal.alarm(20)
parent = subprocess.Popen([sys.executable, '-I', '-c', {parent!r}],
    stdout=subprocess.PIPE, text=True)
child_pid = int(parent.stdout.readline())
try:
    parent.kill()
    parent.wait()
    pid, status = os.waitpid(child_pid, 0)
    assert pid == child_pid and os.waitstatus_to_exitcode(status) == -signal.SIGTERM
finally:
    for pid in (child_pid, parent.pid):
        try: os.kill(pid, signal.SIGKILL)
        except ProcessLookupError: parent.poll()
print('checked')
"""
    assert (
        docker(
            "run",
            "--rm",
            "--init",
            "--pids-limit=512",
            f"--name={container_name()}_lane_parent_death",
            "--user=1001:1000",
            "--entrypoint=python",
            runner_image,
            "-I",
            "-c",
            script,
        ).strip()
        == "checked"
    )


@pytest.mark.parametrize("death", ["parent", "lane"])
def test_native_lane_death_keeps_no_orphan(
    tmp_path: Path, registered_mbr: Path, death: str
) -> None:
    import subprocess

    import psutil
    from mbr_session_support import mbr_session_processes

    root = lane_project(tmp_path / "project")
    cleaned = tmp_path / "cleaned"
    install_lane_probe(
        registered_mbr,
        "def enter_lane(command):\n"
        "    _original_enter_lane(command)\n"
        "    import signal\n"
        "    from pathlib import Path\n"
        "    from metrics_book_runner.cli import stoppable\n"
        "    with stoppable():\n"
        "        try:\n"
        "            print(os.getpid(), flush=True)\n"
        "            signal.pause()\n"
        f"        finally: Path({str(cleaned)!r}).touch()\n",
    )
    console = subprocess.Popen(
        [str(registered_mbr), "worker"],
        env={"PROJECT_ROOT": str(root)},
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert console.stdout is not None
    owner = (console.pid, psutil.Process(console.pid).create_time())
    lane = psutil.Process(int(console.stdout.readline()))
    if death == "parent":
        console.kill()
        assert console.wait(timeout=20) == -signal.SIGKILL
        lane.wait(timeout=20)
        assert cleaned.exists()
    else:
        lane.kill()
        assert console.wait(timeout=20) == 137
        assert not cleaned.exists()
    assert not mbr_session_processes([owner])


def test_fixture_cleans_only_its_console_sessions(
    tmp_path: Path, registered_mbr: Path, mbr_lanes: list[tuple[int, float]]
) -> None:
    import subprocess

    import psutil
    from mbr_session_support import clean_mbr_sessions, mbr_session_processes

    root = lane_project(tmp_path / "project")
    install_lane_probe(
        registered_mbr,
        "def enter_lane(command):\n"
        "    _original_enter_lane(command)\n"
        "    import signal\n"
        "    print(os.getpid(), flush=True)\n"
        "    while True: signal.pause()\n",
    )
    console = subprocess.Popen(
        [str(registered_mbr), "worker"],
        env={"PROJECT_ROOT": str(root)},
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert console.stdout is not None
    owner = (console.pid, psutil.Process(console.pid).create_time())
    lane = psutil.Process(int(console.stdout.readline()))
    assert owner in mbr_lanes
    unrelated = subprocess.Popen(
        [sys.executable, "-I", "-c", "import signal; signal.pause()"],
        start_new_session=True,
    )
    try:
        assert console.pid in {p.pid for p in mbr_session_processes([owner])}
        started = owner[1]
        # A different start time represents a reused session leader PID.
        clean_mbr_sessions([(console.pid, started - 1)])
        assert console.poll() is None
        assert lane.is_running()
        assert unrelated.poll() is None
        clean_mbr_sessions([owner])
        assert not mbr_session_processes([owner])
        assert unrelated.poll() is None
        assert console.wait(timeout=20) == -signal.SIGKILL
        assert not lane.is_running() or lane.status() == psutil.STATUS_ZOMBIE
    finally:
        unrelated.kill()
        unrelated.wait(timeout=20)


@pytest.mark.parametrize("fault", ["integer", "file", "alias"])
def test_lane_lifeline_descriptor_refuses(tmp_path: Path, fault: str) -> None:
    import subprocess

    path = tmp_path / "lifeline"
    path.write_text("synthetic")
    reader, writer = os.pipe()
    with os.fdopen(writer, "wb") as output:
        output.write(b'["--help"]')
    with os.fdopen(reader, "rb") as arguments, path.open("rb") as regular:
        life = (
            "synthetic"
            if fault == "integer"
            else str(regular.fileno())
            if fault == "file"
            else str(arguments.fileno())
        )
        result = subprocess.run(
            [
                sys.executable,
                "-I",
                "-m",
                "metrics_book_runner.entry",
                "--mb-lane-arguments-fd",
                str(arguments.fileno()),
                "--mb-lane-lifeline-fd",
                life,
            ],
            pass_fds=(arguments.fileno(), regular.fileno()),
            env={"MB_LANE": "build"},
            capture_output=True,
            check=False,
            timeout=20,
        )
    assert result.returncode == 1
    refusal = json.loads(result.stderr.splitlines()[-1])
    assert refusal["code"] == "lane.arguments_invalid"
    assert refusal["field"] == "lane.arguments.pipe"
    assert result.stdout == b""
    assert b"synthetic" not in result.stderr and b"Traceback" not in result.stderr


def test_lanes_that_load_keep_its_settings_and_build_alone_the_pseudonymize_key(
    tmp_path: Path,
) -> None:
    """A name the lane drops is lost without a word: dlt's files stay in the
    in-memory /tmp, and a pipeline that pseudonymizes refuses for lack of a key."""
    compose = yaml.safe_load((REPOSITORY / "stack/compose.yml").read_text())
    settings = {
        name
        for name in compose["services"]["jobs"]["environment"]
        if name.startswith(("LOAD_", "BUILD_DISK_", "LAKE_"))
    }
    assert {
        load.SCRATCH_URI,
        disk_floor.BUILD_DISK_FLOOR,
        load.SCRATCH_CEILING,
        "LAKE_URI",
        "LAKE_CATALOG_MAX_BYTES",
    } <= settings
    # Where the jobs image bakes the pinned DuckLake extension. The lane dropping it
    # would let dbt-duckdb fetch the extension while a build runs (D9).
    extension = "MB_DUCKDB_EXTENSION_DIR"
    dockerfile = (REPOSITORY / "stack/runner/Dockerfile").read_text()
    assert f"ENV {extension}=/opt/duckdb/extensions\n" in dockerfile
    names = settings | {PSEUDONYMIZE_KEY, extension}
    project = load_project(lane_project(tmp_path / "project"))
    source = dict.fromkeys(names, "synthetic")

    assert names <= lane_environment("build", project, source).keys()
    # An app's feeds are loaded too, and nothing of theirs is pseudonymized.
    feeds = lane_environment("feeds", project, source).keys() & names
    assert feeds == names - {PSEUDONYMIZE_KEY}
    for lane in ("sync", "actions", "observer", "scheduler"):
        assert not names & lane_environment(lane, project, source).keys()
