import io
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Annotated, Any

import typer
from typer._click.core import Context  # typer bundles click
from typer.core import TyperGroup
from typer.main import get_command

from metrics_book.commands.records import note_text
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.remote import JsonValue
from metrics_book.remote.authentication import resolve_credential
from metrics_book.remote.catalog_display import emit_detail, metric_text
from metrics_book.remote.client import execute_read, remote_client
from metrics_book.remote.contracts import (
    json_value,
    operation,
    operation_path,
    validate_request,
)
from metrics_book.remote.display import cell, literal
from metrics_book.remote.options import JsonOption, UrlOption
from metrics_book.remote.results import remote_refusal, remote_result

VALUES = "get_metric_values"
# A 960 by 480 chart at double scale is well under this; a larger reply is not a chart.
PNG_BYTE_CAP = 16 * 1024 * 1024
ROW_COLUMNS = ("value", "share", "comparison", "change")


@refusing("metric", codes.REMOTE_CODES)
def read(
    name: Annotated[
        str,
        typer.Argument(help="Catalog name, id or alias, passed verbatim to the API."),
    ],
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read one authorized metric from the deployment.

    Its numbers over time are a leaf of their own: mb metric values NAME.

    Example: mb metric sales.revenue --url https://metrics.example.com --json
    """
    emit_detail("metric", "get_metric", name, url, json_output, metric_text)


_read = typer.Typer()
_read.command()(read)


class MetricGroup(TyperGroup):
    """Read by name, with list and values leaves."""

    leaf = get_command(_read)

    def make_context(
        self,
        info_name: str | None,
        args: list[str],  # click calls it by this name
        parent: Context | None = None,
        **extra: Any,
    ) -> Context:
        if args[:1] in (["values"], ["list"], ["mine"]):
            return super().make_context(info_name, args, parent, **extra)
        return self.leaf.make_context(info_name, args, parent, **extra)


app = typer.Typer(cls=MetricGroup, help="Read one authorized metric and its values.")


@app.command("list")
@refusing("metric list", codes.REMOTE_CODES)
def list_metrics(url: UrlOption = None, json_output: JsonOption = False) -> None:
    """List authorized metrics from the deployment's catalog tree.

    Example: mb metric list --url https://demo.metricsbook.io --json
    """
    result = execute_read("list_catalog_tree", url=url)
    tree = json_value(result.details["data"])
    assert isinstance(tree, dict)
    domains = tree["domains"]
    assert isinstance(domains, list)
    metrics: list[JsonValue] = []
    for domain in domains:
        assert isinstance(domain, dict)
        leaves = domain["metrics"]
        assert isinstance(leaves, list)
        metrics.extend(leaves)
    result.details["data"] = {"metrics": metrics, "truncated": tree["truncated"]}
    lines = []
    for metric in metrics:
        assert isinstance(metric, dict)
        lines.append(f"{cell(metric['dataset'])}.{cell(metric['name'])}")
    if tree["truncated"]:
        lines.append("The catalog is truncated; use mb search to find more.")
    emit("metric list", result, json_output=json_output, text="\n".join(lines))


def _notes_lines(data: dict[str, JsonValue]) -> list[str]:
    notes, more = data.get("annotations"), data.get("annotations_truncated")
    if not isinstance(notes, list) or not notes:
        return []
    lines = ["Notes:"]
    bare = str(data["metric"]).rpartition(".")[2]
    for note in notes:
        assert isinstance(note, dict)
        lines.append(f"  {note_text(note)}")
    if isinstance(more, int) and more > 0:
        lines.append(
            f"  {more} more notes. Read them with: mb records list annotation "
            f"--metric {cell(bare)} --from {cell(data.get('from'))} "
            f"--to {cell(data.get('to'))}"
        )
    return lines


def _values_text(data: JsonValue) -> str:
    assert isinstance(data, dict)
    headline, breakdown = data["headline"], data["breakdown"]
    assert isinstance(headline, dict)
    lines = [
        f"{key}: {cell(data[key])}"
        for key in ("metric", "period", "grain", "compare", "through")
    ]
    lines += [f"{key}: {literal(value)}" for key, value in headline.items()]
    if isinstance(breakdown, dict):
        rows = breakdown["rows"]
        assert isinstance(rows, list)
        lines.append(f"breakdown: {cell(breakdown['field'])}")
        lines.append(" | ".join(("member", *ROW_COLUMNS)))
        for row in rows:
            assert isinstance(row, dict)
            lines.append(
                " | ".join(
                    (
                        cell(row["member"], table=True),
                        *(literal(row[column]) for column in ROW_COLUMNS),
                    )
                )
            )
    lines += _notes_lines(data)
    lines.append(f"csv: {cell(data['csv_url'])}")
    return "\n".join(lines)


def _publish(target: Path, body: bytes) -> None:
    """A whole picture or none; a link at the path is replaced, never followed."""
    temporary: str | None = None
    try:
        with NamedTemporaryFile(
            dir=target.parent, prefix=f".{target.name}.", delete=False
        ) as file:
            temporary = file.name
            file.write(body)
        os.replace(temporary, target)
    except OSError:
        if temporary is not None:
            Path(temporary).unlink(missing_ok=True)
        raise refuse(
            codes.FILESYSTEM,
            "The PNG could not be written.",
            field="--png",
            value=str(target),
            suggestion="Choose a path in an existing writable folder.",
        ) from None


def _download_png(
    name: str, parameters: dict[str, str], url: str | None, target: Path
) -> Result:
    if str(target) == "-":
        raise refuse(
            codes.USAGE,
            "stdout is not a PNG output file.",
            field="--png",
            suggestion="Choose a local path.",
            exit_code=2,
        )
    validate_request(VALUES, parameters=parameters)
    client = remote_client(url)
    credential = resolve_credential(client.origin, allow_anonymous=True)
    sink = io.BytesIO()
    reply = client.transport.stream(
        operation(VALUES).method,
        operation_path(VALUES, {"name": name}),
        sink=sink,
        byte_cap=PNG_BYTE_CAP,
        accepted_media_type="image/png",
        parameters=parameters,
        bearer=credential.bearer,
        sensitive_values=credential.sensitive_values,
    )
    if reply.status_code >= 400:
        raise remote_refusal(
            reply.status_code,
            reply.data,
            sensitive_values=credential.sensitive_values,
            request_id=reply.request_id,
        )
    _publish(target, sink.getvalue())
    result = remote_result(
        None, status_code=reply.status_code, request_id=reply.request_id
    )
    result.details.update(
        bytes=sink.tell(), tightened_paths=list(credential.tightened_paths)
    )
    return Result(changed=(str(target),), details=result.details)


@app.command("values")
@refusing("metric values", (*codes.REMOTE_CODES, *codes.SHARED))
def values(
    name: Annotated[
        str,
        typer.Argument(help="Catalog name, id or alias, passed verbatim to the API."),
    ],
    period: Annotated[
        str | None,
        typer.Option(help="A period the metric offers, e.g. 28d or 12m."),
    ] = None,
    grain: Annotated[str | None, typer.Option(help="auto, day, week or month.")] = None,
    breakdown: Annotated[
        str | None,
        typer.Option(help="A breakdown the metric offers, or none."),
    ] = None,
    member: Annotated[
        str | None,
        typer.Option(help="One member of the breakdown for the headline and series."),
    ] = None,
    compare: Annotated[
        str | None,
        typer.Option(help="last_year, previous_period or none."),
    ] = None,
    png: Annotated[
        Path | None,
        typer.Option(
            "--png", help="Write the chart here as a PNG, replacing any file there."
        ),
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read a metric's headline, series and breakdown through governed queries.

    What a metric offers is in `mb metric NAME --json` under values. Without an
    option each takes the metric's default. --png saves the chart a person sees.

    Example: mb metric values sales.revenue --period 28d --breakdown channel --json

    Refusal codes: remote.refused with the offered values for a parameter the
    metric does not offer, and when the metric has no date to serve by;
    remote.not_found for hidden or missing metrics; remote.* for deployment
    failures; auth.* for credentials; filesystem.error for an unwritable --png.
    """
    asked = {
        "period": period,
        "grain": grain,
        "breakdown": breakdown,
        "member": member,
        "compare": compare,
    }
    parameters = {key: value for key, value in asked.items() if value is not None}
    if png is not None:
        result = _download_png(name, {**parameters, "format": "png"}, url, png)
        emit(
            "metric values",
            result,
            json_output=json_output,
            text=f"Saved {cell(str(png))} ({result.details['bytes']} bytes).",
        )
    result = execute_read(
        VALUES, url=url, path_parameters={"name": name}, parameters=parameters
    )
    emit(
        "metric values",
        result,
        json_output=json_output,
        text="" if json_output else _values_text(json_value(result.details["data"])),
    )


@app.command("mine")
@refusing("metric mine", codes.REMOTE_CODES)
def mine(
    limit: Annotated[
        int | None, typer.Option(help="Metrics per page, from 1 to 25.")
    ] = None,
    cursor: Annotated[
        str | None, typer.Option(help="The previous answer's next_cursor.")
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read the metrics you own or follow, with alerts and recent notes.

    Closing a follow-up or adding a note goes through actions.

    Example: mb metric mine --json
    """
    parameters = {}
    if limit is not None:
        parameters["limit"] = str(limit)
    if cursor is not None:
        parameters["cursor"] = cursor
    result = execute_read("my_metrics", url=url, parameters=parameters)
    data = json_value(result.details["data"])
    assert isinstance(data, dict)
    metrics = data["metrics"]
    assert isinstance(metrics, list)
    lines = []
    for metric in metrics:
        assert isinstance(metric, dict)
        lines.append(
            f"{cell(metric['metric'])}: {literal(metric['value'])} "
            f"({literal(metric['change'])}; {cell(metric['direction'])})"
        )
    if data["next_cursor"] is not None:
        lines.append(f"Next page: mb metric mine --cursor {cell(data['next_cursor'])}")
    emit(
        "metric mine",
        result,
        json_output=json_output,
        text="\n".join(lines) if lines else "You have no metrics you own or follow.",
    )
