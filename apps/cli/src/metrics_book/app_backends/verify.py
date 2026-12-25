"""`mb apps verify`: a running app against its file in git, from this machine.

It changes nothing and reads: the app's manifest, the headers of its first
screen and of each view, what one of its protected addresses says to a request
without a token and to tokens it must refuse, and of each part under `provides`
what it says to a browser's preflight and to a POST without a token, and of each
feed what it says to a GET without its credential. It holds no secret. The tokens
are signed with a key made here and thrown away, so no app can take one by right.

This is the CLI's one client for an address a project's file names. It sends GET,
and to a part's path OPTIONS and a POST that carries no credential and no keys, to
one origin, follows no redirect, uses no proxy or credential of the environment,
stops reading at MAX_BYTES, and gives an app DEADLINE_SECONDS for all of its
answers together (docs/security/agents.md, rule 4). What the app sends is printed
through _said alone."""

import asyncio
import base64
import json
import re
import secrets
from collections.abc import Iterable, Iterator, Mapping
from dataclasses import dataclass
from time import monotonic, time
from typing import Any
from urllib.parse import urlsplit

import httpx
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Check
from metrics_book.project.app_files import AppFile
from metrics_book.project.apps import bare_origin
from metrics_book.remote.transport import verified_tls

MANIFEST = "/.well-known/metrics-book.json"
MAX_BYTES = 256 * 1024
TIMEOUT = httpx.Timeout(10)
# Of the whole check. TIMEOUT alone starts again with each byte that arrives.
DEADLINE_SECONDS = 60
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
    headers: Mapping[str, str]


class AppClient:
    """Calls to one app and nowhere else."""

    def __init__(self, origin: str) -> None:
        self.origin = origin
        parts = urlsplit(origin)
        self._authority = parts.netloc
        # Browsers send every *.localhost name to this machine. A resolver may
        # not know the name, or may ask the network for it.
        local = (parts.hostname or "").endswith(".localhost")
        port = f":{parts.port}" if parts.port else ""
        self._base = f"{parts.scheme}://127.0.0.1{port}" if local else origin
        self._verify = verified_tls() if parts.scheme == "https" else False
        self._ends = monotonic() + DEADLINE_SECONDS

    def get(self, path: str, token: str | None = None) -> Answer:
        sent = {} if token is None else {"Authorization": f"Bearer {token}"}
        return self._call("GET", path, sent)

    def preflight(self, path: str, origin: str) -> Answer:
        """What a browser asks before it lets a page at `origin` POST."""
        return self._call(
            "OPTIONS",
            path,
            {
                "Origin": origin,
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "authorization, content-type",
            },
        )

    def post(
        self, path: str, origin: str, body: object, token: str | None = None
    ) -> Answer:
        """A POST as a page at `origin` sends it, with no other credential."""
        sent = {"Origin": origin, "Content-Type": "application/json"}
        if token is not None:
            sent["Authorization"] = f"Bearer {token}"
        return self._call("POST", path, sent, json.dumps(body).encode())

    def _call(
        self,
        method: str,
        path: str,
        sent: Mapping[str, str],
        content: bytes | None = None,
    ) -> Answer:
        # Uncompressed, so MAX_BYTES bounds what is held and not only what is sent.
        headers = {"Host": self._authority, "Accept-Encoding": "identity", **sent}
        try:
            return asyncio.run(self._read(method, path, headers, content))
        except TimeoutError as error:
            raise self._silent(
                f"not all of it within {DEADLINE_SECONDS} seconds"
            ) from error
        except httpx.HTTPError as error:
            raise self._silent(type(error).__name__) from error

    async def _read(
        self,
        method: str,
        path: str,
        headers: Mapping[str, str],
        content: bytes | None,
    ) -> Answer:
        async with (
            asyncio.timeout(self._ends - monotonic()),
            httpx.AsyncClient(
                verify=self._verify,
                follow_redirects=False,
                trust_env=False,
                timeout=TIMEOUT,
            ) as client,
            client.stream(
                method, self._base + path, headers=headers, content=content
            ) as reply,
        ):
            body = b""
            async for chunk in reply.aiter_raw():
                body += chunk
                if len(body) > MAX_BYTES:
                    body = body[:MAX_BYTES]
                    break
            return Answer(
                reply.status_code,
                tuple(reply.headers.get_list("content-security-policy")),
                body,
                {name.lower(): value for name, value in reply.headers.items()},
            )

    def _silent(self, reason: str) -> RefusalError:
        return refuse(
            codes.APPS_NOT_ANSWERING,
            f"The app did not answer at {self.origin} ({reason})",
            field="origin",
            value=self.origin,
            suggestion="Start the app, or name where it runs with --url.",
        )


def _said(value: object, limit: int = 64) -> str:
    """What the app sent, safe to print: one short line of plain ASCII. A control
    sign, or one that turns the direction of the text, is shown as its number."""
    if not isinstance(value, str):
        return f"no text ({type(value).__name__})"
    line = value[:limit].encode("unicode_escape").decode("ascii")
    return line if len(value) <= limit and len(line) <= limit else f"{line[:limit]}..."


def _listed(values: Iterable[str]) -> str:
    """Several of them: the first ten in order, and how many more there are."""
    names = sorted(values)
    more = f" and {len(names) - 10} more" if len(names) > 10 else ""
    return ", ".join(f"'{_said(each)}'" for each in names[:10]) + more


def _encoded(value: object) -> str:
    text = value if isinstance(value, bytes) else json.dumps(value).encode()
    return base64.urlsafe_b64encode(text).rstrip(b"=").decode()


def refused_tokens(
    app: AppFile, origin: str, stack: str, use: str = "app"
) -> dict[str, str]:
    """Tokens no app may take. Each holds every permission, so an app that reads
    one without checking it answers with data and not with a refusal."""
    key = Ed25519PrivateKey.generate()
    now = int(time())
    claims: dict[str, Any] = {
        "iss": stack,
        "aud": origin,
        "contract": str(app.document["contract"]),
        "use": use,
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
    except (ValueError, RecursionError):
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


def _manifest_checks(app: AppFile, manifest: Mapping[str, Any]) -> Iterator[Check]:
    declared = str(app.document["contract"])
    contract = manifest.get("contract")
    yield Check(
        codes.APPS_MANIFEST_DIFFERS,
        "contract",
        _said(contract),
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
                [f"the app knows {_listed(unknown)}, which nobody can hold"]
                if unknown
                else []
            ),
            *([f"the app ignores {_listed(ignored)}"] if ignored else []),
        ]
        yield Check(
            codes.APPS_MANIFEST_DIFFERS,
            key,
            "; ".join(problems) or len(served),
            f"the app and apps/{app.name}.yml name the same {key}",
            not problems,
            "Add what is missing to the file or to the app, and to its manifest.",
        )


def _frame_check(
    answer: Answer, path: str, stack: str | None, statuses: tuple[int, ...] = (200,)
) -> Check:
    # Every policy counts, and a browser reads the first directive of a name.
    ancestors = []
    for policy in (part for each in answer.policies for part in each.split(",")):
        for directive in policy.split(";"):
            name, *sources = directive.split() or [""]
            if name.lower() == "frame-ancestors":
                ancestors.append(sources)
                break
    exact = all(bare_origin(source) == source for each in ancestors for source in each)
    others = {source for each in ancestors for source in each if source != stack}
    named = stack is None or all(stack in each for each in ancestors)
    shown = " | ".join(" ".join(each) for each in ancestors)
    return Check(
        codes.APPS_FRAME_ANCESTORS,
        path,
        f"others may frame the page too: {_listed(others)}"
        if stack is not None and ancestors and named and others
        else _said(shown, 200)
        if shown
        else "no frame-ancestors",
        "the page names your Metrics Book in frame-ancestors, as an exact origin, "
        "with no wildcard" + ("" if stack is None else f" and no site beside {stack}"),
        answer.status in statuses
        and bool(ancestors)
        and all(ancestors)
        and exact
        and named
        and (stack is None or not others),
        "Send Content-Security-Policy: frame-ancestors "
        f"{stack or 'https://metrics.example.com'} with the page.",
    )


def _words(value: str) -> set[str]:
    return {each.strip().lower() for each in value.split(",") if each.strip()}


def _preflight_check(answer: Answer, path: str, stack: str | None) -> Check:
    """Whether a browser would let a page of the stack, and no other, POST."""
    headers = answer.headers
    allowed = headers.get("access-control-allow-origin", "")
    wrong = [
        what
        for what, passed in (
            (f"status {answer.status}", answer.status in (200, 204)),
            (
                f"Access-Control-Allow-Origin {_said(allowed or 'missing', 100)}",
                allowed == stack
                if stack is not None
                else bare_origin(allowed) == allowed,
            ),
            (
                "Access-Control-Allow-Methods lacks POST",
                "post" in _words(headers.get("access-control-allow-methods", "")),
            ),
            (
                "Access-Control-Allow-Headers lacks authorization or content-type",
                _words(headers.get("access-control-allow-headers", ""))
                >= {"authorization", "content-type"},
            ),
            (
                "Access-Control-Allow-Credentials is sent",
                "access-control-allow-credentials" not in headers,
            ),
            ("Vary lacks Origin", "origin" in _words(headers.get("vary", ""))),
        )
        if not passed
    ]
    return Check(
        codes.APPS_MANIFEST_DIFFERS,
        path,
        "; ".join(wrong) or "allows the stack's origin",
        "the part answers a browser's preflight for your Metrics Book's origin alone, "
        "with no credentials",
        not wrong,
        "Answer OPTIONS as provides() of @metrics-book/app does, with "
        f"Access-Control-Allow-Origin: {stack or 'https://metrics.example.com'}.",
    )


def _part_checks(client: AppClient, app: AppFile, stack: str | None) -> Iterator[Check]:
    """Each part a page asks from a browser (provides)."""
    origin = stack or ANY_STACK
    body = {"contract": str(app.document["contract"]), "keys": []}
    for name, part in app.document.get("provides", {}).items():
        path = str(part["path"])
        yield _preflight_check(client.preflight(path, origin), path, stack)
        tokens = refused_tokens(app, client.origin, origin, f"part:{name}")
        for what, token in {"no token": None, **tokens}.items():
            status = client.post(path, origin, body, token).status
            failed = status >= 500
            yield Check(
                codes.APPS_NOT_ANSWERING if failed else codes.APPS_TOKEN_ACCEPTED,
                path,
                f"POST with {what}: {status}",
                "the part answers 401 to a POST with no token or a wrong one",
                status == 401,
                "See the app's log."
                if failed
                else "Check the token before anything else: provides() of "
                "@metrics-book/app does.",
            )


def _feed_checks(client: AppClient, app: AppFile) -> Iterator[Check]:
    """Each feed holds a whole table, which only the project's own secret opens. A
    person's token is none, and neither is one made up here."""
    for feed in app.document.get("feeds", {}).values():
        path = str(feed["path"])
        for what, token in {
            "no credential": None,
            "a wrong credential": secrets.token_urlsafe(32),
        }.items():
            status = client.get(path, token).status
            failed = status >= 500
            yield Check(
                codes.APPS_NOT_ANSWERING if failed else codes.APPS_TOKEN_ACCEPTED,
                path,
                f"GET with {what}: {status}",
                "the feed answers 401 to a GET without its credential",
                status == 401,
                "See the app's log."
                if failed
                else "Check the credential before anything else: feed() of "
                "@metrics-book/app does.",
            )


def _view_checks(client: AppClient, app: AppFile, stack: str | None) -> Iterator[Check]:
    """Each view a page frames (views), held to what a screen is."""
    for view in app.document.get("views", {}).values():
        # A view of one entity is asked for one that need not exist, so its
        # page may say so with a 404: the header is what is judged.
        written = str(view["path"])
        path = written.replace("{key}", "verify")
        statuses = (200, 404) if "{key}" in written else (200,)
        yield _frame_check(client.get(path), path, stack, statuses)


def verify_app(app: AppFile, origin: str, stack: str | None) -> list[Check]:
    client = AppClient(origin)
    manifest = _manifest(client)
    checks = list(_manifest_checks(app, manifest))
    screen = str(next(iter(app.document["screens"].values()))["path"])
    checks.append(_frame_check(client.get(screen), screen, stack))
    checks.extend(_view_checks(client, app, stack))
    checks.extend(_part_checks(client, app, stack))
    checks.extend(_feed_checks(client, app))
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
                _said(protected, 200),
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
