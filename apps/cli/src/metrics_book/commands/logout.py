from metrics_book.output import codes
from metrics_book.output.result import refusing
from metrics_book.remote.device import emit_auth, perform_logout
from metrics_book.remote.options import DryRunOption, JsonOption, UrlOption


@refusing("logout", codes.REMOTE_CODES)
def command(
    url: UrlOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Remove this origin's read login and separate ops write grant.

    Example: mb logout --url https://metrics.example.com --json
    """
    emit_auth("logout", perform_logout(url, dry_run=dry_run), json_output=json_output)
