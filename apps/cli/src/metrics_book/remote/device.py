import os
import re
import shutil
import subprocess
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from email.utils import parsedate_to_datetime
from threading import Thread

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Result, emit
from metrics_book.remote.authentication import parse_token_reply
from metrics_book.remote.config import resolve_origin
from metrics_book.remote.display import cell
from metrics_book.remote.results import change_preview, remote_refusal
from metrics_book.remote.store import (
    WRITE_SCOPES,
    LoginToken,
    WriteScope,
    WriteToken,
    credentials_path,
    delete_login,
    delete_write_token,
    login_lock,
    ops_write_path,
    read_login,
    read_write_token,
    write_login,
    write_token_path,
    write_write_token,
)
from metrics_book.remote.transport import Transport


@dataclass(frozen=True)
class DeviceChallenge:
    device_code: str = field(repr=False)
    user_code: str
    verification_uri: str
    expires_in: int
    interval: int


def _failure(origin: str, code: str, rule: str) -> RefusalError:
    return refuse(
        code, rule, field="device_login", suggestion=f"Run mb login --url {origin}."
    )


def login_scope(scopes: str | None) -> str:
    scope = "metrics:read offline_access"
    if scopes is not None:
        requested = set(scopes.replace(",", " ").split())
        granted = requested & set(WRITE_SCOPES)
        if (
            not requested
            or requested - {"metrics:read", "offline_access", *WRITE_SCOPES}
            or len(granted) > 1
        ):
            raise refuse(
                codes.USAGE,
                "Request ops:write, access:write, secrets:read or limits:write "
                "separately.",
                field="scopes",
                suggestion="Run mb login --scopes ops:write.",
                exit_code=2,
            )
        if granted:
            scope = f"metrics:read {granted.pop()}"
    return scope


def begin_login(origin: str, *, scopes: str | None = None) -> DeviceChallenge:
    scope = login_scope(scopes)
    reply = Transport(origin).request(
        "POST",
        "/api/auth/device/code",
        json_body={
            "client_id": "mb-cli",
            "scope": scope,
            "resource": origin + "/api/v1",
        },
    )
    if reply.status_code >= 400:
        raise remote_refusal(reply.status_code, reply.data, request_id=reply.request_id)
    data = reply.data
    if isinstance(data, dict):
        code, user, uri, expires = (
            data.get(name)
            for name in ("device_code", "user_code", "verification_uri", "expires_in")
        )
        interval = data.get("interval", 5)
        if (
            isinstance(code, str)
            and code
            and isinstance(user, str)
            and re.fullmatch(r"[A-Z0-9-]{4,16}", user)
            and uri == origin + "/device"
            and type(expires) is int
            and 0 < expires <= 1800
            and type(interval) is int
            and interval > 0
        ):
            return DeviceChallenge(code, user, uri, expires, interval)
    raise _failure(
        origin,
        codes.REMOTE_PROTOCOL,
        "The device challenge is invalid or names a foreign verification URL.",
    )


def _retry_delay(value: str | None, interval: float) -> float:
    if value is None:
        return interval
    try:
        seconds = (
            float(value)
            if value.isdecimal()
            else parsedate_to_datetime(value).timestamp() - time.time()
        )
    except (ValueError, TypeError, OverflowError):
        return interval
    return max(interval, min(60, seconds))


def poll_login(
    origin: str,
    challenge: DeviceChallenge,
    *,
    refreshable: bool = True,
    write_scope: WriteScope = "ops:write",
    clock: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
) -> LoginToken:
    deadline = clock() + challenge.expires_in
    interval = float(challenge.interval)
    delay = interval
    transport = Transport(origin)
    timeout = _failure(
        origin, codes.AUTH_TIMEOUT, "The device approval deadline has expired."
    )
    while True:
        next_poll = clock() + delay
        while clock() < min(next_poll, deadline):
            sleep(min(next_poll, deadline) - clock())
        if clock() >= deadline:
            raise timeout
        try:
            reply = transport.request(
                "POST",
                "/api/auth/oauth2/token",
                form={
                    "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
                    "client_id": "mb-cli",
                    "device_code": challenge.device_code,
                    "resource": origin + "/api/v1",
                },
                sensitive_values=(challenge.device_code,),
                timeout=deadline - clock(),
            )
        except RefusalError:
            if clock() >= deadline:
                raise timeout from None
            raise
        received = int(time.time())
        if clock() >= deadline:
            raise timeout
        delay = interval
        if reply.status_code == 429:
            delay = _retry_delay(reply.retry_after, interval)
            continue
        if reply.status_code == 200:
            token = parse_token_reply(
                reply,
                device=refreshable,
                now=received,
                sensitive_values=(challenge.device_code,),
            )
            if not refreshable and (
                set(token.scope.split()) != {"metrics:read", write_scope}
                or token.expires_at > received + 3600
            ):
                raise _failure(
                    origin,
                    codes.REMOTE_PROTOCOL,
                    f"This grant requires {write_scope} and lasts at most one hour.",
                )
            return token
        error = reply.data.get("error") if isinstance(reply.data, dict) else None
        if reply.status_code == 400:
            if error == "authorization_pending":
                continue
            if error == "slow_down":
                interval += 5
                delay = interval
                continue
            failures = {
                "access_denied": codes.AUTH_DENIED,
                "expired_token": codes.AUTH_TIMEOUT,
                "invalid_grant": codes.AUTH_EXPIRED,
            }
            if isinstance(error, str) and error in failures:
                raise _failure(
                    origin,
                    failures[error],
                    "The device approval was denied or has ended.",
                )
        raise remote_refusal(
            reply.status_code,
            reply.data,
            sensitive_values=(challenge.device_code,),
            request_id=reply.request_id,
        )


def announce(challenge: DeviceChallenge, *, web: bool) -> None:
    print(
        f"Code: {cell(challenge.user_code)}\nURL: {cell(challenge.verification_uri)}",
        file=sys.stderr,
        flush=True,
    )
    if web:
        name = (
            "open"
            if sys.platform == "darwin"
            else "xdg-open"
            if sys.platform == "linux"
            and (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"))
            else None
        )
        opener = shutil.which(name) if name else None
        opened = False
        if opener:
            try:
                browser = subprocess.Popen(
                    [opener, challenge.verification_uri],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    start_new_session=True,
                )
                opened = browser.wait(timeout=5) == 0
            except subprocess.TimeoutExpired:
                # Reap the detached opener without delaying device polling.
                Thread(target=browser.wait, daemon=True).start()
                print(
                    "The browser did not confirm within 5 seconds; "
                    "continuing device approval. Open the URL shown above if needed.",
                    file=sys.stderr,
                    flush=True,
                )
                return
            except OSError:
                opened = False
        if not opened:
            print(
                "Could not open the browser; open the URL shown above.",
                file=sys.stderr,
                flush=True,
            )


def login_metadata(origin: str, login: LoginToken) -> dict[str, object]:
    return {
        "origin": origin,
        "source": "device",
        "expires_at": login.expires_at,
        "storage_path": str(credentials_path()),
        "scope": login.scope,
    }


def _environment_note(origin: str) -> str:
    names = [
        name
        for name in ("MB_API_KEY", "MB_CLIENT_ID", "MB_PRIVATE_KEY_FILE")
        if name in os.environ
    ]
    if not names:
        return ""
    settings = ", ".join(names)
    try:
        bound = resolve_origin(os.environ.get("MB_URL", ""))
    except RefusalError:
        return (
            "Environment credential settings require a valid MB_URL; "
            f"commands refuse until you unset {settings}."
        )
    if bound != origin:
        return (
            f"Environment credential settings are bound to {bound} via MB_URL; "
            f"commands for {origin} refuse until you unset {settings}."
        )
    return f"Environment credential settings remain higher priority: {settings}."


def _stored(scope: WriteScope) -> bool:
    path = write_token_path(scope)
    return path.exists() or path.is_symlink()


def _preview(origin: str, *, remove: bool) -> Result:
    previous = read_login(origin)
    before = (
        None
        if previous is None
        else {**login_metadata(origin, previous), "credential": "[redacted]"}
    )
    grants: dict[str, object] = {}
    if ops_write_path().exists() or ops_write_path().is_symlink():
        grants["ops_write_grant"] = {
            "storage_path": str(ops_write_path()),
            "credential": "[redacted]",
        }
    others: tuple[tuple[WriteScope, str], ...] = (
        ("access:write", "access_write_grant"),
        ("secrets:read", "secrets_read_grant"),
        ("limits:write", "limits_write_grant"),
    )
    for scope, name in others:
        if _stored(scope):
            grants[name] = {"credential": "[redacted]"}
    if grants:
        before = {"read_login": before, **grants}
    after = (
        None
        if remove
        else {
            "origin": origin,
            "source": "device",
            "storage_path": str(credentials_path()),
            "expires_at": "[server determined]",
            "credential": "[redacted]",
        }
    )
    result = change_preview(
        "device_login",
        before,
        after,
        changed=(
            str(credentials_path()),
            str(ops_write_path()),
            str(write_token_path("access:write")),
            str(write_token_path("secrets:read")),
            str(write_token_path("limits:write")),
        ),
    )
    result.details["write_grant_path"] = str(ops_write_path())
    result.details["access_write_grant_path"] = str(write_token_path("access:write"))
    result.details["secrets_read_grant_path"] = str(write_token_path("secrets:read"))
    result.details["limits_write_grant_path"] = str(write_token_path("limits:write"))
    return result


def perform_login(
    url: str | None, *, web: bool, dry_run: bool, scopes: str | None = None
) -> Result:
    scope = login_scope(scopes)
    origin = resolve_origin(url)
    write_scope = next((each for each in WRITE_SCOPES if each in scope.split()), None)
    path = write_token_path(write_scope) if write_scope else credentials_path()
    if write_scope:
        _write_preflight(origin, write_scope)
    if dry_run:
        return change_preview(
            "device_login",
            None,
            {
                "origin": origin,
                "scope": scope,
                "storage_path": str(path),
                "credential": "[redacted]",
                "expires_at": "[server determined]",
            },
            changed=(str(path),),
        )
    if write_scope:
        return _write_grant(origin, web=web, scopes=scopes, write_scope=write_scope)
    login = None
    try:
        challenge = begin_login(origin, scopes=scopes)
        announce(challenge, web=web)
        login = poll_login(origin, challenge)
        with login_lock(origin) as lock_tightened:
            write_tightened = write_login(origin, login)
    except KeyboardInterrupt:
        current = read_login(origin)
        saved = login is not None and current == login
        state = (
            "The new device login is stored."
            if saved
            else "An existing device login remains stored."
            if current is not None
            else "No device login is stored."
        )
        error = _failure(
            origin,
            codes.AUTH_INTERRUPTED,
            "Device login was interrupted. " + state,
        )
        error.details.update(
            data=None if current is None else login_metadata(origin, current),
            new_login_stored=saved,
        )
        raise error from None
    return Result(
        changed=(str(credentials_path()),),
        details={
            "data": login_metadata(origin, login),
            "tightened_paths": list(
                dict.fromkeys(map(str, (*lock_tightened, *write_tightened)))
            ),
            "note": _environment_note(origin),
        },
    )


def _write_preflight(origin: str, write_scope: WriteScope) -> None:
    if read_login(origin) is None:
        raise _failure(
            origin,
            codes.AUTH_MISSING,
            f"A grant of {write_scope} requires a read login on this origin first.",
        )
    read_write_token(origin, now=int(time.time()), scope=write_scope)


def _write_grant(
    origin: str, *, web: bool, scopes: str | None, write_scope: WriteScope
) -> Result:
    with login_lock(origin):
        _write_preflight(origin, write_scope)
    try:
        challenge = begin_login(origin, scopes=scopes)
        announce(challenge, web=web)
        token = poll_login(
            origin, challenge, refreshable=False, write_scope=write_scope
        )
        with login_lock(origin) as tightened:
            _write_preflight(origin, write_scope)
            paths = write_write_token(
                origin,
                WriteToken(token.access_token, token.expires_at, token.scope),
                scope=write_scope,
            )
    except KeyboardInterrupt:
        raise _failure(
            origin,
            codes.AUTH_INTERRUPTED,
            "The approval was interrupted; inspect local auth status.",
        ) from None
    return Result(
        changed=(str(write_token_path(write_scope)),),
        details={
            "data": {
                "origin": origin,
                "source": "device",
                "scope": token.scope,
                "expires_at": token.expires_at,
                "storage_path": str(write_token_path(write_scope)),
            },
            "tightened_paths": list(map(str, (*tightened, *paths))),
            "note": _environment_note(origin),
        },
    )


def perform_logout(url: str | None, *, dry_run: bool) -> Result:
    origin = resolve_origin(url)
    if dry_run:
        if read_login(origin) is None and not any(map(_stored, WRITE_SCOPES)):
            raise _failure(
                origin,
                codes.AUTH_MISSING,
                "There is no stored device login for this deployment.",
            )
        return _preview(origin, remove=True)
    with login_lock(origin) as tightened:
        removed = [
            scope
            for scope in WRITE_SCOPES
            if delete_write_token(origin, discard_invalid=True, scope=scope)
        ]
        if not delete_login(origin) and not removed:
            raise _failure(
                origin,
                codes.AUTH_MISSING,
                "There is no stored device login for this deployment.",
            )
    return Result(
        changed=(
            str(credentials_path()),
            *(str(write_token_path(scope)) for scope in removed),
        ),
        details={
            "data": {"origin": origin, "storage_path": str(credentials_path())},
            "tightened_paths": list(map(str, tightened)),
            "note": (
                "Removed locally. Copies of access or refresh tokens keep working "
                "until the server connection is revoked or the approving session ends. "
                + _environment_note(origin)
            ).rstrip(),
        },
    )


def emit_auth(name: str, result: Result, *, json_output: bool) -> None:
    data = result.details.get("data")
    text = (
        "\n".join(
            f"{key}: {cell(value)}"
            for key, value in data.items()
            if isinstance(value, (str, int, bool))
        )
        if isinstance(data, dict)
        else str(result.details.get("diff", ""))
    )
    note = result.details.get("note")
    if isinstance(note, str) and note:
        text += "\n" + note
    emit(name, result, json_output=json_output, text=text)
