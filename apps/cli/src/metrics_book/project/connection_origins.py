"""Where this deployment sends for each connection of connections/:
CONNECTION_ORIGINS, which names every one once it is set, else the file's origin.

The api reads the variable when it starts (apps/api/src/access/connection-origins.ts),
and stack/tests/fixtures/connection_origins.json holds the cases both must answer
alike. A value that cannot be read sends nothing: never to the file's origin in its
place."""

import hashlib
import json
from collections.abc import Collection, Mapping
from typing import Final

from metrics_book.project.origin_overrides import read_overrides, refuse
from metrics_book.project.syncs import public_origin

VARIABLE: Final = "CONNECTION_ORIGINS"


def deployed_connection_origins(known: Collection[str], value: str) -> dict[str, str]:
    """This deployment's origin for each connection: none where the variable is blank,
    else one for every name in `known`."""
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
    # One left out would be sent to the file's origin, which is production's.
    if found and (missing := sorted(set(known) - set(found))):
        raise refuse(
            f"{VARIABLE}: {missing[0]}",
            "is missing: once set it names every connection of connections/; write "
            f"the origin of connections/{missing[0]}.yml to send there on purpose",
        )
    return found


def bound_digest(
    digest: str, connections: Collection[str], origins: Mapping[str, str]
) -> str:
    """What a queued send is bound to: `digest`, which the files make, and the origins
    in use for the connections its action may call. The api does the same
    (apps/api/src/services/action-send.ts), and
    stack/tests/fixtures/connection_bindings.json holds the cases for both."""
    moved = [
        [name, origins[name]] for name in sorted(set(connections)) if name in origins
    ]
    if not moved:
        return digest
    text = json.dumps([digest, moved], separators=(",", ":"))
    return hashlib.sha256(text.encode()).hexdigest()
