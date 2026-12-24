"""Resolve one deployed HTTP operation and build its authenticated request.

Nothing here opens a socket. The same rules serve `mb check`, the page catalog
and the isolated sender, so a connection one of them accepts the others do too.
"""

import base64
import hashlib
import hmac
import json
import os
import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal
from urllib.parse import parse_qsl, quote, unquote, unquote_plus, urlencode, urlsplit

from metrics_book.project import ProjectError, validate
from metrics_book.project.connection_origins import (
    VARIABLE as CONNECTION_ORIGINS,
)
from metrics_book.project.connection_origins import deployed_connection_origins
from metrics_book.project.connection_sign_in import (
    SEND_ID,
    ConnectionProblem,
    TokenRequest,
    ambiguous_path,
    moved_sign_in,
    one_line_secret,
    query_target,
    read_token,
    sign_in_headers,
    sign_in_problems,
    sign_in_secrets,
    token_header,
    token_method,
    token_request,
)
from metrics_book.project.syncs import public_origin
from metrics_book.project.writes import connection_secret, read_writes

_PATH = re.compile(r"/(?:[A-Za-z0-9._~!$&'()*+,;=:@/-]|\{[a-z][a-z0-9_]*\})*")
_FIELD = re.compile(r"\{([a-z][a-z0-9_]*)\}")
_HEADER_NAME = re.compile(r"[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}")
_HEADER_VALUE = re.compile(r"[ -~]{0,256}")
# What a 2xx answer says of its call. `unclear` is never taken for done or for refused.
Verdict = Literal["taken", "refused", "unclear"]
# The sender owns these: each changes where, how or how much is sent.
_TRANSPORT_HEADERS = frozenset(
    {
        "host",
        "content-length",
        "content-type",
        "content-encoding",
        "accept-encoding",
        "connection",
        "keep-alive",
        "transfer-encoding",
        "te",
        "trailer",
        "upgrade",
        "expect",
        "cookie",
        "http2-settings",
        # Many destinations let these change the method, path or caller.
        "x-http-method",
        "x-http-method-override",
        "x-method-override",
        "x-original-url",
        "x-rewrite-url",
        "forwarded",
    }
)
_WEBHOOK_HEADERS = ("webhook-id", "webhook-timestamp", "webhook-signature")
_SIGNING_KEY = re.compile(r"whsec_[A-Za-z0-9+/]{32,}={0,2}")


def _credential_header(name: str, value: str) -> bool:
    """Whether a public header looks like a secret written into git by mistake."""
    if value.lower().startswith(("bearer ", "basic ")):
        return True
    lower = name.lower().replace("_", "-")
    if lower in ("authorization", "api-key", "apikey", "x-api-key", "x-apikey"):
        return True
    return lower != "idempotency-token" and lower.endswith(
        (
            "-token",
            "-secret",
            "-api-key",
            "-apikey",
            "-auth-key",
            "-access-key",
            "-subscription-key",
            "private-key",
        )
    )


def auth_secrets(auth: Mapping[str, Any]) -> list[str]:
    """Every secret name `auth` uses, in the order it is written."""
    used = [header["secret"] for header in auth.get("headers", [])]
    used += [
        auth["basic"][key]
        for key in ("username", "password")
        if key in auth.get("basic", {})
    ]
    used += [auth["url"]] if "url" in auth else []
    used += [auth["sign"]["secret"]] if "sign" in auth else []
    return used + sign_in_secrets(auth)


def _one_secret_header(name: str) -> str:
    return "Authorization" if name.endswith("__TOKEN") else "X-API-Key"


def _header_problems(document: Mapping[str, Any]) -> list[ConnectionProblem]:
    auth = document.get("auth")
    named: list[tuple[str, str]] = []
    if auth is None:
        names = document["secret_names"]
        if len(names) == 1:
            named.append((_one_secret_header(names[0]), "secret_names"))
    else:
        named += [(h["name"], "auth.headers") for h in auth.get("headers", [])]
        if "basic" in auth:
            named.append(("Authorization", "auth.basic"))
        sign = auth.get("sign", {})
        if sign.get("scheme") == "standard_webhooks":
            named += [(header, "auth.sign") for header in _WEBHOOK_HEADERS]
        elif "header" in sign:
            named.append((sign["header"], "auth.sign"))
        if method := token_method(auth):
            named.append((token_header(method[1])[0], f"auth.{method[0]}"))
    static = document.get("headers", {})
    named += [(header, "headers") for header in static]
    found: list[ConnectionProblem] = []
    seen: set[str] = set()
    for header, field in named:
        lower = header.lower()
        if (
            not _HEADER_NAME.fullmatch(header)
            or lower in _TRANSPORT_HEADERS
            or lower.startswith(("proxy-", "x-forwarded-"))
        ):
            found.append(
                ConnectionProblem(
                    "header_invalid",
                    field,
                    header,
                    "A header name is a plain token the sender does not set itself",
                    "X-Api-Key",
                )
            )
        elif lower in seen:
            found.append(
                ConnectionProblem(
                    "header_invalid",
                    field,
                    header,
                    "Each header is set once across auth and headers",
                    f"Keep one {header} header.",
                )
            )
        seen.add(lower)
    for header, value in static.items():
        if _credential_header(header, value):
            found.append(
                ConnectionProblem(
                    "header_invalid",
                    "headers",
                    header,
                    "headers is public: it is in git and in the built images",
                    "Send it from a secret under auth.headers.",
                )
            )
    # A prefix may end in a space, as "Token " does. A value may not.
    values = [("headers", name, value, True) for name, value in static.items()]
    if auth is not None:
        values += [
            ("auth.headers", h["name"], h.get("prefix", ""), False)
            for h in auth.get("headers", [])
        ]
        sign = auth.get("sign", {})
        values.append(
            ("auth.sign", sign.get("header", ""), sign.get("prefix", ""), False)
        )
        if method := token_method(auth):
            values.append((f"auth.{method[0]}", *token_header(method[1]), False))
    for field, header, value, whole in values:
        rest = value.replace(SEND_ID, "") if field == "headers" else value
        if (
            not _HEADER_VALUE.fullmatch(value)
            or "{" in rest
            or "}" in rest
            or value.startswith(" ")
            or (whole and (not value or value.endswith(" ")))
        ):
            # The header's name only: its value may be a credential by mistake.
            found.append(
                ConnectionProblem(
                    "header_invalid",
                    field,
                    header,
                    "A header value is printable ASCII, at most 256 characters, "
                    f"without outer spaces; only {SEND_ID} is filled in, "
                    "and only in headers",
                    "Remove the braces, outer spaces and control characters.",
                )
            )
    return found


def connection_problems(
    name: str, document: Mapping[str, Any]
) -> list[ConnectionProblem]:
    """What is wrong with a schema-valid connection's credentials and paths."""
    found: list[ConnectionProblem] = []
    names: list[str] = document["secret_names"]
    auth = document.get("auth")
    prefix = f"CONNECTION__{name.upper()}__"
    if auth is None:
        if len(names) != 1:
            found.append(
                ConnectionProblem(
                    "secrets_invalid",
                    "secret_names",
                    len(names),
                    "Without auth, a connection declares exactly one credential",
                    f"Keep {prefix}TOKEN or {prefix}API_KEY, "
                    "or say how each is used under auth.",
                )
            )
    else:
        used = auth_secrets(auth)
        if missing := sorted(set(used) - set(names)):
            found.append(
                ConnectionProblem(
                    "secrets_invalid",
                    "secret_names",
                    missing[0],
                    "auth uses only names listed in secret_names",
                    f"Add {missing[0]} to secret_names.",
                )
            )
        if unused := sorted(set(names) - set(used)):
            found.append(
                ConnectionProblem(
                    "secrets_invalid",
                    "secret_names",
                    unused[0],
                    "auth uses every name listed in secret_names",
                    f"Use {unused[0]} under auth, or remove it.",
                )
            )
        sign = auth.get("sign")
        if sign is not None:
            extra = sorted({"header", "prefix", "encoding"} & sign.keys())
            if sign["scheme"] == "standard_webhooks" and extra:
                found.append(
                    ConnectionProblem(
                        "auth_invalid",
                        "auth.sign",
                        extra[0],
                        "standard_webhooks fixes its headers and encoding",
                        f"Remove {extra[0]}.",
                    )
                )
            if sign["scheme"] == "hmac_sha256" and "header" not in sign:
                found.append(
                    ConnectionProblem(
                        "auth_invalid",
                        "auth.sign",
                        sign["scheme"],
                        "hmac_sha256 names the header that carries the signature",
                        "header: X-Signature-256",
                    )
                )
    for secret in names:
        if not connection_secret(name, secret):
            found.append(
                ConnectionProblem(
                    "secret_name_invalid",
                    "secret_names",
                    secret,
                    "Connection secret names match the upper-cased file stem",
                    f"{prefix}TOKEN",
                )
            )
        elif auth is None and not secret.endswith(("__TOKEN", "__API_KEY")):
            found.append(
                ConnectionProblem(
                    "secret_name_invalid",
                    "secret_names",
                    secret,
                    "Without auth, the name ends in __TOKEN (Bearer) "
                    "or __API_KEY (X-API-Key)",
                    "Rename it, or say how it is used under auth.",
                )
            )
    found += _header_problems(document)
    found += sign_in_problems(document)
    from_secret = auth is not None and "url" in auth
    for entry in document["allow"]:
        path = entry.get("path")
        where = f"allow.{entry['operation']}.path"
        if from_secret:
            if path is not None:
                found.append(
                    ConnectionProblem(
                        "path_invalid",
                        where,
                        path,
                        "Under auth.url the secret URL is the path",
                        "Remove path.",
                    )
                )
        elif path is None or not _PATH.fullmatch(path) or ambiguous_path(path):
            found.append(
                ConnectionProblem(
                    "path_invalid",
                    where,
                    path,
                    "Paths start with / and have no query, /./, traversal "
                    "or ambiguous placeholders",
                    "/tasks",
                )
            )
    return found


def operation_reads(entry: Mapping[str, Any]) -> bool:
    """Whether calling a declared operation changes nothing at the service: a GET
    does unless it says reads: false, any other only where it says reads: true."""
    return entry.get("reads", entry["method"] == "GET") is True


def operation_digest(document: Mapping[str, Any], entry: Mapping[str, Any]) -> str:
    """What a queued send is bound to: any change to it sends nothing.

    A connection without `auth` or `headers` keeps the four values the API
    computes itself (`services/action-send.ts`), so queued sends survive an
    upgrade. Any other is written into the page catalog for the API to read.
    """
    names: list[str] = document["secret_names"]
    path = entry.get("path", "")
    if "auth" not in document and "headers" not in document:
        binding: list[object] = [document["origin"], entry["method"], path, names[0]]
    else:
        binding = [
            document["origin"],
            entry["method"],
            path,
            sorted(names),
            {"auth": document.get("auth"), "headers": document.get("headers")},
        ]
    text = json.dumps(
        binding, ensure_ascii=False, separators=(",", ":"), sort_keys=True
    )
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _dot_segment(text: str) -> bool:
    """Whether a server that decodes %2F or %5C could walk out of the path here."""
    return any(part in (".", "..") for part in re.split(r"[/\\]", text))


def _url_target(origin: str, value: str) -> str:
    """The path and query of a secret URL, if it is on the origin in use."""
    if " " in value:
        raise ValueError("connection_secret_url")
    parts = urlsplit(value)
    host = urlsplit(origin).hostname
    if (
        parts.scheme != "https"
        or host is None
        or parts.netloc.lower() not in (host, f"{host}:443")
        or "#" in value
    ):
        raise ValueError("connection_secret_url")
    return (parts.path or "/") + (f"?{parts.query}" if parts.query else "")


# A name in an address that says its value is the secret, such as access_token.
_SECRET_NAME = re.compile(
    r"(?:token|key|sig|signature|secret|password|passwd|pwd)$|^code$", re.IGNORECASE
)
_CLOCK = r"[0-9]{2}:?[0-9]{2}(?::?[0-9]{2}(?:\.[0-9]+)?)?"
# A day, a time, both, or a short number. None is a token, and a result has many.
_ORDINARY_VALUE = re.compile(
    rf"[0-9]{{1,11}}|{_CLOCK}|[0-9]{{4}}-?[0-9]{{2}}-?[0-9]{{2}}"
    rf"(?:[T ]{_CLOCK}(?:Z|[+-][0-9]{{2}}:?[0-9]{{2}})?)?"
)


def _is_words(text: str) -> bool:
    """A sentence, such as `a new order came`: only short words, and more than one."""
    words = [word.strip(",.!?:'\"()") for word in text.split()]
    return len(words) > 1 and all(
        not word
        or word.isdecimal()
        or (
            word.isalpha() and len(word) < 16 and (word[1:].islower() or word.isupper())
        )
        for word in words
        if len(word) != 1
    )


def _is_token(written: str) -> bool:
    """Whether a part of a secret address looks like its token. Judged as it reads
    once decoded: `%20` puts no digit in it."""
    if any(map(_is_words, (unquote(written), unquote_plus(written)))):
        return False
    part = unquote(written)
    if _ORDINARY_VALUE.fullmatch(part):
        return False
    digit = any(map(str.isdecimal, part))
    return (
        len(part) >= 16
        or (len(part) >= 8 and digit)
        or (len(part) >= 6 and digit and any(map(str.isalpha, part)))
    )


def _address_tokens(target: str) -> list[str]:
    """What of a secret URL an answer may show without the rest: the parts that can
    be its token, as written and decoded, and the address without its last slash. A
    plain word of the path, such as `services`, is none."""
    path, _, query = target.partition("?")
    found = []
    if path.endswith("/") and path != "/":
        found.append(path[:-1] + (f"?{query}" if query else ""))
    tokens: list[str] = []
    for written in (*path.split("/"), *query.split("&")):
        for piece in (written, *written.split(";")):
            name, named, value = piece.partition("=")
            # The = at the end of a base64 text names nothing.
            if not named or not value.strip("="):
                value = piece
            elif _SECRET_NAME.search(unquote_plus(name)):
                # Its name says what it is, so it need not look like it.
                tokens.append(value)
            for text in (value, unquote(value), unquote_plus(value)):
                parts = [text, text.rstrip("="), *re.split(r"[.;\s]", text)]
                # Some services write a public id before the token: /bot123:<token>.
                parts += [part.rpartition(":")[2] for part in parts]
                tokens += filter(_is_token, parts)
    for token in tokens:
        found += (token, unquote(token), unquote_plus(token))
    return list(dict.fromkeys(found))


def _refusal_at(document: Mapping[str, Any], path: str) -> Verdict:
    """What stands at a path that is empty unless the service refused the call. What
    holds its last name must be there: a GraphQL answer with `errors` alone has none."""
    *parents, last = path.split(".")
    holder = document
    for name in parents:
        inner = holder.get(name)
        if not isinstance(inner, dict):
            return "unclear"
        holder = inner
    at = holder.get(last)
    if at is None or at == [] or at == {}:
        return "taken"
    # An empty text, a zero or a false may say either.
    return "refused" if at else "unclear"


@dataclass(frozen=True)
class ConnectionOperation:
    root: Path
    connection: str
    operation: str
    # Where it is sent: the file's origin, or this deployment's.
    origin: str
    method: str
    path: str
    # Set only by the one-credential form, without auth.
    auth_header: str
    secret_name: str
    secret_names: tuple[str, ...]
    # The declared auth and headers as JSON, so two readings compare equal.
    scheme: str
    digest: str
    # Outside the digest: the sender asks the deployed file at each call.
    reads: bool
    # Where a refusal stands in a 2xx answer. Outside the digest too.
    refused_at: tuple[str, ...] = ()

    def verdict(self, answer: bytes | str | None) -> Verdict:
        """What the body of a 2xx answer says of the call, for the sender to judge.
        One word: nothing that the answer holds leaves here."""
        if not self.refused_at:
            return "taken"
        try:
            document = json.loads(answer or b"")
        except (ValueError, RecursionError):
            return "unclear"
        if not isinstance(document, dict):
            return "unclear"
        found = {_refusal_at(document, path) for path in self.refused_at}
        if "refused" in found:
            return "refused"
        return "unclear" if "unclear" in found else "taken"

    def path_fields(self) -> set[str]:
        """The names a caller fills in the path."""
        return set(_FIELD.findall(self.path))

    def target(self, fields: dict[str, object]) -> str:
        def substitute(match: re.Match[str]) -> str:
            value = fields.get(match[1])
            if isinstance(value, bool):
                scalar = "true" if value else "false"
            elif isinstance(value, (str, int, float)):
                scalar = str(value)
            else:
                raise ValueError("connection_path_field")
            if not scalar or _dot_segment(scalar) or len(scalar.encode()) > 8192:
                raise ValueError("connection_path_field")
            return quote(scalar, safe="")

        target = _FIELD.sub(substitute, self.path)
        # A dot the path declares beside a field may only now stand alone.
        if _dot_segment(unquote(target)):
            raise ValueError("connection_path_field")
        if len(target.encode()) > 8192:
            raise ValueError("connection_path_bound")
        return target

    def request(
        self,
        secrets: Mapping[str, str],
        body: bytes,
        *,
        fields: dict[str, object],
        send_id: str,
        timestamp: int,
        token: str | None = None,
        query: Sequence[tuple[str, str]] = (),
    ) -> tuple[str, list[tuple[str, str]]]:
        """The request target and the headers that carry the credentials.

        `token` is what `read_token` took from the answer to `token_request`. `query`
        is what a handler adds to the address.
        """
        target, headers = self._request(
            secrets,
            body,
            fields=fields,
            send_id=send_id,
            timestamp=timestamp,
            token=token,
        )
        return self._with_query(target, query), headers

    def _with_query(self, target: str, query: Sequence[tuple[str, str]]) -> str:
        if not query:
            return target
        # The names the secret address or the key already uses are not the handler's.
        taken = {
            name.lower()
            for name, _ in parse_qsl(urlsplit(target).query, keep_blank_values=True)
        }
        if any(not name or name.lower() in taken for name, _ in query):
            raise ValueError("connection_query_name")
        added = urlencode(query, quote_via=quote, safe="")
        if len(added) > 8192:
            raise ValueError("connection_query_bound")
        return f"{target}{'&' if '?' in target else '?'}{added}"

    def _request(
        self,
        secrets: Mapping[str, str],
        body: bytes,
        *,
        fields: dict[str, object],
        send_id: str,
        timestamp: int,
        token: str | None,
    ) -> tuple[str, list[tuple[str, str]]]:
        declared = json.loads(self.scheme)
        auth = declared["auth"]
        headers: list[tuple[str, str]] = []
        for header, value in (declared["headers"] or {}).items():
            headers.append((header, value.replace(SEND_ID, send_id)))
        if auth is None:
            value = one_line_secret(secrets, self.secret_name)
            if self.auth_header == "Authorization":
                value = "Bearer " + value
            headers.append((self.auth_header, value))
            return self.target(fields), headers
        for entry in auth.get("headers", []):
            value = entry.get("prefix", "") + one_line_secret(secrets, entry["secret"])
            headers.append((entry["name"], value))
        if basic := auth.get("basic"):
            username = one_line_secret(secrets, basic["username"])
            password = (
                one_line_secret(secrets, basic["password"])
                if "password" in basic
                else ""
            )
            if ":" in username:
                raise ValueError("connection_secret_value")
            encoded = base64.b64encode(f"{username}:{password}".encode()).decode()
            headers.append(("Authorization", "Basic " + encoded))
        if sign := auth.get("sign"):
            key = one_line_secret(secrets, sign["secret"])
            if sign["scheme"] == "standard_webhooks":
                if not _SIGNING_KEY.fullmatch(key):
                    raise ValueError("connection_secret_value")
                signed = f"{send_id}.{timestamp}.".encode() + body
                digest = hmac.new(
                    base64.b64decode(key.removeprefix("whsec_"), validate=True),
                    signed,
                    hashlib.sha256,
                ).digest()
                headers += zip(
                    _WEBHOOK_HEADERS,
                    (
                        send_id,
                        str(timestamp),
                        "v1," + base64.b64encode(digest).decode(),
                    ),
                    strict=True,
                )
            else:
                mac = hmac.new(key.encode(), body, hashlib.sha256)
                signature = (
                    base64.b64encode(mac.digest()).decode()
                    if sign.get("encoding") == "base64"
                    else mac.hexdigest()
                )
                headers.append((sign["header"], sign.get("prefix", "") + signature))
        headers += sign_in_headers(
            auth, secrets, token=token, send_id=send_id, timestamp=timestamp
        )
        if "url" in auth:
            secret_url = one_line_secret(secrets, auth["url"])
            return _url_target(self.origin, secret_url), headers
        return query_target(auth, secrets, self.target(fields)), headers

    def token_request(
        self, secrets: Mapping[str, str], *, send_id: str, timestamp: int
    ) -> TokenRequest | None:
        """What is sent first, where the method trades its secrets for a token."""
        auth = json.loads(self.scheme)["auth"]
        return token_request(auth, secrets, send_id=send_id, timestamp=timestamp)

    def sent_credentials(
        self,
        secrets: Mapping[str, str],
        headers: Iterable[tuple[str, str]],
        token: str | None,
    ) -> tuple[str, ...]:
        """What an answer could repeat of this request that must stay here: the
        secrets, the token, and what was made of them."""
        auth = json.loads(self.scheme)["auth"] or {}
        found = [*secrets.values(), *([token] if token else [])]
        method = token_method(auth)
        made = {"Authorization": "Basic "} if "basic" in auth else {}
        if method is not None:
            header, prefix = token_header(method[1])
            made[header] = prefix
        found += [
            value.removeprefix(made[name]) for name, value in headers if name in made
        ]
        if "url" in auth:
            # As the secret has it: a handler's own query would hide it here.
            target = _url_target(self.origin, one_line_secret(secrets, auth["url"]))
            found += [target, *_address_tokens(target)]
        return tuple(found)

    def read_token(self, secrets: Mapping[str, str], answer: bytes) -> str:
        return read_token(json.loads(self.scheme)["auth"], secrets, answer)


def connection_origins_in_use(
    root: Path, environ: Mapping[str, str] | None = None
) -> dict[str, str]:
    """CONNECTION_ORIGINS against the project's connections, or its refusal. `environ`
    stands in for the process's own; {} reads the files alone."""
    environment = os.environ if environ is None else environ
    return deployed_connection_origins(
        {item.name for item in read_writes(root, "connections")},
        environment.get(CONNECTION_ORIGINS, ""),
    )


def load_connection_operation(
    root: Path,
    connection: str,
    operation: str,
    environ: Mapping[str, str] | None = None,
) -> ConnectionOperation:
    """The operation as this deployment sends it: at the file's origin, or at the one
    CONNECTION_ORIGINS gives the connection, with a token address of its own origin
    moved along. The digest stays the file's. `environ` stands in for the process's
    own; {} reads the files alone."""
    definition = next(
        (item for item in read_writes(root, "connections") if item.name == connection),
        None,
    )
    if definition is None:
        raise ValueError("connection_missing")
    document = definition.document
    validate(str(definition.path), document, "connection")
    entries = [entry for entry in document["allow"] if entry["operation"] == operation]
    problems = connection_problems(connection, document)
    if any(problem.code == "path_invalid" for problem in problems):
        raise ValueError("connection_path_invalid")
    if (
        document["kind"] != "http"
        or not public_origin(document["origin"])
        or len(entries) != 1
        or problems
    ):
        raise ProjectError(
            "Connection requires one declared HTTP operation and credential"
        )
    entry = entries[0]
    names = tuple(document["secret_names"])
    one = names[0] if "auth" not in document else ""
    origin = connection_origins_in_use(root, environ).get(
        connection, document["origin"]
    )
    auth = document.get("auth")
    if origin != document["origin"]:
        auth = moved_sign_in(document, origin)
    return ConnectionOperation(
        root.resolve(),
        connection,
        operation,
        origin,
        entry["method"],
        entry.get("path", ""),
        _one_secret_header(one) if one else "",
        one,
        names,
        json.dumps(
            {"auth": auth, "headers": document.get("headers")},
            sort_keys=True,
        ),
        operation_digest(document, entry),
        operation_reads(entry),
        tuple(entry.get("refused_at", ())),
    )


def has_connection_actions(root: Path) -> bool:
    """Whether any action sends something: to a connection, or to an app."""
    for definition in read_writes(root, "actions"):
        validate(str(definition.path), definition.document, "action")
        # An app's operation is sent by the same process, with a key of its own.
        if "records" not in definition.document["target"]:
            return True
    return False
