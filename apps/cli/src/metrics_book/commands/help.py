"""mb help: the help topics, guidance that is not a command (as in gh help)."""

from typing import Annotated

import typer

from metrics_book import help_topics
from metrics_book.commands import JsonOption
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing


@refusing("help", (codes.UNKNOWN_HELP_TOPIC,))
def command(
    topic: Annotated[
        str | None, typer.Argument(help="The topic to print. Default: list them")
    ] = None,
    json_output: JsonOption = False,
) -> None:
    """Print a help topic, or list the topics.

    Example: mb help reports --json
    """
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
