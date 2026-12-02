import os

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.remote.store import active_origin
from metrics_book.remote.transport import normalize_origin


def environment_origin(value: str) -> str:
    """Normalize MB_URL, refusing on MB_URL itself when it is malformed."""
    try:
        return normalize_origin(value)
    except RefusalError as error:
        original = error.refusals[0]
        raise RefusalError(
            [
                Refusal(
                    original.code,
                    "MB_URL",
                    original.value,
                    original.rule,
                    "Set MB_URL to https://<deployment>.",
                )
            ],
            error.message,
            error.exit_code,
            details=error.details,
        ) from None


def resolve_origin(url: str | None) -> str:
    environment_url = os.environ.get("MB_URL")
    selected_url = url if url is not None else environment_url
    if selected_url is None:
        selected_url = active_origin()
    if selected_url is None or selected_url == "":
        raise refuse(
            codes.REMOTE_URL,
            "Select a deployment origin before resolving credentials.",
            field="--url" if url is not None else "MB_URL",
            suggestion="Run mb login --url https://<deployment> or set MB_URL.",
            exit_code=2,
        )
    if url is None and environment_url is not None:
        return environment_origin(selected_url)
    return normalize_origin(selected_url)
