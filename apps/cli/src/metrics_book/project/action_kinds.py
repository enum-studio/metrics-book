"""What an action does, which operations it may call and whether it has a row.

Nothing here opens a socket. `mb check`, the page catalog and the isolated sender
read an action through these functions, so none of them takes a create for an
update, and the sender holds a `read` to operations that read even where the
check was skipped.
"""

import hashlib
import json
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Literal

from metrics_book.project import validate
from metrics_book.project.action_handlers import Handler, load_handler
from metrics_book.project.app_operations import load_app_operation
from metrics_book.project.connection_operations import (
    ConnectionOperation,
    load_connection_operation,
)
from metrics_book.project.writes import app_target, read_writes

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


def action_connections(document: Mapping[str, Any]) -> tuple[str, ...]:
    """The connections an action calls, the first of which a bare operation is on.
    () for one on a record or on an app's operation."""
    target = document["target"]
    if "connections" in target:
        return tuple(target["connections"])
    return (target["connection"],) if "connection" in target else ()


def deletes_at_the_service(operation: Mapping[str, Any] | None) -> bool:
    return operation is not None and operation["method"] == "DELETE"


def starts_from_nothing(document: Mapping[str, Any]) -> bool:
    """A create never has a row. A read has one where it names an entity."""
    does = document.get("does")
    return does == "create" or (does == "read" and "entity" not in document)


def action_uses(document: Mapping[str, Any]) -> tuple[tuple[str, str], ...]:
    """Each operation an action on a connection may call, with its connection. The
    schema asks for `uses` beside a handler, which has no operation of its own."""
    target = document["target"]
    if "app" in target:
        return ((target["app"], target["operation"]),)
    names = document.get("uses") or [target["operation"]]
    first = action_connections(document)[0]
    pairs = []
    for name in names:
        connection, dot, operation = name.partition(".")
        pairs.append((connection, operation) if dot else (first, connection))
    return tuple(dict.fromkeys(pairs))


def action_scope(document: Mapping[str, Any]) -> tuple[tuple[str, ...], ...] | None:
    """What each call of a create or a read has to carry, or None where its file asks
    for nothing: the fields that hold a person's own values, one group for each
    `within`. Without any, a read carries the key of the row it starts from."""
    does = document.get("does")
    if does not in ("create", "read") or "unscoped" in document:
        return None
    groups: dict[str, list[str]] = {}
    for each in document["fields"]:
        if "within" in each:
            groups.setdefault(each["within"], []).append(each["name"])
    if does == "create" and "entity" in document and not groups:
        # Only the project's row rules can tell that this one needs a value, and
        # `mb check` asks them.
        return None
    return tuple(map(tuple, groups.values()))


def action_from_row(document: Mapping[str, Any]) -> tuple[str, ...]:
    """The columns of the row that the api reads for the handler, as model.dimension."""
    return tuple(document.get("from_row", ()))


def action_steps(document: Mapping[str, Any]) -> tuple[str, ...]:
    """What the run of a handler can be on, in the words a person reads."""
    return tuple(document.get("steps", ()))


@dataclass(frozen=True)
class ActionWaits:
    """How a handler may end a run and be woken for another: the shortest pause, the
    most wakes and the longest time from the first run to the last wake."""

    pause_seconds: int
    wakes: int
    total_seconds: int = 600

    @classmethod
    def of(cls, document: Mapping[str, Any]) -> "ActionWaits | None":
        return cls(**document["waits"]) if "waits" in document else None


def _declared_operation(
    connections: Mapping[str, Mapping[str, Any]], connection: str, operation: str
) -> Mapping[str, Any] | None:
    allow = connections.get(connection, {}).get("allow", [])
    return next((entry for entry in allow if entry["operation"] == operation), None)


def _target_operation(
    document: Mapping[str, Any], connections: Mapping[str, Mapping[str, Any]]
) -> Mapping[str, Any] | None:
    target = document["target"]
    if "app" in target or "handler" in target:
        return None
    return _declared_operation(connections, target["connection"], target["operation"])


def action_deletes(
    document: Mapping[str, Any], connections: Mapping[str, Mapping[str, Any]]
) -> bool:
    """Whether an action on a connection can delete, by its word or by a call. An
    app's operation says nothing of it, and is always asked about first."""
    if "app" in document["target"]:
        return False
    if document.get("does") == "delete":
        return True
    if "handler" not in document["target"]:
        return deletes_at_the_service(_target_operation(document, connections))
    return any(
        deletes_at_the_service(_declared_operation(connections, *pair))
        for pair in action_uses(document)
    )


def action_facts(
    document: Mapping[str, Any], connections: Mapping[str, Mapping[str, Any]]
) -> dict[str, Any]:
    """What an action does, starts from and may call, each written out for a reader.
    {} for one on a record, where each request creates, changes or hides."""
    if "records" in document["target"]:
        return {}
    if "app" in document["target"]:
        # It starts from the key of an object the app has. That is a key of ours
        # only where the operation names an `entity`, and a mart need not hold it.
        return {
            "does": "update",
            "starts_from": "key",
            "uses": [".".join(pair) for pair in action_uses(document)],
        }
    waits = ActionWaits.of(document)
    return {
        "does": action_does(document, _target_operation(document, connections)),
        "starts_from": "nothing" if starts_from_nothing(document) else "row",
        "uses": [".".join(pair) for pair in action_uses(document)],
        **(
            {
                "limits": vars(ActionLimits.of(document)),
                **({"waits": vars(waits)} if waits is not None else {}),
            }
            if "handler" in document["target"]
            else {}
        ),
    }


def compiled_handler(
    root: Path, name: str, document: Mapping[str, Any]
) -> dict[str, Any]:
    """What `mb build` adds for an action with a handler: its limits written out, and
    what a queued run is bound to. {} for any other."""
    if "handler" not in document["target"]:
        return {}
    declared = load_declared_action(root, name)
    return {
        "limits": vars(declared.limits),
        **({"waits": vars(declared.waits)} if declared.waits is not None else {}),
        "handler_digest": declared.digest,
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
    # What leaves of the row is confirmed too, by whoever is shown it.
    if action_deletes(document, connections) or action_from_row(document):
        added["confirm"] = True
    if facts["starts_from"] == "nothing":
        added["starts_from"] = "nothing"
    if "uses" in document:
        added["uses"] = facts["uses"]
    return added


@dataclass(frozen=True)
class ActionLimits:
    """How long and how much one run of a handler may take. The action's file sets
    them, within the bounds of its schema, so its owner answers for them."""

    timeout_seconds: int = 600
    calls: int = 100
    call_seconds: int = 15
    request_bytes: int = 32768

    @classmethod
    def of(cls, document: Mapping[str, Any]) -> "ActionLimits":
        return cls(**document.get("limits", {}))


def handler_digest(
    document: Mapping[str, Any], handler: Handler, operations: Iterable[str]
) -> str:
    """What a queued run of a handler is bound to: any change to the handler, to what
    its action may do, is given of its row or gives back, or to a connection it calls
    sends nothing."""
    binding = [
        handler.name,
        handler.digest,
        document["does"],
        [".".join(pair) for pair in action_uses(document)],
        list(operations),
        document.get("result"),
        action_scope(document),
        vars(ActionLimits.of(document)),
        # Only where there is any, so that no other send that waits is bound anew.
        *(
            [[list(columns), sorted(document.get("unmask", ()))]]
            if (columns := action_from_row(document))
            else []
        ),
        *([{"waits": vars(waits)}] if (waits := ActionWaits.of(document)) else []),
    ]
    text = json.dumps(
        binding, ensure_ascii=False, separators=(",", ":"), sort_keys=True
    )
    return hashlib.sha256(text.encode()).hexdigest()


class ActionCallRefusedError(ValueError):
    """The action's own file does not let it make this call."""


@dataclass(frozen=True)
class DeclaredAction:
    """One action that sends, as its deployed file says, for the sender."""

    root: Path
    name: str
    reads_only: bool
    from_nothing: bool
    uses: tuple[tuple[str, str], ...]
    result: tuple[Mapping[str, Any], ...]
    connections: tuple[str, ...]
    limits: ActionLimits = ActionLimits()
    scope: tuple[tuple[str, ...], ...] | None = None
    # Both set for an action with a handler, and only there.
    handler: Handler | None = None
    digest: str = ""
    # The app whose operation it is, in place of a connection.
    app: str | None = None
    # The columns of the row the handler is given, read by the api at the press.
    from_row: tuple[str, ...] = ()
    # Not in `digest`: a send keeps its own words, and the sender compares them.
    steps: tuple[str, ...] = ()
    waits: ActionWaits | None = None
    # Stands in for the process's environment where a connection's origin is read;
    # {} for the files alone.
    connection_environ: Mapping[str, str] | None = None

    def operation(
        self,
        connection: str,
        operation: str,
        environ: Mapping[str, str] | None = None,
    ) -> ConnectionOperation:
        """The operation to call, or a refusal. Every call of an action goes through
        here, whichever connection it names, right before it is made. `environ` stands
        in for the process's own, for an app's address; a connection's origin is read
        from `connection_environ`."""
        if (
            connection not in self.connections
            or (connection, operation) not in self.uses
        ):
            raise ActionCallRefusedError("action_operation_undeclared")
        if self.app is not None:
            return load_app_operation(self.root, connection, operation, environ)
        found = load_connection_operation(
            self.root, connection, operation, self.connection_environ
        )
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
    app = app_target(document)
    connections = action_connections(document) if app is None else (app,)
    if not connections:
        raise ValueError("action_target")
    declared = DeclaredAction(
        root,
        name,
        document.get("does") == "read",
        starts_from_nothing(document),
        action_uses(document),
        tuple(document.get("result", ())),
        connections,
        ActionLimits.of(document),
        action_scope(document),
        app=app,
        from_row=action_from_row(document),
        steps=action_steps(document),
        waits=ActionWaits.of(document),
    )
    if "handler" not in document["target"]:
        return declared
    handler = load_handler(root, document["target"]["handler"])
    # Every operation is read here, so a run whose files do not hold together ends
    # before its first call and not between two of them.
    # A digest is the files' alone, so a deployment's origins have no part in it.
    files = replace(declared, connection_environ={})
    operations = [files.operation(*pair).digest for pair in declared.uses]
    return replace(
        declared, handler=handler, digest=handler_digest(document, handler, operations)
    )
