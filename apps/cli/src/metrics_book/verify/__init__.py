import os

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.remote.client import ApiClient, remote_client
from metrics_book.verify.baseline import Principal, call, principal_of
from metrics_book.verify.roles import writing_roles


def readonly_client(url: str | None) -> tuple[ApiClient, Principal]:
    client = remote_client(url)
    # Other credential sources can exchange or refresh tokens with POST.
    if "MB_API_KEY" not in os.environ:
        raise refuse(
            codes.AUTH_CONFIG,
            "Verification requires an API key.",
            field="MB_API_KEY",
            suggestion="Ask a person to supply agent_readonly through your store "
            "and set MB_URL to its deployment.",
        )
    principal = principal_of(call(client, "ops_whoami"))
    if writing := writing_roles(principal.roles):
        raise refuse(
            codes.REMOTE_FORBIDDEN,
            "The key behind MB_API_KEY may hold only ops_reader, viewer and "
            "<domain>_viewer roles. Custom grants still require person review.",
            field="roles",
            value=",".join(writing),
            suggestion="Ask a person to create a key for agent_readonly with "
            "roles [ops_reader, viewer].",
        )
    return client, principal
