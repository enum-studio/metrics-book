"""mb apps try: one operation of an app, sent from this machine to an app that
runs on it, as the sender would send it
(docs/specs/2026-12-23-apps-and-their-contracts.md, D15).

The body and the signature are made by the sender's own functions. It sends to
this machine alone, signs with the key of the development stack alone, and
neither the key nor a signature is part of anything it returns."""

import base64
import contextlib
import http.client
import json
import os
import re
import secrets
import socket
import threading
import time
import uuid
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Literal

from metrics_book.dev import DevError
from metrics_book.dev.identity import derive_dev_identity
from metrics_book.dev.stack import DEVELOPER_KEYS_FILE, check_env_file
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.project.app_files import AppFile
from metrics_book.project.app_operations import (
    BODY_BYTES,
    AppOperation,
    load_app_operation,
)
from metrics_book.project.writes import app_signing_key, read_writes

# Who the body says pressed: nobody who can sign in.
PERSON = "mb-apps-try"
# Compared as written, with no name looked up. A name under .localhost is the
# form mb dev up --app takes.
_ORIGIN = re.compile(
    r"http://(?P<host>localhost|127\.0\.0\.1|\[::1\]|"
    r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.localhost)(?::(?P<port>[1-9][0-9]{0,4}))?"
)
_SIGNING_KEY = re.compile(r"whsec_[A-Za-z0-9+/]{32,}={0,2}")
# The longest one POST may take once connected, its answer included. An app that
# trickles must not hold a send past when the database's recovery ends it.
_SECONDS = 10.0
_ANSWER_BYTES = 32 * 1024
_SHOWN = 2048
# Past the five minutes an app accepts.
_STALE_SECONDS = 600


@dataclass(frozen=True)
class Address:
    origin: str
    # The Host header, as a browser would write it.
    authority: str
    # Literal addresses of this machine to connect to, in order.
    hosts: tuple[str, ...]
    port: int


def local_address(origin: str) -> Address | None:
    """The origin as an address of this machine, or None for any other."""
    found = _ORIGIN.fullmatch(origin)
    if found is None:
        return None
    port = int(found["port"] or 80)
    if port > 65535:
        return None
    host = found["host"]
    hosts = {"127.0.0.1": ("127.0.0.1",), "[::1]": ("::1",)}.get(
        host, ("127.0.0.1", "::1")
    )
    return Address(origin, origin.removeprefix("http://"), hosts, port)


def app_address(app: AppFile, given: str | None) -> Address:
    """--app, else what APP_ORIGINS says, else the file's origin. Only an address
    of this machine is taken."""
    origin = given
    if origin is not None:
        origin = origin.removeprefix(f"{app.name}=")
    else:
        for entry in os.environ.get("APP_ORIGINS", "").split(","):
            name, _, value = entry.strip().partition("=")
            if name == app.name:
                origin = value
    if origin is None:
        origin = str(app.document["origin"])
    address = local_address(origin)
    if address is None:
        host = app.name.replace("_", "-")
        raise refuse(
            codes.APPS_TRY_NOT_LOCAL,
            "mb apps try sends to an app on this machine alone: http on localhost, "
            "127.0.0.1, [::1] or a name under .localhost",
            field="--app",
            suggestion="Run the app here and name its address: "
            f"--app {app.name}=http://{host}.localhost:5174",
        )
    return address


def development_stack(root: Path) -> str:
    """The address of this checkout's development stack. A deployed one is refused."""
    configured = os.environ.get("PUBLIC_BASE_URL", "").rstrip("/")
    if not configured:
        try:
            return f"http://localhost:{derive_dev_identity(root).port}"
        except DevError as error:
            raise refuse(codes.APPS_TRY_NOT_LOCAL, str(error), field="stack") from error
    if local_address(configured) is None:
        raise refuse(
            codes.APPS_TRY_NOT_LOCAL,
            "PUBLIC_BASE_URL names a deployed stack, and mb apps try is for a "
            "development stack alone",
            field="PUBLIC_BASE_URL",
            suggestion="Run it where mb dev up runs, with PUBLIC_BASE_URL unset.",
        )
    return configured


def local_key(root: Path, app: str) -> str:
    """The app's signing key as the development stack reads it: .env.local, and
    never this process's environment or the secrets provider, which may be a
    deployment's."""
    name = app_signing_key(app)
    suggestion = (
        "Ask a person to run, in the project: "
        f"printf '{name}=whsec_%s\\n' \"$(openssl rand -base64 32)\" "
        f">> {DEVELOPER_KEYS_FILE} and to start the app with the same value as "
        "METRICS_BOOK_SIGNING_KEY."
    )
    try:
        check_env_file(root, Path(DEVELOPER_KEYS_FILE), optional=True)
    except DevError as error:
        raise refuse(
            codes.APPS_TRY_NO_KEY,
            str(error),
            field=DEVELOPER_KEYS_FILE,
            suggestion=error.suggestion or suggestion,
        ) from error
    try:
        text = (root / DEVELOPER_KEYS_FILE).read_text(encoding="utf-8")
    except FileNotFoundError:
        text = ""
    value = ""
    line = re.compile(rf"\s*(?:export[ \t]+)?{re.escape(name)}\s*=(.*)")
    for each in text.splitlines():
        if found := line.fullmatch(each):
            written = found[1].strip()
            quoted = re.match(r"'([^']*)'|\"([^\"]*)\"", written)
            value = (
                (quoted[1] or quoted[2] or "")
                if quoted
                else written.split(" #")[0].strip()
            )
    try:
        if not _SIGNING_KEY.fullmatch(value):
            raise ValueError
        base64.b64decode(value.removeprefix("whsec_"), validate=True)
    except ValueError:
        # Never the value, nor anything made of it.
        raise refuse(
            codes.APPS_TRY_NO_KEY,
            f"{DEVELOPER_KEYS_FILE} holds no {name} of the form whsec_ and base64",
            field=name,
            suggestion=suggestion,
        ) from None
    return value


def _pairs(option: str, given: Sequence[str]) -> dict[str, str]:
    found: dict[str, str] = {}
    for entry in given:
        name, separator, value = entry.partition("=")
        if not name or not separator or name in found:
            raise refuse(
                codes.USAGE_CONFLICT,
                f"{option} is name=value, each name once",
                field=option,
                exit_code=2,
            )
        found[name] = value
    return found


def fields_json(root: Path, app: str, operation: str, given: Sequence[str]) -> str:
    """The fields as the database would hold them: typed as the action that sends
    to this operation declares them, else text."""
    types: dict[str, str] = {}
    target = {"app": app, "operation": operation}
    for definition in read_writes(root, "actions"):
        if definition.document.get("target") == target:
            for one in definition.document.get("fields", []):
                types.setdefault(one["name"], one["type"])
    parts = []
    for name, value in _pairs("--field", given).items():
        kind = types.get(name, "text")
        if kind in ("number", "bool"):
            try:
                read = json.loads(value)
            except ValueError:
                read = None
            if type(read) not in ((bool,) if kind == "bool" else (int, float)):
                raise refuse(
                    codes.USAGE_CONFLICT,
                    f"the action declares {name} as a {kind}",
                    field="--field",
                    value=name,
                    exit_code=2,
                )
            written = value.strip()
        else:
            written = json.dumps(value, ensure_ascii=False)
        parts.append(f"{json.dumps(name, ensure_ascii=False)}: {written}")
    return "{" + ", ".join(parts) + "}"


def assigned_values(
    operation: AppOperation, given: Sequence[str]
) -> dict[str, list[str]]:
    found = {
        name: [each for each in value.split(",") if each]
        for name, value in _pairs("--attribute", given).items()
    }
    if unknown := sorted(set(found) - set(operation.attributes)):
        listed = ", ".join(operation.attributes) or "none"
        raise refuse(
            codes.USAGE_CONFLICT,
            f"the app's file does not list {unknown[0]} under attributes",
            field="--attribute",
            value=unknown[0],
            suggestion=f"Use one of: {listed}.",
            exit_code=2,
        )
    return found


@dataclass(frozen=True)
class Signed:
    target: str
    headers: tuple[tuple[str, str], ...]
    body: bytes


def signed(
    operation: AppOperation,
    signing_key: str,
    *,
    stack: str,
    send_id: str,
    timestamp: int,
    assigned: Mapping[str, object],
    key: str,
    fields: str,
) -> Signed:
    """The request as the sender makes it: its envelope and its signature."""
    body = operation.envelope(
        stack=stack,
        send_id=send_id,
        person=PERSON,
        assigned=assigned,
        key=key,
        fields=fields,
    )
    if len(body) > BODY_BYTES:
        raise refuse(
            codes.USAGE_CONFLICT,
            f"the sender sends at most {BODY_BYTES} bytes",
            field="--field",
            exit_code=2,
        )
    return sign(
        operation,
        signing_key,
        body,
        key=key,
        fields=json.loads(fields),
        send_id=send_id,
        timestamp=timestamp,
    )


def sign(
    operation: AppOperation,
    signing_key: str,
    body: bytes,
    *,
    key: str,
    fields: Mapping[str, object],
    send_id: str,
    timestamp: int,
) -> Signed:
    """The body at the operation's path, with the sender's signature on it."""
    target, headers = operation.request(
        {operation.secret_names[0]: signing_key},
        body,
        # Last, so no typed field replaces the key that was authorised.
        fields={**fields, "entity_key": key},
        send_id=send_id,
        timestamp=timestamp,
    )
    return Signed(target, (*headers, ("Content-Type", "application/json")), body)


@dataclass(frozen=True)
class Answer:
    status: int
    body: bytes


def _silent(address: Address, reason: str) -> Exception:
    return refuse(
        codes.APPS_NOT_ANSWERING,
        f"the app did not answer: {reason}",
        field="--app",
        value=address.origin,
        suggestion="Start the app, or name where it runs with --app.",
    )


@dataclass(frozen=True)
class Exchange:
    """How one POST ended, in the words the sender has for it."""

    reason: Literal["ok", "http", "redirect", "network", "timeout", "too_large"]
    status: int | None
    elapsed_ms: int
    # Writing the request began, so without an answer it may have arrived.
    began: bool
    body: bytes = field(default=b"", repr=False)
    # The type of the error alone: a message could repeat what was sent.
    error: str = ""


def _cut(connected: socket.socket, late: threading.Event) -> None:
    """Ends a read that waits, from the deadline's thread."""
    late.set()
    with contextlib.suppress(OSError):
        connected.shutdown(socket.SHUT_RDWR)


class _Lines:
    """The lines of an answer's head, and the last of them."""

    def __init__(self, stream: Any) -> None:
        self.stream = stream
        self.last = b""

    def readline(self, limit: int) -> bytes:
        line: bytes = self.stream.readline(limit)
        self.last = line
        return line

    def close(self) -> None:
        self.stream.close()


class _Response(http.client.HTTPResponse):
    """http.client takes the end of the connection as the end of the headers, so an
    app that died there would read as one that answered."""

    def begin(self) -> None:
        stream: Any = self.fp
        lines: Any = _Lines(stream)
        self.fp = lines
        try:
            super().begin()
        finally:
            # A status line http.client refuses has closed it already.
            if self.fp is lines:
                self.fp = stream
        if lines.last not in (b"\r\n", b"\n"):
            raise http.client.IncompleteRead(lines.last)


def exchange(address: Address, request: Signed, *, answer_bytes: int) -> Exchange:
    """One POST to this machine. http.client reads no proxy from the environment
    and follows no redirect."""
    started = time.monotonic()
    status: int | None = None
    began = False
    body = bytearray()

    def ended(reason: Any, error: str = "") -> Exchange:
        elapsed = int((time.monotonic() - started) * 1000)
        return Exchange(
            reason, status, elapsed, began, bytes(body[:answer_bytes]), error
        )

    for host in address.hosts:
        connection = http.client.HTTPConnection(host, address.port, timeout=_SECONDS)
        connection.response_class = _Response
        late = threading.Event()
        deadline: threading.Timer | None = None
        try:
            try:
                connection.connect()
            except OSError:
                continue
            # The socket's own limit starts over with every read.
            deadline = threading.Timer(_SECONDS, _cut, (connection.sock, late))
            deadline.daemon = True
            deadline.start()
            connection.putrequest(
                "POST", request.target, skip_host=True, skip_accept_encoding=True
            )
            for name, value in (
                ("Host", address.authority),
                *request.headers,
                ("Content-Length", str(len(request.body))),
                ("Connection", "close"),
            ):
                connection.putheader(name, value)
            began = True
            connection.endheaders(request.body)
            response = connection.getresponse()
            status = response.status
            while not late.is_set() and len(body) <= answer_bytes:
                part = response.read1(answer_bytes + 1 - len(body))
                if not part:
                    break
                body += part
            # A cut socket reads as an answer that ended.
            if late.is_set():
                raise TimeoutError
            # read1 says nothing where the connection closed short of Content-Length.
            if len(body) <= answer_bytes and response.length not in (None, 0):
                return ended("network", "IncompleteRead")
            if 300 <= status < 400:
                return ended("redirect")
            if len(body) > answer_bytes:
                return ended("too_large")
            return ended("ok" if 200 <= status < 300 else "http")
        except TimeoutError:
            return ended("timeout", "TimeoutError")
        except (OSError, http.client.HTTPException) as error:
            if late.is_set():
                return ended("timeout", "TimeoutError")
            return ended("network", type(error).__name__)
        finally:
            if deadline is not None:
                deadline.cancel()
            connection.close()
    return ended("network", "nothing listens there")


def post(address: Address, request: Signed) -> Answer:
    """What the app answered, or a refusal where nothing came back."""
    made = exchange(address, request, answer_bytes=_ANSWER_BYTES)
    if made.status is None or made.error:
        raise _silent(address, made.error)
    return Answer(made.status, made.body)


def shown(body: bytes, signing_key: str, requests: Sequence[Signed]) -> str:
    """The app's answer, without the key or a signature where it repeats one."""
    text = body.decode("utf-8", "replace")
    plain = signing_key.removeprefix("whsec_")
    hidden = [signing_key, plain, plain.rstrip("=")]
    for request in requests:
        for name, value in request.headers:
            if name == "webhook-signature":
                signature = value.removeprefix("v1,")
                hidden += [value, signature, signature.rstrip("=")]
    for each in hidden:
        text = text.replace(each, "[redacted]")
    return text if len(text) <= _SHOWN else text[:_SHOWN] + "[cut]"


def try_operation(
    root: Path,
    app: AppFile,
    operation: str,
    *,
    key: str,
    fields: Sequence[str],
    attributes: Sequence[str],
    refused: bool,
    origin: str | None,
) -> dict[str, Any]:
    """Each case that was sent, what the app answered and whether that is right."""
    stack = development_stack(root)
    address = app_address(app, origin)
    # At the address it runs at here, which is what the app checks.
    declared = replace(
        load_app_operation(root, app.name, operation, {}), origin=address.origin
    )
    signing_key = local_key(root, app.name)
    written = fields_json(root, app.name, operation, fields)
    assigned = assigned_values(declared, attributes)

    def made(
        sent: AppOperation = declared, with_key: str = signing_key, age: int = 0
    ) -> Signed:
        return signed(
            sent,
            with_key,
            stack=stack,
            send_id=str(uuid.uuid4()),
            timestamp=int(time.time()) - age,
            assigned=assigned,
            key=key,
            fields=written,
        )

    cases: list[dict[str, Any]] = []
    requests: list[Signed] = []

    def case(name: str, expected: str, request: Signed) -> Answer:
        requests.append(request)
        answer = post(address, request)
        cases.append(
            {
                "case": name,
                "expected": expected,
                "status": answer.status,
                "answer": shown(answer.body, signing_key, requests),
                "as_expected": 200 <= answer.status < 300
                if expected == "2xx"
                else 400 <= answer.status < 500,
            }
        )
        return answer

    if not refused:
        case("signed", "2xx", made())
    else:
        other = "whsec_" + base64.b64encode(secrets.token_bytes(32)).decode()
        case("wrong_key", "4xx", made(with_key=other))
        case("time_outside_five_minutes", "4xx", made(age=_STALE_SECONDS))
        case(
            "another_operation",
            "4xx",
            made(sent=replace(declared, operation=f"{operation}_other")),
        )
        good = made()
        first = case("good_send", "2xx", good)
        second = case("same_id_again", "2xx", good)
        cases[-1]["expected"] = "the answer of good_send"
        cases[-1]["as_expected"] = first == second
    return {"stack": stack, "origin": address.origin, "cases": cases}
