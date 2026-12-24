"""A project's compose.yml: the core's stack/compose.yml, with the project's images."""

import re

from metrics_book.assets import ASSETS

HEADER = """\
# Written by mb from the stack/compose.yml of the Metrics Book core this
# project pins in stack.yml. mb check refuses a copy that differs from the core.
# A change to the stack is a pull request to the core.
#
# Only api publishes a port. mb build builds the images from one commit of
# this project and sets the four MB_*_IMAGE variables, which have no default.
# Needs Docker Engine 28 or newer. The files it binds are the core's too,
# which mb writes under .metrics_book/stack/.
"""

IMAGE_VARIABLE = re.compile(r"\$\{(MB_(API|JOBS|ANFRA|CERBOS)_IMAGE):\?[^}]*\}")
# A bind source the core names beside its stack/compose.yml, and where a
# project holds the copies of those files.
BIND_SOURCE = re.compile(r"^(\s+source: )\./", re.MULTILINE)
STACK = ".metrics_book/stack"


def project_compose(
    name: str,
    source: str = "compose.yml",
    *,
    syncs_enabled: bool = False,
    connection_actions_enabled: bool = False,
    notifications_enabled: bool = False,
) -> str:
    """The core's compose file under this project's header, its images named.

    The services still read their images from the MB_*_IMAGE variables, which
    `mb build` sets; an unset one stops compose with the name of the image it
    stands for, `<name>-api:<git sha>` and so on. A file the core's compose
    binds from beside it is bound from the project's copy in .metrics_book/stack.
    Any of syncs, connection actions and notifications keeps the sending settings and
    volume of `jobs`; the private state in it is the sync lane's.
    """
    core = (ASSETS / source).read_text()
    # The core's first paragraph is about the core's own file and tests.
    _, _, body = core.partition("\n\n")

    def named(match: re.Match[str]) -> str:
        variable, service = match.group(1), match.group(2).lower()
        return (
            f"${{{variable}:?{variable} is not set; "
            f"mb build sets it to {name}-{service}:<git sha>}}"
        )

    body = BIND_SOURCE.sub(rf"\1./{STACK}/", IMAGE_VARIABLE.sub(named, body))
    if not (syncs_enabled or connection_actions_enabled or notifications_enabled):
        body = body.replace("      SYNC_API_ORIGIN: ${MB_SYNC_API_ORIGIN:-}\n", "")
        body = body.replace("      SYNC_STATE_URI: file:///data/sync\n", "")
        body = body.replace(
            "      - type: volume\n"
            "        source: sync_state\n"
            "        target: /data/sync\n",
            "",
        )
        body = body.replace("  sync_state: {}\n", "")
    body = body.replace(
        "${MB_TEXTFILES_PATH:-./monitoring/textfiles}",
        f"${{MB_TEXTFILES_PATH:-./{STACK}/monitoring/textfiles}}",
    )
    return (HEADER + "\n" + body) if source == "compose.yml" else body
