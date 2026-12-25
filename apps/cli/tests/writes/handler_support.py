"""A project whose action has a handler, for the tests of this folder."""

from pathlib import Path
from textwrap import dedent, indent
from typing import Any

import yaml
from writes_support import declarations, write

NAME = "create_task"
# How code that never imports it gets at any module the process holds.
MODULES = "import json\nmodules = json.decoder.scanner.re.enum.sys.modules\n"
USES = ["crm.find", "crm.create_task"]
ALLOW = [
    {"operation": "find", "method": "GET", "path": "/tasks"},
    {"operation": "create_task", "method": "POST", "path": "/tasks"},
    {"operation": "remove", "method": "DELETE", "path": "/tasks/{id}"},
]


def handler_action(root: Path, body: str, **changes: Any) -> None:
    """The action, its handler with `body` inside run, its connection and a test."""
    crm = {**declarations()["connections/crm.yml"], "allow": ALLOW}
    write(root, "connections/crm.yml", crm)
    document = {
        **declarations()["actions/create_task.yml"],
        "does": "update",
        "uses": USES,
        "target": {"connection": "crm", "handler": NAME},
        **changes,
    }
    write(
        root,
        f"actions/{NAME}.yml",
        {key: value for key, value in document.items() if value is not None},
    )
    source(root, "def run(action, call):\n" + indent(dedent(body).strip(), "    "))
    test_file(root)


def source(root: Path, text: str) -> None:
    (root / "handlers").mkdir(exist_ok=True)
    (root / f"handlers/{NAME}.py").write_text(text + "\n")


def test_file(root: Path, **case: Any) -> None:
    document = {
        "name": "a task",
        "entity_key": "1001",
        "fields": {"note": "Call back"},
        "expect": {"result": {}},
        **case,
    }
    path = root / f"tests/actions/{NAME}.yml"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(yaml.safe_dump([document], sort_keys=False))


# Helpers with the names pytest collects by.
test_file.__test__ = False  # type: ignore[attr-defined]
