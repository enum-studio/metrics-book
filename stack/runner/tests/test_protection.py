import ctypes
import errno
import json
import os
import platform
import resource
import subprocess
import sys
from pathlib import Path

import pytest

from metrics_book_runner import protection

WARNING = "mbr: prctl unavailable; process memory is not protected\n"


@pytest.mark.parametrize(
    "payload,credential_byte",
    [
        pytest.param(b'{"DATABASE_URL":"\xff"}', b"\xff", id="invalid_utf8"),
        pytest.param(b'{"DATABASE_URL":"Q"', b"Q", id="malformed_json"),
    ],
)
def test_unreadable_pipe_credentials_refuse_without_input_bytes(
    payload: bytes, credential_byte: bytes
) -> None:
    reader, writer = os.pipe()
    with os.fdopen(writer, "wb") as pipe:
        pipe.write(payload)
    with pytest.raises(ValueError) as raised:
        protection.read_sync_credentials(reader, worker=True)
    assert credential_byte not in str(raised.value).encode()
    assert str(raised.value) == "sync_credentials_input"
    assert raised.value.__context__ is None


@pytest.mark.parametrize(
    "payload",
    [
        pytest.param(b"[[", id="past_bound"),
        pytest.param(b"[" * 16000, id="deep"),
        pytest.param(
            '{"DATABASE_URL":"\\"","nested":[[]]}'.encode("utf-16-le"), id="utf16"
        ),
    ],
)
def test_pipe_depth_refuses_before_parsing_on_a_small_stack(payload: bytes) -> None:
    result = subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            """
import json, os, sys, threading
from metrics_book_runner import identity, protection
parsed, refused = [], []
def read():
    def trace(frame, event, argument):
        if event == "call" and frame.f_code is json.loads.__code__:
            parsed.append(True)
    sys.setprofile(trace)
    try:
        protection.read_sync_credentials(0, worker=True)
    except ValueError as error:
        refused.append(str(error))
small_stack = 64 * 1024
try:
    threading.stack_size(small_stack)
except ValueError:
    # Keep the small-stack constraint where pthread requires a higher minimum.
    if "SC_THREAD_STACK_MIN" not in os.sysconf_names:
        raise
    minimum = os.sysconf("SC_THREAD_STACK_MIN")
    if minimum <= small_stack:
        raise
    threading.stack_size(minimum)
thread = threading.Thread(target=read)
thread.start()
thread.join()
assert refused == ["sync_credentials_input"], refused
assert not parsed, "nested input reached json.loads"
""",
        ],
        input=payload,
        capture_output=True,
        check=False,
        timeout=20,
    )
    assert result.returncode == 0, result.stderr.decode(errors="replace")


def test_pipe_credentials_allow_brackets_and_escapes_in_strings() -> None:
    credentials = {"DATABASE_URL": '[{"\\\\"}]]' * 10 + "\\"}
    reader, writer = os.pipe()
    with os.fdopen(writer, "wb") as pipe:
        pipe.write(json.dumps(credentials).encode())
    assert protection.read_sync_credentials(reader, worker=True) == credentials


def test_the_unprotected_warning_prints_once_per_process(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(platform, "system", lambda: "Darwin")
    protection.warn_unprotected.cache_clear()
    protection.protect_process()
    protection.protect_process()
    assert capsys.readouterr().err == WARNING


def test_protection_turns_core_dumps_off_on_every_platform(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(platform, "system", lambda: "Darwin")
    protection.protect_process()
    assert resource.getrlimit(resource.RLIMIT_CORE) == (1, 1)


def test_exec_inherits_core_limit_and_cannot_raise_it() -> None:
    result = subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            """
import os, sys
from metrics_book_runner.protection import drop_core_dumps
drop_core_dumps()
os.execv(sys.executable, [sys.executable, '-I', '-c', '''
import resource
import pytest
# A pipe-dump mutation proof needs the shared host's core_pattern changed.
# Check the inherited limit without changing that global setting.
assert resource.getrlimit(resource.RLIMIT_CORE) == (1, 1)
resource.setrlimit(resource.RLIMIT_CORE, (0, 1))
assert resource.getrlimit(resource.RLIMIT_CORE) == (0, 1)
with pytest.raises(ValueError):
    resource.setrlimit(resource.RLIMIT_CORE, (2, 1))
with pytest.raises((ValueError, PermissionError)):
    resource.setrlimit(resource.RLIMIT_CORE, (2, 2))
'''])
""",
        ],
        capture_output=True,
        timeout=20,
        check=False,
    )
    assert result.returncode == 0, result.stderr.decode()


def test_non_linux_keeps_inherited_zero_hard_limit() -> None:
    result = subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            "import platform, resource; "
            "platform.system = lambda: 'Darwin'; "
            "resource.setrlimit(resource.RLIMIT_CORE, (0, 0)); "
            "from metrics_book_runner.protection import protect_process; "
            "protect_process(); "
            "assert resource.getrlimit(resource.RLIMIT_CORE) == (0, 0)",
        ],
        capture_output=True,
        timeout=20,
        check=False,
    )
    assert result.returncode == 0, result.stderr.decode()


@pytest.mark.parametrize("uid", [0, 1000, 1001, 1002, 1003, 1004, 1005, 1006])
def test_linux_refuses_zero_hard_core_limit_at_every_uid(uid: int) -> None:
    result = subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            """
import platform, resource, sys
import pytest
from metrics_book_runner import protection
platform.system = lambda: 'Linux'
uid = int(sys.argv[1])
protection.os.geteuid = lambda: uid
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
with pytest.raises(OSError, match='inherited hard RLIMIT_CORE is 0'):
    protection.drop_core_dumps()
assert resource.getrlimit(resource.RLIMIT_CORE) == (0, 0)
""",
            str(uid),
        ],
        capture_output=True,
        timeout=20,
        check=False,
    )
    assert result.returncode == 0, result.stderr.decode()


@pytest.mark.parametrize(
    "entrypoint,uid",
    [
        ("entry", 0),
        ("entry", 1000),
        ("entry", 1001),
        ("cli", 1000),
        ("cli", 1001),
        ("identity", 0),
        ("identity", 1000),
        ("identity", 1001),
        ("lane_reaper", 1000),
        ("sync_observer", 1001),
    ],
)
def test_core_limit_refusal_prints_cause_and_fix(entrypoint: str, uid: int) -> None:
    result = subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            """
import os, platform, resource, runpy, sys
if sys.argv[1] == 'cli':
    from metrics_book_runner import cli
    from typer import Exit
if sys.argv[1] == 'sync_observer':
    from metrics_book_runner import sync_observer
platform.system = lambda: 'Linux'
uid = int(sys.argv[2])
os.geteuid = lambda: uid
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
forbidden_calls = {'secure_shared_stores'}
if sys.argv[1] == 'sync_observer':
    forbidden_calls.update({'_catalog_name', 'local_sync_status'})
def before_provider(frame, event, argument):
    if event == 'call' and frame.f_code.co_name in forbidden_calls:
        raise AssertionError('runner continued with hard core limit 0')
sys.setprofile(before_provider)
if sys.argv[1] == 'entry':
    sys.platform = 'linux'
    import metrics_book_runner.entry
elif sys.argv[1] == 'cli':
    try:
        cli.protect_runner()
    except Exit as error:
        raise SystemExit(error.exit_code) from None
elif sys.argv[1] == 'lane_reaper':
    from metrics_book_runner import lane_reaper
    lane_reaper.main()
elif sys.argv[1] == 'sync_observer':
    raise SystemExit(sync_observer.main(['contacts']))
else:
    sys.argv = ['identity', '/bin/true']
    runpy.run_module('metrics_book_runner.identity', run_name='__main__')
""",
            entrypoint,
            str(uid),
        ],
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    assert result.returncode == 1, result.stderr
    assert result.stdout == ""
    if entrypoint == "sync_observer":
        # The observer speaks one closed-set token line the CLI parses; the CLI
        # attaches the same fix as this token's suggestion.
        assert result.stderr == "sync observer refused: sync_observer_core_limit\n"
        return
    assert result.stderr == (
        "mbr: inherited hard RLIMIT_CORE is 0; cannot block pipe core dumps; "
        "start the container with --ulimit core=1 (Compose: ulimits: core: 1), "
        "or raise the hard core limit above 0 in the container runtime or for "
        "this login; "
        "refusing to start\n"
    )


@pytest.mark.parametrize(
    "error", [OSError("untrusted detail"), AttributeError("prctl")]
)
def test_other_protection_failures_keep_the_prctl_refusal(
    error: OSError | AttributeError,
) -> None:
    assert protection.protection_failure_message(error) == (
        "mbr: cannot make runner non-dumpable; refusing to start"
    )


def test_missing_proc_children_names_the_containment_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(platform, "system", lambda: "Linux")
    monkeypatch.setattr(os, "getpid", lambda: -1)
    with pytest.raises(protection.SubreaperError) as failed:
        protection.enable_subreaper()
    assert failed.value.errno == errno.ENOENT
    assert failed.value.filename == "/proc/self/task/-1/children"
    message = protection.protection_failure_message(failed.value)
    assert "cannot contain step descendants" in message
    assert "CONFIG_PROC_CHILDREN" in message
    assert "non-dumpable" not in message


def test_the_unprotected_warning_is_not_repeated_in_the_lane_child(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(platform, "system", lambda: "Darwin")
    monkeypatch.setenv("MB_LANE", "build")
    protection.warn_unprotected.cache_clear()
    protection.protect_process()
    assert capsys.readouterr().err == ""


def test_linux_applies_protection_again_on_every_call(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # protect_sync_process repeats it after the switch to uid 1003, which can
    # reset the dumpable flag, so no call may be skipped.
    calls: list[int] = []

    class Libc:
        def prctl(self, option: int, *_: object) -> int:
            calls.append(option)
            return 0

    monkeypatch.setattr(platform, "system", lambda: "Linux")
    monkeypatch.setattr(ctypes, "CDLL", lambda *_, **__: Libc())
    monkeypatch.setattr(
        protection,
        "enable_subreaper",
        lambda: calls.append(protection.PR_SET_CHILD_SUBREAPER),
    )
    protection.protect_process()
    protection.protect_process()
    assert calls.count(protection.PR_SET_DUMPABLE) == 2
    assert calls.count(protection.PR_SET_CHILD_SUBREAPER) == 2


@pytest.mark.parametrize(
    "field,value",
    [
        ("run_id", 1),
        ("status", False),
        ("load_ids", "package"),
        ("load_ids", [1]),
        ("result_failed", 1),
        ("mode", []),
        ("failed_run_id", 7),
        ("attempted_requests", True),
        ("attempted_requests", "1"),
        ("started_at", True),
        ("started_at", "1"),
        ("started_at", float("nan")),
        ("outcome", []),
    ],
)
def test_observer_refuses_malformed_fact_fields(field: str, value: object) -> None:
    raw = {"run_id": "run", "status": "failed", field: value}
    with pytest.raises(ValueError, match="sync_observation_input"):
        protection._read_facts([raw])


def test_observer_decodes_all_fact_fields_without_coercing_types() -> None:
    facts = protection._read_facts(
        [
            dict(
                run_id="run",
                status="failed",
                load_ids=["package"],
                result_failed=False,
                mode="resume",
                failed_run_id="older",
                attempted_requests=1,
                started_at=123.5,
                outcome="refused",
            )
        ]
    )
    assert facts[0].load_ids == ("package",)
    assert facts[0].outcome == "refused"
    assert facts[0].attempted_requests == 1 and facts[0].started_at == 123.5


@pytest.mark.parametrize("caller", ["arguments", "credentials", "lifeline"])
@pytest.mark.parametrize("fault", ["owner", "mode", "file"])
def test_private_json_rejects_untrusted_descriptors(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caller: str, fault: str
) -> None:
    path = tmp_path / "payload"
    if fault == "file":
        path.write_text("{}")
        path.chmod(0o600)
    else:
        os.mkfifo(path, 0o600)
        if fault == "mode":
            path.chmod(0o640)
    fd = os.open(path, os.O_RDWR | os.O_NONBLOCK)
    if fault != "file":
        os.write(fd, b"{}")
    if fault == "owner":
        owner = os.geteuid()
        monkeypatch.setattr(os, "geteuid", lambda: owner + 1)
    if fault == "mode":
        monkeypatch.setattr(platform, "system", lambda: "Linux")
    with pytest.raises(ValueError, match=r"^sync_credentials_pipe$"):
        if caller == "arguments":
            protection.read_private_json(fd, 65536, worker=True)
        elif caller == "credentials":
            protection.read_sync_credentials(fd, worker=True)
        else:
            with os.fdopen(fd, "rb") as pipe:
                protection.check_private_pipe(pipe.fileno(), worker=True)


@pytest.mark.parametrize("state", ["alive", "before", "after"])
def test_lifeline_stops_only_after_its_writer_is_gone(state: str) -> None:
    import signal

    reader, writer = os.pipe()
    with os.fdopen(reader, "rb") as pipe, os.fdopen(writer, "wb") as lifeline:
        if state == "before":
            lifeline.close()
        with subprocess.Popen(
            [
                sys.executable,
                "-I",
                "-c",
                "import signal,sys; "
                "from metrics_book_runner.protection import watch_lane_parent; "
                "watch_lane_parent(int(sys.argv[1])); print('ready',flush=True); "
                "exec(\"sys.stdin.buffer.read(1); print('alive')\" "
                "if sys.argv[2] == 'alive' else \"while True: signal.pause()\")",
                str(pipe.fileno()),
                state,
            ],
            pass_fds=(pipe.fileno(),),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        ) as child:
            try:
                assert child.stdout is not None
                if state != "before":
                    assert child.stdout.readline() == b"ready\n"
                if state == "after":
                    lifeline.close()
                stdout, stderr = child.communicate(
                    input=b"x" if state == "alive" else None, timeout=20
                )
                assert child.returncode == (
                    0 if state == "alive" else -signal.SIGTERM
                ), stderr
                if state == "alive":
                    assert stdout == b"alive\n"
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait(timeout=20)


def test_lane_private_descriptors_do_not_reach_exec() -> None:
    arguments, output = os.pipe()
    life, writer = os.pipe()
    with os.fdopen(output, "wb") as pipe:
        pipe.write(b"[]")
    with os.fdopen(arguments, "rb"), os.fdopen(life, "rb"), os.fdopen(writer, "wb"):
        result = subprocess.run(
            [
                sys.executable,
                "-I",
                "-c",
                """
import os, subprocess, sys
from metrics_book_runner.protection import read_private_json, watch_lane_parent
arguments, life = map(int, sys.argv[1:])
assert read_private_json(arguments, 65536, worker=True) == []
watch_lane_parent(life)
probe = '''import os, sys
for fd in map(int, sys.argv[1:]):
    try:
        os.fstat(fd)
    except OSError:
        continue
    raise AssertionError("private descriptor inherited")
'''
subprocess.run([sys.executable, '-I', '-c', probe, str(arguments), str(life)],
               close_fds=False, check=True)
assert not os.get_inheritable(life)
""",
                str(arguments),
                str(life),
            ],
            pass_fds=(arguments, life),
            capture_output=True,
            timeout=20,
            check=False,
        )
    assert result.returncode == 0, result.stderr.decode()


def test_lifeline_directs_stop_to_main_thread_after_handlers_are_installed() -> None:
    reader, writer = os.pipe()
    with (
        os.fdopen(reader, "rb"),
        os.fdopen(writer, "wb") as lifeline,
        subprocess.Popen(
            [
                sys.executable,
                "-I",
                "-c",
                """
import signal, sys, threading
from metrics_book_runner.cli import stoppable
from metrics_book_runner.protection import watch_lane_parent
# Observe the real signal operation, without replacing it.
def profile(frame, event, function):
    if event == 'c_call' and function is signal.pthread_kill:
        print('directed', flush=True)
threading.setprofile(profile)
from typer import Exit
try:
    with stoppable():
        watch_lane_parent(int(sys.argv[1]))
        print('ready', flush=True)
        try:
            while True: signal.pause()
        finally:
            print('cleanup', flush=True)
except Exit as stopped:
    raise SystemExit(stopped.exit_code)
""",
                str(reader),
            ],
            pass_fds=(reader,),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        ) as child,
    ):
        try:
            assert child.stdout is not None
            assert child.stdout.readline() == b"ready\n"
            lifeline.close()
            stdout, stderr = child.communicate(timeout=20)
            assert stdout == b"directed\ncleanup\n"
            assert b"stopped by SIGTERM" in stderr
            assert child.returncode == 143
            assert b"Traceback" not in stderr
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=20)


def test_a_sender_takes_its_settings_from_the_image() -> None:
    """They are set before the database driver is loaded."""
    result = subprocess.run(
        [
            sys.executable,
            "-I",
            "-c",
            """
import os, sys, tempfile
from metrics_book_runner import protection
assert not {'psycopg', 'psycopg_binary'} & sys.modules.keys()
protection.without_private_directory()
assert {name: os.environ[name] for name in protection.SENDER_LIBRARY_PATHS} == {
    'HOME': '/nonexistent',
    'TMPDIR': '/nonexistent',
    'OPENSSL_CONF': '/dev/null',
    'OPENSSL_MODULES': '/nonexistent',
    'OPENSSL_ENGINES': '/nonexistent',
    'SSL_CERT_FILE': '/etc/ssl/certs/ca-certificates.crt',
    'SSL_CERT_DIR': '/etc/ssl/certs',
    'PGGSSENCMODE': 'disable',
}
assert tempfile.gettempdir() == '/nonexistent'
import metrics_book_runner.action_lane
# The sender loads none of these.
assert not {'dlt', 'duckdb', 'dbt'} & sys.modules.keys()
""",
        ],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize("uid", [0, 1000, 1001, 1002, 1004, 1006])
def test_no_other_user_counts_as_a_protected_sender(
    monkeypatch: pytest.MonkeyPatch, uid: int
) -> None:
    monkeypatch.setattr(protection.platform, "system", lambda: "Linux")
    monkeypatch.setattr(protection.os, "getuid", lambda: uid)
    monkeypatch.setattr(protection.os, "getgid", lambda: uid)
    for asked in (uid, protection.SYNC_UID, protection.ACTION_UID):
        with pytest.raises(ValueError, match="sync_identity"):
            protection.protect_sync_process(asked)


@pytest.mark.parametrize("uid", [0, 1000, 1001, 1002, 1003, 1004, 1005])
def test_no_other_user_fetches_a_feed(
    monkeypatch: pytest.MonkeyPatch, uid: int
) -> None:
    monkeypatch.setattr(protection.platform, "system", lambda: "Linux")
    monkeypatch.setattr(protection.os, "getuid", lambda: uid)
    monkeypatch.setattr(protection.os, "getgid", lambda: uid)
    with pytest.raises(ValueError, match="sync_identity"):
        protection.protect_feed_child()


@pytest.mark.parametrize("uid,asked", [(1003, 1005), (1005, 1003)])
def test_one_senders_user_never_passes_for_the_other(
    monkeypatch: pytest.MonkeyPatch, uid: int, asked: int
) -> None:
    monkeypatch.setattr(protection.platform, "system", lambda: "Linux")
    monkeypatch.setattr(protection.os, "getuid", lambda: uid)
    monkeypatch.setattr(protection.os, "getgid", lambda: uid)
    with pytest.raises(ValueError, match="sync_identity"):
        protection.protect_sync_process(asked)
