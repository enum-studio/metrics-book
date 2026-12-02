from typing import Annotated

import typer

from metrics_book.commands.access import ACCESS_CODES, answer
from metrics_book.output.result import Result, refusing
from metrics_book.remote import JsonObject
from metrics_book.remote.access import proposed
from metrics_book.remote.client import remote_client
from metrics_book.remote.contracts import validate_request
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption
from metrics_book.remote.results import remote_result

app = typer.Typer(
    help=(
        "Read metric owners. Agents run owner-changing commands "
        "only when a person tells them to."
    )
)


def metric_people_request(
    operation: str,
    *,
    url: str | None,
    parameters: dict[str, str] | None = None,
    body: JsonObject | None = None,
    dry_run: bool = False,
) -> Result:
    validate_request(operation, body=body)
    if dry_run:
        return proposed(
            {**(parameters or {}), **(body or {})},
            target=operation,
            hidden_keys=("email", "title"),
        )
    reply = remote_client(url).call(operation, path_parameters=parameters, body=body)
    result = remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )
    if isinstance(reply.data, dict) and reply.data.get("applied") is True:
        for key in ("applied", "actor", "affected_count", "changes", "diff"):
            result.details[key] = reply.data[key]
    return result


@app.command("list")
@refusing("owners list", ACCESS_CODES)
def list_owners(
    metric: Annotated[
        str | None,
        typer.Argument(help="Qualified metric; omit to list visible metrics."),
    ] = None,
    url: UrlOption = None,
    limit: Annotated[
        int, typer.Option(help="Maximum metrics per page, from 1 to 200.")
    ] = 50,
    cursor: Annotated[
        str | None, typer.Option(help="The previous next_cursor.")
    ] = None,
    json_output: JsonOption = False,
) -> None:
    """List visible metric owners, or inspect one metric.

    Each page checks query permission in one batch and records one audit event.

    Example: mb owners list --json
    """
    if metric is not None:
        result = metric_people_request(
            "get_metric_owners", url=url, parameters={"name": metric}
        )
    else:
        parameters = {"limit": str(limit)}
        if cursor is not None:
            parameters["cursor"] = cursor
        reply = remote_client(url).call("list_metric_owners", parameters=parameters)
        result = remote_result(
            reply.data, status_code=reply.status_code, request_id=reply.request_id
        )
    answer("owners list", result, json_output)


@app.command("set")
@refusing("owners set", ACCESS_CODES)
def set_owner(
    metric: str,
    email: str,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Assign an owner with access:write.

    Agents run this only when a person tells them to.

    Example: mb owners set ecommerce_sales.net_sales person@example.com --dry-run --json
    """
    answer(
        "owners set",
        metric_people_request(
            "set_metric_owner",
            url=url,
            parameters={"name": metric},
            body={"email": email},
            dry_run=dry_run,
        ),
        json_output,
    )


@app.command("unset")
@refusing("owners unset", ACCESS_CODES)
def unset_owner(
    metric: str,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Remove an owner with access:write.

    Agents run this only when a person tells them to.

    Example: mb owners unset ecommerce_sales.total_net_sales_excl_vat --dry-run --json
    """
    answer(
        "owners unset",
        metric_people_request(
            "unset_metric_owner", url=url, parameters={"name": metric}, dry_run=dry_run
        ),
        json_output,
    )
