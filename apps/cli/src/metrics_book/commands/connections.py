import json
from dataclasses import replace
from pathlib import Path
from typing import Annotated

import typer

from metrics_book.commands import project_unusable
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import ProjectError, load_project
from metrics_book.project.connection_tests import run_connection_tests
from metrics_book.remote.client import execute_read, remote_client
from metrics_book.remote.connections_display import connections_text
from metrics_book.remote.contracts import json_value, operation_path
from metrics_book.remote.display import literal
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption
from metrics_book.remote.results import change_preview, remote_result

app = typer.Typer(
    help="Test the project's connections to outside services; list and revoke "
    "the sign-ins to a deployment as an admin person."
)
CREDENTIAL_CODES = (*codes.REMOTE_CODES, *codes.SHARED, codes.ACCESS_SCOPE_REQUIRED)
TEST_CODES = (
    codes.CONNECTIONS_AUTH_INCOMPLETE,
    codes.CONNECTIONS_AUTH_INVALID,
    codes.CONNECTIONS_AUTH_UNKNOWN,
    codes.CONNECTIONS_HEADER_INVALID,
    codes.CONNECTIONS_INVALID,
    codes.CONNECTIONS_KIND_UNSUPPORTED,
    codes.CONNECTIONS_ORIGIN_INVALID,
    codes.CONNECTIONS_PATH_INVALID,
    codes.CONNECTIONS_SECRETS_INVALID,
    codes.CONNECTIONS_SECRET_NAME_INVALID,
    codes.CONNECTIONS_TEST_FAILED,
    codes.CONNECTIONS_TEST_INVALID,
    codes.CONNECTIONS_TEST_MISSING,
    codes.CONNECTIONS_TOKEN_URL_UNSAFE,
    codes.CONNECTIONS_UNKNOWN,
    *codes.SHARED,
)


@app.command("test")
@refusing("connections test", TEST_CODES)
def test_connection(
    name: Annotated[
        str, typer.Argument(help="The connection: the file stem in connections/.")
    ],
    project: Annotated[
        Path | None,
        typer.Option(
            "--project", help="A folder in the project. Default: the working directory."
        ),
    ] = None,
    json_output: JsonOption = False,
) -> None:
    """Show what a connection sends for the made-up secrets in its test.

    Reads tests/connections/NAME.yml, builds each request as the sender does and
    compares it with `expect`. It sends nothing and reads no secret. Each secret
    is shown as its name. `mb help connections` has the format.

    Example: mb connections test crm --json

    Refusal codes: connections.test_missing, connections.test_invalid,
    connections.test_failed, connections.unknown, connections.auth_unknown,
    connections.auth_incomplete, connections.token_url_unsafe.
    """
    try:
        tests = run_connection_tests(load_project(project).root, name)
    except ProjectError as error:
        raise project_unusable(error) from error
    result = Result(
        refusals=tuple(refusal for test in tests for refusal in test.refusals),
        details={
            "connection": name,
            "tests": [
                {"name": test.name, "passed": not test.refusals, **test.sent}
                for test in tests
            ],
        },
    )
    emit(
        "connections test",
        result,
        json_output=json_output,
        text="\n".join(
            f"passed  {test.name}\n{json.dumps(test.sent, indent=2)}" for test in tests
        ),
    )


@app.command("list")
@refusing("connections list", CREDENTIAL_CODES)
def list_connections(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """List metadata; returned revoke descriptions are never executed.

    Requires an admin person and `mb login --scopes access:write --url <origin>`.

    Example: mb connections list --json

    Refusal codes: access.scope_required, remote.forbidden, remote.*, auth.*, usage.
    """
    result = execute_read("list_connections", url=url)
    emit(
        "connections list",
        result,
        json_output=json_output,
        text=""
        if json_output
        else connections_text(json_value(result.details["data"])),
    )


@app.command()
@refusing("connections revoke", CREDENTIAL_CODES)
def revoke(
    id: str,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Revoke an explicit CLI or OAuth connection id without prompting.

    Dry-run shows redacted metadata without checking remote authorization.

    Requires an admin person and `mb login --scopes access:write --url <origin>`.

    Example: mb connections revoke cli_<digest> --json

    Refusal codes: access.scope_required, remote.not_found, remote.forbidden,
    remote.*, auth.*, usage.
    """
    parameters = {"id": id}
    target = f"DELETE {operation_path('revoke_connection', parameters)}"
    if dry_run:
        result: Result = change_preview(
            f"DELETE {operation_path('revoke_connection', {'id': '[redacted]'})}",
            {"operation": "revoke_connection", "id": "[redacted]"},
            None,
        )
        text = str(result.details["diff"])
    else:
        try:
            reply = remote_client(url).call(
                "revoke_connection", path_parameters=parameters
            )
        except RefusalError as error:
            if error.details.get("request_may_have_reached_server") is True:
                error.message = "The revoke may have happened."
                error.refusals[0] = replace(
                    error.refusals[0],
                    rule=error.message,
                    suggestion="Run mb connections list before retrying.",
                )
            raise
        result = remote_result(
            reply.data, status_code=reply.status_code, request_id=reply.request_id
        )
        result.details["changes"] = [{"target": target, "operation": "delete"}]
        data = reply.data
        assert isinstance(data, dict)
        text = (
            f"Revoked {literal(data['kind'])} {literal(data['id'])} "
            f"at {literal(data['revoked_at'])}."
        )
    emit("connections revoke", result, json_output=json_output, text=text)
