"""Build what a connection signs in with: a token request or a signed token.

Nothing here opens a socket. The sender sends what this module builds, and
`mb connections test` prints it, so the two cannot differ. An error names the
rule that broke and never holds a value.
"""

import base64
import copy
import json
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from difflib import get_close_matches
from typing import Any
from urllib.parse import quote, quote_plus, urlencode, urlsplit

from metrics_book.project.syncs import origin_problem

SEND_ID = "{send_id}"
# Each gives the one token a send carries, so a connection has at most one.
TOKEN_METHODS = ("client_credentials", "jwt", "refresh_token")
_JWT_BEARER = "urn:ietf:params:oauth:grant-type:jwt-bearer"
# As much as any secret. All that one lane holds shares 16 KiB (MAX_CREDENTIAL_BYTES).
_KEY_BYTES = 8192
# A service refuses a token issued in its future, so one is dated a little back.
_CLOCK_SKEW_SECONDS = 30
_LIFETIME_SECONDS = 300
_TOKEN_PATH = re.compile(r"/[A-Za-z0-9._~!$&'()*+,;=:@/-]*")
_FIELD = re.compile(r"\{[a-z][a-z0-9_]*\}")
_QUERY_NAME = re.compile(r"[A-Za-z0-9._~-]{1,64}")
# The core sets these, or sends them from a secret.
_TOKEN_FIELDS = frozenset(
    {
        "grant_type",
        "client_id",
        "scope",
        "audience",
        "assertion",
        "client_assertion",
        "code",
    }
)
_CLAIMS = frozenset({"iss", "sub", "iat", "exp", "nbf"})
# Ways to sign in that the spec names and nothing does yet.
_NOT_BUILT = ("script", "client_certificate")
_CHANGES = (
    "changes says whether the service gives a new refresh token at each use: a "
    "changed token is lost, because nothing stores the new one yet"
)

EXAMPLES = {
    "headers": "headers: [{name: X-Api-Key, secret: CONNECTION__SHOP__API_KEY}]",
    "basic": "basic: {username: CONNECTION__SHOP__USERNAME, "
    "password: CONNECTION__SHOP__PASSWORD}",
    "url": "url: CONNECTION__SHOP__URL",
    "query": "query: {name: api_key, secret: CONNECTION__SHOP__API_KEY}",
    "sign": "sign: {scheme: standard_webhooks, secret: CONNECTION__SHOP__SIGNING_KEY}",
    "client_credentials": "client_credentials: "
    "{url: https://shop.example.com/oauth/token, "
    "client_id: CONNECTION__SHOP__CLIENT_ID, "
    "client_secret: CONNECTION__SHOP__CLIENT_SECRET}",
    "jwt": "jwt: {algorithm: RS256, key: CONNECTION__SHOP__KEY, issuer: my-app, "
    "claims: {aud: https://shop.example.com}}",
    "refresh_token": "refresh_token: {url: https://shop.example.com/oauth/token, "
    "client_id: CONNECTION__SHOP__CLIENT_ID, "
    "client_secret: CONNECTION__SHOP__CLIENT_SECRET, "
    "refresh_token: CONNECTION__SHOP__REFRESH_TOKEN, changes: false}",
}


@dataclass(frozen=True)
class ConnectionProblem:
    code: str
    field: str
    value: object
    rule: str
    suggestion: str


class TokenRefusedError(ValueError):
    """The token's address answered without a usable token."""


class TokenChangesError(ValueError):
    """The service gives a new refresh token at each use, which nothing keeps."""


@dataclass(frozen=True)
class TokenRequest:
    """One POST for a token. Its headers and body hold secrets, so no repr does."""

    host: str
    target: str
    headers: tuple[tuple[str, str], ...] = field(repr=False)
    body: bytes = field(repr=False)


def one_line(value: str, limit: int = 8192) -> bool:
    return 0 < len(value) <= limit and all(32 <= ord(c) <= 126 for c in value)


def one_line_secret(secrets: Mapping[str, str], name: str) -> str:
    value = secrets[name]
    if not one_line(value):
        raise ValueError("connection_secret_value")
    return value


def token_method(auth: Mapping[str, Any] | None) -> tuple[str, dict[str, Any]] | None:
    return next(
        ((name, auth[name]) for name in TOKEN_METHODS if auth and name in auth), None
    )


def token_header(settings: Mapping[str, Any]) -> tuple[str, str]:
    """The header that carries the token, and what stands before it."""
    header = settings.get("header", "Authorization")
    bearer = "Bearer " if header.lower() == "authorization" else ""
    return header, settings.get("prefix", bearer)


def _exchange(name: str, settings: Mapping[str, Any]) -> dict[str, Any] | None:
    """The settings that say where a token is fetched, or None without a fetch."""
    return settings.get("exchange") if name == "jwt" else dict(settings)


def sign_in_secrets(auth: Mapping[str, Any]) -> list[str]:
    used = [auth["query"]["secret"]] if "query" in auth else []
    for name in TOKEN_METHODS:
        settings = auth.get(name, {})
        used += [
            settings[key]
            for key in ("client_id", "client_secret", "key", "refresh_token")
            if key in settings
        ]
    return used


def key_secrets(auth: Mapping[str, Any] | None) -> set[str]:
    """The names whose value is a key or a file, so it may hold line breaks."""
    return {auth["jwt"]["key"]} if auth and "jwt" in auth else set()


def ambiguous_path(path: str) -> bool:
    """Whether a server may read a declared path as another one."""
    return ".." in path or "//" in path or "." in path.split("/")


def _token_url_problem(url: str) -> str | None:
    parts = re.fullmatch(r"(https://[^/?#]*)(/[^?#]*)", url)
    if parts is None:
        return "A token address is https, with a path and no query"
    if problem := origin_problem(parts[1]):
        return f"A token address is on a public host ({problem})"
    if not _TOKEN_PATH.fullmatch(parts[2]) or ambiguous_path(parts[2]):
        return "A token address has a plain path, without %, /./, .. or //"
    return None


def _same_address(url: str, document: Mapping[str, Any]) -> str | None:
    """The allowed operation that could reach the token's address."""
    token = urlsplit(url)
    if token.hostname != urlsplit(document["origin"]).hostname:
        return None
    if "url" in document["auth"]:
        # That path is a secret, so nothing here can tell the two apart.
        return "auth.url"
    path = token.path.rstrip("/").lower()
    for entry in document["allow"]:
        parts = _FIELD.split(entry.get("path", "").rstrip("/").lower())
        # A field's %2F is a slash to many servers, so it may span segments.
        if re.fullmatch(".+".join(map(re.escape, parts)), path):
            return str(entry["operation"])
    return None


def moved_sign_in(document: Mapping[str, Any], origin: str) -> dict[str, Any] | None:
    """`auth` as a deployment that sends to `origin` reads it. A token address on the
    connection's own origin moves with it; one on another host, a login service's,
    stays as the file says. Raises where an allowed operation could then reach it."""
    auth: dict[str, Any] | None = copy.deepcopy(document.get("auth"))
    method = token_method(auth)
    if auth is None or method is None:
        return auth
    name, _ = method
    exchange = auth[name].get("exchange") if name == "jwt" else auth[name]
    if exchange is None:
        return auth
    parts = urlsplit(exchange["url"])
    if parts.hostname == urlsplit(document["origin"]).hostname:
        exchange["url"] = origin + parts.path
    elif _same_address(exchange["url"], {**document, "origin": origin}) is not None:
        raise ValueError("connection_token_url")
    return auth


def _credential_field(name: str) -> bool:
    return name.lower().endswith(("secret", "password", "token", "key", "assertion"))


def shape_problems(auth: object) -> dict[str, ConnectionProblem]:
    """What to say where the schema refuses `auth`, by field: a way to sign in
    that does not exist, or one that misses a setting."""
    found: dict[str, ConnectionProblem] = {}
    if not isinstance(auth, dict):
        return found
    methods = ", ".join(EXAMPLES)
    for name in auth:
        where = f"auth.{name}"
        if name not in EXAMPLES:
            near = get_close_matches(str(name), EXAMPLES, n=1)
            hint = f"Did you mean {near[0]}? " if near else ""
            rule = "auth names a way to sign in that Metrics Book has"
            if name in _NOT_BUILT:
                hint, rule = "", f"auth.{name} is not built yet"
            found[where] = ConnectionProblem(
                "auth_unknown",
                where,
                name,
                rule,
                f"{hint}Use one of: {methods}. See mb help connections.",
            )
            continue
        for part, example in (
            (where, EXAMPLES[name]),
            (f"{where}.exchange", "exchange: {url: https://shop.example.com/token}"),
        ):
            found[part] = ConnectionProblem(
                "auth_incomplete",
                part,
                name,
                f"{part} has every setting it needs",
                example,
            )
    return found


def refresh_token_problem(
    auth: Mapping[str, Any] | None,
) -> ConnectionProblem | None:
    """A refresh token is used only where the file says the service keeps it the
    same: using one that changes spends it, and the new one is lost."""
    if not auth or "refresh_token" not in auth:
        return None
    changes = auth["refresh_token"].get("changes")
    if changes is False:
        return None
    return ConnectionProblem(
        "auth_incomplete" if changes is None else "auth_invalid",
        "auth.refresh_token.changes",
        "missing" if changes is None else changes,
        _CHANGES,
        "changes: false"
        if changes is None
        else "A service that changes it cannot be used from an action yet.",
    )


def sign_in_problems(document: Mapping[str, Any]) -> list[ConnectionProblem]:
    """What is wrong with how a schema-valid connection fetches or signs a token."""
    auth = document.get("auth") or {}
    found: list[ConnectionProblem] = []

    def refuse(where: str, value: object, rule: str, suggestion: str) -> None:
        found.append(
            ConnectionProblem("auth_invalid", f"auth.{where}", value, rule, suggestion)
        )

    if query := auth.get("query"):
        if not _QUERY_NAME.fullmatch(query["name"]):
            refuse(
                "query",
                query["name"],
                "A query name is letters, digits, dots, dashes and underscores",
                "api_key",
            )
        if "url" in auth:
            refuse(
                "query",
                "url",
                "Under auth.url the secret URL holds the whole query",
                "Remove auth.query.",
            )
    methods = [name for name in TOKEN_METHODS if name in auth]
    if len(methods) > 1:
        refuse(
            methods[1],
            methods[1],
            "A connection signs in for one token",
            f"Keep {methods[0]} or {methods[1]}.",
        )
    if problem := refresh_token_problem(auth):
        found.append(problem)
    for name in methods:
        settings = auth[name]
        if name == "jwt":
            _jwt_problems(settings, refuse)
        exchange = _exchange(name, settings)
        if exchange is None:
            continue
        where = "jwt.exchange" if name == "jwt" else name
        if exchange.get("send") == "basic" and "client_secret" not in exchange:
            refuse(
                f"{where}.send",
                "basic",
                "Basic sends an id and a secret",
                "Add client_secret, or leave send out.",
            )
        for extra in exchange.get("extra", {}):
            if extra.lower() in _TOKEN_FIELDS or _credential_field(extra):
                refuse(
                    f"{where}.extra",
                    extra,
                    "extra is public and adds only fields the core does not send",
                    "Use the setting of that name, or a secret.",
                )
        if exchange.get("grant") == "bearer":
            for key in sorted({"scope", "audience", "extra"} & exchange.keys()):
                refuse(
                    f"{where}.{key}",
                    key,
                    "With grant: bearer the token request has no body",
                    f"Remove {key}.",
                )
        rule = _token_url_problem(exchange["url"])
        same = None if rule else _same_address(exchange["url"], document)
        if same:
            rule = f"No operation may reach the token's address, and {same} can"
        if rule:
            found.append(
                ConnectionProblem(
                    "token_url_unsafe",
                    f"auth.{where}.url",
                    exchange["url"],
                    rule,
                    f"Remove or narrow {same}."
                    if same
                    else "https://shop.example.com/oauth/token",
                )
            )
    return found


def _jwt_problems(
    settings: Mapping[str, Any], refuse: Callable[[str, object, str, str], None]
) -> None:
    for claim, value in settings.get("claims", {}).items():
        if claim in _CLAIMS:
            refuse(
                "jwt.claims",
                claim,
                "The core sets the times, and issuer and subject have a setting",
                {"iss": "issuer: my-app", "sub": "subject: my-app"}.get(
                    claim, "lifetime: 300"
                ),
            )
        elif any(
            isinstance(each, str) and re.search(r"[{}]", each.replace(SEND_ID, ""))
            for each in (value if isinstance(value, list) else [value])
        ):
            refuse(
                "jwt.claims",
                claim,
                f"Only {SEND_ID} is filled in",
                "Remove the braces.",
            )
    for name in ("issuer", "subject", "key_id"):
        value = settings.get(name)
        if isinstance(value, dict):
            if "key_field" not in settings:
                refuse(
                    f"jwt.{name}",
                    name,
                    "A field is read from a key that is a JSON file",
                    "key_field: private_key",
                )
            elif value["field"] == settings["key_field"]:
                refuse(
                    f"jwt.{name}",
                    value["field"],
                    "The private key is no public part of a token",
                    f"Name another field of the file, not {settings['key_field']}.",
                )
        elif value is not None and not one_line(value):
            refuse(
                f"jwt.{name}",
                # Its value may be the key, pasted here by mistake.
                name,
                "A fixed value is one line of printable ASCII",
                f"{name}: my-app",
            )


def _basic(username: str, password: str) -> str:
    # RFC 6749 section 2.3.1 encodes both before they are joined.
    pair = f"{quote_plus(username)}:{quote_plus(password)}"
    return "Basic " + base64.b64encode(pair.encode()).decode()


def _segment(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode()


# The least an RSA key may be to sign with.
LEAST_RSA_BITS = 2048


def _signature(algorithm: str, pem: str, message: bytes) -> bytes:
    # Loaded here, since mb reads connections on commands that never sign.
    from cryptography.exceptions import UnsupportedAlgorithm
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec, padding, rsa
    from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

    key: object = None
    try:
        key = serialization.load_pem_private_key(pem.encode(), password=None)
    except (ValueError, TypeError, UnsupportedAlgorithm):
        # Raised below, outside the handler, so no parser text travels with it.
        key = None
    if algorithm == "RS256" and isinstance(key, rsa.RSAPrivateKey):
        if key.key_size >= LEAST_RSA_BITS:
            return key.sign(message, padding.PKCS1v15(), hashes.SHA256())
    elif (
        algorithm == "ES256"
        and isinstance(key, ec.EllipticCurvePrivateKey)
        and isinstance(key.curve, ec.SECP256R1)
    ):
        r, s = decode_dss_signature(key.sign(message, ec.ECDSA(hashes.SHA256())))
        return r.to_bytes(32, "big") + s.to_bytes(32, "big")
    raise ValueError("connection_secret_key")


def _json_object(text: str | bytes) -> dict[str, Any] | None:
    try:
        document = json.loads(text)
    except (ValueError, RecursionError):
        return None
    return document if isinstance(document, dict) else None


def signed_token(
    settings: Mapping[str, Any],
    secrets: Mapping[str, str],
    *,
    send_id: str,
    timestamp: int,
) -> str:
    material = secrets[settings["key"]]
    if not material or len(material.encode()) > _KEY_BYTES or "\0" in material:
        raise ValueError("connection_secret_key")
    held: dict[str, Any] = {}
    if "key_field" in settings:
        held = _json_object(material) or {}

    def text(value: str | dict[str, str]) -> str:
        found = held.get(value["field"]) if isinstance(value, dict) else value
        if not isinstance(found, str) or not one_line(found):
            raise ValueError("connection_secret_key")
        return found

    pem = held.get(settings["key_field"]) if "key_field" in settings else material
    if not isinstance(pem, str):
        raise ValueError("connection_secret_key")
    issued = timestamp - _CLOCK_SKEW_SECONDS

    def filled(value: Any) -> Any:
        if isinstance(value, list):
            return [filled(each) for each in value]
        return value.replace(SEND_ID, send_id) if isinstance(value, str) else value

    claims = {name: filled(each) for name, each in settings.get("claims", {}).items()}
    claims |= {
        "iat": issued,
        "exp": issued + settings.get("lifetime", _LIFETIME_SECONDS),
    }
    header = {"alg": settings["algorithm"], "typ": "JWT"}
    for name, claim in (("issuer", "iss"), ("subject", "sub")):
        if name in settings:
            claims[claim] = text(settings[name])
    if "key_id" in settings:
        header["kid"] = text(settings["key_id"])
    message = ".".join(
        _segment(json.dumps(part, separators=(",", ":")).encode())
        for part in (header, claims)
    )
    signature = _signature(settings["algorithm"], pem, message.encode())
    return f"{message}.{_segment(signature)}"


def token_request(
    auth: Mapping[str, Any] | None,
    secrets: Mapping[str, str],
    *,
    send_id: str,
    timestamp: int,
) -> TokenRequest | None:
    """The request that fetches this send's token, if its method needs one."""
    method = token_method(auth)
    exchange = _exchange(*method) if method else None
    if method is None or exchange is None:
        return None
    name, settings = method
    headers: list[tuple[str, str]] = []
    form: list[tuple[str, str]] = []
    if name == "jwt":
        token = signed_token(settings, secrets, send_id=send_id, timestamp=timestamp)
        if exchange.get("grant") == "bearer":
            headers.append(("Authorization", "Bearer " + token))
        else:
            form += [("grant_type", _JWT_BEARER), ("assertion", token)]
    else:
        form.append(("grant_type", name))
        if name == "refresh_token":
            refresh = one_line_secret(secrets, settings["refresh_token"])
            form.append(("refresh_token", refresh))
        client_id = one_line_secret(secrets, settings["client_id"])
        client_secret = (
            one_line_secret(secrets, settings["client_secret"])
            if "client_secret" in settings
            else None
        )
        if settings.get("send") == "basic" and client_secret is not None:
            headers.append(("Authorization", _basic(client_id, client_secret)))
        else:
            form.append(("client_id", client_id))
            if client_secret is not None:
                form.append(("client_secret", client_secret))
    form += [(key, exchange[key]) for key in ("scope", "audience") if key in exchange]
    form += exchange.get("extra", {}).items()
    parts = urlsplit(exchange["url"])
    if parts.hostname is None:
        raise ValueError("connection_token_url")
    return TokenRequest(
        parts.hostname, parts.path, tuple(headers), urlencode(form).encode()
    )


def read_token(
    auth: Mapping[str, Any], secrets: Mapping[str, str], answer: bytes
) -> str:
    """The token in the service's answer. Raises without quoting the answer."""
    method = token_method(auth)
    exchange = _exchange(*method) if method else None
    if method is None or exchange is None:
        raise ValueError("connection_token_unused")
    name, settings = method
    document = _json_object(answer) or {}
    if name == "refresh_token":
        given = document.get("refresh_token")
        if given is not None and given != secrets[settings["refresh_token"]]:
            raise TokenChangesError("connection_refresh_token_changes")
    token = document.get(exchange.get("token", "access_token"))
    if not isinstance(token, str) or not one_line(token):
        raise TokenRefusedError("connection_token_answer")
    return token


def sign_in_headers(
    auth: Mapping[str, Any],
    secrets: Mapping[str, str],
    *,
    token: str | None,
    send_id: str,
    timestamp: int,
) -> list[tuple[str, str]]:
    """The header that carries the fetched or signed token."""
    method = token_method(auth)
    if method is None:
        return []
    name, settings = method
    if _exchange(name, settings) is None:
        token = signed_token(settings, secrets, send_id=send_id, timestamp=timestamp)
    if token is None or not one_line(token):
        raise ValueError("connection_token_missing")
    header, prefix = token_header(settings)
    return [(header, prefix + token)]


def query_target(
    auth: Mapping[str, Any], secrets: Mapping[str, str], target: str
) -> str:
    if "query" not in auth:
        return target
    query = auth["query"]
    secret = quote(one_line_secret(secrets, query["secret"]), safe="")
    return f"{target}?{quote(query['name'], safe='')}={secret}"
