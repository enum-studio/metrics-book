"""The tools a project gives to a person's assistant: each action and each read of an
app whose file says `assistants:` (docs/specs/2026-12-23-what-an-assistant-may-do.md).

The api makes the same tools from the page catalog
(apps/api/src/services/assistant-tools.ts), with the same names. `mb check` holds the
files to what it can serve, and `mb assistants` lists them.
"""

import re
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Final

import yaml

from metrics_book.output import codes
from metrics_book.project import ProjectError, schema_errors
from metrics_book.project.action_kinds import (
    Does,
    action_connections,
    action_does,
    action_from_row,
)
from metrics_book.project.app_files import SCHEMA, read_app_files
from metrics_book.project.writes import read_writes
from metrics_book.semantic_rules.terms import Document, read_document

KEY: Final = "assistants"
MOST_CHARACTERS: Final = 64
"""What clients take as the name of a tool."""
SHORT: Final = 20
"""Below this many characters a description says little more than the name."""
CORE_TOOLS: Final = frozenset(
    {
        "ask_question",
        "create_personal_alert",
        "draft_alert_rule",
        "get_dataset",
        "get_goals",
        "get_label",
        "get_metric",
        "get_metric_rows",
        "get_page",
        "get_policy_tag",
        "get_query_page",
        "get_report",
        "get_request",
        "get_term",
        "list_alert_recipients",
        "list_labels",
        "list_personal_alerts",
        "list_policy_tags",
        "list_reports",
        "my_metrics",
        "query",
        "remove_personal_alert",
        "search",
        "tools_left_out",
        "trace_lineage",
    }
)
"""The connector's own tools (apps/api/src/mcp/tools), which no other may replace."""
RECORDS: Final = "@records"
"""What a person switches on for an action that writes our own records."""


@dataclass(frozen=True)
class AssistantTool:
    """One action or read, with the level its file gives it, or None."""

    name: str
    kind: str
    thing: str
    app: str
    """The app of an action or a read, or "" for an action on a service or a record."""
    switches: tuple[str, ...]
    """What a person switches on for it: the app, each service, or our records."""
    level: str | None
    does: Does | None
    label: str
    description: str
    document: Document
    where: tuple[str | int, ...]
    """Where the level stands in the file, or would."""
    confirms: bool = False
    """A person confirms each press, so an assistant cannot make one."""
    sends: tuple[str, ...] = ()
    """The typed fields of a look that go to an outside service."""


def not_a_level(value: object) -> bool:
    """Whether a file asks for `run`, by the word or as the mapping with its limit."""
    return value == "run" or isinstance(value, Mapping)


def refused_code(field: str, value: object, other: str) -> str:
    """The code of a schema's refusal: its own where a file gives an assistant `run`."""
    named = field == KEY or field.endswith(f".{KEY}")
    return codes.ASSISTANTS_RUN_NOT_ALLOWED if named and not_a_level(value) else other


def _action_tools(root: Path) -> Iterator[AssistantTool]:
    for each in read_writes(root, "actions"):
        document = each.document
        if schema_errors(document, "action"):
            continue  # The check of the actions reports it.
        target = document["target"]
        app = str(target.get("app", ""))
        connections = action_connections(document)
        yield AssistantTool(
            name=f"{app}_{each.name}" if app else each.name,
            kind="action",
            thing=each.name,
            app=app,
            switches=(app,) if app else connections or (RECORDS,),
            level=document.get(KEY),
            # The method of a bare operation only tells a delete from an update.
            does=action_does(document, None),
            label=document["label"],
            description=document.get("summary", ""),
            document=read_document(each.path, each.source),
            where=(KEY,),
            confirms=document.get("confirm") is True or bool(action_from_row(document)),
            sends=tuple(field["name"] for field in document["fields"])
            if connections and "records" not in target
            else (),
        )


def _read_tools(root: Path) -> Iterator[AssistantTool]:
    for app, path, source in read_app_files(root):
        document = read_document(path, source)
        if not isinstance(document.value, dict) or schema_errors(
            document.value, SCHEMA
        ):
            continue  # The check of the apps reports it.
        for name, read in document.value.get("reads", {}).items():
            yield AssistantTool(
                name=f"{app}_{name}",
                kind="read",
                thing=name,
                app=app,
                switches=(app,),
                level=read.get(KEY),
                does="read",
                label=read.get("label", _in_words(name)),
                description=read.get("description", ""),
                document=document,
                where=("reads", name, KEY),
            )


def _in_words(name: str) -> str:
    words = name.replace("_", " ")
    return words[:1].upper() + words[1:]


def assistant_tools(root: Path) -> tuple[AssistantTool, ...]:
    """Every action and read of an app, by the name its tool has or would have. One
    whose file is invalid is left out: its own check reports it."""
    try:
        return tuple([*_action_tools(root), *_read_tools(root)])
    except (ProjectError, OSError, UnicodeDecodeError, yaml.YAMLError):
        return ()


Finding = dict[str, object]


def _finding(
    tool: AssistantTool,
    code: str,
    value: object,
    rule: str,
    suggestion: str,
    severity: str = "error",
) -> Finding:
    problem = tool.document.problem(tool.where, rule)
    return {
        "file": str(tool.document.path),
        "line": problem.line,
        "what": rule,
        "code": code,
        "field": ".".join(map(str, tool.where)),
        "value": value,
        "rule": rule,
        "suggestion": suggestion,
        **({} if severity == "error" else {"severity": severity}),
    }


def _fits(tool: AssistantTool) -> Iterator[Finding]:
    reads = tool.does == "read"
    if tool.level == "look" and not reads:
        yield _finding(
            tool,
            codes.ASSISTANTS_LEVEL_NOT_FITTING,
            "look",
            "look is for what reads, and this action changes something",
            "Write assistants: ask, and the person approves each change",
        )
    elif tool.level == "ask" and reads:
        yield _finding(
            tool,
            codes.ASSISTANTS_LEVEL_NOT_FITTING,
            "ask",
            "ask is for what changes something, and this only reads",
            "Write assistants: look",
        )
    elif tool.level == "look" and tool.confirms:
        yield _finding(
            tool,
            codes.ASSISTANTS_LEVEL_NOT_FITTING,
            "look",
            "A person confirms each press of this action, by confirm: true or because "
            "it sends values of the row under from_row. An assistant that looks has "
            "nobody to confirm it",
            "Remove assistants, or remove confirm and from_row where nobody has to "
            "confirm anything",
        )


def _named(
    tool: AssistantTool,
    taken: Mapping[str, AssistantTool],
    unserved: Mapping[str, AssistantTool],
) -> Iterator[Finding]:
    """A name that keeps the tool from an assistant. Of two by one name the api serves
    neither, also where the other gives an assistant nothing."""
    rename = (
        "Rename the read" if tool.kind == "read" else f"Rename actions/{tool.thing}.yml"
    )
    if len(tool.name) > MOST_CHARACTERS:
        yield _finding(
            tool,
            codes.ASSISTANTS_NAME_TAKEN,
            tool.name,
            f"A tool's name has at most {MOST_CHARACTERS} characters, and this one has "
            f"{len(tool.name)}",
            rename,
        )
    if tool.name in CORE_TOOLS:
        yield _finding(
            tool,
            codes.ASSISTANTS_NAME_TAKEN,
            tool.name,
            "The connector has a tool of its own by this name",
            rename,
        )
    elif (other := taken.get(tool.name)) is not None:
        yield _finding(
            tool,
            codes.ASSISTANTS_NAME_TAKEN,
            tool.name,
            f"The {other.kind} {other.thing} has a tool by this name already",
            rename,
        )
    elif (other := unserved.get(tool.name)) is not None:
        yield _finding(
            tool,
            codes.ASSISTANTS_NAME_TAKEN,
            tool.name,
            f"The {other.kind} {other.thing} goes by this name too, so an assistant "
            "gets neither, though that one names no level",
            rename,
        )


def _chosen(
    tool: AssistantTool, said: Mapping[str, AssistantTool]
) -> Iterator[Finding]:
    """What makes an assistant choose wrong. A warning, since a person judges words."""
    text = tool.description.strip()
    key = "description" if tool.kind == "read" else "summary"
    add = f"Say in {key} what it answers and when to use it"
    if len(text) < SHORT:
        yield _finding(
            tool,
            codes.ASSISTANTS_HARD_TO_CHOOSE,
            text or None,
            f"An assistant chooses a tool by its {key}, and this one has "
            + ("only a few words" if text else "none"),
            add,
            "warning",
        )
    elif (other := said.get(_folded(text))) is not None:
        yield _finding(
            tool,
            codes.ASSISTANTS_HARD_TO_CHOOSE,
            text,
            f"The tool {other.name} says the same, so an assistant cannot tell them "
            "apart",
            add,
            "warning",
        )


def _folded(text: str) -> str:
    return re.sub(r"\W+", " ", text).strip().casefold()


def _sent_out(tool: AssistantTool) -> Iterator[Finding]:
    if tool.level == "look" and tool.sends:
        yield _finding(
            tool,
            codes.ASSISTANTS_SENDS_OUT,
            ", ".join(tool.sends),
            "What an assistant types here goes to an outside service: "
            + ", ".join(tool.switches),
            "Nothing to do where that is meant. A value of our own that an assistant "
            "read can leave this way",
            "warning",
        )


def tool_problems(tools: Sequence[AssistantTool]) -> list[Finding]:
    """What is wrong with the levels, the names and the words, each on its line."""
    taken: dict[str, AssistantTool] = {}
    unserved = {tool.name: tool for tool in tools if tool.level is None}
    said: dict[str, AssistantTool] = {}
    found: list[Finding] = []
    for tool in tools:
        if tool.level is None:
            continue
        found += _fits(tool)
        found += _named(tool, taken, unserved)
        found += _chosen(tool, said)
        found += _sent_out(tool)
        taken.setdefault(tool.name, tool)
        said.setdefault(_folded(tool.description), tool)
    return found
