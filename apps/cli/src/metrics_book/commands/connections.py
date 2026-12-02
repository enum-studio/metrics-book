from dataclasses import replace

import typer

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.output.result import Result, emit, refusing
from metrics_book.remote.client import execute_read, remote_client
from metrics_book.remote.connections_display import connections_text
from metrics_book.remote.contracts import json_value, operation_path
from metrics_book.remote.display import literal
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption
from metrics_book.remote.results import change_preview, remote_result

app = typer.Typer(help="List and revoke authenticated connections as an admin person.")
CREDENTIAL_CODES = (*codes.REMOTE_CODES, *codes.SHARED, codes.ACCESS_SCOPE_REQUIRED)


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
