"""access/apps.yml: the project's own frontends that act as the person signed in.

Each declared app is a public OAuth client `app:<name>` with PKCE, linked to
/api/v1 only and held to read scopes. The schema closes the file's shape; the
rules here refuse what would make an app unsafe, each with a code of its own.
The api refuses the same declarations at start (apps/api/src/access/
declared-apps.ts), and also what only the deployment knows (PUBLIC_BASE_URL):
an origin or redirect URI on its own public origin, and plain http on a
loopback host while the stack is served over https.

A redirect URI or origin is taken exactly as written. The api parses it as a
browser does (the WHATWG URL standard) and refuses it when that reads back as
anything else; Python has no such parser, so `_as_browsers_read` accepts only
the plain ASCII form both read the same way and refuses the rest, a host in
Unicode included (its punycode form passes)."""

import ipaddress
import re
from collections.abc import Mapping, Sequence
from typing import Any, Final, NamedTuple
from urllib.parse import urlsplit

from metrics_book.output import codes

FILE: Final = "access/apps.yml"
# What an app may ask for. apps/api/src/auth/client-ids.ts holds the same list.
SCOPE_CEILING: Final = ("profile", "offline_access", "metrics:read")
# The loopback hosts plain http may name, on any port: localhost, 127.0.0.1 and
# [::1] (urlsplit reads the host of http://[::1]:5173 as "::1"). The same list
# is LOCAL_HOSTS in apps/api/src/access/declared-apps.ts, which the api checks
# at start, and LOOPBACK in packages/client/src/index.ts, for the tokens
# createApi sends; apps/api/src/access/declared-apps.test.ts keeps the three
# equal.
LOCAL_HOSTS: Final = ("localhost", "127.0.0.1", "::1")

# The plain form of an http(s) URL: lowercase scheme, a host of ASCII
# letters, digits, dots, hyphens and underscores or an IPv6 literal, an
# optional port, then a path and query of characters a browser keeps as
# they are (no backslash, space, quote, brace or the like).
_PLAIN: Final = re.compile(
    r"(?P<scheme>https?)://"
    r"(?P<host>\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)"
    r"(?::(?P<port>[0-9]*))?"
    r"(?P<rest>[/?][A-Za-z0-9._~!$&()+,;=:@/?%-]*)?"
)
_NUMERIC_LABEL: Final = re.compile(r"0[xX][0-9A-Fa-f]*|[0-9]+")
_OCTET: Final = r"(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])"
_IPV4: Final = re.compile(rf"{_OCTET}(?:\.{_OCTET}){{3}}")
_DOT_SEGMENTS: Final = (".", "..", "%2e", ".%2e", "%2e.", "%2e%2e")


class AppProblem(NamedTuple):
    field: str
    code: str
    value: object
    rule: str
    suggestion: str


def _split(value: str) -> Any:
    try:
        parts = urlsplit(value)
        _ = parts.port  # a port that is not a number raises here
    except ValueError:
        return None
    return parts


def _secure(parts: Any) -> bool:
    return parts.scheme == "https" or (
        parts.scheme == "http" and parts.hostname in LOCAL_HOSTS
    )


def _host_as_read(host: str) -> str | None:
    """The host as a browser serializes it, or None where the plain form
    cannot say: an IPv4 address not written as four decimal parts, an IPv6
    literal that does not parse, a punycode label that does not decode."""
    if host.startswith("["):
        try:
            address = ipaddress.IPv6Address(host[1:-1])
        except ValueError:
            return None
        # A browser writes an IPv4-mapped address in hex (::ffff:102:304),
        # Python keeps the dotted form: say nothing rather than disagree.
        return None if address.ipv4_mapped else f"[{address.compressed}]"
    host = host.lower()
    labels = host.split(".")
    last = labels[-2] if labels[-1] == "" and len(labels) > 1 else labels[-1]
    if _NUMERIC_LABEL.fullmatch(last):
        # A browser reads it as an IPv4 address, in any of several notations.
        return host if _IPV4.fullmatch(host) else None
    for label in labels:
        if label.startswith("xn--"):
            try:
                label[4:].encode("ascii").decode("punycode")
            except UnicodeError:
                return None
    return host


def _as_browsers_read(value: str) -> str | None:
    """`value` as a browser's URL parser serializes it, for a value in the
    plain ASCII form; None for anything else, which is refused."""
    plain = _PLAIN.fullmatch(value)
    if plain is None:
        return None
    host = _host_as_read(plain["host"])
    if host is None:
        return None
    port = ""
    if plain["port"]:
        number = int(plain["port"])
        if number > 65535:
            return None
        default = 443 if plain["scheme"] == "https" else 80
        port = "" if number == default else f":{number}"
    rest = plain["rest"] or "/"
    if rest.startswith("?"):
        rest = "/" + rest
    path = rest.split("?", 1)[0]
    if any(segment.lower() in _DOT_SEGMENTS for segment in path.split("/")):
        return None
    return f"{plain['scheme']}://{host}{port}{rest}"


def _punycode(value: str) -> str | None:
    """`value` with its Unicode host in punycode, when that is all that is
    wrong with it, as a suggestion."""
    parts = _split(value)
    if parts is None or not parts.hostname or parts.hostname.isascii():
        return None
    try:
        host = parts.hostname.encode("idna").decode("ascii")
    except UnicodeError:
        return None
    port = "" if parts.port is None else f":{parts.port}"
    fixed = parts._replace(netloc=f"{host}{port}").geturl()
    return fixed if fixed.isascii() else None


def bare_origin(value: str) -> str | None:
    """The origin as a browser sends it in an Origin header, or None when the
    value is no origin at all: lowercase scheme and host, the port only when
    it is not the scheme's default, and nothing after it."""
    parts = _split(value)
    if parts is None or parts.scheme not in ("http", "https") or not parts.hostname:
        return None
    default = 443 if parts.scheme == "https" else 80
    port = "" if parts.port in (None, default) else f":{parts.port}"
    host = f"[{parts.hostname}]" if ":" in parts.hostname else parts.hostname
    return f"{parts.scheme}://{host}{port}"


def _secure_problem(where: str, value: str, parts: Any) -> AppProblem | None:
    if parts is not None and _secure(parts):
        return None
    rest = value.split("://", 1)[-1]
    return AppProblem(
        where,
        codes.APPS_NOT_HTTPS,
        value,
        "A redirect URI or origin is https, except http://localhost, "
        "http://127.0.0.1 and http://[::1] on any port. mb check cannot know "
        "where the stack runs, so it allows those three; the api refuses them "
        "at start when PUBLIC_BASE_URL is https",
        f"https://{rest}",
    )


def _redirect_problem(where: str, uri: str, parts: Any) -> AppProblem | None:
    if (
        not parts.hostname
        or parts.fragment
        or "#" in uri
        or parts.username is not None
        or parts.password is not None
    ):
        return AppProblem(
            where,
            codes.APPS_REDIRECT_INVALID,
            uri,
            "A redirect URI is an absolute URL with a host, and no "
            "user name, password or #fragment",
            "https://portal.example.com/auth/callback",
        )
    read = _as_browsers_read(uri)
    if read == uri:
        return None
    return AppProblem(
        where,
        codes.APPS_REDIRECT_INVALID,
        uri,
        "A redirect URI is written exactly as a browser reads it: a lowercase "
        "ASCII host (punycode for an international name), no default port, a "
        "path, and no backslash, space, quote or . and .. segment",
        _punycode(uri) or read or "https://portal.example.com/auth/callback",
    )


def _origin_problem(where: str, origin: str, parts: Any) -> AppProblem | None:
    bare = bare_origin(origin)
    if (
        bare == origin
        and parts.username is None
        and _as_browsers_read(origin) == f"{origin}/"
    ):
        return None
    return AppProblem(
        where,
        codes.APPS_ORIGIN_NOT_BARE,
        origin,
        "An origin is scheme, host and port as a browser sends it: lowercase "
        "ASCII (punycode for an international name), no default port, and no "
        "path, query, fragment or trailing slash",
        _punycode(origin) or bare or "https://portal.example.com",
    )


def app_problems(document: Mapping[str, Any]) -> list[AppProblem]:
    """Every way the declarations are unsafe. The schema already closed the
    shape, so each app has a name, redirect_uris and scopes."""
    found: list[AppProblem] = []
    apps: Sequence[Mapping[str, Any]] = document.get("apps") or []
    seen: dict[str, int] = {}
    for index, app in enumerate(apps):
        at = f"apps[{index}]"
        name = app["name"]
        if name in seen:
            found.append(
                AppProblem(
                    f"{at}.name",
                    codes.APPS_NAME_REPEATED,
                    name,
                    f"Each app is declared once; apps[{seen[name]}] already "
                    "declares this name",
                    f"Merge the two entries, or rename this one, like {name}_2",
                )
            )
        seen.setdefault(name, index)
        for entry, uri in enumerate(app["redirect_uris"]):
            where = f"{at}.redirect_uris[{entry}]"
            if "*" in uri:
                found.append(_wildcard(where, uri))
                continue
            parts = _split(uri)
            problem = _secure_problem(where, uri, parts) or _redirect_problem(
                where, uri, parts
            )
            if problem:
                found.append(problem)
        for entry, origin in enumerate(app.get("origins") or []):
            where = f"{at}.origins[{entry}]"
            if "*" in origin:
                found.append(_wildcard(where, origin))
                continue
            parts = _split(origin)
            problem = _secure_problem(where, origin, parts) or _origin_problem(
                where, origin, parts
            )
            if problem:
                found.append(problem)
        allowed = [scope for scope in app["scopes"] if scope in SCOPE_CEILING]
        for entry, scope in enumerate(app["scopes"]):
            if scope not in SCOPE_CEILING:
                found.append(
                    AppProblem(
                        f"{at}.scopes[{entry}]",
                        codes.APPS_SCOPE_NOT_ALLOWED,
                        scope,
                        "An app reads only: its scopes are among "
                        + ", ".join(SCOPE_CEILING),
                        "scopes: ["
                        + ", ".join(dict.fromkeys(allowed or ["metrics:read"]))
                        + "]",
                    )
                )
    return found


def _wildcard(where: str, value: str) -> AppProblem:
    return AppProblem(
        where,
        codes.APPS_WILDCARD,
        value,
        "Every redirect URI and origin is written in full: no wildcard",
        "Name each one, like https://portal.example.com",
    )
