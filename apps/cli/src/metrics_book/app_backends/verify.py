"""`mb apps verify`: a running app against its file in git, from this machine.

It reads four public things and changes nothing: the app's manifest, the headers
of its first screen, and what one of its protected addresses says to a request
without a token and to tokens it must refuse. It holds no secret. The tokens are
signed with a key made here and thrown away, so no app can take one by right.

This is the CLI's one client for an address a project's file names. It sends GET
alone, to one origin, follows no redirect, uses no proxy or credential of the
environment, and stops reading at MAX_BYTES (docs/security/agents.md, rule 4)."""

import base64
import json
import re
from collections.abc import Iterator, Mapping
from dataclasses import dataclass
from time import time
from typing import Any
from urllib.parse import urlsplit

import httpx
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Check
from metrics_book.project.app_files import AppFile
from metrics_book.project.apps import bare_origin
from metrics_book.remote.transport import _tls_context

MANIFEST = "/.well-known/metrics-book.json"
MAX_BYTES = 256 * 1024
TIMEOUT = httpx.Timeout(10)
LOCAL_HOST = re.compile(r"localhost|[a-z0-9-]+\.localhost|127\.0\.0\.1|\[::1\]")
# A path the manifest names: nothing in it can lead to another host.
PROTECTED = re.compile(r"(?:/[A-Za-z0-9._~-]+)+/?")
# Used where no Metrics Book is named. The app refuses the token whoever it is from.
ANY_STACK = "https://metrics.example.com"


def checked_origin(option: str, value: str) -> str:
    """One exact origin: https, or http on this machine."""
    origin = bare_origin(value)
    host = "" if origin is None else origin.split("://", 1)[1]
    if (
        origin != value
        or not host.isascii()
        or not (
            value.startswith("https://")
            or LOCAL_HOST.fullmatch(re.sub(r":\d+$", "", host))
        )
    ):
        raise refuse(
            codes.APPS_ORIGIN_INVALID,
            f"{option} is one exact origin: https and a host, or http on this "
            "machine, with nothing after it",
            field=option,
            suggestion=f"{option} http://purchasing.localhost:5174",
            exit_code=2,
        )
    return value


@dataclass(frozen=True)
class Answer:
    status: int
    policies: tuple[str, ...]
    body: bytes


class AppClient:
    """GET from one app and nowhere else."""

    def __init__(self, origin: str) -> None:
        self.origin = origin
        parts = urlsplit(origin)
        self._host = parts.netloc
        # Browsers send every *.localhost name to this machine. A resolver may
        # not know the name, or may ask the network for it.
        local = (parts.hostname or "").endswith(".localhost")
        port = f":{parts.port}" if parts.port else ""
        self._base = f"{parts.scheme}://127.0.0.1{port}" if local else origin
        self._verify = _tls_context() if parts.scheme == "https" else False

    def get(self, path: str, token: str | None = None) -> Answer:
        headers = {"Host": self._host}
        if token is not None:
            headers["Authorization"] = f"Bearer {token}"
        try:
            with (
                httpx.Client(
                    verify=self._verify,
                    follow_redirects=False,
                    trust_env=False,
                    timeout=TIMEOUT,
                ) as client,
                client.stream("GET", self._base + path, headers=headers) as reply,
            ):
                body = b""
                for chunk in reply.iter_bytes():
                    body += chunk
                    if len(body) > MAX_BYTES:
                        body = body[:MAX_BYTES]
                        break
                return Answer(
                    reply.status_code,
                    tuple(reply.headers.get_list("content-security-policy")),
                    body,
                )
        except httpx.HTTPError as error:
            raise self._silent(type(error).__name__) from error

    def _silent(self, reason: str) -> RefusalError:
        return refuse(
            codes.APPS_NOT_ANSWERING,
            f"The app did not answer at {self.origin} ({reason})",
            field="origin",
            value=self.origin,
            suggestion="Start the app, or name where it runs with --url.",
        )


def _encoded(value: object) -> str:
    text = value if isinstance(value, bytes) else json.dumps(value).encode()
    return base64.urlsafe_b64encode(text).rstrip(b"=").decode()


def refused_tokens(app: AppFile, origin: str, stack: str) -> dict[str, str]:
    """Tokens no app may take. Each holds every permission, so an app that reads
    one without checking it answers with data and not with a refusal."""
    key = Ed25519PrivateKey.generate()
    now = int(time())
    claims: dict[str, Any] = {
        "iss": stack,
        "aud": origin,
        "contract": str(app.document["contract"]),
        "use": "app",
        "sub": "mb-apps-verify",
        "email": "verify@example.com",
        "name": "mb apps verify",
        "permissions": list(app.document["permissions"]),
        "attributes": {name: [] for name in app.document.get("attributes", ())},
        "visit": "00000000-0000-4000-8000-000000000000",
        "iat": now,
        "exp": now + 60,
        "jti": "00000000-0000-4000-8000-000000000001",
    }

    def made(changes: Mapping[str, object], algorithm: str = "EdDSA") -> str:
        header = {"alg": algorithm, "typ": "mb-app+jwt", "kid": "mb-apps-verify"}
        text = f"{_encoded(header)}.{_encoded({**claims, **changes})}"
        signature = "" if algorithm == "none" else _encoded(key.sign(text.encode()))
        return f"{text}.{signature}"

    return {
        "a token signed with another key": made({}),
        "an unsigned token (alg none)": made({}, "none"),
        "a token for another app": made({"aud": "https://other-app.example.com"}),
        "an expired token": made({"iat": now - 7200, "exp": now - 7140}),
    }


def _manifest(client: AppClient) -> Mapping[str, Any]:
    answer = client.get(MANIFEST)
    try:
        document = json.loads(answer.body) if answer.status == 200 else None
    except ValueError:
        document = None
    if not isinstance(document, dict):
        raise refuse(
            codes.APPS_MANIFEST_INVALID,
            f"The app serves a JSON object at {MANIFEST}: contract, permissions, "
            "operations, feeds and protected",
            field=MANIFEST,
            value=f"status {answer.status}",
            suggestion="Serve it as the starter does; see mb help apps.",
        )
    return document


def _names(value: object) -> set[str] | None:
    if isinstance(value, list) and all(isinstance(each, str) for each in value):
        return set(value)
    return None


def _shown(names: set[str]) -> str:
    # Of the app's own words: a few, short and printable.
    listed = [repr(each[:64]) for each in sorted(names)[:10]]
    return ", ".join(listed)


def _manifest_checks(app: AppFile, manifest: Mapping[str, Any]) -> Iterator[Check]:
    declared = str(app.document["contract"])
    contract = manifest.get("contract")
    yield Check(
        codes.APPS_MANIFEST_DIFFERS,
        "contract",
        repr(contract)[:64],
        f"the app speaks the contract of apps/{app.name}.yml, {declared}",
        contract == declared,
        f"Serve contract {declared} in {MANIFEST}.",
    )
    for key in ("permissions", "operations", "feeds"):
        in_git = set(app.document.get(key, ()))
        served = _names(manifest.get(key, []))
        if served is None:
            yield Check(
                codes.APPS_MANIFEST_INVALID,
                key,
                None,
                f"{key} is a list of names",
                False,
                f'Serve "{key}": {json.dumps(sorted(in_git))}.',
            )
            continue
        unknown, ignored = served - in_git, in_git - served
        problems = [
            *(
                [f"the app knows {_shown(unknown)}, which nobody can hold"]
                if unknown
                else []
            ),
            *([f"the app ignores {_shown(ignored)}"] if ignored else []),
        ]
        yield Check(
            codes.APPS_MANIFEST_DIFFERS,
            key,
            "; ".join(problems) or len(served),
            f"the app and apps/{app.name}.yml name the same {key}",
            not problems,
            "Add what is missing to the file or to the app, and to its manifest.",
        )


def _frame_check(answer: Answer, path: str, stack: str | None) -> Check:
    # Every policy counts, and a browser reads the first directive of a name.
    ancestors = []
    for policy in (part for each in answer.policies for part in each.split(",")):
        for directive in policy.split(";"):
            name, *sources = directive.split() or [""]
            if name.lower() == "frame-ancestors":
                ancestors.append(sources)
                break
    exact = all(bare_origin(source) == source for each in ancestors for source in each)
    named = stack is None or all(stack in each for each in ancestors)
    return Check(
        codes.APPS_FRAME_ANCESTORS,
        path,
        " | ".join(" ".join(each) for each in ancestors)[:200] or "no frame-ancestors",
        "the page names your Metrics Book in frame-ancestors, as an exact origin "
        "and with no wildcard",
        answer.status == 200 and all(ancestors) and bool(ancestors) and exact and named,
        "Send Content-Security-Policy: frame-ancestors "
        f"{stack or 'https://metrics.example.com'} with the page.",
    )


def verify_app(app: AppFile, origin: str, stack: str | None) -> list[Check]:
    client = AppClient(origin)
    manifest = _manifest(client)
    checks = list(_manifest_checks(app, manifest))
    screen = str(next(iter(app.document["screens"].values()))["path"])
    checks.append(_frame_check(client.get(screen), screen, stack))
    protected = manifest.get("protected")
    if (
        not isinstance(protected, str)
        or not PROTECTED.fullmatch(protected)
        or any(part in (".", "..") for part in protected.split("/"))
    ):
        checks.append(
            Check(
                codes.APPS_MANIFEST_INVALID,
                "protected",
                None,
                "protected names one GET address of the app that needs a token",
                False,
                'Serve "protected": "/api/orders" with an address of your own.',
            )
        )
        return checks
    for what, token in {
        "no token": None,
        **refused_tokens(app, origin, stack or ANY_STACK),
    }.items():
        status = client.get(protected, token).status
        # Its own failure, such as keys it cannot read, lets nobody in either.
        failed = status >= 500
        checks.append(
            Check(
                codes.APPS_NOT_ANSWERING if failed else codes.APPS_TOKEN_ACCEPTED,
                protected,
                f"{what}: {status}",
                f"the app answers 401 to {what}",
                status == 401,
                "See the app's log. It must reach the public keys at "
                f"{stack or 'your Metrics Book'}/api/auth/jwks."
                if failed
                else "Check the token on every request, before anything else: "
                "person() of @metrics-book/app does.",
            )
        )
    return checks
