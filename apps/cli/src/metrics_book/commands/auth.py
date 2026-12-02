from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.result import Result, emit, refusing
from metrics_book.remote.authentication import resolve_credential
from metrics_book.remote.client import remote_client
from metrics_book.remote.config import resolve_origin
from metrics_book.remote.device import emit_auth, perform_login, perform_logout
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption
from metrics_book.remote.store import credentials_path

app = typer.Typer(help="Manage authentication, following gh auth without prompts.")


@app.command()
@refusing("auth login", (*codes.REMOTE_CODES, codes.AUTH_INTERRUPTED))
def login(
    url: UrlOption = None,
    web: Annotated[
        bool,
        typer.Option(
            "--web", help="Open the verified approval page in the system browser."
        ),
    ] = False,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Sign in with the same device flow as mb login.

    Example: mb auth login --url https://metrics.example.com --web --json
    """
    emit_auth(
        "auth login",
        perform_login(url, web=web, dry_run=dry_run),
        json_output=json_output,
    )


@app.command()
@refusing("auth status", codes.REMOTE_CODES)
def status(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Verify the selected credential online using the report list.

    Example: mb auth status --url https://metrics.example.com --json
    """
    client = remote_client(url)
    client.call("list_reports")
    credential = client.credential
    assert credential is not None
    data: dict[str, object] = {
        "origin": client.origin,
        "source": credential.source,
        "verified": True,
    }
    if credential.expires_at is not None:
        data["expires_at"] = credential.expires_at
    if credential.source == "device":
        data["storage_path"] = str(credentials_path())
    emit_auth("auth status", Result(details={"data": data}), json_output=json_output)


@app.command()
@refusing("auth token", codes.REMOTE_CODES)
def token(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """Reveal the selected bearer credential for deliberate piping into another tool.

    Example: mb auth token --url https://metrics.example.com --json
    """
    origin = resolve_origin(url)
    credential = resolve_credential(origin)
    if credential.bearer is None:
        raise RuntimeError("A token command requires a credential")
    emit(
        "auth token",
        Result(
            details={
                "data": {
                    "token": credential.bearer,
                    "source": credential.source,
                    "origin": origin,
                }
            }
        ),
        json_output=json_output,
        text=credential.bearer,
    )


@app.command()
@refusing("auth logout", codes.REMOTE_CODES)
def logout(
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Remove this deployment's local device login; keep environment credentials.

    Example: mb auth logout --url https://metrics.example.com --dry-run --json
    """
    emit_auth(
        "auth logout", perform_logout(url, dry_run=dry_run), json_output=json_output
    )
