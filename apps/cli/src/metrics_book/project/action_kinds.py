"""What an action does, which operations it may call and whether it has a row.

Nothing here opens a socket. `mb check`, the page catalog and the isolated sender
read an action through these functions, so none of them takes a create for an
update, and the sender holds a `read` to operations that read even where the
check was skipped.
"""

from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from metrics_book.project import validate
from metrics_book.project.connection_operations import (
    ConnectionOperation,
    load_connection_operation,
)
from metrics_book.project.writes import read_writes

Does = Literal["create", "read", "update", "delete"]


def action_does(
    document: Mapping[str, Any], operation: Mapping[str, Any] | None
) -> Does | None:
    """What a schema-valid action does; None for a record, where each request says."""
    if "records" in document["target"]:
        return None
    if "does" in document:
        does: Does = document["does"]
        return does
    return "delete" if deletes_at_the_service(operation) else "update"


def deletes_at_the_service(operation: Mapping[str, Any] | None) -> bool:
    return operation is not None and operation["method"] == "DELETE"


def starts_from_nothing(document: Mapping[str, Any]) -> bool:
    """A create never has a row. A read has one where it names an entity."""
    does = document.get("does")
    return does == "create" or (does == "read" and "entity" not in document)


def action_uses(document: Mapping[str, Any]) -> tuple[tuple[str, str], ...]:
    """Each operation an action on a connection may call, with its connection."""
    target = document["target"]
    pairs = []
    for name in document.get("uses", [target["operation"]]):
        connection, dot, operation = name.partition(".")
        pairs.append(
            (connection, operation) if dot else (target["connection"], connection)
        )
    return tuple(dict.fromkeys(pairs))


def _target_operation(
    document: Mapping[str, Any], connections: Mapping[str, Mapping[str, Any]]
) -> Mapping[str, Any] | None:
    target = document["target"]
    allow = connections.get(target["connection"], {}).get("allow", [])
    named = (entry for entry in allow if entry["operation"] == target["operation"])
    return next(named, None)


def action_facts(
    document: Mapping[str, Any], connections: Mapping[str, Mapping[str, Any]]
) -> dict[str, Any]:
    """What an action does, starts from and may call, each written out for a reader.
    {} for one on a record, where each request creates, changes or hides."""
    if "records" in document["target"]:
        return {}
    return {
        "does": action_does(document, _target_operation(document, connections)),
        "starts_from": "nothing" if starts_from_nothing(document) else "row",
        "uses": [".".join(pair) for pair in action_uses(document)],
    }


def compiled_kind(
    document: Mapping[str, Any], connections: Mapping[str, Mapping[str, Any]]
) -> dict[str, Any]:
    """What `mb build` adds to an action for the api: {} for one that updates a
    row, so its entry in the catalog is the same as before actions had kinds."""
    facts = action_facts(document, connections)
    if not facts:
        return {}
    added: dict[str, Any] = {}
    if facts["does"] != "update":
        added["does"] = facts["does"]
    if facts["does"] == "delete" or deletes_at_the_service(
        _target_operation(document, connections)
    ):
        added["confirm"] = True
    if facts["starts_from"] == "nothing":
        added["starts_from"] = "nothing"
    if "uses" in document:
        added["uses"] = facts["uses"]
    return added


class ActionCallRefusedError(ValueError):
    """The action's own file does not let it make this call."""


@dataclass(frozen=True)
class DeclaredAction:
    """One action on a connection as its deployed file says, for the sender."""

    root: Path
    name: str
    reads_only: bool
    from_nothing: bool
    uses: tuple[tuple[str, str], ...]
    result: tuple[Mapping[str, Any], ...]

    def operation(self, connection: str, operation: str) -> ConnectionOperation:
        """The operation to call, or a refusal. Every call of an action goes through
        here, whichever connection it names, right before it is made."""
        if (connection, operation) not in self.uses:
            raise ActionCallRefusedError("action_operation_undeclared")
        found = load_connection_operation(self.root, connection, operation)
        if self.reads_only and not found.reads:
            raise ActionCallRefusedError("action_read_writes")
        return found


def load_declared_action(root: Path, name: str) -> DeclaredAction:
    definition = next(
        (item for item in read_writes(root, "actions") if item.name == name), None
    )
    if definition is None:
        raise ValueError("action_missing")
    document = definition.document
    validate(str(definition.path), document, "action")
    if "connection" not in document["target"]:
        raise ValueError("action_target")
    return DeclaredAction(
        root,
        name,
        document.get("does") == "read",
        starts_from_nothing(document),
        action_uses(document),
        tuple(document.get("result", ())),
    )
