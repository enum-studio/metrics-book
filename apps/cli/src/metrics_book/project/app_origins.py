"""Where this deployment runs each app of apps/: APP_ORIGINS where it names one,
else the file's origin.

The api decides the same in apps/api/src/access/app-origins.ts when it starts, and
stack/tests/fixtures/app_origins.json holds the cases both must answer alike: a
feed is read from the address a person's page is framed from, never from another."""

import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from ipaddress import IPv4Address
from pathlib import Path
from typing import Final
from urllib.parse import urlsplit

from metrics_book.project import ProjectError
from metrics_book.project.app_files import AppFile, _frontend_origins
from metrics_book.project.syncs import public_origin

VARIABLE: Final = "APP_ORIGINS"
# As LOCAL_ORIGIN in apps/api/src/access/app-origins.ts.
LOCAL_ORIGIN: Final = re.compile(
    r"http://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.localhost(?::([1-9][0-9]{0,4}))?"
)
ENTRY: Final = re.compile(r"([a-z0-9_]+)=(\S+)")


@dataclass(frozen=True)
class DeployedOrigin:
    origin: str
    # An address of a developer's own machine, which only a browser on it reaches.
    local: bool


def _refuse(at: str, message: str) -> ProjectError:
    # Never the address itself: a pasted one can hold a password.
    return ProjectError(f"{at} {message}", field=at)


def _host(url: str) -> str | None:
    try:
        return urlsplit(url).hostname
    except ValueError:
        return None


def _loopback(host: str) -> bool:
    if host in ("localhost", "::1"):
        return True
    try:
        return IPv4Address(host).is_loopback
    except ValueError:
        return False


def development_stack(public_base_url: str) -> bool:
    """Whether the stack at this address is on a developer's own machine."""
    host = _host(public_base_url)
    return host is not None and _loopback(host)


def _overrides(value: str, known: Sequence[str]) -> dict[str, str]:
    found: dict[str, str] = {}
    if not value.strip():
        return found
    for index, entry in enumerate(value.split(","), start=1):
        at = f"{VARIABLE}: entry {index}"
        parsed = ENTRY.fullmatch(entry.strip())
        if parsed is None:
            raise _refuse(
                at,
                "must be name=origin, such as "
                "purchasing=https://purchasing.staging.example.com, "
                "with a comma between two",
            )
        name, origin = parsed.groups()
        if name not in known:
            raise _refuse(at, "names an app that apps/ does not declare")
        if name in found:
            raise _refuse(at, f"names {name} a second time")
        found[name] = origin
    return found


def _local(origin: str) -> bool:
    found = LOCAL_ORIGIN.fullmatch(origin)
    # A browser leaves the default port out, so an origin never names it.
    return found is not None and (
        found[1] is None or (int(found[1]) != 80 and int(found[1]) <= 65535)
    )


def deployed_origins(
    apps: Mapping[str, str],
    value: str,
    public_base_url: str,
    frontends: Mapping[str, str],
) -> dict[str, DeployedOrigin]:
    """Each app's origin in this deployment, by name. `apps` holds the origin each
    file names, `frontends` the frontend of access/apps.yml at each origin."""
    overrides = _overrides(value, tuple(apps))
    own = _host(public_base_url)
    taken = {
        origin: f"the frontend {name} in access/apps.yml"
        for origin, name in frontends.items()
    }
    found: dict[str, DeployedOrigin] = {}
    for name, declared in apps.items():
        origin = overrides.get(name, declared)
        at = f"{VARIABLE}: {name}" if name in overrides else f"apps/{name}.yml: origin"
        if own is not None and _host(origin) == own:
            raise _refuse(
                at,
                "is on this stack's own host, PUBLIC_BASE_URL: a browser sends the "
                "sign-in cookie to every port of a host, so an app needs another "
                "host name",
            )
        local = _local(origin) and (own is None or _loopback(own))
        # public_origin takes a written default port, which no origin has.
        if not local and (not public_origin(origin) or origin.endswith(":443")):
            raise _refuse(
                at,
                "must be https and a public host name on the default port, with "
                "nothing after it; http://<name>.localhost:<port> is for a stack "
                "whose PUBLIC_BASE_URL is loopback",
            )
        if (holder := taken.get(origin)) is not None:
            raise _refuse(
                at,
                f"is also the origin of {holder}: a browser lets pages of one origin "
                "read each other, so each needs its own",
            )
        taken[origin] = f"the app {name}"
        found[name] = DeployedOrigin(origin, local)
    return found


def project_origins(
    root: Path, apps: Sequence[AppFile], environ: Mapping[str, str]
) -> dict[str, DeployedOrigin]:
    return deployed_origins(
        {app.name: app.document["origin"] for app in apps},
        environ.get(VARIABLE, ""),
        environ.get("PUBLIC_BASE_URL", ""),
        _frontend_origins(root),
    )
