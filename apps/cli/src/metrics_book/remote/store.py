"""Private device logins, isolated by canonical deployment origin.

Callers hold login_lock across mutation and the entire refresh exchange.
Reads need no lock. expires_at is receive time plus expires_in; the server
limits the approving session. This module neither refreshes nor decodes tokens.
"""

import fcntl
import json
import os
import stat
import time
import uuid
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path
from typing import Literal

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.remote.private_dir import open_private_dir

# Each is granted on its own, for an hour at most with no refresh, and kept in a
# file of its own. secrets:read writes nothing and has the same rules.
type WriteScope = Literal["ops:write", "access:write", "secrets:read", "limits:write"]
WRITE_SCOPES: tuple[WriteScope, ...] = (
    "ops:write",
    "access:write",
    "secrets:read",
    "limits:write",
)

_MAX_BYTES = 1_048_576
_FILE_FLAGS = os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC


@dataclass(frozen=True)
class LoginToken:
    access_token: str = field(repr=False)
    refresh_token: str = field(repr=False)
    expires_at: int
    scope: str


@dataclass(frozen=True)
class WriteToken:
    access_token: str = field(repr=False)
    expires_at: int
    scope: str


def ops_write_path() -> Path:
    return write_token_path("ops:write")


def write_token_path(scope: WriteScope) -> Path:
    return credentials_path().with_name(scope.replace(":", "-") + ".json")


def credentials_path() -> Path:
    return Path.home() / ".config/mb/credentials.json"


def _storage(
    rule: str = "The private credential store could not be accessed safely.",
    suggestion: str = "Check modes/owner; remove invalid credentials.json and sign in.",
    value: str | None = None,
) -> RefusalError:
    # Paths, parser excerpts and system errors can themselves contain secrets.
    return refuse(
        codes.AUTH_STORAGE,
        rule,
        field="credentials",
        value=value,
        suggestion=suggestion,
    )


def _check(descriptor: int, directory: bool = False, snapshot: bool = False) -> None:
    metadata = os.fstat(descriptor)
    mode = 0o700 if directory else 0o600
    regular = stat.S_ISDIR if directory else stat.S_ISREG
    if (
        not regular(metadata.st_mode)
        or metadata.st_uid != os.getuid()
        or (not directory and metadata.st_nlink not in ((0, 1) if snapshot else (1,)))
    ):
        raise _storage(
            "The store requires owned directories and regular files without hardlinks.",
            "Remove symlinks or hardlinks and restore current-user ownership.",
        )
    if stat.S_IMODE(metadata.st_mode) != mode:
        raise _storage(
            "The store requires owner-only permissions.",
            "Run chmod 0700 ~/.config/mb; chmod 0600 its credential and lock files.",
            f"{stat.S_IMODE(metadata.st_mode):04o}",
        )


@contextmanager
def _directory(
    create: bool = False,
) -> Iterator[tuple[int | None, tuple[Path, ...]]]:
    path = credentials_path()
    if not create and not path.parent.exists():
        yield None, ()
        return
    with open_private_dir(path, create=create) as opened:
        yield opened


def _open(directory: int, name: str, flags: int) -> int:
    try:
        descriptor = os.open(name, flags | _FILE_FLAGS, 0o600, dir_fd=directory)
    except (FileNotFoundError, FileExistsError):
        raise
    except OSError as error:
        raise _storage(value=str(error.errno)) from None
    try:
        if flags & os.O_EXCL:
            os.fchmod(descriptor, 0o600)
        _check(
            descriptor,
            snapshot=name
            in {
                "credentials.json",
                *(write_token_path(scope).name for scope in WRITE_SCOPES),
            },
        )
    except BaseException:
        os.close(descriptor)
        if flags & os.O_EXCL:
            os.unlink(name, dir_fd=directory)
        raise
    return descriptor


def _pairs(pairs: list[tuple[str, object]]) -> dict[str, object]:
    document: dict[str, object] = {}
    for key, value in pairs:
        if key in document:
            raise ValueError("Duplicate credential field")
        document[key] = value
    return document


def _decode(data: bytes) -> tuple[str | None, dict[str, LoginToken]]:
    try:
        document = json.loads(data, object_pairs_hook=_pairs)
    except (ValueError, UnicodeError, RecursionError):
        raise _storage(
            "The credential document is malformed.",
            "Remove the invalid credentials.json and sign in again.",
        ) from None
    if (
        not isinstance(document, dict)
        or set(document) != {"format", "active_origin", "logins"}
        or type(document["format"]) is not int
        or document["format"] != 1
        or not isinstance(document["logins"], dict)
    ):
        raise _storage()
    logins: dict[str, LoginToken] = {}
    for origin, entry in document["logins"].items():
        if (
            not isinstance(origin, str)
            or not isinstance(entry, dict)
            or set(entry) != {"access_token", "refresh_token", "expires_at", "scope"}
        ):
            raise _storage()
        access, refresh, expires, scope = (
            entry[name]
            for name in ("access_token", "refresh_token", "expires_at", "scope")
        )
        if (
            not isinstance(access, str)
            or not isinstance(refresh, str)
            or type(expires) is not int
            or not isinstance(scope, str)
        ):
            raise _storage()
        logins[origin] = LoginToken(access, refresh, expires, scope)
    active = document["active_origin"]
    if active is not None and (not isinstance(active, str) or active not in logins):
        raise _storage()
    return active, logins


def _read_file(directory: int | None, name: str) -> bytes | None:
    if directory is None:
        return None
    try:
        descriptor = _open(directory, name, os.O_RDONLY)
    except FileNotFoundError:
        return None
    try:
        if os.fstat(descriptor).st_size > _MAX_BYTES:
            raise _storage("The credential document exceeds 1 MiB.")
        data = bytearray()
        while len(data) <= _MAX_BYTES:
            chunk = os.read(descriptor, min(65_536, _MAX_BYTES + 1 - len(data)))
            if not chunk:
                break
            data.extend(chunk)
        if len(data) > _MAX_BYTES:
            raise _storage("The credential document exceeds 1 MiB.")
        return bytes(data)
    finally:
        os.close(descriptor)


def _read(directory: int | None) -> tuple[str | None, dict[str, LoginToken]]:
    data = _read_file(directory, "credentials.json")
    return (None, {}) if data is None else _decode(data)


def active_origin() -> str | None:
    with _directory() as (directory, _):
        return _read(directory)[0]


def login_store_exists() -> bool:
    """Check presence without opening a private directory when nothing is stored."""
    try:
        credentials_path().lstat()
    except FileNotFoundError:
        return False
    except OSError as error:
        raise _storage(value=str(error.errno)) from None
    return True


def read_login(origin: str) -> LoginToken | None:
    with _directory() as (directory, _):
        return _read(directory)[1].get(origin)


def _write_file(directory: int, name: str, document: object) -> None:
    try:
        data = json.dumps(document).encode()
    except (OSError, ValueError, TypeError, UnicodeError, RecursionError):
        raise _storage("The credential document could not be serialized.") from None
    if len(data) > _MAX_BYTES:
        raise _storage("The credential document exceeds 1 MiB.")
    temporary = f".{name}-{uuid.uuid4().hex}.tmp"
    descriptor = _open(directory, temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL)
    try:
        remaining = memoryview(data)
        while remaining:
            written = os.write(descriptor, remaining)
            if written == 0:
                raise _storage("The credential write did not complete.")
            remaining = remaining[written:]
        os.fsync(descriptor)
        os.replace(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
        os.fsync(directory)
    except OSError as error:
        raise _storage(
            "The credential document could not be written safely.",
            value=str(error.errno),
        ) from None
    finally:
        os.close(descriptor)
        with suppress(FileNotFoundError):
            os.unlink(temporary, dir_fd=directory)


def _replace(directory: int, active: str | None, logins: dict[str, LoginToken]) -> None:
    document = {
        "format": 1,
        "active_origin": active,
        "logins": {key: asdict(token) for key, token in logins.items()},
    }
    try:
        _decode(json.dumps(document).encode())
    except (OSError, ValueError, TypeError, UnicodeError, RecursionError):
        raise _storage("The credential document could not be serialized.") from None
    _write_file(directory, "credentials.json", document)


def write_login(
    origin: str, token: LoginToken, *, select: bool = True
) -> tuple[Path, ...]:
    """Write a login, optionally selecting it. Caller must hold login_lock."""
    with _directory(create=True) as (directory, tightened):
        if directory is None:
            raise _storage()
        active, logins = _read(directory)
        logins[origin] = token
        _replace(directory, origin if select else active, logins)
        return tightened


def delete_login(origin: str) -> bool:
    """Remove only this origin. Caller must hold login_lock."""
    with _directory() as (directory, _):
        active, logins = _read(directory)
        if directory is None or origin not in logins:
            return False
        del logins[origin]
        _replace(directory, None if active == origin else active, logins)
        return True


@contextmanager
def login_lock(origin: str) -> Iterator[tuple[Path, ...]]:
    """Serialize mutation and refresh, yielding directories tightened for reporting."""
    with _directory(create=True) as (directory, tightened):
        if directory is None:
            raise _storage()
        try:
            descriptor = _open(
                directory, ".credentials.lock", os.O_RDWR | os.O_CREAT | os.O_EXCL
            )
        except FileExistsError:
            descriptor = _open(directory, ".credentials.lock", os.O_RDWR)
        try:
            deadline = time.monotonic() + 10
            while True:
                try:
                    fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise _storage(
                            "The credential lock timed out after 10 seconds.",
                            "Wait for the other mb process to finish and retry.",
                        ) from None
                    time.sleep(min(0.05, remaining))
            with suppress(FileNotFoundError):
                os.close(_open(directory, "credentials.json", os.O_RDONLY))
            yield tightened
        finally:
            # Closing releases flock even when the guarded operation fails.
            os.close(descriptor)


def _read_write(
    directory: int | None, scope: WriteScope = "ops:write"
) -> dict[str, WriteToken]:
    data = _read_file(directory, write_token_path(scope).name)
    if data is None:
        return {}
    try:
        document = json.loads(data, object_pairs_hook=_pairs)
    except (ValueError, UnicodeError, RecursionError):
        raise _storage("The write credential document is malformed.") from None
    if not isinstance(document, dict):
        raise _storage()
    tokens: dict[str, WriteToken] = {}
    for origin, entry in document.items():
        if (
            not isinstance(origin, str)
            or not isinstance(entry, dict)
            or set(entry) != {"access_token", "expires_at", "scope"}
        ):
            raise _storage()
        access, expires, granted_scope = (
            entry[name] for name in ("access_token", "expires_at", "scope")
        )
        if (
            not isinstance(access, str)
            or not access
            or type(expires) is not int
            or not isinstance(granted_scope, str)
            or set(granted_scope.split()) != {"metrics:read", scope}
        ):
            raise _storage()
        tokens[origin] = WriteToken(access, expires, granted_scope)
    return tokens


@contextmanager
def _write_directory(
    create: bool = False,
    scope: WriteScope = "ops:write",
) -> Iterator[tuple[int | None, tuple[Path, ...]]]:
    try:
        with _directory(create=create) as opened:
            yield opened
    except (RefusalError, OSError) as error:
        original = (
            error
            if isinstance(error, RefusalError)
            else _storage(value=str(error.errno))
        )
        original.refusals[:] = [
            replace(
                item,
                field=write_token_path(scope).name,
                suggestion=(
                    "Check modes/owner of "
                    f"~/.config/mb/{write_token_path(scope).name}, "
                    "or run mb logout --url <origin> to remove it, "
                    "then request fresh approval."
                ),
            )
            for item in original.refusals
        ]
        raise original from None


def read_write_token(
    origin: str,
    *,
    now: int,
    scope: WriteScope = "ops:write",
    minimum_remaining_seconds: int = 30,
) -> WriteToken | None:
    with _write_directory(scope=scope) as (directory, _):
        token = _read_write(directory, scope).get(origin)
    return (
        token
        if token is not None and token.expires_at > now + minimum_remaining_seconds
        else None
    )


def write_write_token(
    origin: str, token: WriteToken, *, scope: WriteScope = "ops:write"
) -> tuple[Path, ...]:
    """Persist a separate, non-refreshable grant. Caller holds login_lock."""
    with _write_directory(create=True, scope=scope) as (directory, tightened):
        if directory is None:
            raise _storage()
        tokens = _read_write(directory, scope)
        tokens[origin] = token
        _write_file(
            directory,
            write_token_path(scope).name,
            {key: asdict(value) for key, value in tokens.items()},
        )
        return tightened


def delete_write_token(
    origin: str, *, discard_invalid: bool = False, scope: WriteScope = "ops:write"
) -> bool:
    """Remove only this origin's grant. Caller holds login_lock."""
    with _write_directory(scope=scope) as (directory, _):
        try:
            tokens = _read_write(directory, scope)
        except RefusalError:
            if not discard_invalid or directory is None:
                raise
            # Logout removes a broken entry without following a symlink or
            # needing to parse credential material that cannot be trusted.
            os.unlink(write_token_path(scope).name, dir_fd=directory)
            os.fsync(directory)
            return True
        if directory is None or origin not in tokens:
            return False
        del tokens[origin]
        if tokens:
            _write_file(
                directory,
                write_token_path(scope).name,
                {key: asdict(value) for key, value in tokens.items()},
            )
        else:
            os.unlink(write_token_path(scope).name, dir_fd=directory)
            os.fsync(directory)
        return True
