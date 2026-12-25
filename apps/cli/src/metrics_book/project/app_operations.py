"""One operation of an app's own backend, as an action sends it
(docs/specs/2026-12-23-apps-and-their-contracts.md, D5).

The app's file says where the operation is, which permission it asks for and which
assigned values the app is told of. `mb build` writes that into the action, the api
asks Cerbos about the permission, and the isolated sender reads the same files again
and signs the request. Nothing here opens a socket.
"""

import hashlib
import json
import os
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from metrics_book.project import ProjectError
from metrics_book.project.connection_operations import ConnectionOperation

# The most a send's body may hold, as the database and the sender have it.
BODY_BYTES = 32768


@dataclass(frozen=True)
class AppOperation(ConnectionOperation):
    """An operation of an app, sent as a connection with a signing key is."""

    contract: str = ""
    permission: str = ""
    # The assigned values the app is told of, by name.
    attributes: tuple[str, ...] = ()

    def envelope(
        self,
        *,
        stack: str,
        send_id: str,
        person: str,
        assigned: Mapping[str, object],
        key: str,
        fields: str,
        guest: bool = False,
    ) -> bytes:
        """The body that is signed: what is asked for, by whom, here and nowhere
        else. It holds the person's id and no address of theirs. A guest
        of an open demo is said to be one, by the name their token has, and has no
        assigned values. `fields` is the JSON the database holds, so no number loses a
        digit on its way."""
        document = {
            "contract": self.contract,
            "stack": stack,
            "origin": self.origin,
            "operation": self.operation,
            "permission": self.permission,
            "id": send_id,
            "person": {
                "id": person,
                **({"name": "Guest", "guest": True} if guest else {}),
                "attributes": {
                    name: assigned[name]
                    for name in self.attributes
                    if _texts(assigned.get(name))
                },
            },
            "key": key,
        }
        text = json.dumps(document, ensure_ascii=False, separators=(",", ":"))
        return f'{text[:-1]},"fields":{fields}}}'.encode()


def _texts(value: object) -> bool:
    """A list of text with something in it. An app is told of no number, as in the
    statement it gets of the person (apps/api/src/services/apps.ts)."""
    return (
        isinstance(value, list)
        and bool(value)
        and all(isinstance(each, str) for each in value)
    )


def app_operation_digest(name: str, app: Mapping[str, Any], operation: str) -> str:
    """What a queued send is bound to: any change to it in git sends nothing. Who
    holds the permission is in it, so a narrowed permission stops a queued send."""
    entry = app["operations"][operation]
    permission = app.get("permissions", {}).get(entry["permission"], {})
    text = json.dumps(
        [
            name,
            operation,
            entry["path"],
            entry["permission"],
            str(app["contract"]),
            app["origin"],
            list(app.get("attributes", ())),
            sorted(permission.get("roles", ())),
            permission.get("writes") is True,
            permission.get("sensitive") is True,
            *([permission["policy"]] if "policy" in permission else []),
            *(
                [{"entity": entry["entity"], "unmask": sorted(entry.get("unmask", ()))}]
                if "entity" in entry
                else []
            ),
        ],
        ensure_ascii=False,
        separators=(",", ":"),
    )
    return hashlib.sha256(text.encode()).hexdigest()


def compiled_app_target(
    target: Mapping[str, Any], apps: Mapping[str, Mapping[str, Any]]
) -> dict[str, Any]:
    """The target as the api reads it: with the permission that says who may run it,
    and who holds that. `mb check` names a target that is not there."""
    name, operation = target["app"], target["operation"]
    app = apps.get(name, {})
    entry = app.get("operations", {}).get(operation)
    permission = app.get("permissions", {}).get((entry or {}).get("permission"))
    if entry is None or permission is None:
        raise ProjectError(
            f"apps/{name}.yml declares no operation {operation} with a permission",
            field="target.operation",
            value=operation,
            suggestion=f"Declare {operation} under operations in apps/{name}.yml.",
        )
    return {
        "app": name,
        "operation": operation,
        "label": app["label"],
        "object": entry["object"],
        "permission": entry["permission"],
        "roles": list(permission.get("roles", ())),
        "sensitive": permission.get("sensitive") is True,
        **({"policy": permission["policy"]} if "policy" in permission else {}),
        **({"unmask": list(entry["unmask"])} if "unmask" in entry else {}),
        "digest": app_operation_digest(name, app, operation),
    }


def app_operation_entity(
    target: Mapping[str, Any], apps: Mapping[str, Mapping[str, Any]]
) -> str | None:
    """The entity whose key the operation takes, or None where the key is the app's
    own word and no row of ours stands behind it."""
    operations = apps.get(target["app"], {}).get("operations", {})
    entity = operations.get(target["operation"], {}).get("entity")
    return None if entity is None else str(entity)


def permission_action(
    target: Mapping[str, Any], apps: Mapping[str, Mapping[str, Any]]
) -> dict[str, Any]:
    """What an action on an app's operation takes from the app's file: no roles of
    its own, the target that names the permission, and the operation's entity, which
    a policy reads as `R.attr.entity`."""
    entity = app_operation_entity(target, apps)
    return {
        "roles": [],
        "target": compiled_app_target(target, apps),
        **({} if entity is None else {"entity": entity}),
    }


def app_documents(root: Path) -> dict[str, Mapping[str, Any]]:
    # Here, since app_files reads the pages and the semantic rules too.
    from metrics_book.project.app_files import load_app_files

    return {app.name: app.document for app in load_app_files(root)}


def load_app_operation(
    root: Path,
    app: str,
    operation: str,
    environ: Mapping[str, str] | None = None,
) -> AppOperation:
    """The operation at this deployment's origin of the app (APP_ORIGINS)."""
    from metrics_book.project.app_files import load_app_files
    from metrics_book.project.app_origins import project_origins
    from metrics_book.project.writes import app_signing_key

    files = load_app_files(root)
    document = next((each.document for each in files if each.name == app), None)
    entry = (document or {}).get("operations", {}).get(operation)
    if document is None or entry is None:
        raise ValueError("app_operation_missing")
    origins = project_origins(root, files, os.environ if environ is None else environ)
    key = app_signing_key(app)
    return AppOperation(
        root.resolve(),
        app,
        operation,
        origins[app].origin,
        "POST",
        entry["path"],
        "",
        "",
        (key,),
        json.dumps(
            {
                "auth": {"sign": {"scheme": "standard_webhooks", "secret": key}},
                "headers": None,
            },
            sort_keys=True,
        ),
        app_operation_digest(app, document, operation),
        False,
        contract=str(document["contract"]),
        permission=entry["permission"],
        attributes=tuple(document.get("attributes", ())),
    )
