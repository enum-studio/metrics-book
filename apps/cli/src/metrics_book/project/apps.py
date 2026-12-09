"""access/apps.yml: the project's own frontends that act as the person signed in.

Each declared app is a public OAuth client `app:<name>` with PKCE, linked to
/api/v1 only and held to read scopes. The schema closes the file's shape; the
rules here refuse what would make an app unsafe, each with a code of its own.
The api refuses the same declarations at start (apps/api/src/access/
declared-apps.ts), and also an origin or redirect URI on its own public
origin, which only the deployment knows (PUBLIC_BASE_URL)."""

from collections.abc import Mapping, Sequence
from typing import Any, Final, NamedTuple
from urllib.parse import urlsplit

from metrics_book.output import codes

FILE: Final = "access/apps.yml"
# What an app may ask for. apps/api/src/auth/client-ids.ts holds the same list.
SCOPE_CEILING: Final = ("profile", "offline_access", "metrics:read")
# The two loopback hosts plain http may name, on any port.
LOCAL_HOSTS: Final = ("localhost", "127.0.0.1")

APP_CODES: Final = (
    codes.APPS_NAME_REPEATED,
    codes.APPS_NOT_HTTPS,
    codes.APPS_WILDCARD,
    codes.APPS_ORIGIN_NOT_BARE,
    codes.APPS_REDIRECT_INVALID,
    codes.APPS_SCOPE_NOT_ALLOWED,
)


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
        "A redirect URI or origin is https, except http://localhost and "
        "http://127.0.0.1 on any port",
        f"https://{rest}",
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
            if problem := _secure_problem(where, uri, parts):
                found.append(problem)
            elif (
                not parts.hostname
                or parts.fragment
                or "#" in uri
                or parts.username is not None
                or parts.password is not None
            ):
                found.append(
                    AppProblem(
                        where,
                        codes.APPS_REDIRECT_INVALID,
                        uri,
                        "A redirect URI is an absolute URL with a host, and no "
                        "user name, password or #fragment",
                        "https://portal.example.com/auth/callback",
                    )
                )
        for entry, origin in enumerate(app.get("origins") or []):
            where = f"{at}.origins[{entry}]"
            if "*" in origin:
                found.append(_wildcard(where, origin))
                continue
            parts = _split(origin)
            if problem := _secure_problem(where, origin, parts):
                found.append(problem)
                continue
            bare = bare_origin(origin)
            if bare != origin or parts.username is not None:
                found.append(
                    AppProblem(
                        where,
                        codes.APPS_ORIGIN_NOT_BARE,
                        origin,
                        "An origin is scheme, host and port as a browser sends "
                        "it: lowercase, no default port, and no path, query, "
                        "fragment or trailing slash",
                        bare or "https://portal.example.com",
                    )
                )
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
