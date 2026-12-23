"""Run a connection's tests: what it would send for made-up secrets.

Nothing is sent and no secret is read. `ConnectionOperation` builds each
request, as it does in the sender, so a test proves the code that runs.
"""

import base64
import json
import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from difflib import get_close_matches
from pathlib import Path
from typing import Any
from urllib.parse import parse_qsl, quote, quote_plus, urlsplit

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.project import ProjectError, as_refusal, parse_yaml, validate
from metrics_book.project.connection_operations import (
    ConnectionOperation,
    connection_problems,
    load_connection_operation,
)
from metrics_book.project.connection_sign_in import key_secrets, shape_problems
from metrics_book.project.syncs import origin_problem, safe_input
from metrics_book.project.writes import WriteDefinition, read_writes

_JWT = re.compile(r"eyJ[\w-]+\.[\w-]+\.[\w-]+")
_MISSING = object()

EXAMPLE = """\
- name: a new task
  operation: create_task
  secrets: {CONNECTION__CRM__TOKEN: made-up-token}
  time: 2026-01-01T09:00:00Z
  send_id: send-1
  expect: {request: {}}
"""


@dataclass(frozen=True)
class ConnectionTest:
    name: str
    # Each request as sent, with every secret replaced by its name.
    sent: dict[str, dict[str, Any]]
    refusals: tuple[Refusal, ...]


def run_connection_tests(root: Path, name: str) -> tuple[ConnectionTest, ...]:
    definition = _connection(root, name)
    relative = f"tests/connections/{name}.yml"
    path = safe_input(root, relative, optional=True)
    if not path.is_file():
        raise refuse(
            codes.CONNECTIONS_TEST_MISSING,
            f"{name} has no test",
            field=relative,
            value="missing",
            suggestion=f"Write {relative}, such as:\n{EXAMPLE}",
        )
    try:
        cases = parse_yaml(relative, path.read_text())
        validate(relative, cases, "connection_test")
    except ProjectError as error:
        raise as_refusal(
            error, relative, code=codes.CONNECTIONS_TEST_INVALID, exit_code=1
        ) from error
    return tuple(
        _run(root, definition, case, f"{relative}:{case['name']}") for case in cases
    )


def _connection(root: Path, name: str) -> WriteDefinition:
    found = {each.name: each for each in read_writes(root, "connections")}
    if name not in found:
        near = get_close_matches(name, found, n=1, cutoff=0)
        raise refuse(
            codes.CONNECTIONS_UNKNOWN,
            f"No connection is named {name}",
            field="name",
            value=name,
            suggestion=near[0] if near else "Add connections/<name>.yml.",
        )
    definition = found[name]
    document, file = definition.document, f"connections/{name}.yml"
    shapes = shape_problems(document.get("auth") if isinstance(document, dict) else {})
    try:
        validate(file, document, "connection")
    except ProjectError as error:
        shape = next(
            (each for each in shapes.values() if each.code == "auth_unknown"),
            shapes.get(str(error.field).partition(":")[2]),
        )
        if shape is not None:
            raise RefusalError(
                [
                    Refusal(
                        f"connections.{shape.code}",
                        f"{file}:{shape.field}",
                        str(shape.value),
                        shape.rule,
                        shape.suggestion,
                    )
                ]
            ) from error
        raise as_refusal(
            error, file, code=codes.CONNECTIONS_INVALID, exit_code=1
        ) from error
    refusals = [
        Refusal(
            f"connections.{each.code}",
            f"{file}:{each.field}",
            each.value if isinstance(each.value, str | int) else str(each.value),
            each.rule,
            each.suggestion,
        )
        for each in connection_problems(name, document)
    ]
    if problem := origin_problem(document["origin"]):
        refusals.append(
            Refusal(
                codes.CONNECTIONS_ORIGIN_INVALID,
                f"{file}:origin",
                document["origin"],
                problem,
                "https://crm.example.com",
            )
        )
    if refusals:
        raise RefusalError(refusals)
    return definition


def _invalid(field: str, value: str, rule: str, suggestion: str) -> RefusalError:
    return refuse(
        codes.CONNECTIONS_TEST_INVALID,
        rule,
        field=field,
        value=value,
        suggestion=suggestion,
    )


def _run(
    root: Path, definition: WriteDefinition, case: dict[str, Any], where: str
) -> ConnectionTest:
    document = definition.document
    operations = [entry["operation"] for entry in document["allow"]]
    if case["operation"] not in operations:
        near = get_close_matches(case["operation"], operations, n=1, cutoff=0)
        raise _invalid(
            f"{where}.operation",
            case["operation"],
            "A test names one operation of the connection",
            near[0],
        )
    operation = load_connection_operation(root, definition.name, case["operation"])
    secrets, shown = _secrets(document, case, where)
    try:
        instant = datetime.strptime(case["time"], "%Y-%m-%dT%H:%M:%SZ")
    except ValueError as error:
        raise _invalid(
            f"{where}.time", case["time"], "A time that exists", "2026-01-01T09:00:00Z"
        ) from error
    timestamp = int(instant.replace(tzinfo=UTC).timestamp())
    try:
        sent = _sent(operation, case, secrets, shown, timestamp, where)
    except (ValueError, KeyError) as error:
        # The sender's own refusal: a fixed word, or the name that is missing.
        return ConnectionTest(
            case["name"],
            {},
            (
                Refusal(
                    codes.CONNECTIONS_TEST_FAILED,
                    where,
                    str(error).strip("'"),
                    "The sender builds the request from these values",
                    "Correct the secret, field or token_answer the value names.",
                ),
            ),
        )
    return ConnectionTest(
        case["name"], sent, tuple(_differences(case["expect"], sent, where))
    )


def _secrets(
    document: Mapping[str, Any], case: Mapping[str, Any], where: str
) -> tuple[dict[str, str], dict[str, str]]:
    """The values the request is built from, and the name shown for each."""
    auth = document.get("auth")
    keys = key_secrets(auth)
    given: dict[str, Any] = case.get("secrets", {})
    names = set(document["secret_names"])
    if wrong := sorted((given.keys() - names) | (names - keys - given.keys())):
        raise _invalid(
            f"{where}.secrets",
            wrong[0],
            "A test gives each secret of the connection, and no other",
            f"Remove {wrong[0]}."
            if wrong[0] in given
            else f"{wrong[0]}: made-up-value",
        )
    secrets: dict[str, str] = {}
    shown: dict[str, str] = {}
    for name in sorted(names):
        value = given.get(name, {})
        if name not in keys:
            if not isinstance(value, str):
                raise _invalid(
                    f"{where}.secrets.{name}",
                    "object",
                    "Only a key that signs is given as fields",
                    f"{name}: made-up-value",
                )
            secrets[name] = value
            shown[value] = f"{{{name}}}"
            continue
        if isinstance(value, str):
            raise _invalid(
                f"{where}.secrets.{name}",
                "text",
                "The command makes the key, so no private key is in git",
                f"Remove {name}, or give the other fields of its JSON file.",
            )
        settings = document["auth"]["jwt"]
        pem = _made_up_key(settings["algorithm"])
        if "key_field" in settings:
            secrets[name] = json.dumps({**value, settings["key_field"]: pem})
        else:
            secrets[name] = pem
    return secrets, shown


def _made_up_key(algorithm: str) -> str:
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ec, rsa

    key = (
        rsa.generate_private_key(public_exponent=65537, key_size=2048)
        if algorithm == "RS256"
        else ec.generate_private_key(ec.SECP256R1())
    )
    return key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    ).decode()


def _sent(
    operation: ConnectionOperation,
    case: Mapping[str, Any],
    secrets: dict[str, str],
    shown: dict[str, str],
    timestamp: int,
    where: str,
) -> dict[str, dict[str, Any]]:
    sent: dict[str, dict[str, Any]] = {}
    ask = operation.token_request(secrets, send_id=case["send_id"], timestamp=timestamp)
    if (ask is None) == ("token_answer" in case):
        raise _invalid(
            f"{where}.token_answer",
            "missing" if ask else "unused",
            "A test answers the token request, when the connection makes one",
            "token_answer: {access_token: made-up-token}"
            if ask
            else "Remove token_answer.",
        )
    token = None
    if ask is not None:
        sent["token_request"] = _shown(
            f"https://{ask.host}{ask.target}", ask.headers, shown, basic=True
        )
        if ask.body:
            form = {
                key: _named(value, shown) for key, value in parse_qsl(ask.body.decode())
            }
            sent["token_request"] |= _with_claims({"form": form})
        token = operation.read_token(secrets, json.dumps(case["token_answer"]).encode())
        shown = {**shown, token: "{token}"}
    body = "" if operation.method == "DELETE" else case.get("body", "")
    target, headers = operation.request(
        secrets,
        body.encode(),
        fields={**case.get("fields", {}), "entity_key": case.get("entity_key")},
        send_id=case["send_id"],
        timestamp=timestamp,
        token=token,
    )
    auth = json.loads(operation.scheme)["auth"] or {}
    sent["request"] = {
        "method": operation.method,
        **_shown(operation.origin + target, headers, shown, basic="basic" in auth),
    }
    if "url" in auth:
        # The whole address is the secret, and the origin was checked above.
        sent["request"]["url"] = f"{{{auth['url']}}}"
    if body:
        sent["request"]["body"] = _named(body, shown)
    return sent


def _named(text: str, shown: Mapping[str, str]) -> str:
    """text with every secret, plain or encoded, replaced by its name."""
    forms: dict[str, str] = {}
    for value, name in shown.items():
        for form in (
            value,
            quote(value, safe=""),
            quote_plus(value),
            base64.b64encode(value.encode()).decode(),
        ):
            forms.setdefault(form, name)
    if not forms:
        return text
    longest = sorted(forms, key=len, reverse=True)
    return re.sub("|".join(map(re.escape, longest)), lambda m: forms[m[0]], text)


def _shown(
    url: str,
    headers: Iterable[tuple[str, str]],
    shown: Mapping[str, str],
    *,
    basic: bool,
) -> dict[str, Any]:
    parts = urlsplit(url)
    named: dict[str, str] = {}
    for header, value in headers:
        if basic and value.startswith("Basic "):
            pair = base64.b64decode(value.removeprefix("Basic ")).decode()
            named[header] = "Basic " + _named(pair, shown)
        else:
            named[header] = _named(value, shown)
    query = f"?{_named(parts.query, shown)}" if parts.query else ""
    path = _named(parts.path, shown)
    return _with_claims(
        {"url": f"{parts.scheme}://{parts.netloc}{path}{query}", "headers": named}
    )


def _with_claims(request: dict[str, Any]) -> dict[str, Any]:
    """A signed token shown as what it says, since its signature differs."""
    found: dict[str, Any] = {}

    def name(match: re.Match[str]) -> str:
        for part, segment in zip(
            ("header", "claims"), match[0].split("."), strict=False
        ):
            padded = segment + "=" * (-len(segment) % 4)
            found[part] = json.loads(base64.urlsafe_b64decode(padded))
        return "{jwt}"

    for part in ("headers", "form"):
        if part in request:
            request[part] = {
                key: _JWT.sub(name, value) for key, value in request[part].items()
            }
    return {**request, "jwt": found} if found else request


def _differences(
    expected: Mapping[str, Any], sent: Mapping[str, Any], where: str
) -> list[Refusal]:
    fix = (
        "Correct the connection. If the request is right, copy it into expect "
        "from tests in the answer to --json."
    )
    refusals = []
    for part in ("token_request", "request"):
        if part in sent and not expected.get(part):
            rule = f"expect says what the {part} holds"
            refusals.append(
                Refusal(
                    codes.CONNECTIONS_TEST_FAILED,
                    f"{where}.expect.{part}",
                    "missing",
                    rule,
                    fix,
                )
            )
            continue
        wanted, actual = _flat(expected.get(part, {})), _flat(sent.get(part, {}))
        for key in sorted(wanted.keys() | actual.keys()):
            if wanted.get(key, _MISSING) == actual.get(key, _MISSING):
                continue
            rule = (
                f"The test expects {wanted[key]}"
                if key in wanted
                else "The test does not expect this"
            )
            refusals.append(
                Refusal(
                    codes.CONNECTIONS_TEST_FAILED,
                    f"{where}.{part}.{key}",
                    str(actual[key]) if key in actual else "missing",
                    rule,
                    fix,
                )
            )
    return refusals


def _flat(value: Any, prefix: str = "") -> dict[str, Any]:
    if not isinstance(value, dict):
        return {prefix: value}
    flat: dict[str, Any] = {}
    for key, inner in value.items():
        # Header names have no case.
        name = str(key).lower() if prefix.endswith("headers") else str(key)
        flat |= _flat(inner, f"{prefix}.{name}" if prefix else name)
    return flat
