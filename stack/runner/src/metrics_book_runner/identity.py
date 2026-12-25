"""Separate the worker's credentials from project step processes."""

import json
import os
import platform
import stat
import subprocess
import sys
import threading
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from socket import AF_UNIX, socket, socketpair

from metrics_book.output.codes import MAX_CREDENTIAL_BYTES
from metrics_book_runner.descendants import (
    ACTION_UID,
    FEED_UID,
    HANDLER_UID,
    SYNC_UID,
    lane_processes,
    process_status,
)


def worker_command(argv: Sequence[str]) -> list[str]:
    # setpriv drops the bounding set before setting inheritable capabilities.
    # Establish inheritance first, while root still has SETPCAP.
    return [
        "/usr/bin/setpriv",
        "--no-new-privs",
        "--inh-caps=-all,+setuid,+setgid,+kill",
        "--",
        "/usr/bin/setpriv",
        "--reuid=1001",
        "--regid=1000",
        "--clear-groups",
        "--bounding-set=-all",
        "--ambient-caps=-all,+setuid,+setgid,+kill",
        "--",
        *argv,
    ]


def secure_shared_stores() -> None:
    from metrics_book_runner.store_permissions import (
        LEGACY_MARTS_ROOT_MODE,
        MARTS_ROOT_MODE,
        PATH_FLAGS,
        SHARED_STORE_MODE,
    )

    marts = os.environ.get("MARTS_URI")
    descriptor = os.open(Path.from_uri(marts), PATH_FLAGS) if marts else None
    try:
        trusted = False
        if descriptor is not None:
            before = os.fstat(descriptor)
            if (before.st_uid, before.st_gid) not in ((1000, 1000), (1001, 1000)):
                raise PermissionError("Marts root owner must be 1000:1000 or 1001:1000")
            # A store from before the sticky root, or before the root lost group
            # write, is upgraded without losing access.
            trusted = before.st_uid == 1001 and stat.S_IMODE(before.st_mode) in (
                SHARED_STORE_MODE,
                LEGACY_MARTS_ROOT_MODE,
                MARTS_ROOT_MODE,
            )
            os.chown(f"/proc/self/fd/{descriptor}", 1001, 1000)
        uris = list(
            dict.fromkeys(
                [
                    *os.environ.get("RUNNER_SHARED_STORE_URIS", "").split(),
                    *([marts] if marts else []),
                ]
            )
        )
        owners = {
            uri: (
                os.fstat(descriptor).st_uid
                if uri == marts and descriptor is not None
                else Path.from_uri(uri).stat().st_uid
            )
            for uri in uris
        }
        if any(uid not in (1000, 1001) for uid in owners.values()):
            raise PermissionError("Shared store owner must be uid 1000 or 1001")
        for uid in (1000, 1001):
            owned = [uri for uri in uris if owners[uri] == uid]
            subprocess.run(
                store_helper(uid),
                env={
                    "PATH": os.defpath,
                    "RUNNER_SHARED_STORE_URIS": " ".join(owned),
                    "MARTS_URI": marts or "",
                    **(
                        {
                            "RUNNER_MARTS_FD": str(descriptor),
                            "RUNNER_MARTS_TRUSTED": "1" if trusted else "0",
                        }
                        if descriptor is not None and uid == 1001
                        else {}
                    ),
                },
                pass_fds=(descriptor,)
                if descriptor is not None and uid == 1001
                else (),
                stdin=subprocess.DEVNULL,
                check=True,
            )
        if descriptor is not None:
            # A step's own entries under the old root (mode 3770) go: root holds
            # no right to them without DAC_OVERRIDE, so the step identity empties
            # its folders and the root's owner removes what is left, both without
            # capabilities. The guard then refuses whatever stays (D5).
            for uid, phase in (
                (1000, "--empty-step-entries"),
                (1001, "--settle-marts"),
            ):
                subprocess.run(
                    [*store_helper(uid), phase],
                    env={"PATH": os.defpath, "RUNNER_MARTS_FD": str(descriptor)},
                    pass_fds=(descriptor,),
                    stdin=subprocess.DEVNULL,
                    check=True,
                )
    finally:
        if descriptor is not None:
            os.close(descriptor)


def store_helper(uid: int) -> list[str]:
    """A store helper as uid, group 1000, with no capability and no way to gain one."""
    return [
        "/usr/bin/setpriv",
        "--no-new-privs",
        f"--reuid={uid}",
        "--regid=1000",
        "--clear-groups",
        "--inh-caps=-all",
        "--ambient-caps=-all",
        "--bounding-set=-all",
        "--",
        sys.executable,
        "-I",
        "-m",
        "metrics_book_runner.store_permissions",
    ]


def current_uid() -> int:
    return os.geteuid()


def is_worker() -> bool:
    return platform.system() == "Linux" and current_uid() == 1001


def child_command(argv: Sequence[str], *, maintenance: bool = False) -> list[str]:
    if not is_worker():
        return list(argv)
    if not maintenance and argv[0] == sys.executable:
        argv = [str(Path(sys.executable).with_name("python-step")), *argv[1:]]
    return [
        "/usr/bin/setpriv",
        "--inh-caps=-all",
        "--ambient-caps=-all",
        *([] if maintenance else ["--reuid=1000", "--regid=1000", "--clear-groups"]),
        "--",
        *argv,
    ]


# A step raises its own oom_score_adj to this, the most the kernel takes, and
# the worker runs at 500 (stack/compose.yml): when the jobs container runs out
# of memory the kernel kills a step that keeps this value before the worker. A
# step can lower its own value again, no further than it was before, and then
# the worker may be picked. Raising a process's own value needs no privilege
# (docs/decisions/runner.md).
STEP_OOM_SCORE_ADJ = 1000
# util-linux's choom, beside setpriv in the jobs image.
CHOOM = "/usr/bin/choom"


def step_command(command: Sequence[str]) -> list[str]:
    """command, a child_command result, with choom between the identity
    switch and the step: choom runs as the step's own uid with no
    capabilities, raises its own oom_score_adj and execs the step, so the step
    keeps the process id, the identity, the descendants and the environment
    it would have had. Where the value cannot be written choom exits non-zero
    and the step never starts."""
    if platform.system() != "Linux":
        return list(command)
    raised = [CHOOM, "-n", str(STEP_OOM_SCORE_ADJ), "--"]
    if command[:1] == ["/usr/bin/setpriv"]:
        split = list(command).index("--") + 1
        return [*command[:split], *raised, *command[split:]]
    return [*raised, *command]


def render_command(argv: Sequence[str]) -> list[str]:
    if platform.system() != "Linux":
        return list(argv)
    if os.geteuid() != 1001:
        raise ValueError("preview_worker_identity")
    return [
        "/usr/bin/setpriv",
        "--inh-caps=-all",
        "--ambient-caps=-all",
        "--reuid=1002",
        "--regid=1002",
        "--clear-groups",
        "--",
        *argv,
    ]


def lane_command(uid: int, argv: Sequence[str]) -> list[str]:
    if platform.system() != "Linux" or os.geteuid() != 1001:
        raise ValueError("lane_worker_identity")
    status = process_status()
    if int(status[b"CapBnd"], 16):
        raise ValueError("lane_worker_bounding_set")
    if uid not in (1000, 1002, SYNC_UID, HANDLER_UID, ACTION_UID, FEED_UID):
        raise ValueError("lane_identity")
    return [
        "/usr/bin/setpriv",
        "--no-new-privs",
        "--inh-caps=-all",
        "--ambient-caps=-all",
        f"--reuid={uid}",
        f"--regid={uid}",
        "--clear-groups",
        "--",
        *argv,
    ]


ACTION_MODULE = "metrics_book_runner.action_lane"


def sync_command(
    module: str,
    arguments: Sequence[str] = (),
    *,
    state_uri: str | None = None,
    credential_fd: int | None = None,
) -> list[str]:
    """Launch installed core operations with isolated imports.

    An action's sender runs as the action lane's user and has no state directory.
    Arguments must never carry credentials: every other uid can read
    /proc/PID/cmdline. Use start_sync for the protected bootstrap pipe.
    """
    if module not in {
        "metrics_book_runner.protection",
        "metrics_book_runner.jobs.sync",
        ACTION_MODULE,
        "metrics_book_runner.notification_child",
    }:
        raise ValueError("sync_core_module")
    if module == "metrics_book_runner.jobs.sync" and state_uri is None:
        raise ValueError("sync_state_uri_required")
    if module == ACTION_MODULE and state_uri is not None:
        raise ValueError("action_state_uri_refused")
    return lane_command(
        ACTION_UID if module == ACTION_MODULE else SYNC_UID,
        [
            sys.executable,
            "-I",
            "-m",
            "metrics_book_runner.protection",
            *([] if credential_fd is None else ["credentials", str(credential_fd)]),
            "exec",
            module,
            *([] if state_uri is None else [state_uri]),
            *arguments,
        ],
    )


# A project's connection secret; neither part holds "__".
CONNECTION_SECRET = (
    r"CONNECTION__[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*__[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*"
)
SYNC_PUBLIC_NAMES = {
    "PATH",
    "LANG",
    "TZ",
    "DLT_DATA_DIR",
    "RUNTIME__DLTHUB_TELEMETRY",
    # The jobs image's DuckDB allocator policy, no secret: the sync child reads
    # DuckDB marts too, and a step name outside this set counts as a credential.
    "DUCKDB_JE_MALLOC_CONF",
}


class CredentialPayloadTooLargeError(ValueError):
    def __init__(self, size: int) -> None:
        self.size = size
        super().__init__("sync_credentials_bound")


def credential_payload(credentials: Mapping[str, str]) -> bytes:
    payload = json.dumps(credentials).encode()
    if len(payload) > MAX_CREDENTIAL_BYTES:
        raise CredentialPayloadTooLargeError(len(payload))
    return payload


def sync_credentials(
    values: Mapping[str, str],
    *,
    worker: bool = False,
    action: bool = False,
    notification: bool = False,
) -> dict[str, str]:
    """The credentials among `values`, or a refusal of any name with no place there.
    `worker` with `action` is the action lane's worker, `worker` alone the sync lane's.
    """
    # Imported here because context uses the launch helpers during initialization,
    # and entry.py imports this module before the process is protected.
    import re

    from metrics_book.project.notification_operations import NOTIFICATION_SECRET_NAMES
    from metrics_book.secrets.manifest import SYNC_DESTINATION_NAME
    from metrics_book_runner.context import (
        SYNC_ACCESS_NAMES,
        SYNC_MASKING_NAMES,
        SYNC_READER_NAMES,
    )

    public = frozenset(SYNC_PUBLIC_NAMES)
    additional: frozenset[str] = frozenset()
    if worker:
        from metrics_book_runner.lane_environment import (
            ACTION_WORKER_CREDENTIAL_NAMES,
            ACTIONS,
            MONITORING,
            PUBLIC,
            SYNC,
            SYNC_WORKER_CREDENTIAL_NAMES,
        )

        additional = (
            ACTION_WORKER_CREDENTIAL_NAMES if action else SYNC_WORKER_CREDENTIAL_NAMES
        )
        admitted = ACTIONS if action else SYNC | MONITORING
        public = (PUBLIC | admitted | {"MB_LANE"}) - additional
    credentials = {k: v for k, v in values.items() if k not in public}
    other = (
        credentials.keys()
        - SYNC_ACCESS_NAMES
        - SYNC_READER_NAMES
        - SYNC_MASKING_NAMES
        - additional
    )
    if notification:
        if (
            worker
            or action
            or credentials.keys()
            - {"SYNC_GRANT_DATABASE_URL"}
            - set(NOTIFICATION_SECRET_NAMES.values())
        ):
            raise ValueError("notification_credential_names")
        return credentials
    if action:
        if (
            credentials.keys()
            - (additional | {"SYNC_GRANT_DATABASE_URL"})
            - {key for key in credentials if re.fullmatch(CONNECTION_SECRET, key)}
        ):
            raise ValueError("action_credential_names")
        return credentials
    if any(
        not SYNC_DESTINATION_NAME.fullmatch(key)
        and not (worker and key in NOTIFICATION_SECRET_NAMES.values())
        for key in other
    ):
        raise ValueError("sync_credential_names")
    return credentials


def start_sync(
    arguments: Sequence[str] = (),
    *,
    environment: Mapping[str, str],
    state_uri: str | None = None,
    action: bool = False,
    notification: bool = False,
    pass_fds: Sequence[int] = (),
) -> subprocess.Popen[bytes]:
    if action and notification:
        raise ValueError("sync_child_operation")
    if lane_processes("actions" if action else "sync"):
        raise ValueError(
            "action_lane_not_quiescent" if action else "sync_lane_not_quiescent"
        )
    module = (
        "metrics_book_runner.notification_child"
        if notification
        else ACTION_MODULE
        if action
        else "metrics_book_runner.jobs.sync"
    )
    public = {k: v for k, v in environment.items() if k in SYNC_PUBLIC_NAMES}
    return start_with_credentials(
        lambda fd: sync_command(
            module,
            arguments,
            state_uri=state_uri,
            credential_fd=fd,
        ),
        environment=public,
        credentials=sync_credentials(
            environment, action=action, notification=notification
        ),
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        pass_fds=pass_fds,
        # The kernel lets any user continue (SIGCONT) a process of its own session.
        # Cleanup finds a lane's processes by user, so it does not need the session.
        new_session=True,
    )


def start_handler(stdin: int, stdout: int) -> subprocess.Popen[bytes]:
    """The process an action's handler runs in: a user of its own, an empty
    environment, the two ends of its pipe and nothing else open. The module takes
    the rest away before it runs a line of the handler."""
    return subprocess.Popen(
        # The kernel takes it before the worker when memory runs out, as a step.
        step_command(
            lane_command(
                HANDLER_UID,
                [sys.executable, "-I", "-m", "metrics_book.handlers.child"],
            )
        ),
        env={},
        cwd="/",
        stdin=stdin,
        stdout=stdout,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )


def start_feed_child() -> subprocess.Popen[bytes]:
    """The process that fetches one feed's pages: a user of its own, an empty
    environment and two pipes. What it asks, and with which token, comes over stdin."""
    return subprocess.Popen(
        # The kernel takes it before the worker when memory runs out, as a step.
        step_command(
            lane_command(
                FEED_UID,
                [sys.executable, "-I", "-m", "metrics_book_runner.feed_child"],
            )
        ),
        env={},
        cwd="/",
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        bufsize=0,
        start_new_session=True,
    )


def start_with_credentials(
    command: Callable[[int], Sequence[str]],
    *,
    environment: Mapping[str, str],
    credentials: Mapping[str, str],
    stdin: int | None = None,
    stdout: int | None = None,
    stderr: int | None = None,
    pass_fds: Sequence[int] = (),
    new_session: bool = False,
) -> subprocess.Popen[bytes]:
    payload = credential_payload(credentials)
    read_fd, write_fd = os.pipe()
    with os.fdopen(read_fd, "rb") as reader, os.fdopen(write_fd, "wb") as writer:
        process = subprocess.Popen(
            command(reader.fileno()),
            pass_fds=(reader.fileno(), *pass_fds),
            env=environment,
            stdin=stdin,
            stdout=stdout,
            stderr=stderr,
            start_new_session=new_session,
        )
        reader.close()
        try:
            writer.write(payload)
            writer.flush()
        except BaseException:
            process.kill()
            process.wait()
            raise
    return process


# Descendant cleanup covers the whole process, so all child callers share this lock.
CHILD_LOCK = threading.Lock()


def launch_child(
    argv: Sequence[str],
    environment: Mapping[str, str],
    *,
    stdin: int,
    stderr: int = subprocess.STDOUT,
    pass_fds: Sequence[int] = (),
) -> tuple[subprocess.Popen[bytes], set[int]]:
    from metrics_book_runner.descendants import descendant_ids, refuse_after_failure
    from metrics_book_runner.protection import enable_subreaper

    refuse_after_failure()
    enable_subreaper()
    existing = descendant_ids(set())
    return subprocess.Popen(
        step_command(child_command(argv)),
        stdin=stdin,
        env=environment,
        stdout=subprocess.PIPE,
        stderr=stderr,
        pass_fds=tuple(pass_fds),
        start_new_session=True,
    ), existing


# Runner modules start children only through this module, which the Semgrep
# rule runner-network-confined names; other modules import these instead.
PIPE = subprocess.PIPE
DEVNULL = subprocess.DEVNULL
ChildTimeout = subprocess.TimeoutExpired
type ChildProcess = subprocess.Popen[bytes]


def child_argv(argv: Sequence[str]) -> list[str]:
    if isinstance(argv, str) or not argv or any(type(part) is not str for part in argv):
        raise ValueError("child_argv")
    return list(argv)


def start_child(
    argv: Sequence[str],
    *,
    environment: Mapping[str, str],
    maintenance: bool = False,
    stdin: int = DEVNULL,
    stdout: int = DEVNULL,
    stderr: int = DEVNULL,
    pass_fds: Sequence[int] = (),
    new_session: bool = False,
) -> ChildProcess:
    """Start argv under child_command's identity with only the given environment."""
    return subprocess.Popen(
        child_command(child_argv(argv), maintenance=maintenance),
        env=dict(environment),
        stdin=stdin,
        stdout=stdout,
        stderr=stderr,
        pass_fds=tuple(pass_fds),
        start_new_session=new_session,
    )


def child_receipt_pair() -> tuple[socket, socket]:
    return socketpair(AF_UNIX)


def child_receipt_socket(descriptor: int) -> socket:
    return socket(fileno=descriptor)


def run_child(
    argv: Sequence[str],
    *,
    environment: Mapping[str, str],
    timeout: float,
    maintenance: bool = False,
) -> subprocess.CompletedProcess[str]:
    """Run argv under child_command's identity and capture its text output."""
    return subprocess.run(
        child_command(child_argv(argv), maintenance=maintenance),
        env=dict(environment),
        stdin=DEVNULL,
        timeout=timeout,
        capture_output=True,
        text=True,
        check=False,
    )


def share_directory(path: Path) -> None:
    if is_worker():
        path.chmod(0o2770)


if __name__ == "__main__":
    from metrics_book_runner.protection import (
        drop_core_dumps,
        protection_failure_message,
    )

    try:
        drop_core_dumps()
    except (OSError, AttributeError) as error:
        sys.stderr.write(protection_failure_message(error) + "\n")
        raise SystemExit(1) from None
    argv = sys.argv[1:]
    unprivileged = argv[0] == "--unprivileged"
    if unprivileged:
        argv = argv[1:]
    if os.geteuid() == 0:
        secure_shared_stores()
        argv = (
            [
                "/usr/bin/setpriv",
                "--no-new-privs",
                "--reuid=1001",
                "--regid=1000",
                "--clear-groups",
                "--inh-caps=-all",
                "--ambient-caps=-all",
                "--bounding-set=-all",
                "--",
                *argv,
            ]
            if unprivileged
            else worker_command(argv)
        )
    os.execv(argv[0], argv)
