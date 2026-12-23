"""What `mb saved`, `mb questions` and `mb usage` share: one call that answers a
Result, the preview of a write, folder paths and small text tables."""

from collections.abc import Mapping, Sequence
from typing import TextIO

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result
from metrics_book.remote import JsonObject, JsonValue
from metrics_book.remote.access import proposed
from metrics_book.remote.client import ApiClient
from metrics_book.remote.display import cell, folded
from metrics_book.remote.results import remote_result

RESOURCE_KINDS = ("metric", "dataset", "page", "report")


def read(
    client: ApiClient,
    operation: str,
    *,
    path_parameters: Mapping[str, str] | None = None,
    parameters: Mapping[str, str] | None = None,
) -> Result:
    reply = client.call(
        operation, path_parameters=path_parameters, parameters=parameters
    )
    return remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )


def write(
    client: ApiClient,
    operation: str,
    *,
    target: str,
    change: str,
    path_parameters: Mapping[str, str] | None = None,
    parameters: Mapping[str, str] | None = None,
    body: JsonValue = None,
    dry_run: bool = False,
    preview: JsonObject | None = None,
) -> Result:
    """Send one change, or with dry_run show it as a diff and send nothing."""
    if dry_run:
        result = proposed(dict(preview or {}), target=target, hidden_keys=())
        result.details["changes"] = [{"target": target, "operation": change}]
        return result
    reply = client.call(
        operation,
        path_parameters=path_parameters,
        parameters=parameters,
        body=body,
    )
    result = remote_result(
        reply.data, status_code=reply.status_code, request_id=reply.request_id
    )
    result.details["applied"] = True
    result.details["changes"] = [{"target": target, "operation": change}]
    return result


def resource(spec: str) -> tuple[str, str]:
    """Split kind:key. The key may hold colons, never the kind."""
    kind, separator, key = spec.partition(":")
    if not separator or kind not in RESOURCE_KINDS or not key:
        raise refuse(
            codes.USAGE,
            "Name a resource as <kind>:<key>.",
            field="resource",
            value=spec,
            suggestion="Use metric:sales.net_sales, dataset:sales, "
            "page:sales/overview or report:sales/daily.html.",
            exit_code=2,
        )
    return kind, key


def body_text(
    body: str | None, body_file: TextIO | None, *, required: bool
) -> str | None:
    """The text of --body, or of --body-file (- is standard input)."""
    if body is not None and body_file is not None:
        raise refuse(
            codes.USAGE_CONFLICT,
            "Give the text with --body or --body-file, not both.",
            field="body",
            suggestion="Drop one of them.",
            exit_code=2,
        )
    if body_file is not None:
        try:
            body = body_file.read()
        except (OSError, UnicodeError) as error:
            raise refuse(
                codes.USAGE,
                f"The text file could not be read: {error.__class__.__name__}.",
                field="body_file",
                suggestion="Give a readable UTF-8 file, or - for standard input.",
                exit_code=2,
            ) from None
    if required and not (body or "").strip():
        raise refuse(
            codes.USAGE,
            "Supply the text with --body or --body-file.",
            field="body",
            suggestion="Pass --body TEXT, or pipe it with --body-file -.",
            exit_code=2,
        )
    return body


def folder_paths(folders: Sequence[object]) -> dict[str, str]:
    """Each folder id with its path, such as 'Q4 review/Board pack'."""
    by_id: dict[str, dict[str, JsonValue]] = {}
    for folder in folders:
        if isinstance(folder, dict) and isinstance(folder.get("id"), str):
            by_id[str(folder["id"])] = folder
    paths: dict[str, str] = {}
    for identifier, folder in by_id.items():
        names = [str(folder.get("name"))]
        parent = folder.get("parent_id")
        seen = {identifier}
        while isinstance(parent, str) and parent in by_id and parent not in seen:
            seen.add(parent)
            names.append(str(by_id[parent].get("name")))
            parent = by_id[parent].get("parent_id")
        paths[identifier] = "/".join(reversed(names))
    return paths


def resolve_folder(client: ApiClient, spec: str) -> str | None:
    """A folder id, or the id of the folder at a path; '/' is the top level."""
    if spec == "/":
        return None
    listing = read(client, "list_saved").details["data"]
    folders = listing.get("folders", []) if isinstance(listing, dict) else []
    assert isinstance(folders, list)
    paths = folder_paths(folders)
    if spec in paths:
        return spec
    wanted = "/".join(part.strip() for part in spec.split("/") if part.strip())
    for identifier, path in paths.items():
        if wanted and path == wanted:
            return identifier
    raise refuse(
        codes.SAVED_FOLDER_UNAVAILABLE,
        "Name one of your own folders by id or by path.",
        field="folder",
        value=spec,
        suggestion="Run mb saved --json. Your folders are: "
        + (", ".join(sorted(paths.values())[:10]) or "none yet")
        + ".",
    )


def table(headers: Sequence[str], rows: Sequence[Sequence[object]]) -> str:
    """One line per row: a text people typed cannot start a line of its own."""
    cells = [
        [cell(each) if isinstance(each, str) and each else str(each) for each in row]
        for row in rows
    ]
    widths = [
        max([len(header), *(len(row[index]) for row in cells)])
        for index, header in enumerate(headers)
    ]
    lines = ["  ".join(header.ljust(widths[i]) for i, header in enumerate(headers))]
    lines.extend(
        "  ".join(each.ljust(widths[i]) for i, each in enumerate(row)) for row in cells
    )
    return "\n".join(folded(line) for line in lines)
