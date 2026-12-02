"""`mb --help --json`: every command, its flags and its refusal codes in one
document, read from the command tree itself so it cannot drift from the code."""

import re
from collections.abc import Iterator
from pathlib import Path

from typer.core import TyperArgument, TyperCommand, TyperGroup, TyperOption

from metrics_book import help_topics
from metrics_book.output import codes
from metrics_book.output.result import EXIT_CODES, REFUSAL_CODES


def describe(root: TyperGroup) -> dict[str, object]:
    return {
        "help": root.help,
        "exit_codes": EXIT_CODES,
        "root_options": [
            {"names": ["--help"], "help": "List the commands; with --json, as JSON."},
            {"names": ["--version"], "help": "Print the installed version."},
        ],
        "refusal_codes": list(codes.ALL),
        "commands": list(_commands(root, ())),
        "help_topics": [
            {"topic": each.name, "title": each.title}
            for each in help_topics.all_topics()
        ],
    }


def _commands(
    command: TyperCommand | TyperGroup, path: tuple[str, ...]
) -> Iterator[dict[str, object]]:
    if isinstance(command, TyperGroup):
        # A group that answers by itself too: mb metric NAME beside mb metric values.
        leaf = getattr(command, "leaf", None)
        if isinstance(leaf, TyperCommand):
            yield from _commands(leaf, path)
        for name, each in sorted(command.commands.items()):
            if isinstance(each, TyperCommand | TyperGroup):
                yield from _commands(each, (*path, name))
        return
    name = " ".join(path)
    text = command.help or ""
    example = re.search(r"Example: (.+)", text)
    yield {
        "name": name,
        "summary": text.strip().split("\n\n")[0].replace("\n", " "),
        "example": example.group(1) if example else None,
        "arguments": [
            {"name": each.name, "required": each.required, "many": each.nargs != 1}
            for each in command.params
            if isinstance(each, TyperArgument)
        ],
        "options": [
            {
                "names": each.opts,
                "help": each.help,
                "required": each.required,
                "default": str(each.default)
                if isinstance(each.default, Path)
                else each.default,
                "flag": each.is_flag,
            }
            for each in command.params
            if isinstance(each, TyperOption) and each.name != "help"
        ],
        "refusal_codes": [*REFUSAL_CODES.get(name, ()), codes.USAGE],
    }
