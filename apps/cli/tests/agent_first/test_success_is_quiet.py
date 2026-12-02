"""A command that succeeds says so on stdout and writes nothing to stderr, even
when it carries the sentence it would print had it refused."""

import typer
from typer.testing import CliRunner

from metrics_book.output.result import Result, emit

app = typer.Typer()


@app.command()
def succeed() -> None:
    emit(
        "succeed",
        Result(),
        json_output=False,
        text="all is well",
        complaint="something differs:",
    )


def test_a_success_prints_its_text_and_no_complaint() -> None:
    result = CliRunner().invoke(app, [])
    assert result.exit_code == 0
    assert result.stdout == "all is well\n"
    assert result.stderr == ""
