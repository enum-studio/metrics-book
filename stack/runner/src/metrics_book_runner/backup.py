"""Local encrypted archives. Checksums detect corruption, not authenticity.

Same-uid jobs can forge or delete archives. Age does not prove a sender.
A completion marker publishes the ciphertext and bounded metadata together.
"""

import hashlib
import json
import os
import re
import stat
import time
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import MappingProxyType
from urllib.parse import unquote, urlsplit

MAX_ARCHIVE_BYTES = 2 * 1024**3
MAX_SIDECAR_BYTES = 65536
BACKUP_ID = re.compile(
    r"[0-9]{8}T[0-9]{6}Z-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
)
SCHEMA_VERSION = re.compile(r"[0-9a-f]{64}")
SIDECAR_KEYS = {"id", "created_at", "schema_version", "sentinels", "bytes", "sha256"}
ARTIFACT_NAME = re.compile(
    rf"\.?({BACKUP_ID.pattern})(?:\.dump\.age|\.json|\.complete)"
)
SENTINEL_TABLES = frozenset({"public.run", "public.audit_event", "public.catalog_node"})


@dataclass(frozen=True)
class BackupArchive:
    id: str
    ciphertext: Path
    sha256: str
    created_at: datetime
    schema_version: str
    sentinels: Mapping[str, int]


class FutureBackupError(ValueError):
    pass


@dataclass(frozen=True)
class BackupExpiry:
    deleted: int = 0
    corrupt_deleted: int = 0
    incomplete_deleted: int = 0
    future_rejected: int = 0
    unsafe_rejected: int = 0
    unchecked: int | None = 0
    unchecked_ids: tuple[str, ...] = ()
    deadline_reached: bool = False
    scan_complete: bool = True
    deferred: int = 0
    corrupt_found: int = 0
    validation_incomplete: bool = False


def backup_root(uri: str) -> Path:
    location = urlsplit(uri)
    if (
        location.scheme != "file"
        or location.netloc
        or location.query
        or location.fragment
        or not location.path.startswith("/")
    ):
        raise ValueError("BACKUP_URI must be an absolute local file URI")
    return Path(unquote(location.path))


def open_directory(root: Path, *, create: bool = False) -> int:
    if not root.is_absolute() or root != root.resolve():
        raise ValueError("backup directory must not traverse symlinks or parents")
    if create:
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
    descriptor = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    info = os.fstat(descriptor)
    if info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
        os.close(descriptor)
        raise ValueError("backup directory must be owned by jobs with mode 0700")
    return descriptor


def _read(descriptor: int, name: str, limit: int) -> bytes:
    child = os.open(
        name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=descriptor
    )
    try:
        info = os.fstat(child)
        if not stat.S_ISREG(info.st_mode) or info.st_size > limit or info.st_nlink != 1:
            raise ValueError("backup member must be a bounded regular file")
        with os.fdopen(child, "rb", closefd=False) as stream:
            data = stream.read(limit + 1)
        if len(data) > limit:
            raise ValueError("backup member exceeds its size bound")
        return data
    finally:
        os.close(child)


def _resolve(
    root: Path,
    descriptor: int,
    backup_id: str,
    *,
    now: datetime | None = None,
    deadline: float | None = None,
    verify_ciphertext: bool = True,
) -> BackupArchive:
    if not BACKUP_ID.fullmatch(backup_id):
        raise ValueError("invalid backup id")
    _read(descriptor, f"{backup_id}.complete", 0)
    try:
        metadata = json.loads(_read(descriptor, f"{backup_id}.json", MAX_SIDECAR_BYTES))
    except RecursionError:
        raise ValueError("invalid backup sidecar nesting") from None
    if not isinstance(metadata, dict) or set(metadata) != SIDECAR_KEYS:
        raise ValueError("invalid backup sidecar keys")
    created, version, sentinels = (
        metadata[k] for k in ("created_at", "schema_version", "sentinels")
    )
    if (
        metadata["id"] != backup_id
        or not isinstance(created, str)
        or not isinstance(version, str)
        or not SCHEMA_VERSION.fullmatch(version)
        or not isinstance(sentinels, dict)
        or set(sentinels) != SENTINEL_TABLES
        or any(type(value) is not int or value < 0 for value in sentinels.values())
        or type(metadata["bytes"]) is not int
        or not 0 < metadata["bytes"] <= MAX_ARCHIVE_BYTES
        or not isinstance(metadata["sha256"], str)
        or not re.fullmatch(r"[0-9a-f]{64}", metadata["sha256"])
    ):
        raise ValueError("invalid backup metadata")
    timestamp = datetime.fromisoformat(created)
    offset = timestamp.utcoffset()
    if (
        offset is None
        or offset.total_seconds() != 0
        or timestamp.strftime("%Y%m%dT%H%M%SZ-") != backup_id[:17]
    ):
        raise ValueError("invalid backup timestamp")
    if timestamp > (datetime.now(UTC) if now is None else now):
        raise FutureBackupError("backup timestamp is in the future")
    child = os.open(
        f"{backup_id}.dump.age",
        os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
        dir_fd=descriptor,
    )
    try:
        info = os.fstat(child)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_nlink != 1
            or info.st_size != metadata["bytes"]
        ):
            raise ValueError("invalid ciphertext size or type")
        if not verify_ciphertext:
            return BackupArchive(
                backup_id,
                root / f"{backup_id}.dump.age",
                metadata["sha256"],
                timestamp,
                version,
                MappingProxyType(sentinels),
            )
        with os.fdopen(child, "rb", closefd=False) as stream:
            digest = hashlib.sha256()
            total = 0
            while True:
                if deadline is not None and time.monotonic() >= deadline:
                    raise TimeoutError("backup_expiry_deadline")
                block = stream.read(min(1024 * 1024, MAX_ARCHIVE_BYTES - total + 1))
                if not block:
                    break
                total += len(block)
                if total > MAX_ARCHIVE_BYTES:
                    raise ValueError("backup ciphertext exceeds size bound")
                digest.update(block)
            if total != metadata["bytes"]:
                raise ValueError("backup ciphertext changed size")
            checksum = digest.hexdigest()
    finally:
        os.close(child)
    if checksum != metadata["sha256"]:
        raise ValueError("backup checksum mismatch")
    return BackupArchive(
        backup_id,
        root / f"{backup_id}.dump.age",
        checksum,
        timestamp,
        version,
        MappingProxyType(sentinels),
    )


def resolve_backup(root: Path, backup_id: str) -> BackupArchive:
    """Resolve an id or latest complete archive, refusing unsafe members.

    Incomplete writes are invisible. A corrupt complete archive is refused,
    including when it is the latest, rather than silently choosing an older one.
    """
    try:
        descriptor = open_directory(root)
        try:
            if backup_id == "latest":
                ids = sorted(
                    name.removesuffix(".complete")
                    for name in os.listdir(descriptor)
                    if name.endswith(".complete")
                    and BACKUP_ID.fullmatch(name.removesuffix(".complete"))
                )
                if not ids:
                    raise ValueError("no complete backup")
                # UUID order cannot order backups made within the same second.
                candidates = (
                    _resolve(root, descriptor, candidate)
                    for candidate in ids
                    if candidate[:16] == ids[-1][:16]
                )
                return max(
                    candidates, key=lambda archive: (archive.created_at, archive.id)
                )
            return _resolve(root, descriptor, backup_id)
        finally:
            os.close(descriptor)
    except (OSError, KeyError, TypeError, json.JSONDecodeError) as error:
        raise ValueError("backup is missing or invalid") from error


def expiry_timeout_seconds(root: Path) -> float:
    """Allow seven maximum candidate hashes at a floor of 16 MiB/s.

    Type checks and the scan remain bounded. Failed reads are left to expiry,
    which records unchecked work and fails instead of deleting it.
    """
    sizes: list[int] = []
    descriptor = open_directory(root)
    try:
        with os.scandir(descriptor) as entries:
            for index, entry in enumerate(entries):
                if index >= 10000:
                    break
                if entry.name.endswith(".dump.age") and ARTIFACT_NAME.fullmatch(
                    entry.name
                ):
                    try:
                        info = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if stat.S_ISREG(info.st_mode):
                        sizes.append(min(info.st_size, MAX_ARCHIVE_BYTES))
        return 30 + sum(sorted(sizes, reverse=True)[:7]) / (16 * 1024**2)
    finally:
        os.close(descriptor)


def expire_backups(
    root: Path,
    cutoff: datetime,
    *,
    timeout_seconds: float = 30,
    max_archives: int = 1024,
) -> BackupExpiry:
    """Prove the newest seven first, then expire older regular artifacts.

    Older pairs need metadata and type checks, not repeated multi-gigabyte
    hashing. A bound before the protected set is known fails the backup job.
    """
    now, deadline = datetime.now(UTC), time.monotonic() + timeout_seconds
    cutoff = min(cutoff, now - timedelta(days=30))
    descriptor = open_directory(root)
    groups: dict[str, list[str]] = {}
    future = unsafe = checked = corrupt = deferred = 0
    unchecked: list[str] = []
    protected: set[str] = set()
    counts = {"valid": 0, "corrupt": 0, "incomplete": 0}
    scan_complete = True
    incomplete = False
    try:
        with os.scandir(descriptor) as entries:
            for index, entry in enumerate(entries):
                if time.monotonic() >= deadline or index >= 10000:
                    scan_complete = False
                    incomplete = True
                    break
                match = ARTIFACT_NAME.fullmatch(entry.name)
                if match:
                    groups.setdefault(match[1], []).append(entry.name)
        ids = sorted(groups, reverse=True)
        if not scan_complete:
            unchecked = ids
        else:
            for index, backup_id in enumerate(ids):
                if time.monotonic() >= deadline or (
                    len(protected) < 7 and checked >= max_archives
                ):
                    unchecked.extend(ids[index:])
                    incomplete = True
                    break
                members = groups[backup_id]
                kind = "incomplete"
                try:
                    created = datetime.strptime(
                        backup_id[:16], "%Y%m%dT%H%M%SZ"
                    ).replace(tzinfo=UTC)
                    if created > now:
                        future += 1
                        continue
                    information = [
                        os.stat(name, dir_fd=descriptor, follow_symlinks=False)
                        for name in members
                    ]
                    if any(
                        not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                        for info in information
                    ):
                        unsafe += 1
                        continue
                    expected = {
                        backup_id + suffix
                        for suffix in (".complete", ".json", ".dump.age")
                    }
                    if expected <= set(members):
                        try:
                            verify = len(protected) < 7
                            if verify:
                                checked += 1
                            archive = _resolve(
                                root,
                                descriptor,
                                backup_id,
                                now=now,
                                deadline=deadline,
                                verify_ciphertext=verify,
                            )
                            created = archive.created_at
                        except FutureBackupError:
                            future += 1
                            continue
                        except (ValueError, TypeError, KeyError):
                            kind = "corrupt"
                            corrupt += 1
                        else:
                            kind = "valid"
                            if verify:
                                protected.add(backup_id)
                    if created >= cutoff:
                        continue
                    # UUIDs cannot order creations within the boundary second.
                    if (
                        kind == "valid"
                        and backup_id not in protected
                        and protected
                        and backup_id[:16] == min(protected)[:16]
                    ):
                        continue
                    if backup_id in protected:
                        members = [name for name in members if name.startswith(".")]
                        kind = "incomplete"
                    if not members:
                        continue
                    if time.monotonic() >= deadline:
                        deferred += 1
                        incomplete = True
                        break
                    for name in members:
                        os.unlink(name, dir_fd=descriptor)
                    counts[kind] += 1
                except TimeoutError:
                    unchecked.extend(ids[index:])
                    incomplete = True
                    break
                except OSError:
                    # An unreadable member is not evidence of corruption.
                    unchecked.append(backup_id)
                except ValueError:
                    unsafe += 1
        os.fsync(descriptor)
        return BackupExpiry(
            deleted=counts["valid"],
            corrupt_deleted=counts["corrupt"],
            incomplete_deleted=counts["incomplete"],
            future_rejected=future,
            unsafe_rejected=unsafe,
            unchecked=len(unchecked) if scan_complete else None,
            unchecked_ids=tuple(unchecked[:99]),
            deadline_reached=time.monotonic() >= deadline,
            scan_complete=scan_complete,
            deferred=deferred,
            corrupt_found=corrupt,
            validation_incomplete=incomplete or bool(unchecked),
        )
    finally:
        os.close(descriptor)
