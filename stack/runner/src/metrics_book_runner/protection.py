"""Process protection before the command imports project or job code."""

import ctypes
import json
import math
import os
import platform
import re
import resource
import signal
import stat
import sys
import tempfile
from collections.abc import Sequence
from dataclasses import asdict, dataclass
from functools import cache
from pathlib import Path
from threading import Thread, main_thread
from typing import TYPE_CHECKING
from urllib.parse import unquote, urlsplit

from metrics_book.output.codes import MAX_CREDENTIAL_BYTES
from metrics_book_runner.descendants import (
    ACTION_UID,
    FEED_UID,
    SYNC_UID,
    process_status,
)

if TYPE_CHECKING:
    from metrics_book_runner.sync_control import RunFact

PR_GET_DUMPABLE = 3
PR_SET_DUMPABLE = 4
PR_SET_CHILD_SUBREAPER = 36
PR_GET_CHILD_SUBREAPER = 37


class ProcessProtectionError(OSError):
    """A required process protection could not be established."""


class CoreLimitError(ProcessProtectionError):
    """Distinguish an inherited core limit from a prctl failure."""


class SubreaperError(ProcessProtectionError):
    """The kernel cannot contain and enumerate step descendants."""


def protection_failure_message(error: OSError | AttributeError) -> str:
    if isinstance(error, CoreLimitError):
        return (
            f"mbr: {error}; start the container with --ulimit core=1 "
            "(Compose: ulimits: core: 1), or raise the hard core limit above 0 "
            "in the container runtime or for this login; refusing to start"
        )
    if isinstance(error, SubreaperError):
        return (
            f"mbr: {error}; use a Linux kernel with CONFIG_PROC_CHILDREN and "
            "child subreaper support; provide readable /proc task children and "
            "allow subreaper prctl calls; refusing to start"
        )
    return "mbr: cannot make runner non-dumpable; refusing to start"


def drop_core_dumps() -> None:
    """Block file and pipe dumps after exec restores a child's dumpability.

    Linux v6.8 aborts pipe dumps at limit 1 before ignoring other limits:
    https://github.com/torvalds/linux/blob/v6.8/fs/coredump.c#L591-L613
    File dumps require at least binfmt->min_coredump (a page for ELF):
    https://github.com/torvalds/linux/blob/v6.8/fs/coredump.c#L654-L655
    Linux v6.16 socket handlers ignore the limit without the pipe guard:
    https://github.com/torvalds/linux/blob/v6.16/fs/coredump.c#L919-L920
    The soft limit decides. A dependency calling setrlimit with soft limit 0
    reopens its pipe dump. prlimit requires the caller's real uid and gid to
    match the target's real, effective and saved ids. Such siblings can already
    read each other's /proc files when dumpable.
    Descendants cannot raise either limit above 1 without CAP_SYS_RESOURCE.
    Compose and setrlimit set bytes; shell `ulimit -c 1` means 512 bytes.
    protect_process separately disables runner dumpability with prctl.
    Every mbr process on Linux refuses an inherited hard limit of 0, including
    the root entrypoint before it can load secrets. Only non-Linux keeps 0.
    """
    limit = 0 if resource.getrlimit(resource.RLIMIT_CORE)[1] == 0 else 1
    if limit == 0 and platform.system() == "Linux":
        raise CoreLimitError(
            "inherited hard RLIMIT_CORE is 0; cannot block pipe core dumps"
        )
    resource.setrlimit(resource.RLIMIT_CORE, (limit, limit))


def protect_process() -> None:
    # Not cached: protect_sync_process applies it again after the identity switch.
    drop_core_dumps()
    if platform.system() != "Linux":
        warn_unprotected()
        return
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        protected = (
            libc.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) == 0
            and libc.prctl(PR_GET_DUMPABLE, 0, 0, 0, 0) == 0
        )
    except (OSError, AttributeError) as error:
        raise ProcessProtectionError("cannot make runner non-dumpable") from error
    if not protected:
        raise ProcessProtectionError("cannot make runner non-dumpable")
    enable_subreaper()


def check_private_pipe(fd: int, *, worker: bool) -> None:
    info = os.fstat(fd)
    owner = os.geteuid() if worker else 1001
    if (
        not stat.S_ISFIFO(info.st_mode)
        or info.st_uid != owner
        or (
            (not worker or platform.system() == "Linux")
            and stat.S_IMODE(info.st_mode) != 0o600
        )
    ):
        raise ValueError("sync_credentials_pipe")


def watch_lane_parent(fd: int) -> None:
    pipe = os.fdopen(fd, "rb", buffering=0)
    try:
        check_private_pipe(pipe.fileno(), worker=True)
        os.set_inheritable(fd, False)
    except BaseException:
        pipe.close()
        raise

    main_ident = main_thread().ident
    assert main_ident is not None

    def watch() -> None:
        try:
            with pipe:
                pipe.read(1)
        finally:
            signal.pthread_kill(main_ident, signal.SIGTERM)

    Thread(target=watch, daemon=True).start()


def read_private_json(fd: int, limit: int, *, worker: bool) -> object:
    with os.fdopen(fd, "rb") as pipe:
        check_private_pipe(pipe.fileno(), worker=worker)
        raw = pipe.read(limit + 1)
    if len(raw) > limit:
        raise ValueError("sync_credentials_input")
    # The pipe writer emits UTF-8; NUL would let UTF-16/32 bypass escape scanning.
    if b"\0" in raw:
        raise ValueError("sync_credentials_input")
    # Both payloads are flat; reject nesting before decoding uses thread stack.
    depth, quoted, escaped = 0, False, False
    for byte in raw:
        if quoted:
            if escaped:
                escaped = False
            elif byte == ord("\\"):
                escaped = True
            elif byte == ord('"'):
                quoted = False
        elif byte == ord('"'):
            quoted = True
        elif byte in b"{[":
            depth += 1
            if depth > 1:
                raise ValueError("sync_credentials_input")
        elif byte in b"}]":
            depth -= 1
    try:
        credentials = json.loads(raw)
    except ValueError:
        # Raising outside the handler keeps the decode error, which holds the
        # whole input, out of the refusal's __context__.
        credentials = None
    return credentials


def read_sync_credentials(
    fd: int, *, worker: bool = False, action: bool = False, notification: bool = False
) -> dict[str, str]:
    from metrics_book_runner.identity import sync_credentials

    credentials = read_private_json(fd, MAX_CREDENTIAL_BYTES, worker=worker)
    if not isinstance(credentials, dict) or any(
        not isinstance(value, str) for value in credentials.values()
    ):
        raise ValueError("sync_credentials_input")
    if (
        sync_credentials(
            credentials, worker=worker, action=action, notification=notification
        )
        != credentials
    ):
        raise ValueError("sync_credentials_names")
    return credentials


@cache
def warn_unprotected() -> None:
    # Lane children have MB_LANE set; their parent already printed the notice.
    # This skip relies on enter_lane refusing any non-lane environment.
    if "MB_LANE" in os.environ:
        return
    sys.stderr.write("mbr: prctl unavailable; process memory is not protected\n")


def enable_subreaper() -> None:
    if platform.system() != "Linux":
        return
    # CONFIG_PROC_CHILDREN is required to find orphans that leave their session.
    try:
        with open(f"/proc/self/task/{os.getpid()}/children", "rb") as children:
            children.read()
    except OSError as error:
        raise SubreaperError(
            error.errno,
            "cannot contain step descendants: cannot read /proc task children",
            error.filename,
        ) from error
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        setting = ctypes.c_int()
        contained = (
            libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) == 0
            and libc.prctl(PR_GET_CHILD_SUBREAPER, ctypes.byref(setting), 0, 0, 0) == 0
            and setting.value == 1
        )
    except (OSError, AttributeError) as error:
        raise SubreaperError("cannot contain step descendants") from error
    if not contained:
        raise SubreaperError("cannot contain step descendants")


def protect_sync_process(uid: int = SYNC_UID) -> None:
    """Refuse sensitive work unless the sync identity is fully isolated. An action's
    sender passes its own uid and is held to the same."""
    if uid not in (SYNC_UID, ACTION_UID):
        raise ValueError("sync_identity")
    _protect_isolated(uid)
    os.umask(0o077)
    os.environ["RUNTIME__DLTHUB_TELEMETRY"] = "false"


def protect_feed_child() -> None:
    """The same refusal for the process that fetches an app's feed. It is no sender:
    nothing that asks for one takes it."""
    _protect_isolated(FEED_UID)


def _protect_isolated(uid: int) -> None:
    if platform.system() != "Linux" or os.getuid() != uid or os.getgid() != uid:
        raise ValueError("sync_identity")
    protect_process()
    status = process_status()
    if (
        os.getgroups()
        or any(
            int(value, 16) for key, value in status.items() if key.startswith(b"Cap")
        )
        or status[b"NoNewPrivs"].strip() != b"1"
        or set(status[b"Uid"].split()) != {str(uid).encode()}
        or set(status[b"Gid"].split()) != {str(uid).encode()}
    ):
        raise ValueError("sync_privileges")


def private_sync_state(uri: str) -> Path:
    """Validate every ancestor before opening or creating any dlt package."""
    protect_sync_process()
    parts = urlsplit(uri)
    path = Path(unquote(parts.path))
    if (
        parts.scheme != "file"
        or parts.netloc
        or parts.query
        or parts.fragment
        or not path.is_absolute()
        or ".." in path.parts
        or path == Path("/")
    ):
        raise ValueError("sync_state_uri")
    descriptor = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in path.parts[1:]:
            info = os.fstat(descriptor)
            if info.st_uid not in (0, 1001, 1003) or info.st_mode & 0o022:
                raise ValueError("sync_state_ancestor")
            child = os.open(
                part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=descriptor
            )
            os.close(descriptor)
            descriptor = child
        info = os.fstat(descriptor)
        if (
            info.st_uid != 1003
            or info.st_gid != 1003
            or stat.S_IMODE(info.st_mode) != 0o700
        ):
            raise ValueError("sync_state_permissions")
    finally:
        os.close(descriptor)
    # dlt otherwise falls back to peer-writable /tmp/dlt for global config.
    with tempfile.TemporaryFile(dir=path):
        pass
    os.environ.pop("XDG_DATA_HOME", None)
    os.environ["HOME"] = str(path)
    os.environ["DLT_DATA_DIR"] = str(path)
    os.environ["DLT_PROJECT_DIR"] = "/"
    os.environ["DLT_LOCAL_DIR"] = str(path)
    # dlt rechecks HOME writability later; even that fallback must stay private.
    os.environ["TMPDIR"] = str(path)
    tempfile.tempdir = str(path)
    return path


# In `/`, which is root's: no user of this container can make it.
NO_HOME = "/nonexistent"
# An action's sender takes its settings and certificates from the image, whatever its
# libraries would choose by themselves. A file that is missing here makes a connection
# fail, never trust more.
SENDER_LIBRARY_PATHS = {
    "HOME": NO_HOME,
    "TMPDIR": NO_HOME,
    "OPENSSL_CONF": "/dev/null",
    "OPENSSL_MODULES": NO_HOME,
    "OPENSSL_ENGINES": NO_HOME,
    "SSL_CERT_FILE": "/etc/ssl/certs/ca-certificates.crt",
    "SSL_CERT_DIR": "/etc/ssl/certs",
    "PGGSSENCMODE": "disable",
}


def without_private_directory() -> None:
    """An action's sender keeps nothing on disk, so it has no directory of its own and
    must read nothing from one it shares. Called before the driver is imported."""
    os.environ.update(SENDER_LIBRARY_PATHS)
    tempfile.tempdir = NO_HOME


@dataclass(frozen=True)
class SyncObservation:
    pending: bool
    extracted_packages: int
    normalized_packages: int
    completed_packages: int
    bytes: int
    possible_ambiguity: bool


def observe_sync_state(
    uri: str, name: str, run_statuses: Sequence[str], *, facts: "Sequence[RunFact]" = ()
) -> SyncObservation:
    """Rebuild bounded metadata from private dlt state and freshly read run statuses.

    Call under the sync lock. No package path, contents or dlt diagnostics leave
    this uid. Missing state refuses instead of attaching a new empty pipeline.
    """
    root = private_sync_state(uri)
    if not re.fullmatch(r"[a-z][a-z0-9_]{0,62}", name):
        raise ValueError("sync_name")
    if len(run_statuses) > 1024 or set(run_statuses) - {
        "running",
        "failed",
        "passed",
        "skipped",
    }:
        raise ValueError("sync_run_statuses")
    from metrics_book_runner.sync_control import (
        RunFact,
        possible_ambiguity,
        require_packages,
    )
    from metrics_book_runner.sync_preview import SyncRefusedError, storage_size

    current_facts = (
        list(facts)
        if facts
        else [
            RunFact(str(i), status, started_at=float(i))
            for i, status in enumerate(run_statuses)
        ]
    )
    size = storage_size(root, name=name)
    pipeline_root = root / name
    if not pipeline_root.exists():
        require_packages(current_facts, set())
        return SyncObservation(False, 0, 0, 0, 0, False)
    if size > 512 * 1024 * 1024:
        raise SyncRefusedError(
            "sync.storage_exceeded",
            field="storage.bytes",
            value=size,
            rule="At most 536870912 bytes per observed sync",
            suggestion="Resolve retained work or retire old packages through dlt.",
        )
    os.chdir("/")
    import metrics_book.dlt_json  # noqa: F401

    # isort: split
    import dlt
    from dlt.common.exceptions import DltException

    try:
        pipeline = dlt.attach(pipeline_name=name, pipelines_dir=str(root))
        extracted = len(pipeline.list_extracted_load_packages())
        normalized = len(pipeline.list_normalized_load_packages())
        completed = len(pipeline.list_completed_load_packages())
        has_pending = pipeline.has_pending_data
        require_packages(
            current_facts,
            set(
                (
                    *pipeline.list_extracted_load_packages(),
                    *pipeline.list_normalized_load_packages(),
                    *pipeline.list_completed_load_packages(),
                )
            ),
        )
    except DltException:
        raise ValueError("sync_observation_state") from None
    return SyncObservation(
        has_pending,
        extracted,
        normalized,
        completed,
        size,
        possible_ambiguity(current_facts, has_pending),
    )


def _read_facts(raw: object) -> list["RunFact"]:
    from metrics_book_runner.sync_control import RunFact

    if not isinstance(raw, list) or len(raw) > 1024:
        raise ValueError("sync_observation_input")
    result = []
    for item in raw:
        if not isinstance(item, dict) or set(item) - {
            "run_id",
            "status",
            "load_ids",
            "result_failed",
            "mode",
            "failed_run_id",
            "attempted_requests",
            "started_at",
            "outcome",
        }:
            raise ValueError("sync_observation_input")
        if not all(isinstance(item.get(key), str) for key in ("run_id", "status")):
            raise ValueError("sync_observation_input")
        if any(
            key in item and type(item[key]) is not kind
            for key, kind in (
                ("mode", str),
                ("result_failed", bool),
            )
        ) or any(
            item.get(key) is not None and not isinstance(item[key], str)
            for key in ("failed_run_id", "outcome")
        ):
            raise ValueError("sync_observation_input")
        ids = item.get("load_ids", [])
        attempts, started = item.get("attempted_requests"), item.get("started_at", 0)
        if (
            not isinstance(ids, list)
            or not all(isinstance(i, str) for i in ids)
            or (attempts is not None and type(attempts) is not int)
            or type(started) not in (int, float)
            or not math.isfinite(started)
        ):
            raise ValueError("sync_observation_input")
        result.append(RunFact(**{**item, "load_ids": tuple(ids)}))
    return result


def main() -> None:
    try:
        uid = os.getuid()
        protect_sync_process(ACTION_UID if uid == ACTION_UID else SYNC_UID)
        credential_fd = None
        if len(sys.argv) >= 3 and sys.argv[1] == "credentials":
            credential_fd = int(sys.argv[2])
            sys.argv = [sys.argv[0], *sys.argv[3:]]
        if len(sys.argv) >= 3 and sys.argv[1] == "exec":
            module = sys.argv[2]
            if module not in {
                "metrics_book_runner.protection",
                "metrics_book_runner.jobs.sync",
                "metrics_book_runner.action_lane",
                "metrics_book_runner.notification_child",
            }:
                raise ValueError("sync_core_module")
            action = module == "metrics_book_runner.action_lane"
            # Each lane's user runs that lane's work alone.
            if action != (uid == ACTION_UID):
                raise ValueError("sync_identity")
            sys.argv = [module, *sys.argv[3:]]
            os.chdir("/")
            if module in {
                "metrics_book_runner.jobs.sync",
                "metrics_book_runner.action_lane",
                "metrics_book_runner.notification_child",
            }:
                from metrics_book_runner.identity import SYNC_PUBLIC_NAMES

                public = SYNC_PUBLIC_NAMES | {"LC_CTYPE"}
                if credential_fd is None or os.environ.keys() - public:
                    raise ValueError("sync_bootstrap_environment")
                if action:
                    without_private_directory()
                elif len(sys.argv) < 2:
                    raise ValueError("sync_state_uri_required")
                else:
                    private_sync_state(sys.argv.pop(1))
                if credential_fd is not None:
                    os.environ.update(
                        read_sync_credentials(
                            credential_fd,
                            action=action,
                            notification=module
                            == "metrics_book_runner.notification_child",
                        )
                    )
                import runpy

                runpy.run_module(module, run_name="__main__")
                return
        if len(sys.argv) != 4 or sys.argv[1] != "observe":
            raise ValueError("sync_observation_operation")
        raw = sys.stdin.buffer.read(16385)
        if len(raw) > 16384:
            raise ValueError("sync_observation_bound")
        request = json.loads(raw)
        if not isinstance(request, dict) or set(request) - {"run_statuses", "facts"}:
            raise ValueError("sync_observation_input")
        statuses = request.get("run_statuses", [])
        if not isinstance(statuses, list) or not all(
            isinstance(item, str) for item in statuses
        ):
            raise ValueError("sync_observation_input")
        facts = _read_facts(request.get("facts", []))
        result = observe_sync_state(sys.argv[2], sys.argv[3], statuses, facts=facts)
    except Exception as error:
        from metrics_book_runner.sync_preview import SyncRefusedError

        if isinstance(error, SyncRefusedError):
            sys.stderr.write(json.dumps(asdict(error.refusals[0])) + "\n")
        else:
            sys.stderr.write("sync_observation_refused\n")
        raise SystemExit(1) from None
    print(json.dumps(asdict(result)))


if __name__ == "__main__":
    main()
