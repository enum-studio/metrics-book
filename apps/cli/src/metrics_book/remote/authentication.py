import os
import re
import time
from contextlib import suppress
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.remote.config import environment_origin
from metrics_book.remote.contracts import WireReply
from metrics_book.remote.key_material import client_assertion, read_private_key
from metrics_book.remote.results import credential_forms, remote_refusal
from metrics_book.remote.store import (
    LoginToken,
    WriteScope,
    delete_login,
    login_lock,
    login_store_exists,
    read_login,
    read_write_token,
    write_login,
)
from metrics_book.remote.transport import Transport, normalize_origin
from metrics_book.secrets.redact import written_forms

type Source = Literal["api_key", "key_pair", "device", "anonymous"]


@dataclass(frozen=True)
class Credential:
    source: Source
    bearer: str | None = field(repr=False)
    expires_at: int | None
    tightened_paths: tuple[str, ...] = ()
    sensitive_values: tuple[str, ...] = field(default=(), repr=False)
    redaction_forms: tuple[str, ...] = field(init=False, repr=False)

    def __post_init__(self) -> None:
        forms = {
            written
            for form in credential_forms(self.sensitive_values)
            for written in written_forms(form)
        }
        object.__setattr__(self, "redaction_forms", tuple(sorted(forms)))


def _configuration(field: str) -> RefusalError:
    return refuse(
        codes.AUTH_CONFIG,
        "The selected credential configuration must be complete and valid.",
        field=field,
        suggestion=f"Set {field} correctly or unset the selected credential settings.",
    )


def _environment_binding(origin: str) -> None:
    environment_url = os.environ.get("MB_URL")
    if not environment_url:
        raise refuse(
            codes.AUTH_CONFIG,
            "An environment credential requires its deployment in MB_URL.",
            field="MB_URL",
            suggestion=(
                "Set MB_URL to the credential's deployment or unset the credential."
            ),
        )
    bound_origin = environment_origin(environment_url)
    if origin != bound_origin:
        raise refuse(
            codes.AUTH_CONFIG,
            "An environment credential is bound to MB_URL's deployment.",
            field="--url",
            suggestion=(
                f"Use --url {bound_origin} or omit --url, "
                "or unset the environment credential."
            ),
        )


def _source(origin: str) -> Source:
    """Select the credential source; an environment one must be bound to origin."""
    source = _configured_source()
    if source != "device":
        _environment_binding(origin)
    return source


def _configured_source() -> Source:
    if "MB_API_KEY" in os.environ:
        if not re.fullmatch(r"mb_sk_[A-Za-z0-9_-]{43}", os.environ["MB_API_KEY"]):
            raise _configuration("MB_API_KEY")
        return "api_key"
    if "MB_CLIENT_ID" in os.environ or "MB_PRIVATE_KEY_FILE" in os.environ:
        for name in ("MB_CLIENT_ID", "MB_PRIVATE_KEY_FILE"):
            if not os.environ.get(name):
                raise _configuration(name)
        if not re.fullmatch(r"sa:[a-z][a-z0-9_]{0,63}", os.environ["MB_CLIENT_ID"]):
            raise _configuration("MB_CLIENT_ID")
        if not Path(os.environ["MB_PRIVATE_KEY_FILE"]).is_absolute():
            raise _configuration("MB_PRIVATE_KEY_FILE")
        return "key_pair"
    return "device"


def login_required(origin: str, code: str = codes.AUTH_EXPIRED) -> RefusalError:
    return refuse(
        code,
        "A current device login is required for this deployment.",
        field="credentials",
        suggestion=f"Run mb login --url {origin}.",
    )


def credential_source(origin: str) -> Source:
    origin = normalize_origin(origin)
    source = _source(origin)
    if source == "device" and read_login(origin) is None:
        raise login_required(origin, codes.AUTH_MISSING)
    return source


def _tokens(
    reply: WireReply,
    *,
    device: bool,
    now: int,
    sensitive_values: tuple[str, ...] = (),
) -> LoginToken:
    data = reply.data
    reply_secrets = (
        tuple(
            value
            for value in (data.get("access_token"), data.get("refresh_token"))
            if isinstance(value, str) and value
        )
        if isinstance(data, dict)
        else ()
    )
    all_sensitive = (*sensitive_values, *reply_secrets)
    if isinstance(data, dict):
        token_type = data.get("token_type")
        access, refresh, expires, scope = (
            data.get(name)
            for name in ("access_token", "refresh_token", "expires_in", "scope")
        )
        if (
            isinstance(access, str)
            and access
            and access.isascii()
            and not any(c.isspace() or not c.isprintable() for c in access)
            and isinstance(token_type, str)
            and token_type.lower() == "bearer"
            and type(expires) is int
            and expires > 0
            and isinstance(scope, str)
            and "metrics:read" in scope.split()
            and (
                (device and isinstance(refresh, str) and bool(refresh))
                or (not device and "refresh_token" not in data)
            )
        ):
            return LoginToken(
                access,
                refresh if isinstance(refresh, str) else "",
                now + expires,
                scope,
            )
    error = refuse(
        codes.REMOTE_PROTOCOL,
        "The token endpoint returned an unusable token reply.",
        field="response",
        suggestion="Check the CLI and deployment versions, then sign in again.",
    )
    error.details.update(
        remote_refusal(
            reply.status_code,
            data,
            sensitive_values=all_sensitive,
            request_id=reply.request_id,
        ).details
    )
    raise error


def resolve_credential(
    origin: str, *, now: int | None = None, allow_anonymous: bool = False
) -> Credential:
    origin = normalize_origin(origin)
    source = _source(origin)

    def received_at() -> int:
        return int(time.time()) if now is None else now

    if source == "api_key":
        api_key = os.environ["MB_API_KEY"]
        return Credential(source, api_key, None, sensitive_values=(api_key,))
    transport = Transport(origin)
    if source == "key_pair":
        client_id = os.environ["MB_CLIENT_ID"]
        key = read_private_key(Path(os.environ["MB_PRIVATE_KEY_FILE"]))
        assertion = client_assertion(
            key,
            client_id,
            origin + "/api/auth/oauth2/token",
            now=received_at(),
        )
        reply = transport.request(
            "POST",
            "/api/auth/oauth2/token",
            form={
                "grant_type": "client_credentials",
                "client_id": client_id,
                "client_assertion_type": (
                    "urn:ietf:params:oauth:client-assertion-type:jwt-bearer"
                ),
                "client_assertion": assertion,
                "scope": "metrics:read",
                "resource": origin + "/api/v1",
            },
            sensitive_values=(str(key.private_jwk["d"]),),
        )
        if reply.status_code >= 400:
            raise remote_refusal(
                reply.status_code,
                reply.data,
                sensitive_values=(assertion, str(key.private_jwk["d"])),
                request_id=reply.request_id,
            )
        token = _tokens(
            reply,
            device=False,
            now=received_at(),
            sensitive_values=(assertion, str(key.private_jwk["d"])),
        )
        return Credential(
            source,
            token.access_token,
            token.expires_at,
            sensitive_values=(
                assertion,
                str(key.private_jwk["d"]),
                token.access_token,
            ),
        )
    if allow_anonymous and (not login_store_exists() or read_login(origin) is None):
        return Credential("anonymous", None, None)
    with login_lock(origin) as tightened:
        login = read_login(origin)
        if login is None and allow_anonymous:
            return Credential("anonymous", None, None, tuple(map(str, tightened)))
        if login is None:
            raise login_required(origin, codes.AUTH_MISSING)
        paths = tuple(map(str, tightened))
        if login.expires_at > received_at() + 30:
            return Credential(
                source,
                login.access_token,
                login.expires_at,
                paths,
                (login.access_token, login.refresh_token),
            )
        try:
            refresh_may_have_reached_server = False
            reply = transport.request(
                "POST",
                "/api/auth/oauth2/token",
                form={
                    "grant_type": "refresh_token",
                    "client_id": "mb-cli",
                    "refresh_token": login.refresh_token,
                    "resource": origin + "/api/v1",
                },
                sensitive_values=(login.access_token, login.refresh_token),
            )
            refresh_may_have_reached_server = True
            if reply.status_code >= 400:
                raise remote_refusal(
                    reply.status_code,
                    reply.data,
                    sensitive_values=(login.access_token, login.refresh_token),
                    request_id=reply.request_id,
                )
            prior_values = (login.access_token, login.refresh_token)
            token = _tokens(
                reply,
                device=True,
                now=received_at(),
                sensitive_values=prior_values,
            )
            if token.refresh_token == login.refresh_token:
                error = refuse(
                    codes.REMOTE_PROTOCOL,
                    "The token endpoint did not rotate the refresh token.",
                    field="response",
                    suggestion="Sign in again before retrying this deployment.",
                )
                error.details.update(
                    remote_refusal(
                        reply.status_code,
                        reply.data,
                        sensitive_values=(
                            *prior_values,
                            token.access_token,
                            token.refresh_token,
                        ),
                        request_id=reply.request_id,
                    ).details
                )
                raise error
            paths += tuple(map(str, write_login(origin, token, select=False)))
            return Credential(
                source,
                token.access_token,
                token.expires_at,
                paths,
                (
                    login.access_token,
                    login.refresh_token,
                    token.access_token,
                    token.refresh_token,
                ),
            )
        except RefusalError as error:
            request_may_have_reached = error.details.get(
                "request_may_have_reached_server",
                refresh_may_have_reached_server
                or transport.last_request_may_have_reached_server,
            )
            if error.details.get("http_status") in (429, 503):
                error.details["tightened_paths"] = list(paths)
                raise
            if request_may_have_reached is False:
                error.details["tightened_paths"] = list(paths)
                raise
            _delete_after_refresh(origin)
            if error.refusals[0].code == codes.AUTH_STORAGE:
                error.details["tightened_paths"] = list(paths)
                raise
            expired = login_required(origin)
            expired.details.update(error.details)
            expired.details["tightened_paths"] = list(paths)
            raise expired from None
        except BaseException:
            if (
                refresh_may_have_reached_server
                or transport.last_request_may_have_reached_server
            ):
                _delete_after_refresh(origin)
            raise


def _delete_after_refresh(origin: str) -> None:
    # Preserve the refresh failure that made the local grant unsafe to reuse.
    with suppress(BaseException):
        delete_login(origin)


parse_token_reply = _tokens


def write_credential(origin: str) -> Credential | None:
    origin = normalize_origin(origin)
    if _source(origin) != "device":
        return None
    token = read_write_token(origin, now=int(time.time()))
    if token is None:
        return None
    return Credential(
        "device",
        token.access_token,
        token.expires_at,
        sensitive_values=(token.access_token,),
    )


def secrets_credential(origin: str) -> Credential:
    """The person's secrets:read grant: no other login reads the stack's secrets."""
    origin = normalize_origin(origin)
    if _source(origin) != "device":
        raise refuse(
            codes.ACCESS_PERSON_REQUIRED,
            "Reading the stack's secrets requires a person's own secrets:read grant.",
            field="credential",
            suggestion="Unset service credentials and sign in as a person.",
        )
    token = read_write_token(origin, now=int(time.time()), scope="secrets:read")
    if token is None:
        login = read_login(origin)
        raise refuse(
            codes.SECRETS_SCOPE_REQUIRED,
            "Reading the stack's secrets through mb requires secrets:read, "
            "which a person grants for at most one hour.",
            field="scope",
            value=login.scope if login else "",
            suggestion=f"mb login --scopes secrets:read --url {origin}",
        )
    return Credential(
        "device",
        token.access_token,
        token.expires_at,
        sensitive_values=(token.access_token,),
    )


def access_credential(
    origin: str,
    *,
    area: str = "access",
    scope: WriteScope = "access:write",
    minimum_remaining_seconds: int = 30,
) -> Credential:
    origin = normalize_origin(origin)
    if _source(origin) != "device":
        raise refuse(
            codes.ACCESS_PERSON_REQUIRED,
            f"{area.capitalize()} changes require a person's explicit write grant.",
            field="credential",
            suggestion="Unset service credentials and sign in as a person.",
        )
    token = read_write_token(
        origin,
        now=int(time.time()),
        scope=scope,
        minimum_remaining_seconds=minimum_remaining_seconds,
    )
    if token is None:
        login = read_login(origin)
        raise refuse(
            codes.ACCESS_SCOPE_REQUIRED,
            f"{area} changes require {scope}",
            field="scope",
            value=login.scope if login else "",
            suggestion=f"mb login --scopes {scope} --url {origin}",
        )
    return Credential(
        "device",
        token.access_token,
        token.expires_at,
        sensitive_values=(token.access_token,),
    )
