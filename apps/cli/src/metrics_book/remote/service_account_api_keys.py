import os
import re
import stat
from contextlib import suppress
from dataclasses import replace
from datetime import datetime
from pathlib import Path

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Result
from metrics_book.remote import JsonObject
from metrics_book.remote.client import remote_client
from metrics_book.remote.config import resolve_origin
from metrics_book.remote.contracts import WireReply, operation_path, validate_request
from metrics_book.remote.display import cell
from metrics_book.remote.private_dir import open_private_dir
from metrics_book.remote.results import change_preview, remote_result
from metrics_book.remote.service_account_keys import (
    PREVIEW_NOTICE,
    ambiguous_write,
    validate_account_name,
)

_CREATE = "create_service_account_api_key"
_REVOKE = "revoke_service_account_api_key"
_PLACEHOLDER = "[one-time key saved privately]"


def _parameters(name: str, id: str | None = None) -> dict[str, str]:
    if (
        id is not None
        and re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", id) is None
    ):
        raise refuse(
            codes.USAGE,
            "Use the API key's lowercase UUID id, never its raw value.",
            field="id",
            suggestion="Use the id returned at creation or mb connections list.",
            exit_code=2,
        )
    return {"name": name, **({"id": id} if id is not None else {})}


def _storage() -> RefusalError:
    return refuse(
        codes.AUTH_STORAGE,
        "The output must be a new private file in a caller-owned 0700 directory "
        "outside git and projects, with no symlinks.",
        field="output",
        suggestion="Choose an absolute new path in a private directory "
        "outside the project.",
    )


def _uncertain(
    name: str, id: str | None, path: Path | None, origin: str, *, creating: bool
) -> Result:
    command = f"mb sa api-key revoke {name} --id {id}" if id else "mb connections list"
    command += f" --url {origin}"
    cleanup = (
        f" Keep output file {cell(str(path))} for inspection and cleanup."
        if path is not None
        else " No key was saved locally."
        if creating
        else ""
    )
    rule = (
        "The API key was created, saving failed, and revocation is unconfirmed."
        if creating and id is not None
        else f"The API-key {'create' if creating else 'revoke'} outcome is uncertain."
    )
    error = refuse(
        codes.AUTH_WRITE_UNCERTAIN,
        rule + " Do not retry automatically.",
        field="id",
        value=id,
        suggestion=f"Run {command} to inspect or revoke the key.{cleanup}",
    )
    return Result(
        refusals=tuple(error.refusals),
        details={"data": {"account": name, **({"id": id} if id else {})}},
    )


def _reservation_matches(directory: int, output: Path, descriptor: int) -> bool:
    try:
        current = os.stat(output.name, dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        return False
    reserved = os.fstat(descriptor)
    return (current.st_dev, current.st_ino) == (reserved.st_dev, reserved.st_ino)


def _persist(
    data: JsonObject, descriptor: int, metadata: dict[str, object], reply: WireReply
) -> Result | None:
    key, expiry = data["key"], data["expires_at"]
    if (
        not isinstance(key, str)
        or re.fullmatch(r"mb_sk_[A-Za-z0-9_-]{43}", key) is None
    ):
        return None
    if (
        not isinstance(expiry, str)
        or re.fullmatch(
            r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})",
            expiry,
        )
        is None
    ):
        return None
    try:
        datetime.fromisoformat(expiry)
    except ValueError:
        return None
    # No key bytes enter any result, exception message or credential store.
    with os.fdopen(os.dup(descriptor), "w", encoding="utf-8") as output:
        output.write(key + "\n")
        output.flush()
        os.fsync(output.fileno())
    return remote_result(
        {**metadata, "id": data["id"], "expires_at": expiry},
        status_code=reply.status_code,
        request_id=reply.request_id,
        sensitive_values=(key,),
    )


def create_api_key(
    name: str,
    output: Path,
    *,
    expires_in_days: int | None,
    url: str | None,
    dry_run: bool,
) -> Result:
    validate_account_name(name)
    parameters = _parameters(name)
    body: JsonObject | None = (
        None if expires_in_days is None else {"expires_in_days": expires_in_days}
    )
    validate_request(_CREATE, body=body)
    if not output.is_absolute() or ".." in output.parts or "\x00" in str(output):
        raise refuse(
            codes.USAGE,
            "--output requires an absolute private file path, never -.",
            field="output",
            suggestion="Pass --output /absolute/private/directory/token.",
            exit_code=2,
        )
    target = resolve_origin(url) + operation_path(_CREATE, parameters)
    metadata: dict[str, object] = {
        "account": name,
        "output_file": str(output),
        "environment_variable": "MB_API_KEY",
    }
    if dry_run:
        preview = change_preview(
            target,
            None,
            {**metadata, "key": _PLACEHOLDER, "expires_in_days": expires_in_days},
            changed=(str(output),),
        )
        preview.details["notice"] = PREVIEW_NOTICE
        return preview
    client = remote_client(url)
    with open_private_dir(output, create=True) as (directory, _):
        info = os.fstat(directory)
        if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise _storage()
        try:
            descriptor = os.open(
                output.name,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                0o600,
                dir_fd=directory,
            )
        except OSError:
            raise _storage() from None
        try:
            try:
                os.fchmod(descriptor, 0o600)
            except OSError:
                raise _storage() from None
            try:
                reply = client.call(_CREATE, path_parameters=parameters, body=body)
            except RefusalError as error:
                if ambiguous_write(error, client):
                    return _uncertain(name, None, None, client.origin, creating=True)
                raise
            data = reply.data
            if not isinstance(data, dict) or not isinstance(data["id"], str):
                raise TypeError("Validated API key reply must be an object with id")
            id = data["id"]
            try:
                _parameters(name, id)
            except RefusalError:
                return _uncertain(name, None, None, client.origin, creating=True)
            result = None
            malformed = False
            try:
                if _reservation_matches(directory, output, descriptor):
                    result = _persist(data, descriptor, metadata, reply)
                    malformed = result is None
                if result is not None:
                    os.fsync(directory)
            except OSError:
                result = None
            if result is None:
                # Refresh would also need to write credentials.json on the failed disk.
                if client.credential is not None:
                    client.credential = replace(client.credential, expires_at=None)
                try:
                    client.revoke_unsaved_api_key(name, id)
                except RefusalError:
                    partial = (
                        output
                        if _reservation_matches(directory, output, descriptor)
                        and os.fstat(descriptor).st_size > 0
                        else None
                    )
                    return _uncertain(name, id, partial, client.origin, creating=True)
                if _reservation_matches(directory, output, descriptor):
                    with suppress(FileNotFoundError):
                        os.unlink(output.name, dir_fd=directory)
                raise refuse(
                    codes.REMOTE_PROTOCOL if malformed else codes.AUTH_STORAGE,
                    "The API reply was malformed; the key's revocation was confirmed."
                    if malformed
                    else "Saving failed; the key's revocation was confirmed.",
                    field="response" if malformed else "output",
                    value=None if malformed else cell(str(output)),
                    suggestion="Check deployment and CLI versions before trying again."
                    if malformed
                    else "Choose a writable private output path and create a new key.",
                ) from None
            return replace(result, changed=(str(output),))
        finally:
            try:
                if os.fstat(descriptor).st_size == 0 and _reservation_matches(
                    directory, output, descriptor
                ):
                    with suppress(FileNotFoundError):
                        os.unlink(output.name, dir_fd=directory)
            finally:
                os.close(descriptor)


def revoke_api_key(name: str, id: str, *, url: str | None, dry_run: bool) -> Result:
    validate_account_name(name)
    origin = resolve_origin(url)
    parameters = _parameters(name, id)
    target = origin + operation_path(_REVOKE, parameters)
    if dry_run:
        preview = change_preview(
            target,
            {"account": name, "id": id, "key": _PLACEHOLDER},
            {"account": name, "id": id, "revoked": True},
        )
        preview.details["notice"] = PREVIEW_NOTICE
        return preview
    client = remote_client(url)
    try:
        reply = client.call(_REVOKE, path_parameters=parameters)
    except RefusalError as error:
        if ambiguous_write(error, client):
            return _uncertain(name, id, None, client.origin, creating=False)
        raise
    return remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )
