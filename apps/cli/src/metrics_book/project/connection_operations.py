"""Resolve one deployed HTTP operation and its credential name."""

import hashlib
import json
import re
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import quote

from metrics_book.project import ProjectError, validate
from metrics_book.project.syncs import public_origin
from metrics_book.project.writes import connection_secret, read_writes

_PATH = re.compile(r"/(?:[A-Za-z0-9._~!$&'()*+,;=:@/-]|\{[a-z][a-z0-9_]*\})*")
_FIELD = re.compile(r"\{([a-z][a-z0-9_]*)\}")


@dataclass(frozen=True)
class ConnectionOperation:
    root: Path
    connection: str
    operation: str
    origin: str
    method: str
    path: str
    auth_header: str
    secret_name: str

    @property
    def digest(self) -> str:
        binding = json.dumps(
            [self.origin, self.method, self.path, self.secret_name],
            ensure_ascii=False,
            separators=(",", ":"),
        )
        return hashlib.sha256(binding.encode("utf-8")).hexdigest()

    def target(self, fields: dict[str, object]) -> str:
        def substitute(match: re.Match[str]) -> str:
            value = fields.get(match[1])
            if isinstance(value, bool):
                scalar = "true" if value else "false"
            elif isinstance(value, (str, int, float)):
                scalar = str(value)
            else:
                raise ValueError("connection_path_field")
            if not scalar or scalar in {".", ".."} or len(scalar.encode()) > 8192:
                raise ValueError("connection_path_field")
            return quote(scalar, safe="")

        target = _FIELD.sub(substitute, self.path)
        if len(target.encode()) > 8192:
            raise ValueError("connection_path_bound")
        return target


def load_connection_operation(
    root: Path, connection: str, operation: str
) -> ConnectionOperation:
    definition = next(
        (item for item in read_writes(root, "connections") if item.name == connection),
        None,
    )
    if definition is None:
        raise ValueError("connection_missing")
    document = definition.document
    validate(str(definition.path), document, "connection")
    entries = [entry for entry in document["allow"] if entry["operation"] == operation]
    names = document["secret_names"]
    if (
        document["kind"] != "http"
        or not public_origin(document["origin"])
        or len(entries) != 1
        or len(names) != 1
        or not connection_secret(connection, names[0])
    ):
        raise ProjectError(
            "Connection requires one declared HTTP operation and credential"
        )
    entry = entries[0]
    path = entry["path"]
    if not _PATH.fullmatch(path) or any(token in path for token in ("..", "//")):
        raise ValueError("connection_path_invalid")
    return ConnectionOperation(
        root.resolve(),
        connection,
        operation,
        document["origin"],
        entry["method"],
        path,
        "Authorization" if names[0].endswith("__TOKEN") else "X-API-Key",
        names[0],
    )


def has_connection_actions(root: Path) -> bool:
    for definition in read_writes(root, "actions"):
        validate(str(definition.path), definition.document, "action")
        if "connection" in definition.document["target"]:
            return True
    return False
