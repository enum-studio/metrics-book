import os
import re
from contextlib import suppress
from dataclasses import replace
from pathlib import Path

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Result
from metrics_book.remote.authentication import (
    access_credential,
    credential_source,
)
from metrics_book.remote.client import ApiClient
from metrics_book.remote.config import resolve_origin
from metrics_book.remote.display import cell
from metrics_book.remote.key_material import (
    default_key_path,
    generate_key,
    write_private_key,
)
from metrics_book.remote.private_dir import open_private_dir
from metrics_book.remote.results import change_preview, remote_result

PREVIEW_NOTICE = "Server authorization and capacity were not checked."


def _target(origin: str, name: str) -> str:
    return f"{origin}/api/v1/admin/service-accounts/{name}/keys"


def _uncertain(name: str, kid: str, origin: str, path: Path | None = None) -> Result:
    data = {"account": name, "kid": kid}
    if path is not None:
        data["private_key_file"] = str(path)
    suggestion = (
        f"Run mb connections list --url {origin} to inspect, "
        f"then mb sa revoke {name} --kid {kid} --url {origin}"
    )
    suggestion += (
        f" if needed. Keep private key file {cell(str(path))}; "
        "do not repeat keygen automatically."
        if path is not None
        else " again if the key is still live."
    )
    error = refuse(
        codes.AUTH_WRITE_UNCERTAIN,
        "The remote credential change may have completed; its outcome is uncertain.",
        field="kid",
        value=kid,
        suggestion=suggestion,
    )
    return Result(
        changed=() if path is None else (str(path),),
        refusals=tuple(error.refusals),
        details={"data": data},
    )


def ambiguous_write(error: RefusalError, client: ApiClient) -> bool:
    status = error.details.get("http_status")
    if (
        error.refusals[0].code not in (codes.REMOTE_PROTOCOL, codes.REMOTE_REDIRECT)
        and isinstance(status, int)
        and 400 <= status < 500
    ):
        return False
    return bool(
        error.details.get(
            "request_may_have_reached_server",
            client.transport.last_request_may_have_reached_server,
        )
    )


def validate_account_name(name: str) -> None:
    if re.fullmatch(r"[a-z][a-z0-9_]{0,63}", name) is None:
        raise refuse(
            codes.USAGE,
            "A service account is named in snake_case and matches "
            "^[a-z][a-z0-9_]{0,63}$.",
            field="name",
            value=cell(name),
            suggestion="Use a declared lowercase name, like agent_readonly, "
            "at most 64 characters.",
            exit_code=2,
        )


def create_key(
    name: str, *, url: str | None, private_key_file: Path | None, dry_run: bool
) -> Result:
    validate_account_name(name)
    origin = resolve_origin(url)
    target = _target(origin, name)
    if dry_run:
        preview_path = (
            str(private_key_file)
            if private_key_file is not None
            else str(
                default_key_path(origin, name, "new-thumbprint").with_name(
                    f"{name}-<new-thumbprint>.json"
                )
            )
        )
        preview = change_preview(
            target,
            None,
            {
                "account": name,
                "kid": "<new-thumbprint>",
                "public_upload": "public_jwk only",
                "private_key_file": preview_path,
            },
            changed=(preview_path,),
        )
        preview.details["notice"] = PREVIEW_NOTICE
        return preview
    client = ApiClient(origin)
    if credential_source(origin) == "device":
        access_credential(origin, area="credential")
    key = generate_key()
    path = private_key_file or default_key_path(origin, name, key.kid)
    # Save and fsync the private half before any public half can be published.
    tightened = write_private_key(path, key)
    client._sensitive_values = (*client._sensitive_values, str(key.private_jwk["d"]))
    with open_private_dir(path, create=False) as (directory, _):
        try:
            reply = client.call(
                "add_service_account_key",
                path_parameters={"name": name},
                body=key.public_jwk,
            )
        except RefusalError as error:
            if ambiguous_write(error, client):
                return _uncertain(name, key.kid, origin, path)
            # A missing new file must not mask the server's refusal.
            with suppress(FileNotFoundError):
                os.unlink(path.name, dir_fd=directory)
            raise
    data = reply.data
    if not isinstance(data, dict):
        raise TypeError("Validated key reply must be an object")
    result = remote_result(
        {
            "account": name,
            "client_id": f"sa:{name}",
            "kid": key.kid,
            "algorithm": key.algorithm,
            "created_at": data["created_at"],
            "expires_at": data["expires_at"],
            "private_key_file": str(path),
        },
        status_code=reply.status_code,
        request_id=reply.request_id,
    )
    result.details.update(
        changes=[{"target": target, "operation": "add_service_account_key"}],
        tightened_paths=list(map(str, tightened)),
        environment={"MB_CLIENT_ID": f"sa:{name}", "MB_PRIVATE_KEY_FILE": str(path)},
    )
    return replace(result, changed=(str(path),))


def revoke_key(name: str, kid: str, *, url: str | None, dry_run: bool) -> Result:
    validate_account_name(name)
    origin = resolve_origin(url)
    target = f"{_target(origin, name)}/{kid}"
    if dry_run:
        preview = change_preview(
            target,
            {"account": name, "kid": kid, "public_key": "uploaded"},
            {"account": name, "kid": kid, "revoked": True},
        )
        preview.details["notice"] = PREVIEW_NOTICE
        return preview
    client = ApiClient(origin)
    try:
        reply = client.call(
            "revoke_service_account_key", path_parameters={"name": name, "kid": kid}
        )
    except RefusalError as error:
        if ambiguous_write(error, client):
            return _uncertain(name, kid, origin)
        raise
    data = reply.data
    if not isinstance(data, dict):
        raise TypeError("Validated revoke reply must be an object")
    result = remote_result(
        {"account": name, "kid": kid, "revoked_at": data["revoked_at"]},
        status_code=reply.status_code,
        request_id=reply.request_id,
    )
    result.details["changes"] = [
        {"target": target, "operation": "revoke_service_account_key"}
    ]
    return result


def key_text(result: Result) -> str:
    if not result.ok:
        return ""
    if result.details.get("dry_run"):
        lines = str(result.details["diff"]).splitlines()
        return str(result.details["notice"]) + "\n" + "\n".join(map(cell, lines))
    data = result.details["data"]
    if not isinstance(data, dict):
        raise TypeError("Key metadata must be an object")
    rows = [f"{name}: {cell(str(value))}" for name, value in data.items()]
    environment = result.details.get("environment")
    if isinstance(environment, dict):
        rows.extend(
            f"{name}: {cell(str(value))}" for name, value in environment.items()
        )
    return "\n".join(rows)
