"""A read or write the system refuses is a refusal in every command, not a traceback."""

import json

import pytest
import typer

from metrics_book.output.result import refusing


@refusing("sample")
def writes_where_it_may_not(json_output: bool = False) -> None:
    raise PermissionError(13, "Permission denied", "/locked/stack.yml")


def test_an_os_error_in_a_command_is_a_refusal_with_the_path_and_the_error(
    capsys: pytest.CaptureFixture[str],
) -> None:
    with pytest.raises(typer.Exit) as exited:
        writes_where_it_may_not(json_output=True)

    refusal = json.loads(capsys.readouterr().out)["refusals"][0]
    assert exited.value.exit_code == 1
    assert (refusal["code"], refusal["field"], refusal["value"]) == (
        "filesystem.error",
        "/locked/stack.yml",
        "Permission denied",
    )
    assert refusal["suggestion"]
