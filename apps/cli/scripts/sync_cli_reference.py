"""Render the CLI reference from mb help; --check reports drift without writing."""

import argparse
import difflib
import json
import sys
from pathlib import Path
from typing import Any

from typer.testing import CliRunner

from metrics_book.cli import app

REPOSITORY = Path(__file__).resolve().parents[3]
DESTINATION = REPOSITORY / "apps/docs/src/content/docs/reference/cli/commands.md"
MARKER = "<!-- cli-reference:generated -->"
HEADER = (
    f"{MARKER}\n\n"
    "<!-- Generated from mb --help --json. Edit command help, then run:\n"
    "uv run python apps/cli/scripts/sync_cli_reference.py\n"
    "The introduction above the marker is kept. -->\n\n"
)


def render(intro: str) -> str:
    result = CliRunner().invoke(app, ["--help", "--json"])
    if result.exit_code:
        raise RuntimeError(
            f"mb --help --json failed: {result.output}"
        ) from result.exception
    document: dict[str, Any] = json.loads(result.stdout)
    parts = [intro, HEADER]
    parts.append(f"{document['exit_codes']}\n\n")
    previous: list[str] = []
    for command in document["commands"]:
        groups = command["name"].split()[:-1]
        for index in range(len(groups)):
            if groups[: index + 1] != previous[: index + 1]:
                parts.append(f"{'#' * (index + 2)} {' '.join(groups[: index + 1])}\n\n")
        previous = groups
        parts.append(f"{'#' * (len(groups) + 2)} `mb {command['name']}`\n\n")
        parts.append(f"{command['summary']}\n\n")
        usage = f"mb {command['name']}"
        if command["options"]:
            usage += " [OPTIONS]"
        for argument in command["arguments"]:
            name = argument["name"].upper() + ("..." if argument["many"] else "")
            usage += " " + (name if argument["required"] else f"[{name}]")
        parts.append(f"**Usage**\n\n```text\n{usage}\n```\n\n**Options**\n\n")
        for option in command["options"]:
            names = ", ".join(
                f"`{name}{'' if option['flag'] else ' VALUE'}`"
                for name in option["names"]
            )
            detail = " Required." if option["required"] else ""
            if option["default"] is not None:
                detail += f" Default: `{json.dumps(option['default'])}`."
            parts.append(f"- {names}: {option['help']}{detail}\n")
        parts.append(f"\n**Example**\n\n```bash\n{command['example']}\n```\n\n")
        parts.append("**Refusal codes**\n\n")
        parts.append(
            ", ".join(f"`{code}`" for code in command["refusal_codes"]) + ".\n\n"
        )
    return "".join(parts).rstrip() + "\n"


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Generate the CLI reference from help."
    )
    parser.add_argument("--check", action="store_true", help="change nothing")
    check = parser.parse_args().check
    current = DESTINATION.read_text()
    intro, _ = current.split(MARKER, 1)
    expected = render(intro)
    if current == expected:
        return 0
    if check:
        name = str(DESTINATION.relative_to(REPOSITORY))
        difference = list(
            difflib.unified_diff(
                current.splitlines(keepends=True),
                expected.splitlines(keepends=True),
                fromfile=name,
                tofile=f"{name} (generated)",
            )
        )
        print(
            json.dumps(
                {
                    "file": name,
                    "line": None,
                    "what": "generated CLI reference is stale",
                    "code": "cli_reference.stale",
                    "field": "cli_reference",
                    "value": sum(
                        line.startswith(("+", "-"))
                        and not line.startswith(("+++", "---"))
                        for line in difference
                    ),
                    "rule": "the generated reference matches mb --help --json",
                    "suggestion": (
                        "uv run python apps/cli/scripts/sync_cli_reference.py"
                    ),
                }
            )
        )
        print(
            "".join(difference),
            end="",
        )
        return 1
    DESTINATION.write_text(expected)
    return 0


if __name__ == "__main__":
    sys.exit(main())
