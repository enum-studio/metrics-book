from pathlib import Path
from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.result import emit, refusing
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption
from metrics_book.remote.service_account_api_keys import create_api_key, revoke_api_key
from metrics_book.remote.service_account_keys import create_key, key_text, revoke_key

CREDENTIAL_CODES = (*codes.REMOTE_CODES, codes.ACCESS_SCOPE_REQUIRED)
_REFUSALS = "Refusal codes: " + ", ".join((codes.USAGE, *CREDENTIAL_CODES))

app = typer.Typer(help="Create and revoke keys for service accounts declared in git.")


@app.command(epilog=_REFUSALS)
@refusing("sa keygen", (codes.USAGE, *CREDENTIAL_CODES))
def keygen(
    name: str,
    private_key_file: Annotated[
        Path | None,
        typer.Option(help="New external private JWK output path; never overwritten."),
    ] = None,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Save a local Ed25519 private key and upload only its public JWK.

    Requires an admin person and `mb login --scopes access:write --url <origin>`.

    Example: mb sa keygen reporting --url https://metrics.example.com --json

    Refusals: auth.key, auth.missing, auth.config, auth.storage, auth.expired,
    auth.write_uncertain and remote.*. Server codes include service_account_not_found,
    key_pair_not_allowed and too_many_live_keys. No declaration is created.
    """
    result = create_key(
        name, url=url, private_key_file=private_key_file, dry_run=dry_run
    )
    emit("sa keygen", result, json_output=json_output, text=key_text(result))


@app.command(epilog=_REFUSALS)
@refusing("sa revoke", CREDENTIAL_CODES)
def revoke(
    name: str,
    kid: Annotated[
        str, typer.Option("--kid", help="Required public JWK kid, not an API-key id.")
    ],
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Revoke a key at the next resource request; keep the local private file.

    Requires an admin person and `mb login --scopes access:write --url <origin>`.

    Example: mb sa revoke reporting --kid <thumbprint> --json

    Refusals: auth.missing, auth.config, auth.storage, auth.expired,
    auth.write_uncertain and remote.*. Server codes include service_account_not_found
    and key_not_found.
    """
    result = revoke_key(name, kid, url=url, dry_run=dry_run)
    emit("sa revoke", result, json_output=json_output, text=key_text(result))


api_key_app = typer.Typer(
    help="Save one-time API keys privately and revoke them by id."
)
app.add_typer(api_key_app, name="api-key")


@api_key_app.command("create", epilog=_REFUSALS)
@refusing("sa api-key create", (codes.USAGE, *CREDENTIAL_CODES))
def api_key_create(
    name: str,
    output: Annotated[
        Path,
        typer.Option(
            help="Required absolute new private file outside git and projects."
        ),
    ],
    expires_in_days: Annotated[
        int | None,
        typer.Option(help="Lifetime in whole days; omitted uses the server maximum."),
    ] = None,
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Save the one-time API key to --output; print only metadata.

    Requires an admin person and `mb login --scopes access:write --url <origin>`.

    Example: mb sa api-key create reporting --output ~/.config/mb/token --json

    Refusals: usage.invalid, auth.storage, auth.write_uncertain, auth.* and remote.*.
    Server codes: expiry_too_long, api_key_not_allowed, service_account_not_found,
    too_many_live_keys. Definitions change in git. Inject the file as MB_API_KEY.
    """
    result = create_api_key(
        name, output, expires_in_days=expires_in_days, url=url, dry_run=dry_run
    )
    emit("sa api-key create", result, json_output=json_output, text=key_text(result))


@api_key_app.command("revoke", epilog=_REFUSALS)
@refusing("sa api-key revoke", (codes.USAGE, *CREDENTIAL_CODES))
def api_key_revoke(
    name: str,
    id: Annotated[
        str, typer.Option("--id", help="Required API-key UUID id, never the raw key.")
    ],
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Revoke by id at the next request; retain any local output file.

    Requires an admin person and `mb login --scopes access:write --url <origin>`.

    Example: mb sa api-key revoke reporting --id <uuid> --json

    Refusals: usage.invalid, auth.write_uncertain, auth.* and remote.*.
    Server code: api_key_not_found.
    """
    result = revoke_api_key(name, id, url=url, dry_run=dry_run)
    emit("sa api-key revoke", result, json_output=json_output, text=key_text(result))
