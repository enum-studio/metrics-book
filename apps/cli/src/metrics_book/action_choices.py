"""The choices of a field with `options_from`: its read action is run with the person's
own sign-in, and the values of its table are read as the api reads them at the press."""

import json
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from difflib import get_close_matches
from time import monotonic, sleep
from typing import Any
from uuid import uuid4

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.project import load_project, validate
from metrics_book.project.writes import SCHEMAS, read_writes
from metrics_book.remote.client import ApiClient

# The api's limits (apps/api/src/services/action-choices.ts).
MOST = 1000
LONGEST = 200
WAIT_SECONDS = 60


@dataclass(frozen=True)
class Source:
    """Where a field's choices come from: the read, its table and two columns."""

    read: str
    table: str
    value: str
    label: str
    about_row: bool


def _documents() -> dict[str, dict[str, Any]]:
    documents: dict[str, dict[str, Any]] = {}
    for each in read_writes(load_project().root, "actions"):
        validate(str(each.path), each.document, SCHEMAS["actions"])
        documents[each.name] = each.document
    return documents


def list_fields(action: str) -> set[str]:
    """The fields of the local project's action that hold several choices."""
    fields = _documents().get(action, {}).get("fields", [])
    return {each["name"] for each in fields if each["type"] == "list"}


def sources(action: str) -> dict[str, Source]:
    """Each field of the local project's action that takes options_from."""
    documents = _documents()
    found = {}
    for field in documents.get(action, {}).get("fields", []):
        if (given := field.get("options_from")) is None:
            continue
        wanted = {"action": given} if isinstance(given, str) else given
        read = documents[wanted["action"]]
        [table] = [each for each in read["result"] if each["type"] == "table"]
        columns = [each["name"] for each in table["columns"]]
        value = wanted.get("value", columns[0])
        second = columns[1] if len(columns) > 1 else value
        found[field["name"]] = Source(
            wanted["action"],
            table["name"],
            value,
            wanted.get("label", second),
            "entity" in read,
        )
    return found


def _printable(text: str) -> str:
    """A service's text without the characters that move or colour a terminal."""
    return "".join(each for each in text if each.isprintable())


def _text(cell: object) -> str | None:
    if isinstance(cell, bool):
        return "true" if cell else "false"
    return str(cell) if isinstance(cell, str | int | float) else None


def choices_in(source: Source, answer: Mapping[str, Any]) -> list[dict[str, str]]:
    """Value and label of each row, each value once; none where the value is masked."""
    if any(
        each["result"] == source.table and each["column"] == source.value
        for each in answer.get("masked", ())
    ):
        return []
    found: dict[str, str] = {}
    for row in (answer.get("result") or {}).get(source.table) or ():
        value = _text(row.get(source.value))
        if not value or len(value) > LONGEST:
            continue
        label = _text(row.get(source.label)) or value
        found.setdefault(value, _printable(label))
        if len(found) == MOST:
            break
    return [{"value": value, "label": label} for value, label in found.items()]


def fetch(
    client: ApiClient,
    source: Source,
    entity_key: str | None,
    wait: Callable[[float], None] = sleep,
) -> list[dict[str, str]]:
    """Run the read as `mb actions run` does, and give the choices of its answer."""
    body: dict[str, Any] = {"fields": {}, "press_id": str(uuid4())}
    if source.about_row and entity_key is not None:
        body["entity_key"] = entity_key
    reply = client.call(
        "run_action",
        path_parameters={"name": source.read},
        parameters={"dry_run": "false"},
        body=body,
    )
    send = reply.data.get("send_id") if isinstance(reply.data, dict) else None
    deadline = monotonic() + WAIT_SECONDS
    delay = 0.5
    while send is not None:
        data = client.call("get_action_send", path_parameters={"id": str(send)}).data
        if not isinstance(data, dict):
            break
        if data.get("status") == "done" and "result" in data:
            return choices_in(source, json.loads(json.dumps(data)))
        if data.get("status") not in {"pending", "sending", "waiting"}:
            break
        if monotonic() >= deadline:
            break
        wait(delay)
        delay = min(delay * 2, 5)
    raise refuse(
        codes.ACTIONS_CHOICE_NOT_FETCHED,
        f"The choices could not be read with {source.read}: it did not end done "
        "with its table.",
        field="options_from",
        suggestion=(
            f"See mb actions sent for what {source.read} said, then run this again."
        ),
    )


def check_choices(
    client: ApiClient,
    action: str,
    fields: Mapping[str, object],
    entity_key: str | None,
) -> None:
    """Before a press: each choice from a read is one the read gives now. The read
    also leaves the answer that the api holds the press to."""
    read: dict[str, list[dict[str, str]]] = {}
    for name, source in sources(action).items():
        if (given := fields.get(name)) is None:
            continue
        if source.read not in read:
            read[source.read] = fetch(client, source, entity_key)
        values = [each["value"] for each in read[source.read]]
        chosen = given if isinstance(given, list) else [given]
        unknown = [each for each in chosen if each not in values]
        if not unknown:
            continue
        near = get_close_matches(str(unknown[0]), values, n=3, cutoff=0)
        raise refuse(
            codes.ACTIONS_CHOICE_NOT_FETCHED,
            f"{name}: not one of the values {source.read} gives you.",
            field=name,
            suggestion=(
                f"Use one of: {', '.join(map(_printable, near))}."
                if near
                else "There are no choices."
            ),
        )
