"""Where this deployment sends for each connection of connections/:
CONNECTION_ORIGINS where it names one, else the file's origin.

The api reads the variable when it starts (apps/api/src/access/connection-origins.ts),
and stack/tests/fixtures/connection_origins.json holds the cases both must answer
alike. A value that cannot be read sends nothing: never to the file's origin in its
place."""

from collections.abc import Collection
from typing import Final

from metrics_book.project.origin_overrides import read_overrides, refuse
from metrics_book.project.syncs import public_origin

VARIABLE: Final = "CONNECTION_ORIGINS"


def deployed_connection_origins(known: Collection[str], value: str) -> dict[str, str]:
    """This deployment's origin for each connection the variable names."""
    found = read_overrides(
        value,
        known,
        variable=VARIABLE,
        unknown="names a connection that connections/ does not declare",
        example="shop=https://shop.staging.example.com",
    )
    for name, origin in found.items():
        # public_origin takes a written default port, which no origin has.
        if not public_origin(origin) or origin.endswith(":443"):
            raise refuse(
                f"{VARIABLE}: {name}",
                "must be https and a public host name on the default port, with "
                "nothing after it",
            )
    return found
