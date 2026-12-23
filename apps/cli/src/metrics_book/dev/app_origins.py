"""`mb dev up --app NAME=ORIGIN`: where a developer runs an app of apps/ on this
machine. It reaches the development stack's api as APP_ORIGINS and nothing else;
the project's file keeps the https origin."""

import re
from collections.abc import Sequence
from difflib import get_close_matches
from pathlib import Path

from metrics_book.dev import DevError
from metrics_book.project import ProjectError
from metrics_book.project.app_files import FOLDER, load_app_files

# As LOCAL_ORIGIN in apps/api/src/access/app-origins.ts, which decides at start.
# Another name than localhost, or the browser would send the app our cookie.
LOCAL_ORIGIN = re.compile(
    r"http://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.localhost(?::([1-9][0-9]{0,4}))?"
)


def local_app_origins(root: Path, given: Sequence[str]) -> tuple[tuple[str, str], ...]:
    """Each --app as (name, origin), or a DevError on the first wrong one."""
    if not given:
        return ()
    try:
        declared = [app.name for app in load_app_files(root)]
    except ProjectError as error:
        raise DevError(
            str(error), field=error.field or FOLDER, suggestion=error.suggestion
        ) from error
    origins: dict[str, str] = {}
    for entry in given:
        name, _, origin = entry.partition("=")
        host = name.replace("_", "-")
        example = f"--app {name}=http://{host}.localhost:5174"
        if name not in declared:
            near = get_close_matches(name, declared, n=1, cutoff=0)
            raise DevError(
                f"--app names {name or 'nothing'}, which {FOLDER}/ does not declare",
                field="--app",
                suggestion=f"Use {near[0]}, or declare it with mb apps new."
                if near
                else "Declare it first: mb apps new purchasing",
            )
        found = LOCAL_ORIGIN.fullmatch(origin)
        if found is None or int(found[1] or 80) > 65535:
            raise DevError(
                "--app takes http://<name>.localhost:<port>, a host of this machine "
                "that is not localhost itself, with nothing after the port",
                field="--app",
                suggestion=example,
            )
        if name in origins or origin in origins.values():
            raise DevError(
                "--app names each app and each origin once",
                field="--app",
                suggestion=example,
            )
        origins[name] = origin
    return tuple(origins.items())
