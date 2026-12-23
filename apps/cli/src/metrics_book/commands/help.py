"""mb help: the help topics, guidance that is not a command (as in gh help)."""

from typing import Annotated

import typer

from metrics_book import help_topics
from metrics_book.commands import JsonOption
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project.parts import nav_help

# The parts `mb help parts <part>` writes from the part's own file.
PART_HELP = {"nav": ("The navigation", nav_help)}


@refusing("help", (codes.UNKNOWN_HELP_TOPIC,))
def command(
    topic: Annotated[
        str | None, typer.Argument(help="The topic to print. Default: list them")
    ] = None,
    part: Annotated[
        str | None,
        typer.Argument(help=f"After parts, one part: {', '.join(PART_HELP)}"),
    ] = None,
    json_output: JsonOption = False,
) -> None:
    """Print a help topic, or list the topics.

    Example: mb help reports --json, or mb help parts nav
    """
    if part is not None:
        if topic != "parts" or part not in PART_HELP:
            raise refuse(
                codes.UNKNOWN_HELP_TOPIC,
                f"{topic} {part} is not a help topic",
                field="part",
                value=part,
                suggestion="use one of: "
                + ", ".join(f"mb help parts {name}" for name in PART_HELP),
                exit_code=2,
            )
        title, body = PART_HELP[part]
        text = body()
        emit(
            "help",
            Result(
                details={
                    "topic": topic,
                    "part": part,
                    "title": title,
                    "body": text,
                    "links": [],
                }
            ),
            json_output=json_output,
            text=f"{title}\n\n{text}",
        )
    if topic is None:
        topics = help_topics.all_topics()
        emit(
            "help",
            Result(
                details={
                    "topics": [
                        {"topic": each.name, "title": each.title} for each in topics
                    ]
                }
            ),
            json_output=json_output,
            text="\n".join(f"{each.name}  {each.title}" for each in topics),
        )
    if topic not in help_topics.names():
        raise refuse(
            codes.UNKNOWN_HELP_TOPIC,
            f"{topic} is not a help topic",
            field="topic",
            value=topic,
            suggestion="use one of: " + ", ".join(help_topics.names()),
            exit_code=2,
        )
    found = help_topics.read(topic)
    emit(
        "help",
        Result(
            details={
                "topic": found.name,
                "title": found.title,
                "body": found.body,
                "links": [
                    {"label": each.label, "url": each.url} for each in found.links
                ],
            }
        ),
        json_output=json_output,
        text=f"{found.title}\n\n{found.body}",
    )
