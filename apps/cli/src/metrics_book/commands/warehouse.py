from pathlib import Path
from typing import Annotated

import typer

from metrics_book.commands.access import ACCESS_CODES, answer
from metrics_book.output.result import refusing
from metrics_book.remote import JsonObject
from metrics_book.remote.access import change_file, proposed
from metrics_book.remote.client import execute_read, remote_client
from metrics_book.remote.contracts import validate_request
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption
from metrics_book.remote.results import remote_result

Revision = Annotated[
    int, typer.Option(min=0, help="Revision from warehouse resources.")
]

app = typer.Typer(help="Read and administer warehouse profiling and resource limits.")


@app.command("resources")
@refusing("warehouse resources", ACCESS_CODES)
def resources(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Read active warehouse limits and today's reserved usage as an administrator.

    Example: mb warehouse resources --json
    """
    answer(
        "warehouse resources",
        execute_read("get_warehouse_resources", url=url),
        json_output,
    )


def change(
    command: str,
    operation: str,
    policy: JsonObject | None,
    revision: int,
    dry_run: bool,
    url: str | None,
    json_output: bool,
) -> None:
    parameters = {"expected_revision": str(revision)}
    validate_request(operation, body=policy, parameters=parameters)
    if dry_run:
        result = proposed(
            policy or {"restore_project_defaults": True}, target=operation
        )
    else:
        reply = remote_client(url).call(operation, body=policy, parameters=parameters)
        result = remote_result(
            reply.data, status_code=reply.status_code, request_id=reply.request_id
        )
    answer(command, result, json_output)


@app.command("set-resources")
@refusing("warehouse set-resources", ACCESS_CODES)
def set_resources(
    source: Annotated[
        Path, typer.Option("--from", help="JSON containing the edited policy object.")
    ],
    expect_revision: Revision,
    dry_run: DryRunOption = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Apply a warehouse policy using an administrator's access:write grant.

    Start from the policy object in warehouse resources. Dry-run checks the wire
    format locally and shows the proposed change. Usage resets at UTC midnight.

    Example: mb warehouse set-resources --from policy.json --expect-revision 0 --dry-run
    """
    policy = change_file(source, message="Supply a warehouse resource policy object.")
    change(
        "warehouse set-resources",
        "set_warehouse_resources",
        policy,
        expect_revision,
        dry_run,
        url,
        json_output,
    )


@app.command("reset-resources")
@refusing("warehouse reset-resources", ACCESS_CODES)
def reset_resources(
    expect_revision: Revision,
    dry_run: DryRunOption = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Restore project defaults using an administrator's access:write grant.

    Today's usage is retained. Dry-run shows the proposed reset locally.

    Example: mb warehouse reset-resources --expect-revision 1 --dry-run --json
    """
    change(
        "warehouse reset-resources",
        "reset_warehouse_resources",
        None,
        expect_revision,
        dry_run,
        url,
        json_output,
    )
