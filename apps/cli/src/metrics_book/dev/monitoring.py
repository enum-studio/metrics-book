"""Bootstrap throwaway development credentials through this checkout's dev API."""

import fcntl
import http.client
import ipaddress
import json
import os
import re
import secrets
import socket
import stat
import sys
import time
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager, suppress
from datetime import UTC, datetime
from pathlib import Path
from threading import Timer
from typing import Literal

import yaml

from metrics_book.dev import DevError
from metrics_book.dev.identity import derive_dev_identity
from metrics_book.dev.process import Executor
from metrics_book.dev.stack import Stack, local_docker_environment
from metrics_book.output.refusal import RefusalError
from metrics_book.project import ProjectError, parse_yaml, refuse_retired_assignments
from metrics_book.remote.key_material import generate_key, parse_private_jwk

MONITORING_ENV_FILE = Path(".metrics_book/state/dev/monitoring/monitoring.env")
PREVIEW_ENV_FILE = MONITORING_ENV_FILE.with_name("report_preview.env")
_PREVIEW_NAME = "REPORT_PREVIEW_PRIVATE_JWK="
_PREVIEW_API = (
    "preview_api: invalid API enrollment reply; "
    "check mb dev logs api and retry mb dev up."
)
_AUTH = "/api/auth/dev/sign-in"
_KEYS = "/api/v1/admin/service-accounts/monitoring/api-keys"
_METRICS = "/api/v1/ops/metrics"
PREVIEW_KEYS = "/api/v1/admin/service-accounts/report_preview/keys"
CONNECTIONS = "/api/v1/admin/connections"
_SIGN_OUT = "/api/auth/sign-out"
_LIMIT = 1024 * 1024
_DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
_KEY = re.compile(r"mb_sk_[A-Za-z0-9_-]{43}")
_UNCERTAIN = (
    "monitoring_write_uncertain: issuance or persistence is uncertain; "
    "POST /api/auth/dev/sign-in as dev admin, then GET "
    "/api/v1/admin/connections to list "
    "service_account_credentials for monitoring; DELETE "
    "/api/v1/admin/service-accounts/monitoring/api-keys/<id> for each live key, "
    "then remove "
    ".metrics_book/state/dev/monitoring/pending. Do not retry automatically."
)


def _storage() -> DevError:
    return DevError(
        "monitoring_storage: use current-user-owned regular 0600 files in "
        ".metrics_book/state/dev/monitoring, a private 0700 directory without symlinks."
    )


def check_declarations(root: Path) -> None:
    try:
        refuse_retired_assignments(root)
        accounts = yaml.safe_load((root / "access/service_accounts.yml").read_text())
    except (OSError, ValueError, RecursionError, yaml.YAMLError):
        raise DevError(
            "monitoring_declarations: restore valid development access declarations."
        ) from None
    if not isinstance(accounts, list) or not any(
        isinstance(account, dict)
        and account.get("name") == "monitoring"
        and account.get("roles") == ["monitoring"]
        and isinstance(account.get("credential_kinds"), list)
        and "api_key" in account["credential_kinds"]
        for account in accounts
    ):
        raise DevError(
            "monitoring_account: declare monitoring with only the monitoring role "
            "and api_key in git, with the access/policies/ops.yaml rule allowing "
            "monitoring read only when R.id == 'metrics', before bootstrap."
        )


def _loopback(stack: Stack) -> str:
    if stack.identity != derive_dev_identity(stack.root):
        raise DevError(
            "monitoring_origin: use this checkout's existing development Stack."
        )
    try:
        addresses = socket.getaddrinfo(
            "localhost", stack.identity.port, type=socket.SOCK_STREAM
        )
        ipv4 = [
            str(entry[4][0])
            for entry in addresses
            if entry[0] == socket.AF_INET and str(entry[4][0]) == "127.0.0.1"
        ]
        if not ipv4 or any(
            not ipaddress.ip_address(entry[4][0]).is_loopback for entry in addresses
        ):
            raise DevError(
                "monitoring_origin: localhost must resolve exclusively to loopback."
            )
    except (OSError, ValueError, TypeError, IndexError):
        raise DevError(
            "monitoring_origin: verify localhost loopback resolution before bootstrap."
        ) from None
    # Pin the verified address so DNS cannot change between checking and sending.
    return ipv4[0]


def _request(
    stack: Stack,
    address: str,
    method: Literal["GET", "POST"],
    path: str,
    *,
    cookie: str = "",
    key: str = "",
    payload: Mapping[str, object] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    if (method, path) not in {
        ("POST", _AUTH),
        ("POST", _KEYS),
        ("POST", _SIGN_OUT),
        ("GET", _METRICS),
        ("GET", CONNECTIONS),
        ("POST", PREVIEW_KEYS),
    }:
        raise DevError(
            "monitoring_path: only fixed development bootstrap endpoints are allowed."
        )
    headers = {"Host": f"localhost:{stack.identity.port}", "Origin": stack.url}
    if cookie:
        headers["Cookie"] = cookie
    if key:
        headers["Authorization"] = f"Bearer {key}"
    body = None
    if method == "POST":
        headers["Content-Type"] = "application/json"
        body = json.dumps(
            payload
            if payload is not None
            else {"email": "dev@metrics-book.test"}
            if path == _AUTH
            else {}
        )
    connection = http.client.HTTPConnection(address, stack.identity.port, timeout=5)
    deadline = time.monotonic() + 5

    wire: socket.socket | None = None

    def expire() -> None:
        if wire is not None:
            with suppress(OSError):
                wire.shutdown(socket.SHUT_RDWR)

    timer = Timer(5, expire)
    timer.start()
    try:
        # Retain the socket even when Connection: close transfers it to the
        # response, so the whole exchange has one deadline.
        connection.connect()
        wire = connection.sock
        if wire is None or time.monotonic() >= deadline:
            raise TimeoutError
        wire.settimeout(deadline - time.monotonic())
        # http.client has neither proxy discovery nor redirect handling.
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        content = bytearray()
        while not response.isclosed():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError
            wire.settimeout(remaining)
            chunk = response.read1(min(65536, _LIMIT + 1 - len(content)))
            content.extend(chunk)
            if len(content) > _LIMIT:
                raise DevError(
                    "monitoring_response: local API reply exceeds 1048576 bytes."
                )
            if not chunk:
                break
        return (
            response.status,
            dict((name.lower(), value) for name, value in response.getheaders()),
            bytes(content),
        )
    except (OSError, http.client.HTTPException, ValueError):
        raise DevError(
            "monitoring_transport: local API request failed; "
            "verify the development stack."
        ) from None
    finally:
        timer.cancel()
        connection.close()


@contextmanager
def _directory(root: Path) -> Iterator[int]:
    directory = os.open(root.anchor, _DIRECTORY)
    try:
        for part in root.parts[1:]:
            child = os.open(part, _DIRECTORY, dir_fd=directory)
            os.close(directory)
            directory = child
        for part in MONITORING_ENV_FILE.parts[:-1]:
            with suppress(FileExistsError):
                os.mkdir(part, 0o700, dir_fd=directory)
            child = os.open(part, _DIRECTORY, dir_fd=directory)
            info = os.fstat(child)
            if info.st_uid != os.getuid() or (
                stat.S_IMODE(info.st_mode) != 0o700
                if part == "monitoring"
                else info.st_mode & 0o022
            ):
                os.close(child)
                raise _storage()
            os.fsync(directory)
            os.close(directory)
            directory = child
        yield directory
    finally:
        os.close(directory)


def _file(directory: int, name: str, *, create: bool = False) -> int:
    descriptor = os.open(
        name,
        os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK | (os.O_CREAT if create else 0),
        0o600,
        dir_fd=directory,
    )
    info = os.fstat(descriptor)
    if (
        not stat.S_ISREG(info.st_mode)
        or info.st_uid != os.getuid()
        or stat.S_IMODE(info.st_mode) != 0o600
        or info.st_nlink != 1
        or info.st_size > _LIMIT
    ):
        os.close(descriptor)
        raise _storage()
    return descriptor


def _read(directory: int, name: str) -> str | None:
    try:
        descriptor = _file(directory, name)
    except FileNotFoundError:
        return None
    with os.fdopen(descriptor, encoding="utf-8", newline="") as file:
        return file.read(_LIMIT + 1)


def _replace(directory: int, name: str, content: str) -> None:
    temporary = f".write-{secrets.token_hex(16)}"
    descriptor = os.open(
        temporary,
        os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
        0o600,
        dir_fd=directory,
    )
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as file:
            file.write(content)
            file.flush()
            os.fsync(file.fileno())
            reserved = os.fstat(file.fileno())
        current = os.stat(temporary, dir_fd=directory, follow_symlinks=False)
        if (current.st_dev, current.st_ino) != (reserved.st_dev, reserved.st_ino):
            raise _storage()
        # Refuse an unsafe destination rather than replacing someone else's file.
        _read(directory, name)
        os.replace(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
        os.fsync(directory)
    finally:
        with suppress(FileNotFoundError):
            os.unlink(temporary, dir_fd=directory)


def _scrape(stack: Stack, address: str, key: str) -> bool:
    status, headers, body = _request(stack, address, "GET", _METRICS, key=key)
    if status == 401:
        return False
    if (
        status != 200
        or not headers.get("content-type", "").startswith("text/plain")
        or b"# TYPE metrics_book_" not in body
    ):
        raise DevError(
            "monitoring_scrape: authorized scrape failed; no replacement key issued."
        )
    return True


def _is_session_cookie(cookie: str, port: int) -> bool:
    # Over plain http Better Auth names the cookie for the stack's public port;
    # [0-9] keeps non-ASCII digits out and the port pins this stack's own name.
    match = re.match(r"better-auth(?:-([0-9]+))?\.session_token=", cookie)
    return match is not None and match.group(1) in (None, str(port))


def _provision(
    stack: Stack,
    address: str,
    directory: int,
    with_session: Callable[[Stack, str, int, str], None],
) -> None:
    # The server registers this route only with both auth locks and a loopback
    # public origin. A cached scrape never bypasses that live check.
    status, headers, _ = _request(stack, address, "POST", _AUTH)
    cookie = headers.get("set-cookie", "").partition(";")[0]
    if status != 200 or not _is_session_cookie(cookie, stack.identity.port):
        raise DevError(
            "monitoring_dev_auth: both auth locks and the declared dev admin "
            "must permit development sign-in."
        )
    try:
        with_session(stack, address, directory, cookie)
    finally:
        # Recovery instructions for an uncertain write take precedence over logout.
        failing = sys.exception() is not None
        try:
            status, _, _ = _request(stack, address, "POST", _SIGN_OUT, cookie=cookie)
            if status != 200:
                raise DevError(
                    "monitoring_sign_out: could not end the development session."
                )
        except DevError:
            if not failing:
                raise


def _with_session(stack: Stack, address: str, directory: int, cookie: str) -> None:
    if _read(directory, "pending") is not None:
        raise DevError(_UNCERTAIN)
    previous = _read(directory, "monitoring.env")
    gatus = secrets.token_hex(32)
    if previous is not None:
        values = dict(line.split("=", 1) for line in previous.splitlines())
        if (
            set(values) != {"MONITORING_API_KEY", "GATUS_TOKEN"}
            or _KEY.fullmatch(values["MONITORING_API_KEY"]) is None
            or re.fullmatch(r"[0-9a-f]{64}", values["GATUS_TOKEN"]) is None
        ):
            raise _storage()
        gatus = values["GATUS_TOKEN"]
        if _scrape(stack, address, values["MONITORING_API_KEY"]):
            return
    # A durable intent prevents an automatic second issue after a lost reply
    # or a crash between server commit and local persistence.
    _replace(directory, "pending", "uncertain\n")
    try:
        status, _, body = _request(stack, address, "POST", _KEYS, cookie=cookie)
    except DevError:
        raise DevError(_UNCERTAIN) from None
    if 400 <= status < 500 and status != 408:
        os.unlink("pending", dir_fd=directory)
        os.fsync(directory)
        raise DevError("monitoring_issuance_refused: dev admin refused key creation.")
    if status != 201:
        raise DevError(_UNCERTAIN)
    try:
        reply = json.loads(body)
        key = reply.get("key") if isinstance(reply, dict) else None
        expiry = reply.get("expires_at") if isinstance(reply, dict) else None
        if (
            not isinstance(key, str)
            or _KEY.fullmatch(key) is None
            or not isinstance(expiry, str)
        ):
            raise DevError(_UNCERTAIN)
        datetime.fromisoformat(expiry)
        _replace(
            directory,
            "monitoring.env",
            f"MONITORING_API_KEY={key}\nGATUS_TOKEN={gatus}\n",
        )
    except (OSError, ValueError, RecursionError):
        raise DevError(_UNCERTAIN) from None
    if not _scrape(stack, address, key):
        raise DevError(
            "monitoring_scrape: issued key refused; inspect the development account."
        )
    os.unlink("pending", dir_fd=directory)
    os.fsync(directory)


def _preview_session(stack: Stack, address: str, directory: int, cookie: str) -> None:
    try:
        previous = _read(directory, PREVIEW_ENV_FILE.name)
        key = (
            generate_key()
            if previous is None
            else parse_private_jwk(json.loads(previous.removeprefix(_PREVIEW_NAME)))
        )
        canonical = (
            _PREVIEW_NAME + json.dumps(key.private_jwk, separators=(",", ":")) + "\n"
        )
        if previous is not None and previous != canonical:
            raise ValueError("noncanonical")
    except (ValueError, TypeError, KeyError, RecursionError):
        raise DevError(
            f"preview_key_invalid: Remove {PREVIEW_ENV_FILE} and retry mb dev up."
        ) from None
    if previous is None:
        _replace(directory, PREVIEW_ENV_FILE.name, canonical)
    status, _, body = _request(stack, address, "GET", CONNECTIONS, cookie=cookie)
    if status != 200:
        raise DevError("preview_connections: dev admin could not inspect preview keys.")
    current = next(
        (
            credential
            for credential in json.loads(body)["service_account_credentials"]
            if credential["account"] == "report_preview"
            and credential["kind"] == "key_pair"
            and credential["id"] == key.kid
        ),
        None,
    )
    if current is not None and datetime.fromisoformat(
        current["expires_at"]
    ) > datetime.now(UTC):
        return
    for _ in range(2):
        if current is not None:
            key = generate_key()
            _replace(
                directory,
                PREVIEW_ENV_FILE.name,
                _PREVIEW_NAME
                + json.dumps(key.private_jwk, separators=(",", ":"))
                + "\n",
            )
        status, _, body = _request(
            stack, address, "POST", PREVIEW_KEYS, cookie=cookie, payload=key.public_jwk
        )
        if status == 201:
            return
        try:
            reply = json.loads(body)
        except (ValueError, RecursionError):
            raise DevError(_PREVIEW_API) from None
        if not isinstance(reply, dict):
            raise DevError(_PREVIEW_API)
        code = reply.get("error")
        if code != "key_exists":
            if code == "too_many_live_keys":
                raise DevError(
                    "too_many_live_keys: revoke an orphan with "
                    "DELETE /api/v1/admin/service-accounts/report_preview/keys/<kid>, "
                    "then retry mb dev up."
                )
            if code == "not_ready":
                raise DevError(
                    "not_ready: wait for the api to finish starting, "
                    "then retry mb dev up."
                )
            raise DevError(_PREVIEW_API)
        current = {}
    raise DevError("preview_enrollment: retry mb dev up to enroll a fresh preview key.")


def preview_declared(root: Path) -> bool:
    accounts = parse_yaml(
        "access/service_accounts.yml",
        (root / "access/service_accounts.yml").read_text(),
    )
    return any(account["name"] == "report_preview" for account in accounts)


def provision_previews(
    stack: Stack, executor: Executor, *, docker: Mapping[str, str] | None = None
) -> bool:
    try:
        refuse_retired_assignments(stack.root)
        if not preview_declared(stack.root):
            return False
    except (OSError, ProjectError, TypeError, KeyError, AttributeError):
        raise DevError(
            "preview_declarations: restore valid access/service_accounts.yml, "
            "then retry mb dev up."
        ) from None
    bootstrap(stack, executor, _preview_session, docker=docker)
    return True


def _lock(lock: int) -> None:
    deadline = time.monotonic() + 5
    while True:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except BlockingIOError:
            if time.monotonic() >= deadline:
                raise DevError(
                    "monitoring_lock_timeout: bootstrap lock busy for 5 seconds; "
                    "retry later."
                ) from None
            time.sleep(0.05)


def _cleanup(directory: int) -> None:
    for name in os.listdir(directory):
        if name.startswith(".write-"):
            descriptor = _file(directory, name)
            os.close(descriptor)
            os.unlink(name, dir_fd=directory)
    os.fsync(directory)


def provision_monitoring(
    stack: Stack, executor: Executor, *, docker: Mapping[str, str] | None = None
) -> None:
    """Save monitoring.env for the caller's explicit Compose --env-file mapping.

    No credential enters Executor, HOME, a provider, return values or errors.
    Only MONITORING_API_KEY (VictoriaMetrics) and GATUS_TOKEN (jobs/Gatus)
    belong in the file. The caller adds MONITORING_ENV_FILE to Stack.env_files.
    """
    bootstrap(stack, executor, _with_session, check_declarations, docker=docker)


def bootstrap(
    stack: Stack,
    executor: Executor,
    with_session: Callable[[Stack, str, int, str], None],
    check: Callable[[Path], None] | None = None,
    *,
    docker: Mapping[str, str] | None = None,
) -> None:
    """Run a private credential operation through the checked local dev session.

    A caller that verified the Docker engine passes its pinned environment as
    docker; without one, the engine is checked here and pinned for the run.
    """
    try:
        if docker is None:
            docker = local_docker_environment(stack.root, executor)
    except RefusalError as error:
        raise RefusalError(
            error.refusals,
            "monitoring_origin: bootstrap requires a verified local Docker daemon.",
        ) from None
    address = _loopback(stack)
    if check is not None:
        check(stack.root)
    try:
        with _directory(stack.root) as directory:
            lock = _file(directory, ".lock", create=True)
            try:
                _lock(lock)
                try:
                    publication = executor.capture(
                        stack.compose("port", "api", "3000"),
                        stack.root,
                        {**stack.environment(), **docker},
                        timeout=5,
                    ).strip()
                except DevError:
                    raise DevError(
                        "monitoring_origin: cannot verify this checkout's "
                        "API publication."
                    ) from None
                if publication != f"127.0.0.1:{stack.identity.port}":
                    raise DevError(
                        "monitoring_origin: API must publish this checkout's "
                        "IPv4 loopback port."
                    )
                _cleanup(directory)
                _provision(stack, address, directory, with_session)
            finally:
                os.close(lock)
    except (OSError, UnicodeError, ValueError, KeyError, TypeError, RecursionError):
        raise _storage() from None
