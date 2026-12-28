"""The duckdb warehouse: build in one file, serve each run's marts as Parquet.

dlt and dbt build in build.duckdb. dbt writes a run's marts as Parquet under
MARTS_URI/<run_id>/, and anfra reads serve-<run_id>.duckdb with views pinned
to that directory. Publishing atomically replaces the data-source manifest
(docs/specs/2026-10-25-open-data-stack.md, Data path). served.json lists the
kept runs, oldest first; the manifest names the one being served.
"""

import errno
import fcntl
import json
import logging
import math
import os
import platform
import re
import selectors
import shutil
import stat
import struct
import sys
import tempfile
import threading
import time
from collections import deque
from collections.abc import (
    Callable,
    Collection,
    Iterable,
    Iterator,
    Mapping,
    Sequence,
)
from contextlib import contextmanager, suppress
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING, Any
from uuid import UUID, uuid4

import duckdb
import sqlglot
import yaml
from psycopg.sql import SQL, Identifier
from sqlglot import exp
from sqlglot.errors import SqlglotError
from sqlglot.optimizer.scope import Scope, traverse_scope

from metrics_book import duckdb_open
from metrics_book.dbt_profile import (
    DUCKDB_HEADROOM_SETTING,
    DUCKDB_LOCK,
    DUCKDB_MEMORY_LIMIT,
    container_memory_limit,
    duckdb_memory_limit,
)
from metrics_book.lake import CLOSED
from metrics_book.output.codes import (
    BUILD_DUCKDB_HEADROOM,
    COPY_RAW_OUTDATED,
    COPY_RAW_WAREHOUSE,
    EXPORT_UNSEALED_GENERATION,
    PIPELINES_STORE_MOVED,
    ROLLBACK_BEFORE_UPGRADE,
    SERVING_MANIFEST_UNSUPPORTED,
    SERVING_RETIREMENT_UNREADABLE,
)
from metrics_book.output.refusal import RefusalError
from metrics_book.project import WarehouseConfig
from metrics_book.project.warehouse_drops import DropEntry
from metrics_book_runner import identity
from metrics_book_runner.artifacts import (
    MAX_BYTES,
    ArtifactError,
    directory,
    fields,
    raised_by_caller,
    read_bytes,
    read_file,
    read_json,
    reraise,
)
from metrics_book_runner.descendants import lane_processes, process_uid
from metrics_book_runner.identity import CHILD_LOCK, PIPE, ChildTimeout, start_child
from metrics_book_runner.warehouses import (
    DATA_SOURCE_NAME,
    DATA_SOURCES_FILE,
    KEPT_RUNS,
    ORPHAN_QUERY,
    RUN_ID,
    SERVED_SCHEMA,
    SERVING_FILE_MODE,
    ChildEnvironment,
    EngineLimit,
    OrphanAnswer,
    PrunedGenerations,
    PrunePlan,
    QueryPlan,
    ServingRefusalError,
    ServingRetirementError,
    StoragePart,
    StorageReport,
    SwitchOutcomeUnknownError,
    WarehouseError,
    WarehouseRefusal,
    anfra_limits,
    ddl,
    diagnostics,
    keeps_rows,
    lake,
    lake_catalog,
    lake_generation,
    lake_steps,
    local_file_uri,
    manifest_mart_nodes,
    manifest_marts,
    model_layer,
    native,
    publish_contract,
    publish_copy,
    raw_lake,
    refuse_unknown_settings,
    refuse_unless_run_id,
    refuse_unsafe_serving_directory,
    replace_file,
    require_export_models,
    serve_tables,
    sync_directory,
    threads,
    write_data_sources,
)
from metrics_book_runner.warehouses.changed_partitions import ServedMart
from metrics_book_runner.warehouses.export import (
    CAPTURED_MARTS_RULE,
    NEW_PUBLICATION,
    PublishedInput,
    PublishedReader,
    ReadLease,
    eligible_marts,
    file_fingerprint,
    input_publication,
    publication,
    refusal,
    selected_model,
)
from metrics_book_runner.warehouses.model_preview import (
    COLUMNS as PROFILE_BATCH_COLUMNS,
)
from metrics_book_runner.warehouses.model_preview import (
    ModelPreviewRelation,
    PreviewRows,
    Sample,
    preview_query,
    preview_rows,
)
from metrics_book_runner.warehouses.model_profile import (
    ROW_LIMIT,
    ModelProfile,
    profile_kinds,
    profile_query,
    profile_result,
    profile_types_query,
)
from metrics_book_runner.warehouses.native_child import RemoteConnection, read_catalog

if TYPE_CHECKING:
    # dlt is imported where a load uses it: reading a module constant, as the
    # lane environment does, must not pay for importing dlt.
    from dlt.common.destination import Destination, TLoaderFileFormat
    from dlt.destinations.impl.duckdb.configuration import DuckDbCredentials

    from metrics_book_runner.context import JobContext

from metrics_book_runner.warehouses import raw_copies
from metrics_book_runner.warehouses.pruning import (
    Catalog,
    PruneBlockerError,
    PruningWarehouse,
)
from metrics_book_runner.warehouses.resource_policy import ProfileResources
from metrics_book_runner.warehouses.serve_tables_child import STORAGE_VERSION

# The jobs container's own build volume (docs/build/README.md, compose volumes).
DEFAULT_BUILD_PATH = Path("/data/build/build.duckdb")
# The jobs container's own cgroup: Docker gives each container its namespace.
CGROUP_ROOT = Path("/sys/fs/cgroup")
SETTINGS = frozenset({"path", "threads", "benchmark_run_id", "export_max_bytes"})
# Where a benchmark's own lake sits in its scratch folder, beside its build file.
BENCHMARK_LAKE = "build/lake"
# Empty typed views answer before any run has been published.
UNPUBLISHED = ".unpublished"
SERVE_FILE = "serve.duckdb"
SERVED_FILE = "served.json"
READER_GRACE_SECONDS = 300
# Total bytes of the files one publish captures; a project can change it.
PUBLISH_MAX_BYTES = 512 * 1024**3
PUBLISH_FREE_MARGIN_BYTES = 1024**3
PUBLISH_STALL_SECONDS = 300
STAGING_PREFIX = ".publish-"
STAGING_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
COPY_SCRIPT = Path(publish_copy.__file__)
# A sealed generation: only its owner changes names, the build group reads.
GENERATION_MODE = 0o2750
PARQUET_MODE = 0o640
MARKER_MODE = 0o644
# Metadata refresh and the final commit share one transaction. Give large prunes
# ten minutes while still bounding a native wait on step-written bytes.
PRUNE_TIMEOUT_SECONDS = 600
# Row previews one child session of at most 30 seconds reads, and how many rounds
# of sessions side by side may hold a refused one before the rest are left out.
# Refused rounds hold the build lock for at most two minutes; rounds that answer
# hold it as long as they read.
PREVIEW_BATCH = 32
PREVIEW_REFUSALS = 4
# What one of the sessions read side by side can take of the container: DuckDB's
# DUCKDB_MEMORY_LIMIT and 256 MiB for the Python process around it.
PREVIEW_SESSION_MIB = int(DUCKDB_MEMORY_LIMIT.removesuffix("MiB")) + 256
# The fewest previews worth starting another child for.
PREVIEW_SHARE = 8


@dataclass(frozen=True)
class MartsOrigin:
    """Where dbt builds the marts of a run, as its database and schema, and what
    DuckDB calls a type of their contracts."""

    place: Callable[[str], tuple[str, str]]
    column_type: Callable[[str], str]


IN_THE_LAKE = MartsOrigin(lambda run_id: (lake.ALIAS, lake.MARTS_SCHEMA), str)


@dataclass
class Built:
    """What a publish installs: the lake's marts, as validated, and where they came
    from. `previous` is the record of an earlier attempt's generation that is
    already in place; `staged` is the folder a new one is built in."""

    marts: dict[str, lake.LakeMart]
    snapshot: int | None
    digests: dict[str, list[str]]
    previous: dict[str, Any] | None = None
    staged: int | None = None
    staging_name: str | None = None
    folders: dict[str, int] = field(default_factory=dict)
    # The size and digest of the marts as tables, as the record carries them.
    tables: dict[str, object] | None = None
    # Their file's inode state, taken when that digest was.
    tables_state: tuple[int, ...] | None = None


@contextmanager
def lake_data_root(folder: int) -> Iterator[int]:
    """The lake's data folder beneath the pinned lake folder, never through a link."""
    descriptor = os.open(lake.DATA_FOLDER, lake_generation.FOLDER_FLAGS, dir_fd=folder)
    try:
        yield descriptor
    finally:
        os.close(descriptor)


class PublishServedError(WarehouseError):
    pass


class PublishOutcomeUnknownError(SwitchOutcomeUnknownError):
    pass


def revoke_after_failure(marts: Path, run_id: str, error: Exception) -> None:
    try:
        revoke_published_input_access(marts, run_id)
    except Exception as revoke_error:
        detail = f"{error}; export_revoke_failed ({type(revoke_error).__name__})"
        if isinstance(error, WarehouseError):
            if error.field and error.suggestion:
                detail += f": {error.field}; {error.suggestion}"
            raise WarehouseError(
                detail,
                field=error.field,
                value=error.value,
                rule=error.rule,
                suggestion=error.suggestion,
            ) from error
        raise WarehouseError(detail) from error


def revoke_published_input_access(marts: Path, run_id: str) -> None:
    if platform.system() != "Linux":
        return
    try:
        with directory((marts / run_id).absolute()) as parent:
            if os.fstat(parent).st_uid == identity.current_uid() and (
                os.environ.get("MB_SYNC_ENABLED") == "1"
                or any(
                    tag == 2 and uid == 1003 for tag, _, uid in _input_access(parent)
                )
            ):
                _input_acl(parent, 0)
    except OSError as error:
        if error.errno == errno.ENOTSUP and os.environ.get("MB_SYNC_ENABLED") != "1":
            return
        raise WarehouseError("export_permissions") from None
    except ArtifactError as error:
        if (
            isinstance(error.__cause__, OSError)
            and error.__cause__.errno == errno.ENOTSUP
            and os.environ.get("MB_SYNC_ENABLED") != "1"
        ):
            return
        raise WarehouseError("export_permissions") from None


def unreadable(error: BaseException) -> WarehouseError:
    """EACCES and EPERM mean the grant is wrong; anything else means no snapshot."""
    denied = isinstance(error, PermissionError) or isinstance(
        error.__cause__, PermissionError
    )
    return WarehouseError(
        "export_permissions" if denied else "sync.snapshot_unavailable",
        suggestion=NEW_PUBLICATION if denied else None,
    )


def _input_acl(descriptor: int, permissions: int) -> None:
    attribute = "system.posix_acl_access"
    getter, setter = getattr(os, "getxattr", None), getattr(os, "setxattr", None)
    if not callable(getter) or not callable(setter):
        raise WarehouseError("export_permissions")
    mode, undefined = os.fstat(descriptor).st_mode, 0xFFFFFFFF
    try:
        entries = list(
            struct.iter_unpack(
                "<HHI", getter(f"/proc/self/fd/{descriptor}", attribute)[4:]
            )
        )
    except OSError as error:
        if error.errno != errno.ENODATA:
            raise
        entries = [
            (1, (mode >> 6) & 7, undefined),
            (4, (mode >> 3) & 7, undefined),
            (16, (mode >> 3) & 7, undefined),
            (32, mode & 7, undefined),
        ]
    if not any(tag == 16 for tag, _, _ in entries):
        group = next(value for tag, value, _ in entries if tag == 4)
        entries.append((16, group, undefined))
    mask = next(value for tag, value, _ in entries if tag == 16)
    if permissions & mask != permissions:
        # Widening the mask would change existing group access.
        raise WarehouseError("export_permissions")
    entries = [entry for entry in entries if (entry[0], entry[2]) != (2, 1003)]
    entries.append((2, permissions, 1003))
    setter(
        f"/proc/self/fd/{descriptor}",
        attribute,
        struct.pack("<I", 2)
        + b"".join(
            struct.pack("<HHI", *entry)
            for entry in sorted(entries, key=lambda entry: (entry[0], entry[2]))
        ),
    )


def _input_access(descriptor: int) -> set[tuple[int, int, int]]:
    getter = getattr(os, "getxattr", None)
    if not callable(getter):
        raise WarehouseError("export_permissions")
    try:
        raw = getter(f"/proc/self/fd/{descriptor}", "system.posix_acl_access")
    except OSError as error:
        if error.errno == errno.ENODATA:
            return set()
        raise
    return {entry for entry in struct.iter_unpack("<HHI", raw[4:])}


def _input_granted(descriptor: int, permissions: int) -> bool:
    entries = _input_access(descriptor)
    return (2, permissions, 1003) in entries and any(
        tag == 16 and mask & permissions == permissions for tag, mask, _ in entries
    )


def input_permissions(
    path: Path, owner_uid: int, *, restart: bool = False
) -> WarehouseError:
    return WarehouseError(
        "export_permissions",
        field=str(path),
        value=owner_uid,
        rule="Every inode under the marts root needs a named uid 1003 ACL entry "
        "that its owner sets, and the worker sets it only on inodes it owns.",
        suggestion="Use the current runner bootstrap to restore supervisor-owned root "
        "controls on a POSIX ACL filesystem."
        if restart
        else f"As uid {owner_uid}, set a named uid 1003 ACL with no access "
        "on this inode on a POSIX ACL filesystem, then retry.",
    )


def close_unpublished_inputs(
    marts: Path, *, verify: bool = False, served: Iterable[str] = ()
) -> int:
    try:
        with directory(marts.absolute()) as root:
            names, closed = os.listdir(root), 0
            for name in names:
                info = os.stat(name, dir_fd=root, follow_symlinks=False)
                if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                    continue
                flags = getattr(os, "O_PATH", os.O_RDONLY) | os.O_NOFOLLOW
                if stat.S_ISDIR(info.st_mode):
                    flags |= os.O_DIRECTORY
                try:
                    descriptor = os.open(name, flags, dir_fd=root)
                except OSError:
                    raise input_permissions(marts / name, info.st_uid) from None
                try:
                    info = os.fstat(descriptor)
                    if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
                        continue
                    named = [
                        p
                        for tag, p, uid in _input_access(descriptor)
                        if tag == 2 and uid == 1003
                    ]
                    abandoned = (
                        info.st_uid == identity.current_uid() == 1001
                        and name not in served
                    )
                    if not named or (
                        any(named) and (stat.S_ISREG(info.st_mode) or abandoned)
                    ):
                        if info.st_uid == identity.current_uid():
                            try:
                                _input_acl(descriptor, 0)
                            except OSError:
                                if info.st_uid != 1000:
                                    raise
                                os.chmod(
                                    f"/proc/self/fd/{descriptor}",
                                    stat.S_IMODE(info.st_mode) & ~0o077,
                                )
                            closed += int(abandoned and any(named))
                        elif verify or info.st_uid != 1000:
                            raise input_permissions(marts / name, info.st_uid)
                except OSError:
                    raise input_permissions(marts / name, info.st_uid) from None
                finally:
                    os.close(descriptor)
            if identity.current_uid() == 1001:
                logging.getLogger(__name__).warning(
                    "sync_inputs_closed count=%d", closed
                )
            return len(names)
    except (OSError, ArtifactError):
        raise WarehouseError("export_permissions") from None


def install_published_input_acl(marts: Path, *, default_only: bool = False) -> None:
    """Only the supervisor controls the store root, independently of its steps."""
    from metrics_book_runner.store_permissions import root_acl

    try:
        with directory(marts.absolute(), path_only=True) as descriptor:
            info = os.fstat(descriptor)
            if (info.st_uid, info.st_gid) != (
                1001,
                1000,
            ) or identity.current_uid() != 1001:
                raise WarehouseError("export_permissions")
            root_acl(descriptor, 0, default=True)
            if not default_only:
                root_acl(descriptor, 5)
    except (OSError, AttributeError, ValueError, ArtifactError):
        raise WarehouseError("export_permissions") from None


def refuse_live_builders() -> None:
    """A uid 1000 process alive now could still be writing what publish captures."""
    if not identity.is_worker():
        return
    alive = sum(process_uid(pid) == 1000 for pid in lane_processes("build"))
    if alive:
        raise refusal(
            "export_build_lane_active",
            "build_lane.uid_1000_processes",
            alive,
            "No uid 1000 process may be alive from capture through publication.",
            "Let the build steps finish or stop them, then publish again.",
        )


COPY_REQUEST_REFUSALS = {
    "copy_files": (
        "The copy request files must be a list of {mart, file, path, size, hash}.",
        "Pass each file as a mart, a file name, path segments, a size and a hash flag.",
    ),
}

COPY_REFUSALS = {
    "export_bounds": (
        "The files one publish copies must fit warehouse.settings.export_max_bytes.",
        "Raise export_max_bytes in stack.yml, or partition the large marts so "
        "fewer files change per run.",
    ),
    "export_disk_space": (
        "Free space must cover every file to copy plus a margin of 1 GiB.",
        "Free space on the marts volume, then publish again.",
    ),
    "export_disk_full": (
        "The marts volume must have room for the copies while publish runs.",
        "Free space on the marts volume, then publish again.",
    ),
    "export_copy_failed": (
        "Every served mart must be copied and flushed to disk.",
        "Check the marts volume, then publish again.",
    ),
    "export_changed": (
        "A served mart file must be a regular file with one link, of the size the "
        "catalog records, owned by the step identity.",
        "Build a new run and publish it.",
    ),
    "export_mode": (
        "A published file a sync reads must have mode 0640.",
        "Build a new run and publish it.",
    ),
    "export_uid": (
        "A published file a sync reads must be owned by the worker.",
        "Build a new run and publish it.",
    ),
    "export_path": (
        "A lake path is folders and a file name, never absolute, `..` or empty.",
        "Build a new run and publish it.",
    ),
    "export_mount": (
        "A lake folder must be on the lake's own device, with no mount crossing.",
        "Build a new run and publish it.",
    ),
    "export_stalled": (
        "A copy must keep moving bytes; it stops after 300 seconds without any.",
        "Check the marts volume, then publish again.",
    ),
}

RESTART_SUGGESTIONS = {
    "export_disk_full": (
        "Free space on the marts volume, then build a new run and publish it."
    ),
    "export_copy_failed": (
        "Check the marts volume, then build a new run and publish it."
    ),
}


def copy_refusal(
    code: str, field: str, value: int, *, rule_key: object = None
) -> WarehouseError:
    key = code if rule_key is None else rule_key
    if (
        not isinstance(key, str)
        or key not in COPY_REFUSALS
        or code
        != (
            "export_changed"
            if key in ("export_mode", "export_uid", "export_path", "export_mount")
            else key
        )
    ):
        return refusal(
            "export_copy_failed", "copy_rule", 0, *COPY_REFUSALS["export_copy_failed"]
        )
    rule, suggestion = COPY_REFUSALS[key]
    return refusal(code, field, value, rule, suggestion)


def error_code(error: OSError) -> str:
    full = error.errno in (errno.ENOSPC, errno.EDQUOT)
    return "export_disk_full" if full else "export_copy_failed"


def run_publish_copy(
    copy_request: Mapping[str, object],
    watch: Callable[[], None] = lambda: None,
) -> dict[str, dict[str, str | int]]:
    """Fails only when the child moves no byte for PUBLISH_STALL_SECONDS, or when
    `watch`, called as it works, raises.

    `files` lists what to copy (mode `copy`) or hash (mode `hash`), each as
    {mart, file, path, size, hash}; `root` is the descriptor its paths walk from
    and `staged` the generation being built. Answers are keyed `<mart>/<file>`."""
    files = copy_request["files"]
    if not isinstance(files, (tuple, list)) or any(
        not isinstance(item, dict)
        or set(item) != {"mart", "file", "path", "size", "hash"}
        or not isinstance(item["mart"], str)
        or not isinstance(item["file"], str)
        or not isinstance(item["path"], (tuple, list))
        or type(item["size"]) is not int
        or type(item["hash"]) is not bool
        for item in files
    ):
        raise refusal(
            "copy_files", "copy_files", 0, *COPY_REQUEST_REFUSALS["copy_files"]
        )
    names = tuple(f"{item['mart']}/{item['file']}" for item in files)
    unhashed = tuple(
        f"{item['mart']}/{item['file']}" for item in files if not item["hash"]
    )
    limit = PUBLISH_STALL_SECONDS
    descriptors = tuple(
        fd
        for fd in (copy_request["root"], copy_request["staged"])
        if isinstance(fd, int)
    )
    answer: bytearray | None = None
    with CHILD_LOCK:
        process = start_child(
            [sys.executable, "-I", str(COPY_SCRIPT)],
            environment={"PATH": os.defpath},
            maintenance=True,
            stdin=PIPE,
            stdout=PIPE,
            pass_fds=descriptors,
            new_session=True,
        )
        assert process.stdout is not None and process.stdin is not None
        stdin = process.stdin
        payload = json.dumps(copy_request).encode()

        def send() -> None:
            # On stdin, not in argv: Linux caps one argument at 128 KiB, which a
            # day-partitioned mart's file list passes at about 750 files. A thread
            # keeps a child that never reads from holding this call past its stall.
            with suppress(OSError), stdin:
                stdin.write(payload)

        threading.Thread(target=send, daemon=True).start()
        try:
            with process.stdout, selectors.DefaultSelector() as selector:
                selector.register(process.stdout, selectors.EVENT_READ)
                moved = time.monotonic()
                while True:
                    watch()
                    remaining = limit - (time.monotonic() - moved)
                    if remaining <= 0:
                        raise copy_refusal("export_stalled", "copy_seconds", limit)
                    if not selector.select(min(remaining, 1)):
                        continue
                    data = os.read(process.stdout.fileno(), 65536)
                    if not data:
                        break
                    moved = time.monotonic()
                    if answer is not None:
                        answer += data
                    elif b"\n" in data:
                        answer = bytearray(data.partition(b"\n")[2])
            status = process.wait(timeout=limit)
        except ChildTimeout:
            raise copy_refusal("export_stalled", "copy_seconds", limit) from None
        finally:
            if process.poll() is None:
                process.kill()
                try:
                    process.wait(timeout=5)
                except ChildTimeout:
                    # Blocked in the kernel: it dies when the disk answers.
                    logging.getLogger(__name__).warning(
                        "publish_copy_abandoned pid=%d", process.pid
                    )
    return parse_copy_answer(bytes(answer or b""), status, names, unhashed=unhashed)


def parse_copy_answer(
    answer: bytes,
    status: int,
    names: Collection[str],
    *,
    unhashed: Collection[str] = (),
) -> dict[str, dict[str, str | int]]:
    try:
        result = json.loads(answer)
    except ValueError:
        raise copy_refusal("export_copy_failed", "copy_exit", status) from None
    if not isinstance(result, dict) or (
        "files" not in result
        and (
            not isinstance(result.get("code"), str)
            or not isinstance(result.get("field"), str)
            or type(result.get("value")) is not int
        )
    ):
        raise copy_refusal("export_copy_failed", "copy_answer", 0)
    if "files" not in result:
        raise copy_refusal(
            result["code"],
            result["field"],
            result["value"],
            rule_key=result.get("rule_key"),
        )
    files: dict[str, dict[str, str | int]] = result["files"]
    if (
        not isinstance(files, dict)
        or files.keys() != set(names)
        or any(
            not isinstance(item, dict)
            or item.keys() != {"size", "sha256"}
            or type(item["size"]) is not int
            or item["size"] < 0
            or not isinstance(item["sha256"], str)
            or (
                item["sha256"] != ""
                if name in unhashed
                else re.fullmatch(r"[0-9a-f]{64}", item["sha256"]) is None
            )
            for name, item in files.items()
        )
    ):
        raise copy_refusal("export_copy_failed", "copy_answer", 0)
    return files


def inode(info: os.stat_result) -> tuple[int, int]:
    return info.st_dev, info.st_ino


def grant_published_input_access(
    marts: Path,
    run_id: str,
    names: tuple[str, ...],
    *,
    installed: Mapping[str, tuple[int, int]],
    retained: bool = False,
) -> None:
    """Grant uid 1003 the generation folder and exactly the inodes publish installed."""
    enabled = os.environ.get("MB_SYNC_ENABLED") == "1"
    if platform.system() != "Linux":
        if enabled:
            raise WarehouseError("export_permissions")
        return
    try:
        with directory(marts.absolute()) as root:
            getter = getattr(os, "getxattr", None)
            if not callable(getter):
                raise WarehouseError("export_permissions")
            try:
                defaults = getter(root, "system.posix_acl_default")
            except OSError as error:
                # No list, or a store such as tmpfs that cannot hold one, where
                # install refuses: sync was never given access here to extend.
                if error.errno in (errno.ENODATA, errno.ENOTSUP) and not enabled:
                    return
                if error.errno == errno.ENODATA:
                    raise input_permissions(
                        marts, os.fstat(root).st_uid, restart=True
                    ) from None
                raise
            if not any(
                tag == 2 and uid == 1003
                for tag, _, uid in struct.iter_unpack("<HHI", defaults[4:])
            ):
                if enabled:
                    raise input_permissions(marts, os.fstat(root).st_uid, restart=True)
                return
            if enabled and (
                (2, 0, 1003) not in set(struct.iter_unpack("<HHI", defaults[4:]))
                or not _input_granted(root, 5)
            ):
                raise input_permissions(marts, os.fstat(root).st_uid, restart=True)
        with directory((marts / run_id).absolute()) as parent:
            if os.fstat(parent).st_uid == identity.current_uid():
                _input_acl(parent, 5)
            if identity.is_worker() and not _input_granted(parent, 5):
                raise WarehouseError("export_permissions")

            def grant_file(folder: int, name: str, key: str) -> None:
                descriptor = os.open(
                    name,
                    os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                    dir_fd=folder,
                )
                try:
                    info = os.fstat(descriptor)
                    if (
                        not stat.S_ISREG(info.st_mode)
                        or info.st_nlink != 1
                        or inode(info) != installed.get(key)
                    ):
                        raise WarehouseError("export_permissions")
                    if info.st_uid == identity.current_uid():
                        _input_acl(descriptor, 4)
                    if identity.is_worker() and not _input_granted(descriptor, 4):
                        raise WarehouseError("export_permissions")
                finally:
                    os.close(descriptor)

            for name in (".marts.json", ".publication.json"):
                grant_file(parent, name, name)
            # A sync reads a mart's copies, which are never linked from, so the
            # grant on an inode never reaches another generation.
            for mart in names:
                folder = os.open(mart, lake_generation.FOLDER_FLAGS, dir_fd=parent)
                try:
                    if os.fstat(folder).st_uid == identity.current_uid():
                        _input_acl(folder, 5)
                    if identity.is_worker() and not _input_granted(folder, 5):
                        raise WarehouseError("export_permissions")
                    for key in sorted(installed):
                        folder_name, _, file = key.partition("/")
                        if folder_name == mart and file:
                            grant_file(folder, file, key)
                finally:
                    os.close(folder)
    except (OSError, ArtifactError, WarehouseError) as error:
        if isinstance(error, WarehouseError):
            if not retained:
                revoke_after_failure(marts, run_id, error)
            raise
        refused = WarehouseError("export_permissions")
        if not retained:
            revoke_after_failure(marts, run_id, refused)
        raise refused from None


def published_owner() -> int:
    return 1001 if identity.current_uid() == 1003 else identity.current_uid()


def read_publication(parent: int) -> dict[str, Any]:
    return fields(read_marker(parent, lake_generation.RECORD_FILE), {"files": dict})


def tables_record(
    parent: int, publication: Mapping[str, Any] | None = None
) -> Mapping[str, Any]:
    """What holds the size, digest and inode state of a generation's tables: the
    record of tables made after the publish, else the publication's own."""
    try:
        marker = read_marker(parent, serve_tables.LATER_FILE)
    except FileNotFoundError:
        return publication or read_publication(parent)
    return fields(marker, {serve_tables.RECORD_KEY: dict})


def read_marker(parent: int, name: str) -> Any:
    descriptor = os.open(
        name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent
    )
    with os.fdopen(descriptor, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_nlink != 1
            or info.st_uid != published_owner()
            or stat.S_IMODE(info.st_mode) != MARKER_MODE
            or info.st_size > MAX_BYTES
        ):
            raise WarehouseError("export_changed")
        return json.loads(stream.read(MAX_BYTES + 1))


def child_environment(kind: str, declared: set[str]) -> ChildEnvironment:
    if kind == "sync":
        return ChildEnvironment(inherited=frozenset({"MARTS_URI"}))
    if kind == "dlt_pipeline":
        credentials = {
            name
            for name in declared
            if name.startswith("DESTINATION__DUCKDB__CREDENTIALS__")
        }
        # The load's DuckDB takes the build's budget (resolved_credentials), and
        # opens the raw lake with the image's pinned extension.
        return ChildEnvironment(
            inherited=frozenset(
                {
                    "MARTS_URI",
                    DUCKDB_HEADROOM_SETTING,
                    lake.EXTENSION_DIRECTORY,
                    *credentials,
                }
            )
        )
    return ChildEnvironment()


def catalog_run(name: str) -> str:
    if name.startswith("empty-"):
        name, _, nonce = name.removeprefix("empty-").rpartition(".")
        refuse_unless_run_id(nonce)
    if name != UNPUBLISHED:
        refuse_unless_run_id(name)
    return name


def resolved_credentials(
    database: str,
    *,
    read_only: bool,
    build_threads: int | None = None,
    held_bytes: int = 0,
) -> "DuckDbCredentials":
    # dlt fills fields left out from DESTINATION__DUCKDB__CREDENTIALS__* unless the
    # credentials arrive resolved, so a project value could reach the load.
    import metrics_book.dlt_json  # noqa: F401

    # isort: split
    from dlt.destinations.impl.duckdb.configuration import DuckDbCredentials

    credentials = DuckDbCredentials.from_init_value(
        {"database": database, "read_only": read_only}
    )
    credentials.global_config = {**CLOSED, **duckdb_open.OPTIONS}
    if build_threads is not None:
        # A load gives DuckDB the dbt build's budget: the two never run at once,
        # and without it DuckDB takes 80% of the container beside dlt's own
        # memory (docs/decisions/runner.md, dlt in production). Its headroom
        # grows with what the load's process already holds: a Parquet footer
        # pyarrow decoded in extract or normalize stays outside DuckDB.
        credentials.global_config |= {
            "threads": build_threads,
            "memory_limit": duckdb_memory_limit(CGROUP_ROOT, held_bytes),
        }
    credentials.resolve()
    return credentials


# `set` replaces the whole list, so this names what every connection opens with too
# (metrics_book/duckdb_open.py). The plan shown is then the plan that runs.
PLAN_OPTIMIZERS = (
    "set disabled_optimizers = 'statistics_propagation,compressed_materialization'"
)
WIDE_PROFILE_BATCH_COLUMNS = 4


def _profile_columns(
    connection: duckdb.DuckDBPyConnection,
    table: Identifier,
    relation: ModelPreviewRelation,
    columns: tuple[str, ...],
) -> tuple[object, ...] | None:
    types = profile_types_query(table, columns)
    kinds = profile_kinds(
        connection.execute(types.as_string()).fetchone(), len(columns)
    )
    if kinds is None:
        return None
    query = profile_query(
        table, columns, kinds, relation.profile_categories, relation.profile_identifiers
    )
    row = connection.execute(query.as_string()).fetchone()
    return (*kinds, *row) if row is not None else None


def _profile_batches(
    connection: duckdb.DuckDBPyConnection,
    table: Identifier,
    relation: ModelPreviewRelation,
) -> dict[str, object]:
    # All batches must use the very same rows even when LIMIT has no ordering
    # guarantee. The capped connection keeps this private temp table in memory.
    sample = Identifier("temp", "mb_profile_sample")
    marker_name = "_mb_profile_ordinal"
    while marker_name in relation.columns:
        marker_name += "_"
    marker = Identifier(marker_name)
    projection = SQL(", ").join(Identifier(col) for col in relation.columns)
    materialize = SQL(
        "create temp table {} as select row_number() over () as {}, captured.* "
        "from (select {} from {} limit {}) as captured"
    ).format(sample, marker, projection, table, SQL(str(ROW_LIMIT + 1)))
    connection.execute(materialize.as_string())
    discard = SQL("delete from {} where {} > ?").format(sample, marker)
    count = connection.execute(discard.as_string(), [ROW_LIMIT]).fetchone()
    return {
        "sampled": count == (1,),
        "batches": [
            _profile_columns(
                connection,
                sample,
                relation,
                relation.columns[index : index + WIDE_PROFILE_BATCH_COLUMNS],
            )
            for index in range(0, len(relation.columns), WIDE_PROFILE_BATCH_COLUMNS)
        ],
    }


def _sample_table(
    connection: duckdb.DuckDBPyConnection, columns: tuple[str, ...], sample: Sample
) -> Identifier:
    """A table in memory with the sample's rows, each value cast from its text."""
    casts = []
    for index, kind in enumerate(sample.types):
        value = (
            f"from_base64(c{index})" if kind == "BLOB" else f"cast(c{index} as {kind})"
        )
        casts.append(f"{value} as {Identifier(columns[index]).as_string()}")
    lists = ", ".join(
        f"unnest(${index + 1}::varchar[]) as c{index}" for index in range(len(columns))
    )
    connection.execute(
        f"create temp table mb_sample as select {', '.join(casts)} "
        f"from (select {lists})",
        [[row[index] for row in sample.rows] for index in range(len(columns))],
    )
    return Identifier("temp", "mb_sample")


def _decode_profile_batches(
    value: object, relation: ModelPreviewRelation
) -> ModelProfile | None:
    if not isinstance(value, dict):
        return None
    sampled, batches = value.get("sampled"), value.get("batches")
    chunks = [
        relation.columns[index : index + WIDE_PROFILE_BATCH_COLUMNS]
        for index in range(0, len(relation.columns), WIDE_PROFILE_BATCH_COLUMNS)
    ]
    if (
        type(sampled) is not bool
        or not isinstance(batches, list)
        or len(chunks) != len(batches)
    ):
        return None
    result: ModelProfile | None = None
    for columns, batch in zip(chunks, batches, strict=True):
        decoded = profile_result(
            batch, columns, relation.profile_categories, relation.profile_identifiers
        )
        if decoded is None or decoded["sampled"]:
            return None
        if result is None:
            result = decoded
        elif result["row_count"] == decoded["row_count"]:
            result["columns"].extend(decoded["columns"])
        else:
            return None
    if result is None or (sampled and result["row_count"] != ROW_LIMIT):
        return None
    result["sampled"] = sampled
    return result


def preview_sessions(cgroup: Path) -> int:
    """How many preview sessions run side by side: one for each CPU, as DuckDB
    counts them, as long as together they stay inside the memory a build's DuckDB
    may use. One where the container has no readable memory limit."""
    try:
        if container_memory_limit(cgroup) is None:
            return 1
        memory = int(duckdb_memory_limit(cgroup).removesuffix("MiB"))
    except RefusalError:
        # A build refuses this setting; a preview must not fail the catalog.
        return 1
    with duckdb_open.connect() as connection:
        row = connection.execute("select current_setting('threads')").fetchone()
    assert row is not None
    return max(1, min(int(row[0]), memory // PREVIEW_SESSION_MIB))


def read_waiting_previews(
    waiting: deque[tuple[str, ModelPreviewRelation]],
    result: dict[str, PreviewRows],
    milliseconds: dict[str, int],
    child: native.NativeSession,
) -> None:
    while True:
        try:
            model_id, relation = waiting.popleft()
        except IndexError:
            return
        started = time.monotonic()
        try:
            value = child.call(
                "model_preview", relation.descriptor, relation.publication_run
            )
        finally:
            # Timed here, so the child has no number of its own to send.
            milliseconds[model_id] = round((time.monotonic() - started) * 1000)
        rows = preview_rows(value, len(relation.columns))
        if rows is not None:
            result[model_id] = rows


class DuckdbWarehouse(PruningWarehouse):
    type = "duckdb"
    sql_dialect = "duckdb"
    # By default dlt loads DuckDB with INSERT statements of up to 16 MiB,
    # which DuckDB parses inside the load child, 20 at a time: 3 GiB at
    # scale 1, more than the jobs container has (docs/decisions/runner.md).
    # From jsonl DuckDB reads each file itself.
    dlt_loader_file_format: "TLoaderFileFormat" = "jsonl"

    def __init__(
        self,
        *,
        build_path: Path,
        marts: Path,
        threads: int = 4,
        anfra_config: Path | None = None,
        export_access: bool = True,
        export_max_bytes: int = PUBLISH_MAX_BYTES,
        lake_folder: Path | None = None,
        origin: MartsOrigin = IN_THE_LAKE,
    ) -> None:
        self.origin = origin
        self.build_path = build_path
        self.marts = marts
        self.threads = threads
        self.export_access = export_access
        self.export_max_bytes = export_max_bytes
        self.anfra_config = (anfra_config or marts.parent / "anfra_config").resolve()
        self.lake = lake.lake_settings(build_path, lake_folder)
        self.raw_lake = raw_lake.raw_lake(build_path)

    def native_configuration(self) -> list[str]:
        return [
            str(self.build_path),
            str(self.marts),
            str(self.anfra_config),
            str(diagnostics.TIMEOUT_MS),
            # The child gets no environment of the worker's, and it needs the
            # pinned extension to read the raw lake.
            os.environ.get(lake.EXTENSION_DIRECTORY, ""),
        ]

    def source_tables(self, packages: list[str]) -> object:
        with native.session(self.native_configuration()) as child:
            return child.call("sources", packages)

    def read_model_previews(
        self,
        relations: Mapping[str, ModelPreviewRelation],
        milliseconds: dict[str, int] | None = None,
    ) -> dict[str, PreviewRows]:
        # One child session has one deadline, so a project that previews every
        # model reads in batches, and a slow sample costs only its own batch.
        # Sessions side by side share the batches of one round: a session that
        # is refused loses the sample it was reading, and the others read on.
        # What a round leaves unread is read after everything else. A round's
        # sessions end within the same 30 seconds, so it counts as one refusal.
        result: dict[str, PreviewRows] = {}
        took = {} if milliseconds is None else milliseconds
        pending = list(relations.items())
        at_once = preview_sessions(CGROUP_ROOT)
        refused = 0
        while pending and refused < PREVIEW_REFUSALS:
            sessions = min(at_once, math.ceil(len(pending) / PREVIEW_SHARE))
            size = sessions * PREVIEW_BATCH
            waiting, pending = deque(pending[:size]), pending[size:]
            if native.side_by_side(
                self.native_configuration(),
                sessions,
                partial(read_waiting_previews, waiting, result, took),
            ):
                refused += 1
                pending.extend(waiting)
        return result

    def defined_functions(self) -> frozenset[str] | None:
        try:
            with native.session(self.native_configuration()) as child:
                names = child.call("functions")
                return None if names is None else frozenset(native.strings(names))
        except (native.WarehouseRefusalError, WarehouseError):
            return None

    def _defined_functions(self) -> list[str] | None:
        """None when a macro carries a built-in's name: DuckDB calls many
        built-ins from syntax that never writes it (`like`, `[a, b]`,
        `count(*)`), so no query's text could show whether it runs."""
        self._refuse_unsafe_build_paths()
        with duckdb_open.connect() as connection:
            ddl.attach_read_only(connection, self.build_path, "build")
            ddl.allow_only_directory(connection, self.marts.resolve())
            with diagnostics.cancellation(connection):
                rows = connection.execute(
                    "select lower(function_name) as name, bool_or(internal) "
                    "from duckdb_functions() group by name "
                    "having bool_or(not internal) order by name"
                ).fetchall()
        if any(built_in for _, built_in in rows):
            return None
        return [name for name, _ in rows]

    def profile_model(self, relation: ModelPreviewRelation) -> ModelProfile | None:
        resources = ProfileResources.read(self._run_connection)
        with native.session(
            self.native_configuration(), timeout=resources.timeout_seconds
        ) as child:
            result = child.call(
                "model_profile",
                relation.descriptor,
                relation.publication_run,
                [resources.memory_mib, resources.timeout_seconds, resources.threads],
            )
        if len(relation.columns) > PROFILE_BATCH_COLUMNS:
            return _decode_profile_batches(result, relation)
        return profile_result(
            result,
            relation.columns,
            relation.profile_categories,
            relation.profile_identifiers,
        )

    def preview_samples(self, samples: Mapping[str, Sample]) -> dict[str, PreviewRows]:
        """The previews of relations that another warehouse holds, from their rows."""
        found: dict[str, PreviewRows] = {}
        waiting = deque(samples.items())
        refused = 0
        while waiting and refused < PREVIEW_REFUSALS:
            try:
                with native.session(self.native_configuration()) as child:
                    for _ in range(min(PREVIEW_BATCH, len(waiting))):
                        # A session that is refused loses the sample it was reading.
                        key, sample = waiting.popleft()
                        answer = child.call("sample_preview", sample.types, sample.rows)
                        rows = preview_rows(answer, len(sample.types))
                        if rows is not None:
                            found[key] = rows
            except (native.WarehouseRefusalError, WarehouseError):
                refused += 1
        return found

    def profile_sample(
        self, relation: ModelPreviewRelation, sample: Sample
    ) -> ModelProfile | None:
        """The profile of a relation that another warehouse holds, from its rows."""
        resources = ProfileResources.read(self._run_connection)
        with native.session(
            self.native_configuration(), timeout=resources.timeout_seconds
        ) as child:
            batches = child.call(
                "sample_profile",
                sample.types,
                sample.rows,
                relation.descriptor,
                [resources.memory_mib, resources.timeout_seconds, resources.threads],
            )
        profile = _decode_profile_batches(
            {"sampled": False, "batches": batches}, relation
        )
        if profile is not None:
            profile["sampled"] = sample.more
        return profile

    def _read_sample(
        self,
        types: list[str],
        rows: PreviewRows,
        descriptor: dict[str, Any] | None = None,
        profile_resources: list[int] | None = None,
    ) -> PreviewRows | list[tuple[object, ...] | None] | None:
        """What sample_preview and sample_profile answer: DuckDB opens no file."""
        sample = Sample(tuple(types), rows, False)
        config: dict[str, str | bool | int | float | list[str]] = {
            "threads": 1,
            "memory_limit": DUCKDB_MEMORY_LIMIT,
            "enable_external_access": "false",
            "max_temp_directory_size": "0B",
            "temp_directory": "",
        }
        timeout_ms = None
        if profile_resources is not None:
            resources = ProfileResources(*profile_resources)
            config.update(
                threads=resources.threads, memory_limit=f"{resources.memory_mib}MiB"
            )
            timeout_ms = resources.timeout_seconds * 1000
        try:
            with (
                duckdb_open.connect(config=config) as connection,
                diagnostics.cancellation(connection, timeout_ms=timeout_ms),
            ):
                if descriptor is None:
                    columns = tuple(f"c{index}" for index in range(len(types)))
                    table = _sample_table(connection, columns, sample)
                    query = preview_query(table, columns)
                    found = connection.execute(query.as_string()).fetchall()
                    return preview_rows(found, len(columns))
                relation = self._described(descriptor, "", True)
                table = _sample_table(connection, relation.columns, sample)
                return [
                    _profile_columns(
                        connection,
                        table,
                        relation,
                        relation.columns[index : index + WIDE_PROFILE_BATCH_COLUMNS],
                    )
                    for index in range(
                        0, len(relation.columns), WIDE_PROFILE_BATCH_COLUMNS
                    )
                ]
        except (duckdb.Error, WarehouseError):
            # The message can contain a source value.
            return None

    @staticmethod
    def _described(
        descriptor: dict[str, Any], publication_run: str, profile: bool
    ) -> ModelPreviewRelation:
        full_profile = profile and descriptor.get("full_profile") is True
        return ModelPreviewRelation(
            name=descriptor["alias"],
            schema=descriptor["schema"],
            alias=descriptor["alias"],
            columns=tuple(descriptor["columns"]),
            publication_run=publication_run,
            mart=descriptor["mart"],
            synthetic=full_profile,
            full_profile=full_profile,
            raw=descriptor.get("raw", False),
            profile_categories={
                name: tuple(labels)
                for name, labels in descriptor.get("profile_categories", {}).items()
            },
            profile_identifiers=frozenset(descriptor.get("profile_identifiers", ())),
        )

    def _read_model_preview(
        self,
        descriptor: dict[str, Any],
        publication_run: str,
        profile_resources: list[int] | None = None,
    ) -> PreviewRows | tuple[object, ...] | dict[str, object] | None:
        relation = self._described(
            descriptor, publication_run, profile_resources is not None
        )
        profile = (
            ProfileResources(*profile_resources)
            if profile_resources is not None
            else None
        )
        refuse_unless_run_id(relation.publication_run)
        self._refuse_unsafe_build_paths()
        source = (
            self._serve_path(relation.publication_run)
            if relation.mart
            else self.build_path
        )
        database = "published" if relation.mart else self.build_path.stem
        name = Identifier(database, relation.schema, relation.alias)
        config: dict[str, str | bool | int | float | list[str]] = {
            "threads": 1,
            "memory_limit": DUCKDB_MEMORY_LIMIT,
            # An in-memory DuckDB spills to .tmp in the working directory, where
            # two children side by side break each other's files. The jobs
            # container's root is read-only, so there a spill fails anyway.
            "max_temp_directory_size": "0B",
            "temp_directory": "",
        }
        if profile:
            config.update(
                threads=profile.threads, memory_limit=f"{profile.memory_mib}MiB"
            )
        timeout_ms = profile.timeout_seconds * 1000 if profile else None
        try:
            with duckdb_open.connect(config=config) as connection:
                ddl.attach_read_only(connection, source, database)
                # A staging view reads its source, so it needs the raw lake too.
                folders = () if relation.mart else self._attach_raw_lake(connection)
                ddl.allow_only_directory(connection, self.marts.resolve(), *folders)
                with diagnostics.cancellation(connection, timeout_ms=timeout_ms):
                    if (
                        relation.raw
                        and folders
                        and self._in_raw_lake(connection, relation.schema)
                    ):
                        database = raw_lake.ALIAS
                        name = Identifier(database, relation.schema, relation.alias)
                    if relation.raw:
                        physical = connection.execute(
                            "select exists(select 1 from duckdb_tables() "
                            "where database_name=? and schema_name=? and table_name=?)",
                            [database, relation.schema, relation.alias],
                        ).fetchone()
                        if physical != (True,):
                            return None
                    if profile:
                        if len(relation.columns) > PROFILE_BATCH_COLUMNS:
                            return _profile_batches(connection, name, relation)
                        return _profile_columns(
                            connection, name, relation, relation.columns
                        )
                    query = preview_query(name, relation.columns)
                    rows = connection.execute(query.as_string()).fetchall()
                    return preview_rows(rows, len(relation.columns))
        except (duckdb.Error, WarehouseError):
            # The diagnostics or binding message can contain a source value.
            return None

    def _attach_raw_lake(
        self, connection: duckdb.DuckDBPyConnection
    ) -> tuple[Path, ...]:
        """Attaches the raw lake read only where a load has made one, and gives
        the folder a reader may then open beside the marts."""
        if not self.raw_lake.exists():
            return ()
        refuse_unless_plain_files(self.raw_lake.folder)
        self.raw_lake.attach_read_only(connection)
        return (self.raw_lake.folder.resolve(),)

    def _in_raw_lake(self, connection: duckdb.DuckDBPyConnection, schema: str) -> bool:
        """Whether a load into the lake completed for the schema: a first load
        that failed may leave it there while the package loads into the file."""
        if connection.execute(
            "select exists(select 1 from duckdb_tables() where database_name = ? "
            "and schema_name = ? and table_name = '_dlt_loads')",
            [raw_lake.ALIAS, schema],
        ).fetchone() != (True,):
            return False
        loads = Identifier(raw_lake.ALIAS, ddl.identifier(schema), "_dlt_loads")
        return connection.execute(
            SQL("select exists(select 1 from {} where status = 0)")
            .format(loads)
            .as_string()
        ).fetchone() == (True,)

    def orphaned_keys(
        self, record_table: str, model: str, column: str, limit: int
    ) -> OrphanAnswer:
        self.confirm_prune_locks()
        with native.session(self.native_configuration()) as child:
            count, keys = child.call(
                "orphans", record_table, model, column, limit, self._run_id
            )
        return OrphanAnswer(int(count), tuple(native.strings(keys)))

    def _orphaned_keys(
        self, record_table: str, model: str, column: str, limit: int, run_id: str
    ) -> OrphanAnswer:
        self._refuse_unsafe_build_paths()
        for name in (record_table, model, column):
            ddl.identifier(name)
        with duckdb_open.connect() as connection:
            ddl.attach_read_only(connection, self.build_path, "build")
            ddl.attach_read_only(connection, self._serve_path(run_id), "published")
            ddl.allow_only_directory(connection, self.marts.resolve())
            with diagnostics.cancellation(connection):
                row = connection.execute(
                    SQL(ORPHAN_QUERY)
                    .format(
                        Identifier("build", "raw_records", record_table),
                        Identifier("published", "marts", model),
                        Identifier(column),
                        SQL("?"),
                    )
                    .as_string(),
                    [limit],
                ).fetchone()
        assert row is not None
        return OrphanAnswer(int(row[0]), tuple(row[1]))

    def dlt_tables(self, connection: Any, schema: str, catalog: Catalog) -> set[str]:
        if not isinstance(connection, RemoteConnection):
            return super().dlt_tables(connection, schema, catalog)
        if catalog.relations.get((schema, "_dlt_version")) != "table":
            return set()
        return set(
            native.strings(
                connection.session.call(
                    "tables", schema, self.dlt_version_query(schema)
                )
            )
        )

    def prepare_load(self, schemas: Collection[str]) -> None:
        """dlt makes its schemas in the build file, which only the stack reads."""

    def dlt_destination(self, held_bytes: int = 0) -> "Destination[Any, Any]":
        from metrics_book_runner.warehouses.duckdb_pipeline import DuckdbDestination

        return DuckdbDestination(
            credentials=resolved_credentials(
                str(self.build_path),
                read_only=False,
                build_threads=self.threads,
                held_bytes=held_bytes,
            ),
            max_parallel_load_jobs=1,
        )

    def refuse_unsafe_raw_lake(self) -> None:
        raw_lake.refuse_shared_place(self.raw_lake, self.lake.folder)
        if os.path.lexists(self.raw_lake.folder):
            refuse_planted_in(self.raw_lake.folder)
        self.raw_lake.refuse_lost_catalog()

    def dlt_lake_destination(self, held_bytes: int = 0) -> "Destination[Any, Any]":
        self.refuse_unsafe_raw_lake()
        return raw_lake.destination(
            self.raw_lake,
            threads=self.threads,
            memory_limit=duckdb_memory_limit(CGROUP_ROOT, held_bytes),
        )

    def refuse_moved_raw(self, schema: str, *, in_lake: bool) -> None:
        self._refuse_unsafe_build_paths()
        if not in_lake:
            found = schema in self.raw_lake.loaded_schemas()
        elif self.build_path.exists():
            with duckdb_open.connect(
                str(self.build_path), read_only=True
            ) as connection:
                found = schema in raw_lake.loaded_schemas(connection)
        else:
            found = False
        if found:
            raise WarehouseRefusal(
                PIPELINES_STORE_MOVED,
                field="store",
                value="lake" if in_lake else "build",
                rule=f"{schema} is already loaded in the other store, and a raw "
                "schema lives in one place.",
                suggestion="Put store back as it was. To move the data, give the "
                "pipeline a new name, load it there, point dbt's source at the new "
                "schema, then drop the old one through warehouse_drops.yml.",
            )

    def dlt_read_destination(self) -> "Destination[Any, Any] | None":
        # Opening a file that is not there would make it, and read-only refuses
        # a write; no file means nothing has been loaded.
        if not self.build_path.exists():
            return None
        if identity.is_worker():
            raise native.WarehouseRefusalError(
                "warehouse_child_required", "source_tables"
            )
        return self._dlt_read_destination()

    def _dlt_read_destination(self) -> "Destination[Any, Any] | None":
        if not self.build_path.exists():
            return None
        self._refuse_unsafe_build_paths()
        from metrics_book.dlt_json import dlt

        return dlt.destinations.duckdb(
            credentials=resolved_credentials(str(self.build_path), read_only=True)
        )

    def _source_tables(self, packages: list[str]) -> list[object]:
        """Each package's tables from the store that holds them."""
        from metrics_book.dlt_json import dlt
        from metrics_book_runner.catalog.sources import destination_tables

        self._refuse_unsafe_build_paths()
        schemas = self.raw_lake.loaded_schemas()
        in_lake = [name for name in packages if f"raw_{name}" in schemas]
        in_build = [name for name in packages if name not in in_lake]
        found = dict(
            zip(
                in_build,
                destination_tables(self._dlt_read_destination(), in_build),
                strict=True,
            )
        )
        if in_lake:
            with self.raw_lake.connect() as connection:
                reader = dlt.destinations.duckdb(credentials=connection)
                found |= zip(in_lake, destination_tables(reader, in_lake), strict=True)
        return [found[name] for name in packages]

    def copy_raw(self, context: "JobContext", *, plan: bool, again: bool) -> None:
        raise WarehouseRefusal(
            COPY_RAW_WAREHOUSE,
            field="warehouse.type",
            value="duckdb",
            rule="copy_raw brings the raw data of a cloud warehouse to this server, "
            "and this project's is already here.",
            suggestion="Run mbr run chain: it loads and builds on DuckDB. Before a "
            "move, run copy_raw while warehouse.type is still bigquery.",
        )

    def dlt_columns(
        self, schemas: Sequence[str]
    ) -> Mapping[str, tuple[raw_copies.MadeColumn, ...]] | None:
        """The columns dlt makes here for these stored schemas of one dataset, by
        table. None when it cannot."""
        with native.session(self.native_configuration()) as child:
            return raw_copies.read_made(child.call("dlt_columns", list(schemas)))

    def raw_held(self, schemas: Collection[str]) -> raw_copies.Held:
        """What the build file holds in these schemas, and what copy_raw recorded."""
        if not self.build_path.exists():
            return raw_copies.Held({}, {})
        with native.session(
            self.native_configuration(), timeout=PRUNE_TIMEOUT_SECONDS
        ) as child:
            return raw_copies.read_held(child.call("raw_held", sorted(schemas)))

    def _raw_held(self, schemas: Sequence[str]) -> object:
        self._refuse_unsafe_build_paths()
        with duckdb_open.connect(
            str(self.build_path),
            read_only=True,
            config={
                "autoinstall_known_extensions": False,
                "autoload_known_extensions": False,
                "enable_external_access": False,
            },
        ) as connection:
            return raw_copies.held_in(connection, schemas)

    def refuse_unsafe_build_file(self) -> None:
        # Native readers run as the step identity with a process deadline. Load and
        # dbt children still have no deadline, so reject blocking names before launch.
        self._refuse_unsafe_build_paths()
        try:
            self.raw_lake.refuse_lost_catalog()
        except OSError as error:
            raise build_file_unsafe(self.raw_lake.folder) from error
        spill = Path(f"{self.build_path}.tmp")
        if os.path.lexists(spill):
            try:
                refuse_unless_plain_files(spill)
            except WarehouseError as error:
                raise build_file_unsafe(spill) from error
        # A trigger that project SQL left on a raw table would run in the next load,
        # beside its credentials and without dbt's lock.
        if self.build_path.exists():
            with native.session(
                self.native_configuration(), timeout=PRUNE_TIMEOUT_SECONDS
            ) as child:
                child.call("drop_triggers")

    def _drop_triggers(self) -> None:
        self._refuse_unsafe_build_paths()
        with duckdb_open.connect(
            str(self.build_path),
            config={
                "autoinstall_known_extensions": False,
                "autoload_known_extensions": False,
                "enable_external_access": False,
            },
        ) as connection:
            ddl.drop_triggers(connection)

    def _refuse_unsafe_build_paths(self) -> None:
        for suffix in ("", ".wal", ".wal.checkpoint", ".wal.recovery"):
            path = Path(f"{self.build_path}{suffix}")
            if os.path.lexists(path) and not stat.S_ISREG(path.lstat().st_mode):
                raise build_file_unsafe(path)
        try:
            in_use = self.raw_lake.exists()
        except OSError as error:
            raise build_file_unsafe(self.raw_lake.folder) from error
        # A project without a raw lake may keep what it likes in such a folder.
        if in_use:
            refuse_planted_in(self.raw_lake.folder)

    @contextmanager
    def prune_session(self, *, write: bool) -> Iterator[Any]:
        if not self.build_path.exists() and not write:
            yield None
            return
        with native.session(
            self.native_configuration(), timeout=PRUNE_TIMEOUT_SECONDS
        ) as child:
            child.call("open", write)
            yield RemoteConnection(child)
            child.call("commit")

    @contextmanager
    def _prune_session(self, *, write: bool) -> Iterator[Any]:
        self._refuse_unsafe_build_paths()
        self.build_path.parent.mkdir(parents=True, exist_ok=True)
        with duckdb_open.connect(
            str(self.build_path),
            read_only=not write,
            config={
                "autoinstall_known_extensions": False,
                "autoload_known_extensions": False,
            },
        ) as connection:
            connection.execute("begin transaction")
            try:
                if write:
                    ddl.drop_triggers(connection)
                yield connection
                connection.execute("commit")
            except BaseException:
                connection.execute("rollback")
                raise

    def prune_schema_exists(self, connection: Any, schema: str) -> bool:
        row = connection.execute(
            "select exists(select 1 from duckdb_schemas() where schema_name = ?"
            " and database_name = current_database())",
            [schema],
        ).fetchone()
        if row is None or len(row) != 1 or type(row[0]) is not bool:
            raise native.malformed(row)
        return row[0]

    def make_prune_plan(
        self,
        connection: Any,
        entry: DropEntry,
        current: Mapping[str, object],
        active_pipelines: frozenset[str],
    ) -> PrunePlan:
        plan = super().make_prune_plan(connection, entry, current, active_pipelines)
        if not self.raw_lake.exists():
            return plan
        if isinstance(connection, RemoteConnection):
            # The prune session holds the one native child there may be.
            return self._plan_raw_lake_drops(plan, connection.session)
        with native.session(self.native_configuration()) as child:
            return self._plan_raw_lake_drops(plan, child)

    def _plan_raw_lake_drops(
        self, plan: PrunePlan, child: native.NativeSession
    ) -> PrunePlan:
        """The plan with the entry's schemas that are in the raw lake. Not being in
        the build file would otherwise read as dropped already."""
        entry = plan.entry
        held = frozenset(native.strings(child.call("raw_lake_schemas")))
        named = {*entry.schemas, *(schema for schema, _ in entry.relations)}
        exclusions = set(plan.exclusions)
        for schema in sorted(named & held):
            if schema not in entry.schemas:
                # dlt's stored schema would go on naming the table.
                exclusions.add(("prune_raw_lake", schema))
                continue
            unlisted = native.strings(child.call("raw_lake_unlisted", schema))
            exclusions |= {
                ("prune_unlisted_object", f"{schema}.{table}") for table in unlisted
            }
        dropped = tuple(
            raw_lake.drop_statement(schema) for schema in sorted(named & held)
        )
        return replace(
            plan,
            statements=() if exclusions else (*plan.statements, *dropped),
            exclusions=tuple(sorted(exclusions)),
        )

    def prune_catalog(
        self, connection: Any, *, resolve_dependencies: bool = True
    ) -> Catalog:
        if isinstance(connection, RemoteConnection):
            return read_catalog(
                connection.session.call("catalog", resolve_dependencies)
            )
        (database,) = connection.execute("select current_database()").fetchone()
        rows = connection.execute(
            "select schema_name, table_name, 'table', null from duckdb_tables()"
            " where not internal and database_name = current_database() "
            "union all select schema_name, view_name, 'view', sql from duckdb_views()"
            " where not internal and database_name = current_database() "
            "union all select schema_name, sequence_name, 'other', null"
            " from duckdb_sequences() where database_name = current_database() "
            "union all select schema_name, index_name, 'other', null"
            " from duckdb_indexes() where database_name = current_database() "
            "union all select schema_name, type_name, 'other', null "
            "from duckdb_types() where not internal "
            "and database_name = current_database()"
        ).fetchall()
        relations = {(schema, name): kind for schema, name, kind, _ in rows}
        schemas = frozenset(
            row[0]
            for row in connection.execute(
                "select schema_name from duckdb_schemas() where "
                "database_name = current_database() and not internal"
            ).fetchall()
        )
        if not resolve_dependencies:
            return Catalog(relations, {}, schemas)
        macro = connection.execute(
            "select schema_name, function_name from duckdb_functions() "
            "where not internal and database_name = current_database() "
            "order by schema_name, function_name limit 1"
        ).fetchone()
        if macro is not None:
            raise PruneBlockerError("prune_unresolved_dependent", ".".join(macro))
        dependencies = {}
        canonical = {
            tuple(part.casefold() for part in relation): relation
            for relation in relations
        }
        for schema, name, kind, text in rows:
            if kind != "view":
                continue
            found: set[tuple[str, str]] = set()
            try:
                statement = sqlglot.parse_one(text, read="duckdb")
                if not isinstance(statement, exp.Create) or not isinstance(
                    statement.expression, exp.Query
                ):
                    raise PruneBlockerError(
                        "prune_unresolved_dependent", schema + "." + name
                    )
                cte_references = {
                    id(table)
                    for scope in traverse_scope(statement.expression)
                    for table in scope.tables
                    if isinstance(scope.sources.get(table.alias_or_name), Scope)
                }
                for source in statement.expression.find_all(exp.Table):
                    if id(source) in cte_references:
                        continue
                    if source.catalog.casefold() == raw_lake.ALIAS:
                        # Not a name of the build file. make_prune_plan holds a
                        # raw lake schema that any view's text names.
                        continue
                    if isinstance(source.this, exp.Func):
                        if isinstance(
                            source.this, exp.Anonymous
                        ) and source.this.name.casefold() in ("query", "query_table"):
                            raise PruneBlockerError(
                                "prune_unresolved_dependent", schema + "." + name
                            )
                        if (
                            isinstance(source.this, exp.Anonymous)
                            and source.this.name.casefold() == "duckdb_tables"
                        ):
                            # Catalog readers observe table removal without a FROM.
                            found.update(
                                r for r, kind in relations.items() if kind == "table"
                            )
                        continue
                    relation = canonical.get(
                        ((source.db or schema).casefold(), source.name.casefold())
                    )
                    # dbt-duckdb names every relation database.schema.name.
                    if (
                        not isinstance(source.this, exp.Identifier)
                        or source.catalog.casefold() not in ("", database.casefold())
                        or relation is None
                    ):
                        raise PruneBlockerError(
                            "prune_unresolved_dependent", schema + "." + name
                        )
                    found.add(relation)
            except (SqlglotError, RecursionError):
                raise PruneBlockerError(
                    "prune_unresolved_dependent", schema + "." + name
                ) from None
            dependencies[(schema, name)] = frozenset(found)
        return Catalog(
            relations,
            dependencies,
            schemas,
            {
                (schema, name): text
                for schema, name, kind, text in rows
                if kind == "view"
            },
        )

    def engine_limit_mib(self, kind: str) -> EngineLimit | None:
        """DuckDB's own limit in a step: the jobs limit less a build's
        headroom. A load's headroom also covers what its process held before
        DuckDB opened, which only the load knew, so for a load this is the
        most it had. None where that limit leaves DuckDB no budget, as
        build.duckdb_headroom refuses: the step's own refusal stands."""
        try:
            limit = duckdb_memory_limit(CGROUP_ROOT)
        except RefusalError as error:
            if error.refusals[0].code == BUILD_DUCKDB_HEADROOM:
                return None
            raise
        return EngineLimit(
            "DuckDB's own limit",
            int(limit.removesuffix("MiB")),
            at_most=kind == "dlt_pipeline",
        )

    def dbt_memory_limit(self) -> str:
        """The dbt connection's memory limit, which the lake steps share."""
        options = self.dbt_target()["config_options"]
        assert isinstance(options, dict)
        return str(options["memory_limit"])

    def dbt_target(self) -> dict[str, object]:
        # Everything is in `config_options`, which opens the connection: what
        # decides where the extension comes from must be set before it loads, and
        # the connection is locked from the start (metrics_book.dbt_profile). The
        # extension is baked into the image (docs/specs/2026-12-09-ducklake-marts.md,
        # D9): nothing is fetched while a build runs.
        options: dict[str, object] = {
            "autoinstall_known_extensions": False,
            "autoload_known_extensions": False,
            "allow_community_extensions": False,
            # Its share of the jobs container's limit, which MB_JOBS_MEMORY sets.
            "memory_limit": duckdb_memory_limit(CGROUP_ROOT),
            **duckdb_open.OPTIONS,
            **DUCKDB_LOCK,
        }
        options["extension_directory"] = lake.extension_directory()
        return {
            "type": "duckdb",
            "path": str(self.build_path),
            "threads": self.threads,
            "config_options": options,
            "extensions": ["ducklake"],
            # Only models in a marts folder reach the lake, through the project's
            # generate_database_name; the runner owns the rest of the options.
            "attach": [
                self._lake_attachment(self.lake),
                *([self.raw_lake.attachment()] if self.raw_lake.exists() else []),
            ],
        }

    def _lake_attachment(self, settings: lake.LakeSettings) -> dict[str, object]:
        return {
            "path": f"ducklake:{settings.catalog}",
            "alias": lake.ALIAS,
            "options": {"data_path": settings.data_path},
        }

    def dbt_catalog_target(self, scratch: Path) -> dict[str, object]:
        target = self.dbt_target()
        attached = target["attach"]
        assert isinstance(attached, list)
        # A fresh stack has no lake until its first build makes one, and DuckLake
        # makes no folder. With nothing served there is no lake to read, so the
        # compile attaches an empty one in its own scratch folder. With a served
        # generation a missing lake stays an error: the next build restores it.
        if self._current() == UNPUBLISHED and not os.path.lexists(self.lake.catalog):
            empty = lake.LakeSettings(scratch, self.lake.catalog_max_bytes)
            attached[0] = self._lake_attachment(empty)
        if not self.raw_lake.exists():
            # docs generate reads the database of every source, loaded or not.
            attached.append(self.raw_lake.attachment(scratch))
        return target

    def dbt_environment(self, run_id: str) -> dict[str, str]:
        refuse_unless_run_id(run_id)
        if (self.marts.parent / "benchmark_run_id").exists():
            diagnostics.safe_build_file(self.build_path)
        return {}

    def dbt_catalog_environment(self, run_id: str | None = None) -> dict[str, str]:
        if (self.marts.parent / "benchmark_run_id").exists():
            diagnostics.safe_build_file(self.build_path)
        if run_id is not None:
            # A run's own build before it is published: the lineage step reads
            # the columns of the lake it is about to serve.
            refuse_unless_run_id(run_id)
            return {"MB_RUN_ID": run_id}
        # dbt compiles and reads the catalog without building a model, so the
        # profile only has to resolve. Models may read MB_RUN_ID while dbt
        # parses, as on every warehouse; before a publish it is the nil uuid,
        # which names no run.
        run = self._current()
        return {"MB_RUN_ID": str(UUID(int=0)) if run == UNPUBLISHED else run}

    def check_serving(self) -> None:
        refuse_unsafe_serving_directory(self.anfra_config, marts=self.marts)

    @contextmanager
    def serving_lock(self) -> Iterator[None]:
        self.check_serving()
        descriptor = os.open(
            self.anfra_config / ".serve.lock",
            os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW,
            0o600,
        )
        with os.fdopen(descriptor, "a+b") as lock:
            self._trusted_file(self.anfra_config / ".serve.lock")
            # A process that can open a lock read-only can hold it and block writers.
            os.fchmod(lock.fileno(), 0o600)
            deadline = time.monotonic() + 5
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        raise ServingRefusalError(
                            "serving_lock_timeout: serving is busy; "
                            "retry after the current writer finishes"
                        ) from None
                    time.sleep(0.05)
            try:
                self._recover_switch()
                self._remove_staging()
                yield
            finally:
                fcntl.flock(lock, fcntl.LOCK_UN)

    def prepare_serving(self, manifest_path: Path, out_dir: Path) -> None:
        # Can read a file of several GB, and serving waits 5 seconds for the lock, so
        # this runs before it; the manifest is replaced whole and read whole.
        self.check_serving()
        tables = self._checked_tables(self._current())
        with self.serving_lock():
            selected = self._manifest_selection()
            current = selected[0] if selected else UNPUBLISHED
            source = self.anfra_config
            records = self._served_records()
            destination = out_dir.resolve()
            retired = self._retired() if source != destination else {}
            self.anfra_config = destination
            self.check_serving()
            if source != self.anfra_config:
                with self.serving_lock():
                    replace_file(
                        self.anfra_config / SERVED_FILE,
                        json.dumps(records),
                        mode=SERVING_FILE_MODE,
                    )
                    replace_file(
                        self.anfra_config / "retired.json",
                        json.dumps(retired),
                        mode=SERVING_FILE_MODE,
                    )
            if selected is not None and (served := self._still(tables, current)):
                self._keep_views(current)
                if not self._activated(current, served):
                    self._activate(current, path=served)
                return
            path = self._serve_path(current)
            unavailable = False
            try:
                empty = not os.path.lexists(path) or self._unpublished_catalog(path)
                empty = empty or current == UNPUBLISHED
            except duckdb.Error as error:
                unavailable, empty = True, True
                logging.getLogger(__name__).warning(
                    "serving_catalog_unavailable: run %s could not open (%s); "
                    "original catalog retained; serving unpublished",
                    current,
                    type(error).__name__,
                )
            marts = (
                (
                    {}
                    if current != UNPUBLISHED and self._empty(current)
                    else read_marts(manifest_path, self.origin.column_type)
                )
                if empty
                else None
            )
            path = self._replace_serving(
                current, marts or (), columns=marts, unavailable=unavailable
            )
            if current == UNPUBLISHED or not self._activated(current, path):
                self._activate(current, path=path)
            if current != UNPUBLISHED and empty:
                logging.getLogger(__name__).warning(
                    "serving_catalog_missing: run %s has no grouped rows "
                    "and null or zero "
                    "totals until rollback or the next publish; published identity "
                    "and history retained",
                    current,
                )

    def _keep_views(self, run: str) -> None:
        """Writes the run's views again when they are gone, so they are there to
        answer if its tables later fail their check. A start that found neither left
        an empty catalog there, which is replaced too."""
        try:
            self._replace_serving(run, self._published_marts(run))
        except (OSError, WarehouseError, duckdb.Error) as error:
            logging.getLogger(__name__).warning(
                "serving_views_unavailable: run %s's views could not be written "
                "again (%s); its tables are served",
                run,
                type(error).__name__,
            )

    def serving_catalog_missing(self) -> bool:
        selected = self._manifest_selection()
        if selected is None or selected[0] == UNPUBLISHED:
            return False
        path = selected[1]
        if path == self._tables_path(selected[0]):
            # The observer asks every 30 seconds, and no uid 1001 process opens a
            # file made from step-written Parquet. A start checks it against its record.
            return not os.path.lexists(path) or path.lstat().st_size == 0
        try:
            return not os.path.lexists(path) or self._unpublished_catalog(path)
        except duckdb.Error as error:
            raise WarehouseError("serving_catalog_unavailable") from error

    def _unpublished_catalog(self, path: Path) -> bool:
        self._trusted_file(path)
        if path.lstat().st_size == 0:
            return True
        try:
            with duckdb_open.connect(str(path), read_only=True) as connection:
                row = connection.execute(
                    "select exists(select 1 from duckdb_tables() "
                    "where schema_name = 'main' "
                    "and table_name = '_metrics_book_unpublished')"
                ).fetchone()
        except duckdb.IOException as error:
            if str(error).endswith(
                "exists, but it is not a valid DuckDB database file!"
            ):
                return True
            raise
        return row is not None and bool(row[0])

    def _published_marts(self, run: str) -> tuple[str, ...]:
        path = self.marts / run / ".marts.json"
        try:
            names = json.loads(read_file(path))
        except (ArtifactError, OSError, ValueError, RecursionError):
            raise invalid_saved_marts(run) from None
        if (
            not isinstance(names, list)
            or not names
            or len(names) != len(set(name for name in names if isinstance(name, str)))
            or not all(
                isinstance(name, str)
                and name
                and not any(part in name for part in ("/", "\\", "\x00"))
                for name in names
            )
        ):
            raise invalid_saved_marts(run)
        return tuple(ddl.identifier(name) for name in names)

    def refuse_build_per_save(self) -> None:
        """A build of what reads one record type costs this server seconds."""

    def served_generations(self) -> tuple[str | None, list[str]]:
        """The served run, and the runs whose generations are kept."""
        with self.serving_lock():
            return self.current_run(), self._served()

    def served_marts(self, run: str) -> tuple[str, ...]:
        """The marts a served generation holds, by name."""
        return () if self._empty(run) else self._published_marts(run)

    def refuse_unreadable_served_generation(self, context: "JobContext") -> None:
        """A chain checks, before it loads anything, that its build can start from
        what is served: the same checks prepare_lake makes (D15), so a refusal costs
        seconds rather than the chain's loads."""
        self.read_served_generation()
        self._refuse_outdated_copy(context)

    def read_served_generation(self) -> None:
        """Refuses when the catalog a build would start from cannot be read."""
        current, kept = self.served_generations()
        with lake_steps.served_generation(
            self.marts.resolve(), current, identity.current_uid(), kept
        ):
            pass

    def _refuse_outdated_copy(
        self, context: "JobContext", manifest: Mapping[str, object] | None = None
    ) -> None:
        """The first build after a move from a cloud warehouse starts from marts that
        were built there. Rows that came after copy_raw are in those marts and not in
        the raw tables here, so a load brings them again under new load ids, and an
        incremental mart could add them twice. manifest is the project as dbt parsed
        it, which is not known before a load."""
        served = self.current_run()
        if served is None:
            return
        row = context.connection.execute(
            raw_copies.OUTDATED, {**raw_copies.STEPS, "served": served}
        ).fetchone()
        if row is None:
            return
        # Its rows are there and dlt's position is not, so a load brings them twice into
        # the raw tables too. A person may have deleted the file since.
        half = bool(row[0]) and bool(self.raw_held(()).copied)
        arguments = context.args
        whole = "select" not in arguments and "exclude" not in arguments
        kept = keeps_rows(manifest, full_refresh=True) if manifest else ()
        if arguments.get("full_refresh") is True and whole and not kept and not half:
            return
        delete = (
            f"delete {self.build_path} and {self.build_path}.*, then " if half else ""
        )
        raise WarehouseRefusal(
            COPY_RAW_OUTDATED,
            field="run",
            value=served,
            rule="The first build on duckdb starts from marts that the cloud warehouse "
            "built. copy_raw has to run after that build and finish. Its newest rows "
            "load again otherwise, and an incremental mart could hold them twice.",
            suggestion="Set warehouse.type back to bigquery and deploy, run copy_raw, "
            "then switch again before the next run there. If the sources still hold "
            f"everything, {delete}run mbr run chain --args "
            "'{\"full_refresh\": true}' instead: it builds every incremental model "
            "from nothing, unless one sets full_refresh to false.",
        )

    def _lake_step(
        self,
        operation: str,
        context: "JobContext",
        generations: tuple[str | None, list[str]] | None = None,
        wanted: Sequence[lake_steps.Wanted] = (),
    ) -> Mapping[str, ServedMart]:
        current, kept = generations or self.served_generations()
        return lake_steps.run_lake_step(
            operation,
            run_step=context.run_watched_step,
            settings=self.lake,
            build_path=self.build_path,
            marts=self.marts.resolve(),
            current=current,
            kept_runs=kept,
            memory_limit=str(self.dbt_memory_limit()),
            threads=self.threads,
            wanted=wanted,
        )

    def build_disks(self) -> tuple[Path, ...]:
        return (
            lake_steps.existing(self.build_path.parent),
            lake_steps.existing(self.lake.folder),
        )

    def clear_stale_build(self) -> None:
        serve_tables.clear_leftovers(self.lake.folder)
        self._settle_raw_lake()

    def _settle_raw_lake(self) -> None:
        """Gives back the room of a copy that was stopped and of the lake before the
        last one. It runs before any check of the floor, or a full disk would refuse
        the very steps that empty it. What fails here is only said: the step that
        needs the lake or the room refuses by itself."""
        try:
            if not self.raw_lake.has_leftovers():
                return
            with native.session(
                self.native_configuration(), timeout=PRUNE_TIMEOUT_SECONDS
            ) as child:
                child.call("raw_lake_settle")
        except (
            WarehouseError,
            native.WarehouseRefusalError,
            duckdb.Error,
            OSError,
        ) as error:
            logging.getLogger(__name__).warning(
                "raw_lake_leftovers_kept: what a stopped load or copy left is still in "
                "the raw lake's folder (%s %s)",
                type(error).__name__,
                refusal_code(error),
            )

    def _build_bytes(self) -> int:
        """The most a build may add to the raw lake's disk: every table once more,
        beside the one it replaces. Before the first build nothing says how much that
        is, and what it is made from stands in for it."""
        if not self.lake.catalog.exists():
            return lake_size(self.raw_lake.folder, set())
        total = size(self.build_path) if self.build_path.exists() else 0
        # An operator may give the marts' lake a disk of its own.
        if self.lake.folder.stat().st_dev == self.raw_lake.folder.stat().st_dev:
            total += lake_size(self.lake.folder, set())
        return total

    def prepare_lake(
        self,
        context: "JobContext",
        manifest: Mapping[str, object] | None = None,
        building: Collection[str] | None = None,
    ) -> None:
        self._refuse_outdated_copy(context, manifest)
        # The step's floor watch can stop it before its first line.
        self.clear_stale_build()
        copied = raw_lake.copy_weekly(
            self.raw_lake,
            context,
            threads=self.threads,
            memory_limit=str(self.dbt_memory_limit()),
            build_bytes=self._build_bytes,
        )
        if not copied:
            self._settle_raw_lake()
        self._lake_step("prepare", context)

    def restore_lake(self, context: "JobContext", served_run: str | None) -> None:
        """The lake as served_run's generation holds it, for marts built elsewhere on
        top of that run's. Refuses when another run is served by now: the lake would
        keep that run's marts beside the ones copied into it."""
        current, kept = self.served_generations()
        if current != served_run:
            raise lake.lake_refused(
                "served_generation",
                current,
                "The lake is restored from the run this build started from, which is "
                f"{served_run or 'none'}.",
                "Run the chain again: it starts from what is served now.",
            )
        self._lake_step("restore", context, (current, kept))

    def count_lake(
        self, context: "JobContext", wanted: Sequence[lake_steps.Wanted]
    ) -> Mapping[str, ServedMart]:
        """How the restored lake holds each mart, and its rows by partition."""
        return self._lake_step("count", context, wanted=wanted)

    def maintain_lake(self, context: "JobContext") -> None:
        self._lake_step("maintain", context)

    def fill_lake(self, context: "JobContext", manifest_path: Path) -> None:
        """dbt built the marts in the lake, so what is left is to compact it."""
        self.maintain_lake(context)

    def refuse_unbuilt_marts(self, manifest: Mapping[str, object]) -> None:
        """A selected build stops, before publish, when a mart of the manifest is
        not in the lake: it was skipped and nothing ever built it. The catalog is
        read the way publish reads it (frozen copy, uid 1000 parser, allowlist)."""
        refuse_marts_outside_the_lake(manifest, self.origin.place(self._run_id))
        names = tuple(
            sorted(
                ddl.identifier(name) for name in manifest_mart_nodes(manifest).values()
            )
        )
        if not names:
            return
        with self._staging() as (staged, _):
            catalog = os.open(
                lake_generation.CATALOG_COPY,
                os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                lake_generation.CATALOG_MODE,
                dir_fd=staged,
            )
            try:
                lake_catalog.read_catalog(self.lake, names, catalog)
            finally:
                os.close(catalog)

    def _sync_run(
        self, run: str, names: Iterable[str], tables: Path | None = None
    ) -> None:
        """Makes what a manifest will name durable before the manifest moves."""
        directory = self.marts / run
        try:
            # Every file the manifest will name is synced again, as it was for a
            # run's Parquet: a link shares its inode, so a synced file costs nothing.
            for name in names:
                for entry in sorted(os.listdir(directory / name)):
                    sync_regular_file(directory / name / entry)
                sync_directory(directory / name)
            for marker in (lake_generation.MARTS_FILE, lake_generation.RECORD_FILE):
                if os.path.lexists(directory / marker):
                    sync_regular_file(directory / marker)
            if tables is not None:
                sync_regular_file(tables)
                sync_directory(tables.parent)
            sync_directory(directory)
            sync_directory(self.marts)
        except OSError as error:
            raise WarehouseError(
                f"run_marts_unreadable: run {run} could not be made durable "
                f"({type(error).__name__}); build and publish a successful run"
            ) from error

    def _record_marts(self, run: str, names: Iterable[str]) -> dict[str, lake.LakeMart]:
        """A sealed generation's marts, from its record and never from its catalog."""
        try:
            with directory((self.marts / run).absolute()) as parent:
                record = read_publication(parent)
        except (ArtifactError, OSError, ValueError, RecursionError):
            raise invalid_saved_marts(run) from None
        return lake.marts_from_record(record, tuple(names))

    def _serve_path(self, run: str) -> Path:
        if run != UNPUBLISHED:
            refuse_unless_run_id(run)
        return self.anfra_config / f"serve-{run}.duckdb"

    def _tables_path(self, run: str) -> Path:
        # The descriptor walk and anfra's manifest both name the real folder.
        return serve_tables.path_of(self.marts.resolve(), run)

    def _checked_tables(self, run: str) -> serve_tables.ServedTables | None:
        """The run's table file when its bytes are the ones its record names. None
        serves the run's views over the same sealed Parquet instead.

        A file whose inode is as publish sealed it has the bytes publish hashed: any
        write, restore or copy since gives it another change time, which no process
        in these containers can set. Any other file is read whole."""
        if run == UNPUBLISHED:
            return None
        root = self.marts.resolve()
        try:
            refuse_unless_run_id(run)
            path = self._tables_path(run)
            with directory((root / run).absolute()) as parent:
                record = tables_record(parent)
            known = serve_tables.recorded(record)
            if known is None:
                return None
            size, digest = known
            before = serve_tables.inode_state(path)
            checked = serve_tables.ServedTables(run, path, before)
            if before == serve_tables.sealed_state(record) and checked.unchanged():
                self._trusted_file(path)
                return checked
            with directory(root.absolute()) as folder:
                found = self._copy(
                    "hash",
                    folder,
                    None,
                    [
                        {
                            "mart": serve_tables.FOLDER,
                            "file": serve_tables.FILE,
                            "path": [run, serve_tables.FOLDER, serve_tables.FILE],
                            "size": size,
                            "hash": True,
                        }
                    ],
                    identity.current_uid(),
                )
            (measured,) = found.values()
            if measured["sha256"] != digest:
                reason = "digest"
            elif checked.unchanged():
                return checked
            else:
                reason = "folder"
        except (
            OSError,
            ArtifactError,
            WarehouseError,
            ValueError,
            RecursionError,
        ) as error:
            reason = type(error).__name__
        logging.getLogger(__name__).warning(
            "served_tables_refused: run %s's tables are not the ones its record "
            "names (%s); serving views of its sealed files, which answer the same "
            "and slower, until the next publish",
            run,
            reason,
        )
        return None

    def _still(self, tables: serve_tables.ServedTables | None, run: str) -> Path | None:
        """The checked file, when it is this run's and nothing replaced it since."""
        if tables is None or tables.run != run or not tables.unchanged():
            return None
        return tables.path

    def _trusted_file(self, path: Path) -> None:
        info = path.lstat()
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != identity.current_uid()
            or info.st_mode & 0o022
            or info.st_nlink != 1
        ):
            raise unsafe_serving_file(path)

    def _activate(self, run: str, *, path: Path | None = None) -> None:
        source: dict[str, object] = {
            "type": "duckdb",
            "connection": {"path": self._manifest_path(run, path)},
        }
        write_data_sources(self.anfra_config, source)

    def _activated(self, run: str, path: Path) -> bool:
        """Whether the manifest names this file with this host's limits. A start
        after an upgrade or `mb sizing apply` finds older ones."""
        named = self._named_path()
        return named is not None and named == self._manifest_path(run, path)

    def _named_path(self) -> str | None:
        """The manifest's whole path, once it is one this worker could have written."""
        if self._manifest_selection() is None:
            return None
        manifest = self.anfra_config / DATA_SOURCES_FILE
        source = yaml.safe_load(manifest.read_text())["data_sources"][DATA_SOURCE_NAME]
        return str(source["connection"]["path"])

    def _manifest_path(self, run: str, path: Path | None = None) -> str:
        # With the path alone anfra opens the file read-write, which fails on its
        # read-only mount (docs/decisions/anfra.md).
        current = None
        # A manifest this writes over may be another warehouse's, or damaged.
        with suppress(ServingRefusalError, WarehouseError):
            current = self._named_path()
        path = path or self._serve_path(run)
        # An unpublished stack never has tables, so its views need no other folder.
        own = run == UNPUBLISHED or path == self._tables_path(run)
        folder = run if own else run + anfra_limits.VIEWS
        return f"{path}{anfra_limits.options(folder, current)}"

    def _replace_serving(
        self,
        run: str,
        names: Iterable[str],
        *,
        marts: Mapping[str, lake.LakeMart] | None = None,
        columns: Mapping[str, list[tuple[str, str]]] | None = None,
        unavailable: bool = False,
    ) -> Path:
        path = (
            self.anfra_config / f"serve-empty-{run}.{uuid4()}.duckdb"
            if unavailable
            else self._serve_path(run)
        )
        if os.path.lexists(path):
            self._trusted_file(path)
            if columns is None and not self._unpublished_catalog(path):
                return path
        names = tuple(names)
        if columns is None and names and marts is None:
            marts = self._record_marts(run, names)
        empty = self.marts / run / lake_generation.EMPTY_FILE
        whole = lake_generation.has_empty_file(empty.parent, identity.current_uid())
        staged = self.anfra_config / f".{SERVE_FILE}.{uuid4()}.new"
        # DuckDB rejects a pre-created empty file. Build in a private directory,
        # then create the published inode ourselves with exclusive, no-follow open.
        with tempfile.TemporaryDirectory(
            prefix=".serve-build-", dir=self.anfra_config
        ) as directory:
            built = Path(directory) / SERVE_FILE
            with duckdb_open.connect(
                str(built),
                config={
                    "autoinstall_known_extensions": False,
                    "autoload_known_extensions": False,
                    "storage_compatibility_version": STORAGE_VERSION,
                },
            ) as connection:
                ddl.create_schema(connection, SERVED_SCHEMA)
                if columns is not None and run != UNPUBLISHED:
                    connection.execute(
                        "create table _metrics_book_unpublished as select true as empty"
                    )
                for name in names:
                    if columns is not None:
                        ddl.create_empty_view(
                            connection, SERVED_SCHEMA, name, columns[name]
                        )
                        continue
                    assert marts is not None
                    mart = marts[name]
                    # One file each, named by its place in the mart's sorted lake
                    # paths, so the view names no lake path (spec D5). The body
                    # is SQL, so no part of it is built by string formatting.
                    body = lake.view_sql(
                        connection,
                        mart,
                        [
                            (self.marts / run / name / str(index)).with_suffix(
                                ".parquet"
                            )
                            for index in range(len(mart.files))
                        ],
                        empty=empty if whole else None,
                    )
                    ddl.create_view_as(connection, SERVED_SCHEMA, name, body)
            descriptor = os.open(
                staged,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                SERVING_FILE_MODE,
            )
            try:
                with os.fdopen(descriptor, "wb") as output, built.open("rb") as source:
                    shutil.copyfileobj(source, output)
                    output.flush()
                    os.fchmod(output.fileno(), SERVING_FILE_MODE)
                    os.fsync(output.fileno())
                sync_directory(self.anfra_config)
                os.replace(staged, path)
                sync_directory(self.anfra_config)
            finally:
                staged.unlink(missing_ok=True)
        return path

    def _switch(
        self,
        run: str,
        runs: list[str],
        retired: dict[str, float],
        *,
        empty_run: str | None = None,
        path: Path | None = None,
    ) -> None:
        before = self._served_records()
        after = [
            {"run_id": item, "empty": True}
            if item == empty_run or self._empty(item)
            else item
            for item in runs
        ]
        current = self._current() if self._has_current() else None
        replace_file(
            self.anfra_config / "switch.json",
            json.dumps(
                {
                    "from": current,
                    "to": run,
                    "before": before,
                    "after": after,
                }
            ),
            mode=SERVING_FILE_MODE,
        )
        try:
            self._write_served(runs, empty_run=empty_run)
            self._activate(run, path=path)
        except OSError as error:
            try:
                selected = self._manifest_current()
            except Exception as uncertain:
                raise outcome_unknown(run, error) from uncertain
            if selected == run:
                raise served_anyway(run, error) from error
            self._recover_switch()
            raise
        # The manifest has moved, so the run is served whatever happens below, and
        # the job must say so whatever the error. An intent left behind is
        # reconciled by the next operation.
        try:
            if current is not None and current != run:
                retired[current] = time.time()
            replace_file(
                self.anfra_config / "retired.json",
                json.dumps(retired),
                mode=SERVING_FILE_MODE,
            )
            (self.anfra_config / "switch.json").unlink()
            sync_directory(self.anfra_config)
            self._retention({*runs, run})
        except Exception as error:
            raise served_anyway(run, error) from error

    def _recover_switch(self) -> None:
        path = self.anfra_config / "switch.json"
        if not path.exists():
            return
        self._trusted_file(path)
        intent = json.loads(read_file(path))
        actual = self._manifest_current()
        if actual == intent["to"]:
            records = intent["after"]
            previous = intent["from"]
            if previous is not None and previous != actual:
                retired = self._retired()
                retired[previous] = time.time()
                replace_file(
                    self.anfra_config / "retired.json",
                    json.dumps(retired),
                    mode=SERVING_FILE_MODE,
                )
        elif actual == intent["from"]:
            records = intent["before"]
        else:
            raise ServingRefusalError(
                "serving_switch_conflict: data_sources.yml names neither run in "
                "switch.json; restore the file a reviewed change wrote, then "
                "remove switch.json"
            )
        replace_file(
            self.anfra_config / SERVED_FILE, json.dumps(records), mode=SERVING_FILE_MODE
        )
        path.unlink()
        sync_directory(self.anfra_config)

    def _retired(self) -> dict[str, float]:
        path = self.anfra_config / "retired.json"
        try:
            info = path.lstat()
        except FileNotFoundError:
            return {}
        except OSError as error:
            raise retirement_refusal(
                "read", "Check that retired.json is readable by the worker."
            ) from error
        failures = (
            (not stat.S_ISREG(info.st_mode), "type"),
            (info.st_uid != identity.current_uid(), "owner"),
            (info.st_nlink != 1, "links"),
            (stat.S_IMODE(info.st_mode) != SERVING_FILE_MODE, "mode"),
        )
        rules = {
            "type": "retired.json must be a regular file.",
            "owner": "retired.json must be owned by the worker.",
            "links": "retired.json must have exactly one hard link.",
            "mode": "retired.json must have mode 0640.",
        }
        for failed, value in failures:
            if failed:
                raise retirement_refusal(
                    value,
                    rules[value],
                    suggestion=self._retirement_repair_suggestion(info),
                )
        if info.st_size > MAX_BYTES:
            return self._unreadable_retirement(path, info, "size")
        try:
            stamps = json.loads(read_file(path))
        except ArtifactError as error:
            raise retirement_refusal(
                "read",
                "The worker must be able to read retired.json.",
                suggestion=self._retirement_repair_suggestion(info),
            ) from error
        except OSError as error:
            raise retirement_refusal(
                "read",
                "The worker must be able to read retired.json.",
                suggestion=self._retirement_repair_suggestion(info),
            ) from error
        except (UnicodeError, ValueError, RecursionError):
            return self._unreadable_retirement(path, info, "parse")
        try:
            retired = {run: float(value) for run, value in stamps.items()}
        except (AttributeError, TypeError, ValueError, OverflowError):
            return self._unreadable_retirement(path, info, "stamp")
        if not all(math.isfinite(value) for value in retired.values()):
            return self._unreadable_retirement(path, info, "stamp")
        return retired

    def _unreadable_retirement(
        self, path: Path, info: os.stat_result, value: str
    ) -> dict[str, float]:
        if value in {"parse", "stamp"}:
            retry_at = math.ceil(
                max(info.st_mtime, info.st_ctime) + READER_GRACE_SECONDS
            )
            if time.time() > retry_at:
                logging.getLogger(__name__).warning(
                    "serving_retirement_repaired: %s has invalid %s beyond "
                    "reader grace",
                    path.name,
                    value,
                )
                return {}
            try:
                retry = datetime.fromtimestamp(retry_at, UTC).isoformat(
                    timespec="seconds"
                )
            except (OverflowError, OSError, ValueError):
                retry = f"Unix timestamp {retry_at:.6f} UTC"
            raise retirement_refusal(
                value,
                "retired.json must contain finite retirement timestamps.",
                suggestion=f"retry after {retry.replace('+00:00', 'Z')}",
            )
        raise retirement_refusal(
            value,
            "retired.json must be no larger than 32 MiB.",
            suggestion=self._retirement_repair_suggestion(info),
        )

    @staticmethod
    def _retirement_repair_suggestion(info: os.stat_result) -> str:
        retry_at = math.ceil(info.st_ctime + READER_GRACE_SECONDS)
        try:
            retry = datetime.fromtimestamp(retry_at, UTC).isoformat(timespec="seconds")
        except (OverflowError, OSError, ValueError):
            retry = f"Unix timestamp {retry_at:.6f} UTC"
        return (
            "As uid 1001, replace retired.json with {} at mode 0640 after "
            f"{retry.replace('+00:00', 'Z')}"
        )

    def _remove_staging(self) -> None:
        # Under the lock, so anything staged here belongs to a dead writer.
        for path in self.anfra_config.glob(".serve-build-*"):
            shutil.rmtree(path)
        for path in self.anfra_config.glob(".*.new"):
            token = path.name.removesuffix(".new").rpartition(".")[2]
            # Staging may include links to folders; lstat must not follow them.
            if RUN_ID.fullmatch(token) and not stat.S_ISDIR(path.lstat().st_mode):
                path.unlink()

    def _retention(self, kept: set[str]) -> None:
        # Run folders go only through prune_published, which a sync's read lease
        # holds off. Here go the catalogs of runs past their reader grace.
        retired = self._retired()
        now = time.time()
        for path in self.anfra_config.glob("serve-*.duckdb"):
            try:
                run = catalog_run(
                    path.name.removeprefix("serve-").removesuffix(".duckdb")
                )
            except WarehouseError:
                continue
            if run not in kept and (
                now - retired[run] >= READER_GRACE_SECONDS
                if run in retired
                else not os.path.lexists(self.marts / run)
            ):
                path.unlink()
        # Startup needs trusted publication history while a lease or deferred
        # prune keeps an older generation on disk.
        replace_file(
            self.anfra_config / "retired.json",
            json.dumps(
                {
                    run: at
                    for run, at in retired.items()
                    if run in kept
                    or now - at < READER_GRACE_SECONDS
                    or os.path.lexists(self.marts / run)
                }
            ),
            mode=SERVING_FILE_MODE,
        )

    def _exports(
        self,
        names: tuple[str, ...],
        manifest: Mapping[str, object] | None,
        export_models: Collection[str],
    ) -> tuple[str, ...]:
        """The captured marts a configured sync can read."""
        if not self.export_access:
            return ()
        eligible = eligible_marts(manifest, export_models)
        return tuple(name for name in eligible if name in names)

    @contextmanager
    def _staging(self) -> Iterator[tuple[int, str]]:
        # The lock lives as long as this publish or its copy child. Taking it under
        # the serving lock means stale cleanup never sees an unlocked live folder.
        with self.serving_lock():
            try:
                temporary = tempfile.mkdtemp(prefix=STAGING_PREFIX, dir=self.marts)
                descriptor = os.open(temporary, STAGING_FLAGS)
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as error:
                raise copy_refusal(
                    error_code(error), "staging", error.errno or 0
                ) from None
        try:
            info = os.fstat(descriptor)
            if info.st_uid != identity.current_uid() or info.st_mode & 0o077:
                raise WarehouseError("export_changed")
            yield descriptor, Path(temporary).name
        finally:
            os.close(descriptor)
            self._remove_staging_folder(Path(temporary))

    @staticmethod
    def _remove_staging_folder(path: Path) -> bool:
        # Cleanup never decides a publish: the run may already be served, and the
        # next worker start or prune tries again.
        try:
            shutil.rmtree(path)
        except FileNotFoundError:
            # A publish that installed its generation moved the folder away.
            return True
        except OSError as error:
            logging.getLogger(__name__).warning(
                "publish_staging_left %s: %s", path.name, type(error).__name__
            )
            return False
        return True

    def _staging_directories(self) -> list[Path]:
        """This worker's own folders: a step can plant the same name in the root."""
        try:
            with os.scandir(self.marts) as entries:
                return [
                    Path(entry.path)
                    for entry in entries
                    if entry.name.startswith(STAGING_PREFIX)
                    and entry.is_dir(follow_symlinks=False)
                    and entry.stat(follow_symlinks=False).st_uid
                    == identity.current_uid()
                ]
        except OSError as error:
            # Diagnostics report an unreadable store themselves.
            logging.getLogger(__name__).warning(
                "publish_staging_unlisted: %s", type(error).__name__
            )
            return []

    def remove_stale_staging(self) -> int:
        """Removes what a killed publish left; a live publish holds its folder lock."""
        removed = 0
        for path in self._staging_directories():
            try:
                descriptor = os.open(path, STAGING_FLAGS)
            except OSError as error:
                logging.getLogger(__name__).warning(
                    "publish_staging_left %s: %s", path.name, type(error).__name__
                )
                continue
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                removed += self._remove_staging_folder(path)
            except BlockingIOError:
                continue
            finally:
                os.close(descriptor)
        return removed

    def _copy(
        self,
        mode: str,
        root: int,
        staged: int | None,
        files: list[dict[str, object]],
        owner: int,
        *,
        max_bytes: int | None = None,
        watch: Callable[[], None] = lambda: None,
    ) -> dict[str, dict[str, str | int]]:
        return run_publish_copy(
            {
                "mode": mode,
                "root": root,
                "staged": staged,
                "files": files,
                "owner": owner,
                "max_bytes": self.export_max_bytes if max_bytes is None else max_bytes,
                "margin_bytes": PUBLISH_FREE_MARGIN_BYTES,
            },
            watch,
        )

    def _place_files(
        self,
        staged: int,
        folders: Mapping[str, int],
        marts: Mapping[str, lake.LakeMart],
        exports: Collection[str],
        run_id: str,
    ) -> dict[str, list[str]]:
        """Fills each sealed mart folder: a hardlink of an unchanged file from a
        kept generation, a supervisor copy of every other. The digest is kept only
        for a mart a sync reads, so a digest-less record is a link source (D11)."""
        owner = identity.current_uid()
        history = [run for run in self._served() if run != run_id]
        sources = lake_generation.link_sources(self.marts.resolve(), history, owner)
        digests = {name: [""] * len(mart.files) for name, mart in marts.items()}
        pending: list[dict[str, object]] = []
        where: dict[str, tuple[str, int]] = {}
        for name, mart in marts.items():
            for index, item in enumerate(mart.files):
                file = f"{index}.parquet"
                source = (
                    None
                    if name in exports
                    else sources.get((name, item.path, item.size))
                )
                if source is not None and lake_generation.link_file(
                    self.marts.resolve(),
                    source,
                    folders[name],
                    file,
                    size=item.size,
                    owner=owner,
                ):
                    continue
                where[f"{name}/{file}"] = (name, index)
                pending.append(
                    {
                        "mart": name,
                        "file": file,
                        "path": item.path.split("/"),
                        "size": item.size,
                        "hash": name in exports,
                    }
                )
        if not pending:
            return digests
        with (
            lake_catalog.open_folder(self.lake) as folder,
            lake_data_root(folder) as data,
        ):
            try:
                fingerprints = self._copy(
                    "copy", data, staged, pending, lake_catalog.step_uid()
                )
            except WarehouseError as refusal:
                if not str(refusal).startswith('{"code": "export_changed"'):
                    raise
                # A link, a mount crossing or a changed file in the lake's folders.
                raise lake.lake_refused(
                    refusal.field or "files",
                    refusal.value,
                    "A lake data file is a regular file with one link, in the lake's "
                    "own folders, owned by the step, of the size its catalog "
                    "records.",
                ) from None
        for key, found in fingerprints.items():
            name, index = where[key]
            digests[name][index] = str(found["sha256"])
        return digests

    @staticmethod
    def _let_readers_in(staged: int) -> None:
        os.fchmod(staged, GENERATION_MODE)

    def _place_tables(
        self,
        staged: int,
        staging_name: str,
        folders: dict[str, int],
        marts: Mapping[str, lake.LakeMart],
        generation: Path | None = None,
        watch: Callable[[], None] = lambda: None,
    ) -> tuple[dict[str, object], tuple[int, int, int, int, int]]:
        """Writes the marts of a generation, the staged one unless another is given,
        again as one file of DuckDB tables in the staged folder. Answers its size and
        digest, and its inode state from before anything read it.

        A uid 1000 child parses the Parquet and writes the file; the supervisor
        copies it, as it copies a lake file, and a second child lists the copy."""
        staging = self.marts.resolve() / staging_name
        resources = serve_tables.Resources(duckdb_memory_limit(CGROUP_ROOT))
        serve_tables.refuse_without_room(marts, self.lake.folder, staging)
        # The step identity reads what it will read once the run is published; it
        # can change none of it, and the catalog copy stays the supervisor's own.
        self._let_readers_in(staged)
        with serve_tables.built(
            marts, generation or staging, self.lake.folder, resources, watch
        ) as (work, size):
            refuse_live_builders()
            serve_tables.refuse_without_room_for_copy(size, staging)
            folders |= lake_generation.seal_mart_folders(staged, [serve_tables.FOLDER])
            with lake_catalog.open_folder(self.lake) as scratch:
                copied = self._copy(
                    "copy",
                    scratch,
                    staged,
                    [
                        {
                            "mart": serve_tables.FOLDER,
                            "file": serve_tables.FILE,
                            "path": [work, serve_tables.FILE],
                            "size": size,
                            "hash": True,
                        }
                    ],
                    lake_catalog.step_uid(),
                    # The disk was checked for this file; export_max_bytes bounds
                    # what a publish captures from the lake.
                    max_bytes=size,
                    watch=watch,
                )
        path = staging / serve_tables.FOLDER / serve_tables.FILE
        state = serve_tables.inode_state(path)
        serve_tables.refuse_other_contents(marts, path, resources)
        refuse_live_builders()
        (found,) = copied.values()
        return {"size": found["size"], "sha256": found["sha256"]}, state

    @contextmanager
    def _generation(
        self,
        run_directory: Path,
        run_id: str,
        names: tuple[str, ...],
        exports: tuple[str, ...],
        manifest: Mapping[str, object] | None,
        tables_later: bool = False,
    ) -> Iterator[Built]:
        """The generation publish installs: an earlier attempt's, checked again, or a
        new one built in private staging from the lake's latest snapshot. With
        tables_later, or for a large run, it switches on views and the tables
        follow (serve_storage.md)."""
        if os.path.lexists(run_directory / lake_generation.RECORD_FILE):
            # What the caller raises inside its with passes through as the
            # caller raised it, never as the generation folder's error.
            caller: BaseException | None = None
            try:
                with directory(run_directory.absolute()) as parent:
                    try:
                        previous = read_publication(parent)
                        recorded = lake.marts_from_record(previous, names)
                    except (ArtifactError, ValueError, RecursionError):
                        raise WarehouseError("export_unavailable") from None
                    recorded_digests = {
                        name: [str(item["sha256"]) for item in previous["files"][name]]
                        for name in names
                    }
                    captured = [
                        {
                            "mart": name,
                            "file": f"{index}.parquet",
                            "path": [name, f"{index}.parquet"],
                            "size": item.size,
                            "hash": True,
                        }
                        for name in exports
                        for index, item in enumerate(recorded[name].files)
                    ]
                    tables = serve_tables.recorded(tables_record(parent, previous))
                    if tables is not None:
                        captured.append(
                            {
                                "mart": serve_tables.FOLDER,
                                "file": serve_tables.FILE,
                                "path": [serve_tables.FOLDER, serve_tables.FILE],
                                "size": tables[0],
                                "hash": True,
                            }
                        )
                    if captured:
                        # The copies a sync reads, and the tables anfra reads, are
                        # checked against their digests again.
                        found = self._copy(
                            "hash", parent, None, captured, published_owner()
                        )
                        if tables is not None and (
                            found[f"{serve_tables.FOLDER}/{serve_tables.FILE}"][
                                "sha256"
                            ]
                            != tables[1]
                            or not serve_tables.alone(
                                run_directory / serve_tables.FOLDER / serve_tables.FILE
                            )
                        ):
                            raise publication_changed(run_directory)
                        if any(
                            found[f"{name}/{index}.parquet"]["sha256"]
                            != recorded_digests[name][index]
                            for name in exports
                            for index in range(len(recorded_digests[name]))
                        ):
                            raise publication_changed(run_directory)
                    try:
                        yield Built(
                            recorded,
                            previous.get("snapshot"),
                            recorded_digests,
                            previous,
                            tables={"size": tables[0], "sha256": tables[1]}
                            if tables is not None
                            else None,
                        )
                    except BaseException as error:
                        caller = error
                        raise
            except ArtifactError as error:
                if caller is not None and raised_by_caller(error, caller):
                    reraise(caller)
                raise
            return
        if os.path.lexists(run_directory):
            raise publication_changed(run_directory)
        with self._staging() as (staged, staging_name):
            marts: dict[str, lake.LakeMart] = {}
            snapshot: int | None = None
            folders: dict[str, int] = {}
            digests: dict[str, list[str]] = {}
            served_tables: dict[str, object] | None = None
            tables_state: tuple[int, ...] | None = None
            try:
                if names:
                    refuse_live_builders()
                    catalog = os.open(
                        lake_generation.CATALOG_COPY,
                        os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                        lake_generation.CATALOG_MODE,
                        dir_fd=staged,
                    )
                    try:
                        snapshot, marts = lake_catalog.read_catalog(
                            self.lake, names, catalog
                        )
                    finally:
                        os.close(catalog)
                    folders = lake_generation.seal_mart_folders(staged, names)
                    digests = self._place_files(staged, folders, marts, exports, run_id)
                    lake_generation.write_file(
                        staged,
                        lake_generation.EMPTY_FILE,
                        serve_tables.empty_parquet(),
                        lake_generation.FILE_MODE,
                    )
                    if (
                        manifest is not None
                        and not tables_later
                        and not serve_tables.later(marts)
                    ):
                        # Without a manifest there is no record to hold a digest.
                        served_tables, tables_state = self._place_tables(
                            staged, staging_name, folders, marts
                        )
                yield Built(
                    marts,
                    snapshot,
                    digests,
                    None,
                    staged,
                    staging_name,
                    folders,
                    served_tables,
                    tables_state,
                )
            finally:
                lake_generation.close_all(folders)

    def _install_generation(
        self, run_id: str, names: tuple[str, ...], built: Built, record: dict[str, Any]
    ) -> None:
        """Seals the staged generation and moves it into place in one rename."""
        assert built.staged is not None and built.staging_name is not None
        staged = built.staged
        lake_generation.write_file(
            staged, lake_generation.MARTS_FILE, json.dumps(names).encode(), MARKER_MODE
        )
        if record:
            lake_generation.write_file(
                staged,
                lake_generation.RECORD_FILE,
                json.dumps(record).encode(),
                MARKER_MODE,
            )
        for folder in built.folders.values():
            os.fsync(folder)
        self._let_readers_in(staged)
        os.fsync(staged)
        failure: OSError | None = None
        with directory(self.marts.resolve().absolute()) as root:
            # directory() turns any OSError raised inside it into an ArtifactError,
            # so the rename's own error leaves the block first.
            try:
                os.rename(built.staging_name, run_id, src_dir_fd=root, dst_dir_fd=root)
                os.fsync(root)
            except OSError as error:
                failure = error
        if failure is not None:
            if failure.errno in (errno.ENOTEMPTY, errno.EEXIST):
                # Something took the run's name after the copy: the generation is
                # no longer the one that was checked.
                raise copy_refusal("export_changed", run_id, failure.errno) from None
            raise failure

    def _installed_inodes(
        self, run_directory: Path, exports: Collection[str], built: Built
    ) -> dict[str, tuple[int, int]]:
        """The inodes a sync's read grant may name, as the generation now has them."""
        installed: dict[str, tuple[int, int]] = {}
        with directory(run_directory.absolute()) as parent:
            for name in (lake_generation.MARTS_FILE, lake_generation.RECORD_FILE):
                try:
                    installed[name] = inode(
                        os.stat(name, dir_fd=parent, follow_symlinks=False)
                    )
                except FileNotFoundError:
                    continue
            for name in exports:
                for index in range(len(built.marts[name].files)):
                    path = f"{name}/{index}.parquet"
                    installed[path] = inode(
                        os.stat(path, dir_fd=parent, follow_symlinks=False)
                    )
        return installed

    @staticmethod
    def _sealed_marts(run_directory: Path) -> bool:
        """Whether a generation folder of this run already names marts."""
        try:
            names = json.loads(
                (run_directory / lake_generation.MARTS_FILE).read_bytes()
            )
        except FileNotFoundError:
            return False
        except (OSError, ValueError):
            return True
        return bool(names) or not isinstance(names, list)

    def publish(
        self,
        run_id: str,
        *,
        empty: bool = False,
        manifest: Mapping[str, object] | None = None,
        export_models: Collection[str],
        tables_later: bool = False,
        replace_served: bool = False,
    ) -> None:
        require_export_models(export_models)
        refuse_unless_run_id(run_id)
        required = publish_contract(self.type)[self.type]
        # The descriptor walk refuses links, and MARTS_URI may name one.
        marts = self.marts.resolve()
        with self.serving_lock():
            run_directory = marts / run_id
            if run_directory.is_symlink():
                raise WarehouseError(
                    f"publish_no_marts: run {run_id} has no marts; "
                    "build and publish a successful run first"
                )
            if empty and self._sealed_marts(run_directory):
                raise WarehouseError("empty manifest disagrees with built marts")
            names = () if empty else manifest_marts(manifest, materialized=required)
            names = tuple(ddl.identifier(name) for name in names)
            if not empty:
                refuse_marts_outside_the_lake(manifest, self.origin.place(run_id))
            if not empty and not names:
                raise WarehouseError("publish_no_marts: manifest names no marts")
            exports = self._exports(names, manifest, export_models)
            refuse_live_builders()
            attempt = self.anfra_config / f"publication-{run_id}.json"
            state = attempt_state(attempt)
            # Without installed sync inputs a first attempt may retry. After a
            # sync install, a missing marker means tampering.
            resumable = state in (None, ATTEMPT_COPYING)
            if (
                manifest is not None
                and not os.path.lexists(run_directory / ".publication.json")
                and not resumable
            ):
                raise publication_changed(run_directory)
            if manifest is not None and state is None:
                write_attempt(attempt, ATTEMPT_COPYING)
        with (
            self._generation(
                run_directory, run_id, names, exports, manifest, tables_later
            ) as built,
            self.serving_lock(),
        ):
            retired = self._retired()
            if manifest is not None and not os.path.lexists(attempt):
                raise publication_changed(run_directory)
            expected: dict[str, object] = {}
            if manifest is not None:
                expected.update(publication(run_id, manifest))
            if built.previous is not None:
                if manifest is None or any(
                    built.previous.get(key) != value for key, value in expected.items()
                ):
                    raise publication_changed(run_directory)
            elif manifest is not None and (
                run_id in self._served() or run_id in retired or not resumable
            ):
                raise publication_changed(run_directory)
            installing = False
            refuse_live_builders()
            if built.previous is None:
                if exports:
                    write_attempt(attempt, ATTEMPT_INSTALLING)
                    installing = True
                record: dict[str, Any] = {}
                if manifest is not None:
                    record = {
                        **expected,
                        "snapshot": built.snapshot,
                        "exports": sorted(exports),
                        **lake.record_of(built.marts, built.digests),
                    }
                    if built.tables is not None:
                        record[serve_tables.RECORD_KEY] = built.tables
                        record[serve_tables.STATE_KEY] = built.tables_state
                try:
                    self._install_generation(run_id, names, built, record)
                except OSError as error:
                    code = error_code(error)
                    if not installing:
                        raise copy_refusal(code, run_id, error.errno or 0) from error
                    # The attempt says installing, so a retry of this run refuses.
                    raise refusal(
                        code,
                        run_id,
                        error.errno or 0,
                        COPY_REFUSALS[code][0],
                        RESTART_SUGGESTIONS[code],
                    ) from error
            installed = self._installed_inodes(run_directory, exports, built)
            served = self._served()
            retained_input = run_id in served or run_id in retired
            if served and self._has_current():
                current = self._current()
                if current in served:
                    # A saved target's run is the served one with new records, so
                    # it takes that one's place: each kept run is a chain, and a
                    # rollback goes to the chain before.
                    last = served.index(current) + (not replace_served)
                    served = served[:last]
            history = [*(run for run in served if run != run_id), run_id]
            newest_nonempty = next(
                (
                    run
                    for run in reversed(history)
                    if not (empty if run == run_id else self._empty(run))
                ),
                None,
            )
            kept = [
                run
                for run in history
                if run in history[-KEPT_RUNS:] or run == newest_nonempty
            ]
            switching = False
            served_tables = None if built.tables is None else self._tables_path(run_id)
            try:
                self._sync_run(run_id, names, served_tables)
                self._replace_serving(run_id, names, marts=built.marts)
                self._manifest_current()
                if exports:
                    refuse_live_builders()
                    grant_published_input_access(
                        marts,
                        run_id,
                        exports,
                        installed=installed,
                        retained=retained_input,
                    )
                switching = True
                self._switch(
                    run_id,
                    kept,
                    retired,
                    empty_run=run_id if empty else None,
                    path=served_tables,
                )
            except Exception as error:
                if (
                    exports
                    and not isinstance(
                        error, (PublishServedError, PublishOutcomeUnknownError)
                    )
                    and not retained_input
                ):
                    if switching:
                        try:
                            selected = self._manifest_current()
                        except Exception as uncertain:
                            raise outcome_unknown(run_id, error) from uncertain
                        if selected == run_id:
                            raise served_anyway(run_id, error) from error
                    revoke_after_failure(marts, run_id, error)
                if (
                    isinstance(error, WarehouseError)
                    and error.field
                    and error.suggestion
                ):
                    # An unknown outcome stays one: it keeps its intent pending
                    # (jobs/publish.abandon_unless_switched).
                    kind = (
                        type(error)
                        if isinstance(error, SwitchOutcomeUnknownError)
                        else WarehouseError
                    )
                    raise kind(
                        f"{error}: {error.field}; {error.suggestion}",
                        field=error.field,
                        value=error.value,
                        suggestion=error.suggestion,
                    ) from error
                raise

    @contextmanager
    def read_published(
        self,
        source: PublishedInput,
        lease: ReadLease,
        *,
        preflight_seconds: int = 60,
        batch_rows: int = 128,
    ) -> Iterator[PublishedReader]:
        refuse_unless_run_id(source.run_id)
        node = selected_model(source)
        name = ddl.identifier(str(node["alias"]))
        for column in source.columns:
            ddl.identifier(column)
        lease.start(source, preflight_seconds)
        path = self.marts.resolve() / source.run_id
        reader = None
        # What the caller raises inside its with passes through unchanged: the
        # handlers below map this reader's own opening and reading only.
        caller: BaseException | None = None
        descriptors: list[int] = []
        # One descriptor per file of the mart stays open for the whole read.
        publish_copy.raise_open_file_limit()
        try:
            with directory(path.absolute()) as parent:

                def confirm_publication() -> dict[str, Any]:
                    try:
                        names = json.loads(read_bytes(parent, ".marts.json"))
                        marker = read_publication(parent)
                    except ArtifactError as error:
                        raise unreadable(error) from None
                    except (ValueError, RecursionError):
                        raise WarehouseError("export_unavailable") from None
                    if (
                        not isinstance(names, list)
                        or name not in names
                        or {key: marker.get(key) for key in input_publication(source)}
                        != input_publication(source)
                    ):
                        raise WarehouseError("export_unavailable")
                    captured = marker.get("exports")
                    if not isinstance(captured, list) or name not in captured:
                        raise refusal(
                            "export_not_captured",
                            name,
                            len(captured) if isinstance(captured, list) else 0,
                            CAPTURED_MARTS_RULE,
                            NEW_PUBLICATION,
                        )
                    sealed = os.fstat(parent)
                    if (
                        sealed.st_uid != published_owner()
                        or stat.S_IMODE(sealed.st_mode) & 0o777
                        != GENERATION_MODE & 0o777
                    ):
                        raise WarehouseError("export_changed")
                    return marker

                marker = confirm_publication()
                mart = lake.marts_from_record(marker, [name])[name]
                folder = os.open(name, lake_generation.FOLDER_FLAGS, dir_fd=parent)
                descriptors.append(folder)
                folder_info = os.fstat(folder)
                if (
                    folder_info.st_uid != published_owner()
                    or stat.S_IMODE(folder_info.st_mode) & 0o777
                    != GENERATION_MODE & 0o777
                ):
                    raise WarehouseError("export_changed")
                opened: list[os.stat_result] = []
                for index, item in enumerate(marker["files"][name]):
                    descriptor = os.open(
                        f"{index}.parquet",
                        os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                        dir_fd=folder,
                    )
                    descriptors.append(descriptor)
                    found = os.fstat(descriptor)
                    # A sync-read mart's files are copies, so one link each.
                    if (
                        not stat.S_ISREG(found.st_mode)
                        or found.st_nlink != 1
                        or found.st_uid != published_owner()
                        or stat.S_IMODE(found.st_mode) != PARQUET_MODE
                    ):
                        raise WarehouseError("export_changed")
                    fingerprint = {"size": item["size"], "sha256": item["sha256"]}
                    if found.st_size != item["size"] or not item["sha256"]:
                        raise WarehouseError("export_changed")
                    if (
                        file_fingerprint(descriptor, lease.preflight_deadline)
                        != fingerprint
                    ):
                        raise WarehouseError("export_changed")
                    opened.append(found)
                prefix = (
                    "/proc/self/fd/" if Path("/proc/self/fd").is_dir() else "/dev/fd/"
                )
                with duckdb_open.connect(
                    config={
                        "threads": 1,
                        "memory_limit": "64MB",
                        "autoload_known_extensions": False,
                        "autoinstall_known_extensions": False,
                    }
                ) as connection:
                    timer = threading.Timer(
                        min(
                            preflight_seconds,
                            lease.preflight_deadline - time.monotonic(),
                        ),
                        connection.interrupt,
                    )
                    timer.start()
                    try:
                        columns = SQL(", ").join(
                            Identifier(column) for column in source.columns
                        )
                        guard = Identifier("_export_" + uuid4().hex)
                        size = SQL(" + ").join(
                            SQL(
                                "coalesce(octet_length(encode(cast({} as varchar))),0)"
                            ).format(Identifier(column))
                            for column in source.columns
                        )
                        projected = SQL(", ").join(
                            SQL("case when {} then {} end").format(
                                guard, Identifier(column)
                            )
                            for column in source.columns
                        )
                        # The sealed schema, never the catalog: renamed columns read
                        # as DuckLake reads them.
                        body = lake.view_sql(
                            connection,
                            mart,
                            [
                                Path(f"{prefix}{descriptor}")
                                for descriptor in descriptors[1:]
                            ],
                        )
                        connection.execute(
                            SQL(
                                "with selected as (select {} from ({}) as published "
                                "limit $rows), "
                                "sized as materialized (select {},({}) <= $bytes "
                                "as {} from selected) "
                                "select {},{} from sized"
                            )
                            .format(
                                columns,
                                SQL(body),
                                columns,
                                size,
                                guard,
                                guard,
                                projected,
                            )
                            .as_string(),
                            {
                                "rows": lease.max_rows + 1,
                                "bytes": lease.max_bytes,
                            },
                        )

                        def fetch(count: int) -> list[tuple[Any, ...]]:
                            try:
                                rows = connection.fetchmany(count)
                            except duckdb.Error:
                                raise WarehouseError("export_unavailable") from None
                            if any(row[0] is not True for row in rows):
                                raise WarehouseError("export_bounds")
                            return [row[1:] for row in rows]

                        def confirm() -> None:
                            try:
                                for index, before in enumerate(opened):
                                    actual = os.stat(
                                        f"{index}.parquet",
                                        dir_fd=folder,
                                        follow_symlinks=False,
                                    )
                                    if (
                                        actual.st_dev,
                                        actual.st_ino,
                                        actual.st_size,
                                        actual.st_mtime_ns,
                                        actual.st_ctime_ns,
                                    ) != (
                                        before.st_dev,
                                        before.st_ino,
                                        before.st_size,
                                        before.st_mtime_ns,
                                        before.st_ctime_ns,
                                    ):
                                        raise WarehouseError("export_unavailable")
                                confirm_publication()
                            except (OSError, ArtifactError) as error:
                                raise unreadable(error) from None

                        reader = PublishedReader(
                            source,
                            lease,
                            fetch,
                            confirm,
                            preflight_seconds=preflight_seconds,
                            batch_rows=batch_rows,
                        )
                        try:
                            yield reader
                        except BaseException as error:
                            caller = error
                            raise
                    finally:
                        if reader is not None:
                            reader.closed = True
                        timer.cancel()
                        timer.join()
        except (OSError, ArtifactError) as error:
            if raised_by_caller(error, caller):
                reraise(error if caller is None else caller)
            raise unreadable(error) from None
        except duckdb.Error as error:
            if raised_by_caller(error, caller):
                raise
            raise WarehouseError("export_unavailable") from None
        finally:
            for descriptor in descriptors:
                os.close(descriptor)

    def prune_published(self, *, dry_run: bool = False) -> PrunedGenerations:
        # A run-id folder with no run row is still pruned and listed in removed.
        removed, leased, waiting = [], [], []
        with self.serving_lock():
            if not dry_run:
                self.remove_stale_staging()
            kept = set(self._served())
            retired = self._retired()
            now = time.time()
            for run in self._run_directories():
                if run.name in kept or run.name == UNPUBLISHED:
                    continue
                # anfra readers that opened a run before it stopped being served
                # finish inside the grace. Only a run the worker served has a
                # stamp. A step can make any number of folders, so stamping them
                # would let it grow the file past the cap read_file enforces.
                # st_ctime it cannot set back.
                if now - retired.get(run.name, run.lstat().st_ctime) < (
                    READER_GRACE_SECONDS
                ):
                    waiting.append(run.name)
                    continue
                with self.generation_prune(run.name) as allowed:
                    if not allowed:
                        leased.append(run.name)
                        continue
                    if not dry_run:
                        try:
                            self._serve_path(run.name).unlink(missing_ok=True)
                            shutil.rmtree(run)
                        except OSError as error:
                            # A step can plant a folder the worker cannot empty.
                            # That must not fail this and every later prune; the
                            # next pass tries again.
                            logging.getLogger(__name__).warning(
                                "retention could not remove run %s: %s",
                                run.name,
                                type(error).__name__,
                            )
                            continue
                    removed.append(run.name)
            if not dry_run:
                self._remove_orphan_receipts(kept)
        return PrunedGenerations(
            removed=tuple(removed), leased=tuple(leased), waiting=tuple(waiting)
        )

    def _remove_orphan_receipts(self, kept: set[str]) -> None:
        # Covers runs pruned above and folders a step deleted that it owned.
        for path in self.anfra_config.glob("publication-*.json"):
            run = path.name.removeprefix("publication-").removesuffix(".json")
            if (
                RUN_ID.fullmatch(run)
                and run not in kept
                and not os.path.lexists(self.marts / run)
            ):
                path.unlink(missing_ok=True)

    def _has_current(self) -> bool:
        return os.path.lexists(self.anfra_config / DATA_SOURCES_FILE)

    def current_run(self) -> str | None:
        self.check_serving()
        if not self._has_current():
            return None
        run = self._current()
        return None if run == UNPUBLISHED else run

    def tables_wanted(self) -> str | None:
        """The served run, when anfra reads it through views and its tables can be
        written: a publish too large to write them itself, or a run served again
        without them."""
        selected = self._manifest_selection()
        if selected is None or selected[0] == UNPUBLISHED:
            return None
        run, path = selected
        if path == self._tables_path(run) or self._empty(run):
            return None
        # A run published without a manifest has no record to write them from.
        record = self.marts / run / lake_generation.RECORD_FILE
        return run if os.path.lexists(record) else None

    def write_tables(self, run: str, watch: Callable[[], None]) -> bool:
        """Writes the served run's marts as tables and has anfra read them. The run,
        its record and its numbers stay the same. False when another run took its
        place meanwhile. `watch` is called while it works, and stops it by raising:
        the run is then served as it was."""
        refuse_unless_run_id(run)
        tables = self._checked_tables(run) or self._add_tables(run, watch)
        with self.serving_lock():
            if tables is None or self._current() != run:
                return False
            path = self._still(tables, run)
            if path is None:
                raise publication_changed(self.marts / run)
            self._activate(run, path=path)
        return True

    def _add_tables(
        self, run: str, watch: Callable[[], None]
    ) -> serve_tables.ServedTables | None:
        """Puts a table file in an installed generation: its size and digest, then the
        file under its final name in one rename. Until both are there nothing reads
        it. None when the run is no longer the served one."""
        root = self.marts.resolve()
        generation = root / run
        final = generation / serve_tables.FOLDER
        with self.serving_lock():
            if self._current() != run:
                return None
            names = self._published_marts(run)
            self._require_sealed_generation(run, names)
            marts = self._record_marts(run, names)
            with directory(generation.absolute()) as parent:
                known = serve_tables.recorded(tables_record(parent))
            if known is not None and os.path.lexists(final):
                # The file there does not match its record. anfra may have it open
                # under this name, so it stays as evidence and the views answer.
                raise publication_changed(generation)
        refuse_live_builders()
        with self._staging() as (staged, staging_name):
            folders: dict[str, int] = {}
            try:
                placed, state = self._place_tables(
                    staged, staging_name, folders, marts, generation, watch
                )
                for folder in folders.values():
                    os.fsync(folder)
            finally:
                lake_generation.close_all(folders)
            with self.serving_lock():
                if self._current() != run:
                    return None
                if os.path.lexists(final):
                    # Tables whose digest was lost.
                    shutil.rmtree(final)
                # The digest first: after a kill between the two, the next attempt
                # finds no tables. The other way round it would find tables that do
                # not match an older digest, and leave them as evidence.
                replace_file(
                    generation / serve_tables.LATER_FILE,
                    json.dumps(
                        {serve_tables.RECORD_KEY: placed, serve_tables.STATE_KEY: state}
                    ),
                    mode=MARKER_MODE,
                )
                os.rename(root / staging_name / serve_tables.FOLDER, final)
                path = self._tables_path(run)
                sync_regular_file(path)
                sync_directory(final)
                sync_directory(generation)
                return serve_tables.ServedTables(run, path, state)

    def rollback_target(self) -> tuple[str, str]:
        with self.serving_lock():
            return self._rollback_target()

    def _rollback_target(self) -> tuple[str, str]:
        served = self._served()
        if not served or self.current_run() is None:
            raise WarehouseError(
                "rollback_no_nonempty_run: no kept non-empty run; "
                "build and publish a successful run first"
            )
        current = self._current()
        previous = next(
            (
                run
                for run in reversed(served)
                if run != current and not self._empty(run)
            ),
            None,
        )
        if current not in served or previous is None:
            raise WarehouseError(
                "rollback_no_nonempty_run: no kept non-empty run; "
                "build and publish a successful run first"
            )
        return current, previous

    def rollback(self, *, expected: tuple[str, str] | None = None) -> str:
        _, target = self.rollback_target() if expected is None else expected
        # Outside the lock: the file can be read whole, and serving waits 5 seconds.
        tables = self._checked_tables(target)
        with self.serving_lock():
            retired = self._retired()
            current, previous = (
                self._rollback_target() if expected is None else expected
            )
            served, actual = self._served(), self._current()
            if actual not in {current, previous} or previous not in served:
                raise WarehouseError("rollback_conflict")
            if actual == current and self._rollback_target() != (current, previous):
                raise WarehouseError("rollback_conflict")
            if self._empty(previous):
                raise WarehouseError("rollback_empty_target")
            try:
                names = self._published_marts(previous)
            except WarehouseError:
                if expected is None:
                    raise
                raise WarehouseError("rollback_empty_target") from None
            self._require_sealed_generation(previous, names)
            served_tables = self._still(tables, previous)
            try:
                self._sync_run(previous, names, served_tables)
            except WarehouseError as error:
                raise WarehouseError("rollback_empty_target") from error
            if self._run_connection is not None:
                self.confirm_prune_locks()
            try:
                self._replace_serving(previous, names)
            except duckdb.Error as error:
                raise WarehouseError("rollback_empty_target") from error
            history = served[: served.index(previous) + 1]
            if actual == previous:
                # An earlier rollback landed; only its history may be left to do.
                self._write_served(history)
            else:
                self._switch(previous, history, retired, path=served_tables)
            return previous

    def _require_sealed_generation(self, run: str, names: tuple[str, ...]) -> None:
        if not os.path.lexists(self.marts / run / lake_generation.CATALOG_COPY):
            raise WarehouseRefusal(
                ROLLBACK_BEFORE_UPGRADE,
                field="source_run_id",
                value=run,
                rule="A generation published before marts moved to DuckLake has no "
                "catalog copy, and no code serves its layout.",
                suggestion="Build and publish a new run, then roll back to it.",
            )
        refused = WarehouseRefusal(
            EXPORT_UNSEALED_GENERATION,
            field="source_run_id",
            value=run,
            rule="Rollback requires supervisor-owned sealed folders and marts.",
            suggestion="Build and publish a new run with the current runner.",
        )
        owner = identity.current_uid()
        root = self.marts.resolve()
        # A killed publish leaves a staging folder whose links count against
        # every shared file; one that is still running holds its lock and stays.
        self.remove_stale_staging()
        try:
            with directory((root / run).absolute()) as parent:
                record = read_publication(parent)
            counts = lake_generation.name_counts(
                root, [item.name for item in self._run_directories()], owner
            )
        except (OSError, ArtifactError, ValueError, RecursionError) as error:
            raise refused from error
        if not lake_generation.check_generation(
            root, run, names, record, owner, counts
        ):
            raise refused

    def prune_drop(self, connection: Any, statement: str) -> None:
        try:
            if statement.startswith(raw_lake.DROP):
                # Another database file, so it is no part of the transaction.
                connection.session.call("raw_lake_drop", statement)
                return
            super().prune_drop(connection, statement)
        except (duckdb.DependencyException, duckdb.CatalogException) as error:
            raise WarehouseError("prune_apply_dependency") from error

    def explain(self, sql: str) -> QueryPlan:
        run = self.current_run()
        # The plan anfra gets: the served tables, or the views when those answer.
        selected = self._manifest_selection() if run is not None else None
        serve = selected[1] if selected else self._serve_path(run or UNPUBLISHED)
        if not serve.exists():
            raise WarehouseError(
                f"{serve} does not exist yet; mbr prepare-serving writes it"
            )
        if run is not None:
            refuse_unless_plain_files(self.marts / run)
        with native.session(self.native_configuration()) as child:
            value = native.strings(
                child.call(
                    "explain",
                    sql,
                    str(serve),
                    str(self.anfra_config / UNPUBLISHED if run is None else self.marts),
                )
            )
        if len(value) != 3 or value[1] != "text" or value[0] != sql:
            raise native.malformed(value)
        return QueryPlan(sql, "text", diagnostics.bounded_plan(value[2]))

    def _explain(self, sql: str, serve: Path, allowed: Path) -> QueryPlan:
        statements = duckdb.extract_statements(sql)
        if len(statements) != 1 or statements[0].type != duckdb.StatementType.SELECT:
            raise WarehouseError("explain takes exactly one select statement")
        # Planning still binds relations, so retain the serving filesystem boundary.
        with duckdb_open.connect() as connection:
            ddl.attach_read_only(connection, serve, "serve")
            connection.execute("use serve")
            connection.execute("set enable_profiling = 'no_output'")
            connection.execute(PLAN_OPTIMIZERS)
            ddl.allow_only_directory(
                connection,
                allowed,
            )
            with diagnostics.cancellation(connection):
                plan = connection.sql(sql).explain(type="standard")
        return QueryPlan(sql=sql, format="text", plan=plan)

    def explain_model(self, sql: str) -> QueryPlan:
        # A killed publish's private folder would make the marts unreadable here.
        self.remove_stale_staging()
        refuse_unless_plain_files(self.marts.resolve())
        with native.session(self.native_configuration()) as child:
            value = native.strings(child.call("explain_model", sql))
        if len(value) != 3 or value[1] != "text" or value[0] != sql:
            raise native.malformed(value)
        return QueryPlan(sql, "text", diagnostics.bounded_plan(value[2]))

    def _explain_model(self, sql: str) -> QueryPlan:
        # The runner holds the global build lock for the whole diagnostic job.
        # Attach the live file read-only rather than copying a changing database.
        try:
            statements = duckdb.extract_statements(sql)
            if (
                len(statements) != 1
                or statements[0].type != duckdb.StatementType.SELECT
            ):
                raise WarehouseError("diagnostics_sql")
            query = statements[0].query
            diagnostics.validate_sql(query, self.sql_dialect)
            self._refuse_unsafe_build_paths()
            # A view in the build file can name any path under marts.
            refuse_unless_plain_files(self.marts.resolve())
            with duckdb_open.connect(
                config={
                    "autoinstall_known_extensions": False,
                    "autoload_known_extensions": False,
                }
            ) as connection:
                ddl.attach_read_only(connection, self.build_path, "build")
                folders = self._attach_raw_lake(connection)
                # A view may call a project's macro in either database.
                if connection.execute(
                    "select count(*) from duckdb_functions()"
                    " where database_name in ('build', ?) and not internal",
                    [raw_lake.ALIAS],
                ).fetchall()[0][0]:
                    raise WarehouseError("diagnostics_sql")
                connection.execute("use build")
                connection.execute("set enable_profiling = 'no_output'")
                connection.execute(PLAN_OPTIMIZERS)
                ddl.allow_only_directory(connection, self.marts.resolve(), *folders)
                with diagnostics.cancellation(connection):
                    plan = connection.sql(query).explain(type="standard")
        except (duckdb.ParserException, duckdb.NotImplementedException):
            raise WarehouseError("diagnostics_sql") from None
        except duckdb.Error:
            raise WarehouseError("diagnostics_failed") from None
        return QueryPlan(sql, "text", diagnostics.bounded_plan(plan))

    @contextmanager
    def benchmark_environment(self, run_id: str) -> Iterator[Mapping[str, str]]:
        # The lake steps make the benchmark's lake and raw lake closed to the
        # worker, so the step identity removes them.
        with diagnostics.benchmark_directories(
            run_id,
            self.type,
            self.threads,
            step_folders=(BENCHMARK_LAKE, f"build/{raw_lake.FOLDER}"),
        ) as overrides:
            yield overrides

    def benchmark_size_bytes(self) -> int:
        return size(self.build_path) + sum(
            lake_size(folder, set())
            for folder in (self.lake.folder, self.raw_lake.folder)
        )

    def storage(self) -> StorageReport:
        parts: list[StoragePart] = []
        if self.build_path.exists():
            parts.append(
                StoragePart("build", str(self.build_path), size(self.build_path))
            )
        # A hardlinked file is one inode in several generations: it counts once.
        counted: set[tuple[int, int]] = set()
        if self.raw_lake.exists():
            folder = self.raw_lake.folder
            parts.append(
                StoragePart("raw_lake", str(folder), lake_size(folder, counted))
            )
        if self.lake.folder.is_dir() and not self.lake.folder.is_symlink():
            parts.append(
                StoragePart(
                    "lake", str(self.lake.folder), lake_size(self.lake.folder, counted)
                )
            )
        parts.extend(
            StoragePart("run", run.name, size_once(run, counted))
            for run in sorted(self._run_directories())
        )
        parts.extend(
            StoragePart("staging", path.name, size(path))
            for path in sorted(self._staging_directories())
        )
        parts.extend(
            StoragePart("serve", str(serve), size(serve))
            for serve in sorted(self.anfra_config.glob("serve-*.duckdb"))
            if serve.is_file() and not serve.is_symlink()
        )
        return StorageReport(tuple(parts))

    def _manifest_current(self) -> str | None:
        selected = self._manifest_selection()
        return selected[0] if selected else None

    def _manifest_selection(self) -> tuple[str, Path] | None:
        manifest = self.anfra_config / DATA_SOURCES_FILE
        if not os.path.lexists(manifest):
            return None
        self._trusted_file(manifest)
        path: object = None
        try:
            source = yaml.safe_load(manifest.read_text())["data_sources"]["serve"]
            path = source["connection"]["path"]
            if not isinstance(path, str):
                raise ValueError("unexpected serving path")
            file, limited = anfra_limits.split(path)
            tables = self._selected_tables(file)
            selected = tables or self._selected_views(file)
            # An older core gave the views the run's own folder too.
            folders = {None, selected[0]}
            if tables is None and selected[0] != UNPUBLISHED:
                folders.add(selected[0] + anfra_limits.VIEWS)
            if limited not in folders:
                raise ValueError("another run's scratch folder")
            return selected
        except (
            KeyError,
            TypeError,
            ValueError,
            yaml.YAMLError,
            RecursionError,
            WarehouseError,
        ) as error:
            raise ServingRefusalError(
                json.dumps(
                    {
                        "code": SERVING_MANIFEST_UNSUPPORTED,
                        "field": "data_sources.serve.connection.path",
                        "value": path[:256]
                        if isinstance(path, str)
                        else type(path).__name__,
                        "rule": "Use a read-only worker catalog for the run "
                        "in ANFRA_CONFIG_URI.",
                        "suggestion": f"remove {manifest} and run prepare-serving "
                        "to start unpublished, then publish a successful run",
                    }
                )
            ) from error

    def _selected_views(self, file: str) -> tuple[str, Path]:
        prefix, suffix = str(self.anfra_config / "serve-"), ".duckdb"
        if not file.startswith(prefix) or not file.endswith(suffix):
            raise ValueError("unexpected serving path")
        return catalog_run(file[len(prefix) : -len(suffix)]), Path(file)

    def _selected_tables(self, file: str) -> tuple[str, Path] | None:
        """The run and file of a manifest path that names a generation's tables,
        rebuilt from the run id so nothing else in the path is believed."""
        root = f"{self.marts.resolve()}/"
        run = file.removeprefix(root).partition("/")[0]
        if not file.startswith(root) or not RUN_ID.fullmatch(run):
            return None
        named = self._tables_path(run)
        return (run, named) if file == str(named) else None

    def _current(self) -> str:
        return self._manifest_current() or UNPUBLISHED

    def _served_records(self) -> list[str | dict[str, object]]:
        path = self.anfra_config / SERVED_FILE
        if not path.exists():
            return []
        self._trusted_file(path)
        try:
            records = json.loads(read_file(path))
        except ValueError as error:
            raise WarehouseError(f"{path} is not JSON") from error
        if not isinstance(records, list):
            raise WarehouseError(f"{path} is not a list of run ids")
        for record in records:
            run = record.get("run_id") if isinstance(record, dict) else record
            if not isinstance(run, str) or (
                isinstance(record, dict) and record != {"run_id": run, "empty": True}
            ):
                raise WarehouseError(f"{path} is not a list of run ids")
            refuse_unless_run_id(run)
        return records

    def _served(self) -> list[str]:
        return [
            str(record["run_id"]) if isinstance(record, dict) else record
            for record in self._served_records()
        ]

    def _empty(self, run: str) -> bool:
        return {"run_id": run, "empty": True} in self._served_records()

    def _write_served(self, runs: list[str], *, empty_run: str | None = None) -> None:
        records = [
            {"run_id": run, "empty": True}
            if run == empty_run or self._empty(run)
            else run
            for run in runs
        ]
        replace_file(
            self.anfra_config / SERVED_FILE, json.dumps(records), mode=SERVING_FILE_MODE
        )

    def _run_directories(self) -> Iterator[Path]:
        with os.scandir(self.marts) as entries:
            for entry in entries:
                is_run = RUN_ID.fullmatch(entry.name)
                if is_run and entry.is_dir(follow_symlinks=False):
                    yield Path(entry.path)


ATTEMPT_COPYING = "copying"
ATTEMPT_INSTALLING = "installing"


def attempt_state(path: Path) -> str | None:
    """None when no publish began. A receipt that says nothing cannot be resumed."""
    if not os.path.lexists(path):
        return None
    try:
        state = json.loads(read_file(path)).get("state")
    except (ArtifactError, ValueError, AttributeError, RecursionError):
        return ""
    return state if isinstance(state, str) else ""


def write_attempt(path: Path, state: str) -> None:
    replace_file(path, json.dumps({"state": state}), mode=SERVING_FILE_MODE)


def publication_changed(path: Path) -> WarehouseError:
    return refusal(
        "export_changed",
        str(path),
        0,
        "A publication keeps the marker and files it was first published with.",
        "Build a new run and publish it.",
    )


def outcome_unknown(run: str, error: Exception) -> WarehouseError:
    return PublishOutcomeUnknownError(
        f"publish_outcome_unknown: run {run} may be served ({type(error).__name__}); "
        "preserve its files and restore readable protected serving state "
        "before retrying"
    )


def served_anyway(run: str, error: Exception) -> WarehouseError:
    return PublishServedError(
        f"publish_served: run {run} is served; work after the switch failed "
        f"({type(error).__name__}); the next publish or rollback reconciles it"
    )


def invalid_saved_marts(run: str) -> WarehouseError:
    return WarehouseError(
        f"rollback_no_nonempty_run: run {run} has invalid saved marts; "
        "build and publish a successful run first"
    )


def build_file_unsafe(path: Path) -> WarehouseError:
    return WarehouseError(
        f"build_file_unsafe: {str(path)!r} is not what DuckDB leaves there; a step "
        "planted it, so treat it as an incident and remove it"
    )


def refusal_code(error: BaseException) -> str:
    """The code a refusal starts with, and nothing else of it: the rest may quote a
    name a step chose."""
    text = str(error)
    if isinstance(error, native.WarehouseRefusalError):
        try:
            text = str(json.loads(text).get("code", ""))
        except (ValueError, AttributeError):
            return ""
    code = text.split(":", 1)[0]
    return code if re.fullmatch(r"[a-z][a-z0-9_.]{0,63}", code) else ""


def refuse_planted_in(folder: Path) -> None:
    """Refuses anything in the raw lake's folder but folders and regular files. It
    names that one path, for what is beside it is data no other place holds."""
    try:
        planted = first_not_plain(folder)
    except OSError as error:
        raise build_file_unsafe(Path(error.filename or folder)) from error
    if planted is not None:
        raise WarehouseError(
            # Quoted: a step chose the name, and it may hold a newline or a command.
            f"build_file_unsafe: {str(planted)!r} is not what a load leaves there; "
            "a step planted it, so treat it as an incident and remove that path alone: "
            f"the rest of {folder} is loaded data (docs/operations/serving-state.md)"
        )


def unsafe_serving_file(path: Path) -> WarehouseError:
    return WarehouseError(
        f"unsafe serving file: {path.name}; only the worker writes this "
        "directory, so follow docs/operations/serving-state.md"
    )


def retirement_refusal(
    value: str, rule: str, *, suggestion: str | None = None
) -> ServingRetirementError:
    return ServingRetirementError(
        json.dumps(
            {
                "code": SERVING_RETIREMENT_UNREADABLE,
                "field": "retired.json",
                "value": value,
                "rule": rule,
                "suggestion": suggestion
                or "Check that retired.json is readable by the worker.",
            }
        )
    )


def sync_regular_file(path: Path) -> None:
    # O_NONBLOCK and the fstat: a FIFO a step swapped in must not block the worker,
    # and O_NOFOLLOW: a link must not stand in for the file a manifest names.
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        if not stat.S_ISREG(os.fstat(descriptor).st_mode):
            raise WarehouseError(f"{path.name} is not a regular file")
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def refuse_unless_plain_files(top: Path) -> None:
    """Refuses anything under top but folders and regular files.

    Native child deadlines also cover C waits. This preflight avoids spending
    that deadline on a known plant. A step can swap a name after the check;
    docs/security/threat_model.md (B5) states the remaining availability limit.
    """
    try:
        plain = first_not_plain(top) is None
    except OSError as error:
        raise WarehouseError(f"{top.name} could not be read") from error
    if not plain:
        raise WarehouseError(f"{top.name} holds something other than regular files")


def first_not_plain(top: Path) -> Path | None:
    """The first path that is neither a folder nor a regular file: top itself, or one
    under it."""

    def unlistable(error: OSError) -> None:
        # os.walk skips a folder it cannot list unless told otherwise, and a step can
        # make one that DuckDB can still pass through to a FIFO or a link inside.
        raise error

    if not stat.S_ISDIR(top.lstat().st_mode):
        return top
    for root, folders, files in os.walk(top, onerror=unlistable):
        for name in (*folders, *files):
            mode = os.lstat(Path(root) / name).st_mode
            if not (stat.S_ISDIR(mode) or stat.S_ISREG(mode)):
                return Path(root) / name
    return None


def read_marts(
    manifest_path: Path, column_type: Callable[[str], str] = str
) -> dict[str, list[tuple[str, str]]]:
    """Each mart the project serves, with its contract's (column, type) pairs, each
    type as column_type gives DuckDB's name for it.

    A mart is a model in the project's own marts folder; another package's marts
    folder, such as dbt_project_evaluator's, is not served.
    """
    manifest = read_json(manifest_path)
    nodes = fields(manifest, {"nodes": dict})["nodes"]
    marts: dict[str, list[tuple[str, str]]] = {}
    for node in nodes.values():
        fields(node, {"resource_type": str, "fqn": list, "config": dict})
        if any(type(part) is not str for part in node["fqn"]):
            raise ArtifactError("mart fqn must hold names")
        if node["resource_type"] == "model" and model_layer(node["fqn"]) == "marts":
            fields(node["config"], {"materialized": str})
        if not manifest_marts({**manifest, "nodes": {"selected": node}}):
            continue
        fields(node, {"alias": str, "columns": dict})
        for column in node["columns"].values():
            fields(column, {"name": str})
            if (
                column.get("data_type") is not None
                and type(column["data_type"]) is not str
            ):
                raise ArtifactError("mart type must be text")
        name = node["alias"]
        columns = [
            (column["name"], column.get("data_type"))
            for column in node["columns"].values()
        ]
        untyped = [column for column, kind in columns if not kind]
        if not columns or untyped:
            raise WarehouseError(
                f"{manifest_path}: mart {name} declares no type for "
                f"{', '.join(untyped) or 'any column'}; serving needs every "
                "column's data_type for an empty view before its first run"
            )
        marts[ddl.identifier(name)] = [
            (column, column_type(kind)) for column, kind in columns
        ]
    return marts


def refuse_marts_outside_the_lake(
    manifest: Mapping[str, object] | None,
    place: tuple[str, str] = (lake.ALIAS, lake.MARTS_SCHEMA),
) -> None:
    """Every mart of the manifest was built where the lake gets it from: in
    `lake.marts` itself, or where a cloud build puts the run's marts. A project
    that edits its database or schema macro can build a mart into the build file
    instead; the lake would then still hold an old table of that name, and publish
    would serve it as the new run."""
    nodes = manifest.get("nodes") if manifest is not None else None
    for unique_id in manifest_mart_nodes(manifest):
        node = nodes[unique_id] if isinstance(nodes, Mapping) else {}
        # dbt writes both into every node; a hand-built node that names neither
        # says nothing against the lake, and one that names another place does.
        database = node.get("database", place[0])
        schema = node.get("schema", place[1])
        if (database, schema) != place:
            raise lake.lake_refused(
                f"nodes.{unique_id}",
                f"{database}.{schema}",
                f"A mart is built into {place[0]}.{place[1]}.",
            )


def size(path: Path) -> int:
    if path.is_file():
        return path.stat().st_size
    return sum(entry.stat().st_size for entry in path.rglob("*") if entry.is_file())


def lake_size(folder: Path, counted: set[tuple[int, int]]) -> int:
    """The lake's bytes, or none when a step has put a link where its folder is:
    the folder is the step's, so a size must never follow what it points at."""
    try:
        if not stat.S_ISDIR(os.lstat(folder).st_mode):
            return 0
    except OSError:
        return 0
    return size_once(folder, counted)


def size_once(path: Path, counted: set[tuple[int, int]]) -> int:
    """The bytes under a path, leaving out an inode already in `counted`."""
    total = 0
    for entry in [path, *path.rglob("*")] if path.is_dir() else [path]:
        info = entry.lstat()
        if not stat.S_ISREG(info.st_mode) or inode(info) in counted:
            continue
        counted.add(inode(info))
        total += info.st_size
    return total


def export_max_bytes(config: WarehouseConfig) -> int:
    value = config.settings.get("export_max_bytes", PUBLISH_MAX_BYTES)
    if not isinstance(value, int) or isinstance(value, bool) or value < 1:
        raise WarehouseError(
            f"stack.yml's warehouse.settings.export_max_bytes is {value!r}; it must "
            "be a whole number of at least 1"
        )
    return value


def warehouse(
    config: WarehouseConfig, origin: MartsOrigin = IN_THE_LAKE
) -> DuckdbWarehouse:
    refuse_unknown_settings(config, SETTINGS)
    if "benchmark_run_id" in config.settings:
        root = diagnostics.benchmark_root(config.settings["benchmark_run_id"])
        build_path = root / "build" / "build.duckdb"
        if build_path.resolve() != build_path or (
            build_path.exists() and build_path.stat().st_nlink > 1
        ):
            raise WarehouseError("benchmark_path")
        return DuckdbWarehouse(
            build_path=build_path,
            marts=root / "marts",
            threads=threads(config),
            export_access=False,
            # LAKE_URI names the live lake, which a benchmark must never
            # restore, build into or compact.
            lake_folder=root / BENCHMARK_LAKE,
        )
    path = config.settings.get("path", str(DEFAULT_BUILD_PATH))
    if not isinstance(path, str):
        raise WarehouseError(
            f"stack.yml's warehouse.settings.path is {path!r}; it must be a path"
        )
    return DuckdbWarehouse(
        build_path=Path(path),
        marts=local_file_uri("MARTS_URI"),
        threads=threads(config),
        anfra_config=local_file_uri("ANFRA_CONFIG_URI")
        if "ANFRA_CONFIG_URI" in os.environ
        else None,
        export_max_bytes=export_max_bytes(config),
        origin=origin,
    )
