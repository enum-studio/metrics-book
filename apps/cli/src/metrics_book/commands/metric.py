import io
import os
from contextlib import nullcontext
from difflib import get_close_matches
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Annotated, Any

import typer
from typer._click.core import Context  # typer bundles click
from typer.core import TyperGroup
from typer.main import get_command

from metrics_book.checks.policy_tags import tagged_fields
from metrics_book.commands import project_unusable
from metrics_book.commands.records import note_text
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import ProjectError, load_project
from metrics_book.project.metric_values import read_metric_values
from metrics_book.project.policy_tags import dbt_columns, load_policy_tags
from metrics_book.project.row_columns import (
    MOST,
    choices,
    chosen_by_metric,
    chosen_rows,
    holding,
    key_of,
    lists,
)
from metrics_book.remote import JsonObject, JsonValue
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
from metrics_book.remote.query_results import csv_destination, download_csv
from metrics_book.remote.results import remote_refusal, remote_result
from metrics_book.semantic_roots import SEMANTIC_FOLDER
from metrics_book.semantic_rules.aml import AmlReadError, read_repo
from metrics_book.semantic_rules.number_format import number_text

VALUES = "get_metric_values"
ROWS = "list_metric_rows"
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

    Its numbers over time are a leaf of their own: mb metric values NAME. The rows
    behind one number are mb metric rows NAME.

    Example: mb metric sales.revenue --url https://metrics.example.com --json
    """
    emit_detail("metric", "get_metric", name, url, json_output, metric_text)


_read = typer.Typer()
_read.command()(read)


class MetricGroup(TyperGroup):
    """Read by name, with list, values, rows and columns leaves."""

    leaf = get_command(_read)

    def make_context(
        self,
        info_name: str | None,
        args: list[str],  # click calls it by this name
        parent: Context | None = None,
        **extra: Any,
    ) -> Context:
        if args[:1] in (["values"], ["rows"], ["columns"], ["list"], ["mine"]):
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


def _row_filters(chosen: list[str] | None) -> list[JsonValue]:
    """model.field=value as the API's filters; one field's values are one filter."""
    picked: dict[tuple[str, str], list[JsonValue]] = {}
    filters: list[JsonValue] = []
    for each in chosen or []:
        field, separator, value = each.partition("=")
        operator = "is"
        if field.endswith("!"):
            field, operator = field[:-1], "is_not"
        if not separator or "." not in field:
            raise refuse(
                codes.USAGE,
                "A filter is model.field=value.",
                field="--filter",
                value=each,
                suggestion="Use --filter dim_customers.country=DK.",
                exit_code=2,
            )
        if value == "":
            empty = "is_null" if operator == "is" else "is_not_null"
            filters.append({"field": field, "operator": empty})
            continue
        if (field, operator) not in picked:
            values = picked[field, operator] = []
            filters.append({"field": field, "operator": operator, "values": values})
        picked[field, operator].append(value)
    for (field, operator), values in picked.items():
        # An empty value and a value of one field leave no row between them.
        if operator == "is" and {"field": field, "operator": "is_null"} in filters:
            raise refuse(
                codes.USAGE,
                f"No row has both an empty {field} and a value of it.",
                field="--filter",
                value=f"{field}=",
                suggestion=f"Send --filter {field}={values[0]} and "
                f"--filter {field}= in two commands.",
                exit_code=2,
            )
    return filters


def _row_value(value: JsonValue, column: dict[str, JsonValue]) -> JsonValue:
    """A number of a field as its format writes it. What a row adds keeps every
    digit, so the rows can be added up."""
    if column["type"] != "number" or column["role"] == "value" or column["mask"]:
        return value
    # An api older than the field sends no format.
    written = column.get("format")
    return (
        number_text(value, written if isinstance(written, str) else None)
        if isinstance(value, str)
        else value
    )


def _rows_text(data: JsonValue) -> str:
    assert isinstance(data, dict)
    metric, part, rows, why = (
        data[key] for key in ("metric", "part", "rows", "reason")
    )
    assert isinstance(metric, dict) and isinstance(part, dict)
    lines = [f"{cell(metric['name'])}: {literal(data['value'])}"]
    parts = data["parts"]
    assert isinstance(parts, list)
    # The rows come to the part's value, which need not be the metric's.
    if len(parts) > 1 or part["name"] != metric["name"]:
        names = ", ".join(
            cell(each["name"]) for each in parts if isinstance(each, dict)
        )
        lines.append(
            f"part: {cell(part['name'])} ({cell(part['label'])}): "
            f"{literal(part['value'])}" + (f" of {names}" if len(parts) > 1 else "")
        )
    lines.append(f"status: {cell(data['status'])}")
    if isinstance(why, dict):
        lines.append(f"reason: {cell(why['code'])}: {cell(why['message'])}")
        if why["suggestion"] is not None:
            lines.append(f"suggestion: {cell(why['suggestion'])}")
    if not isinstance(rows, dict):
        return "\n".join(lines)
    columns, records = rows["columns"], rows["records"]
    assert isinstance(columns, list) and isinstance(records, list)
    keys = ("total", "listed", "left_out", "sum")
    lines += [f"{key}: {literal(rows[key])}" for key in keys]
    for key in ("hidden_columns", "dropped_columns", "unchecked_columns"):
        if isinstance(named := rows[key], list) and named:
            lines.append(f"{key}: {', '.join(cell(each) for each in named)}")
    # What a person sees. --json and the CSV hold the ids and the rest too.
    shown = [
        (at, column)
        for at, column in enumerate(columns)
        if isinstance(column, dict) and column["shown"]
    ]
    lines.append(" | ".join(cell(column["name"], table=True) for _, column in shown))
    for record in records:
        assert isinstance(record, list)
        lines.append(
            " | ".join(
                cell(literal(_row_value(record[at], column)), table=True)
                for at, column in shown
            )
        )
    lines += [f"{key}: {literal(rows[key])}" for key in ("result_id", "next_cursor")]
    return "\n".join(lines)


@app.command("rows")
@refusing("metric rows", (*codes.REMOTE_CODES, *codes.SHARED))
def rows(
    name: Annotated[
        str,
        typer.Argument(help="Catalog name, id or alias, passed verbatim to the API."),
    ],
    start: Annotated[
        str | None,
        typer.Option("--from", help="First day of the period, YYYY-MM-DD."),
    ] = None,
    end: Annotated[
        str | None,
        typer.Option("--to", help="Last day of the period, YYYY-MM-DD."),
    ] = None,
    chosen: Annotated[
        list[str] | None,
        typer.Option(
            "--filter",
            help="Apply model.field=value; repeat for several values. "
            "Use != to leave a value out. A bare model.field= finds empty values.",
        ),
    ] = None,
    part: Annotated[
        str | None,
        typer.Option(help="Which part of a ratio to list; the answer names them."),
    ] = None,
    page_size: Annotated[
        int | None, typer.Option("--page-size", help="Rows per page: 1..1,000.")
    ] = None,
    csv: Annotated[
        Path | None,
        typer.Option("--csv", help="Download all the rows to a new CSV file."),
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """List the rows behind one number of a metric.

    Send the period and filters the number was read with. status says whether
    the rows come to the number: adds_up, summary (it is their average, median,
    lowest or highest), capped (more than 50,000 rows), differs or none. The
    last two carry a reason, and their rows must not be shown as the number's.
    Rows come largest first. Those that add nothing are left out: a 0 or an empty
    value, or for an average, median, lowest or highest an empty one alone.
    left_out says how many, out of total; rows the number itself skips, such as
    those without the field it averages, are in neither. Read later pages with
    mb query-results show.

    Text prints the columns a person sees, a number in its field's format, or
    without one without its trailing zeros. What each row adds keeps every digit.
    --json and the CSV hold the stored values, the ids and the others too. A project
    chooses the columns under rows: in semantic/metric_values.yml, or under
    metrics.<dataset>.<metric>.rows for one metric; mb metric columns shows what it
    can take.
    dropped_columns were left out because joining them lost rows, and
    unchecked_columns may have lost some.

    Example: mb metric rows sales.revenue --from 2026-08-01 --to 2026-08-31 --json

    Refusal codes: usage for a filter that is not model.field=value;
    remote.refused for a part or value the metric does not have;
    remote.not_found for hidden or missing metrics; remote.* for deployment
    failures; auth.* for credentials; filesystem.error for an unwritable --csv.
    """
    body: JsonObject = {"filters": _row_filters(chosen)}
    asked = {"from": start, "to": end, "part": part, "page_size": page_size}
    body.update({key: value for key, value in asked.items() if value is not None})
    validate_request(ROWS, body=body)
    with (
        csv_destination(csv, "--csv")
        if csv is not None
        else nullcontext(None) as target
    ):
        client = remote_client(url)
        reply = client.call(ROWS, path_parameters={"name": name}, body=body)
        data = reply.data
        assert isinstance(data, dict)
        listed = data["rows"]
        if isinstance(listed, dict):
            # Download links are bearer credentials for other clients, never CLI output.
            data = {
                **data,
                "rows": {k: v for k, v in listed.items() if k != "csv_url"},
            }
        result = remote_result(
            data, status_code=reply.status_code, request_id=reply.request_id
        )
        if client.credential is not None:
            result.details["tightened_paths"] = list(client.credential.tightened_paths)
        if target is not None and csv is not None:
            if not isinstance(listed, dict):
                why = data["reason"]
                raise refuse(
                    codes.REMOTE_REFUSED,
                    str(why["message"])
                    if isinstance(why, dict)
                    else "There are no rows to download.",
                    field="--csv",
                    suggestion="Leave --csv out to read the reason with the number.",
                )
            downloaded = download_csv(
                client, str(listed["result_id"]), csv, target, "--csv"
            )
            result = Result(
                changed=downloaded.changed,
                details={**result.details, "csv": downloaded.details},
            )
        emit(
            "metric rows",
            result,
            json_output=json_output,
            text="" if json_output else _rows_text(data),
        )


@app.command("columns")
@refusing(
    "metric columns",
    (
        codes.PROJECT_UNUSABLE,
        codes.METRIC_VALUES_ROWS_UNKNOWN_MODEL,
        codes.METRIC_VALUES_ROWS_NO_KEY,
    ),
)
def columns(
    model: Annotated[
        str | None,
        typer.Argument(help="The model one row stands for. Without one, every model."),
    ] = None,
    json_output: JsonOption = False,
) -> None:
    """Show which columns a list of rows can take, from the project's files.

    Choose them in semantic/metric_values.yml, as rows: {<model>: [model.field]},
    one to seven in the order they are shown; what each row adds follows on its
    own. metrics.<dataset>.<metric>.rows takes the same for one metric alone;
    chosen_by_metric lists those.

    The columns come by the model they are of, with the joins each dataset has
    there and whether every row keeps its place (keeps_rows). without_the_tag is
    what a reader who may not see a column's policy tags gets: shown, hash or
    left_out. A two-way join drops a row that finds nothing, and the list is then
    made again without that column. only_way is false where more than one way leads
    there, which mb check refuses. left_out_of_counts names the counted fields
    whose lists of this model leave the columns out, as they cannot be told to be
    those of the thing counted. left_out_of_metrics names the metrics whose lists
    leave them out, as with_relationships sets a join that may lead to another
    row there. left_out_in of a column names the datasets whose lists leave it out,
    as what it is worked out from is not certain there. Models and columns a list
    cannot take come last, with the reason.

    Example: mb metric columns fct_orders_base__order_lines --json

    Refusal codes: project.unusable outside a project;
    metric_values.rows_unknown_model for a model no dataset holds;
    metric_values.rows_no_key for one without a primary_key dimension.
    """
    try:
        root = load_project().root
        blocks = read_repo(root / SEMANTIC_FOLDER)
        document = read_metric_values(root / SEMANTIC_FOLDER)
        if model is None:
            listed = lists(blocks, document)
            emit(
                "metric columns",
                Result(details={"models": listed}),
                json_output=json_output,
                text="\n".join(
                    line
                    for each in listed
                    for line in (
                        f"{each['model']}: {_chosen_text(each['chosen'])}",
                        *_metric_lines(each["chosen_by_metric"]),
                    )
                ),
            )
        tags = load_policy_tags(root)
        fields = tagged_fields(tags, dbt_columns(root)[0], blocks, None)
    except (ProjectError, AmlReadError) as error:
        raise project_unusable(error) from error
    names = [str(each["model"]) for each in lists(blocks, document)]
    block = next((b for b in blocks if b.kind == "model" and b.name == model), None)
    if block is None or not holding(blocks, model):
        raise refuse(
            codes.METRIC_VALUES_ROWS_UNKNOWN_MODEL,
            "Rows are those of a model that a dataset holds.",
            field="MODEL",
            value=model,
            suggestion=", ".join(get_close_matches(model, names, n=3))
            or "Run mb metric columns for every model.",
        )
    key = key_of(block)
    if key is None:
        raise refuse(
            codes.METRIC_VALUES_ROWS_NO_KEY,
            "A row is named by the model's one primary_key dimension.",
            field="MODEL",
            value=model,
            suggestion=f"Set primary_key: true on the dimension that names a row of "
            f"{model}.",
        )
    found, refused = choices(
        blocks,
        document,
        block,
        fields.dimension_tags,
        {name: tag.mask for name, tag in tags.items()},
    )
    emit(
        "metric columns",
        Result(
            details={
                "model": model,
                "key": f"{model}.{key.name}",
                "chosen": chosen_rows(document).get(model),
                "chosen_by_metric": chosen_by_metric(document, model),
                "most": MOST,
                "models": found,
                "not_possible": refused,
            }
        ),
        json_output=json_output,
        text="\n".join(
            [
                f"chosen: {_chosen_text(chosen_rows(document).get(model))}",
                *_metric_lines(chosen_by_metric(document, model)),
                *_columns_lines(found),
                *(
                    f"{each.get('column', each['model'])}: not possible "
                    f"({REASONS[str(each['reason'])]})"
                    for each in refused
                ),
            ]
        ),
    )


REASONS = {
    "rows_repeat": "a row may find several of its rows",
    "rows_unreachable": "no active join leads there",
    "unreachable_field": "more than one way leads there",
    "worked_out_unsure": "what it is worked out from is not certain",
}


def _chosen_text(chosen: object) -> str:
    return ", ".join(map(str, chosen)) if isinstance(chosen, list) else "the default"


def _metric_lines(chosen: object) -> list[str]:
    assert isinstance(chosen, dict)
    return [
        f"  {metric}: {_chosen_text(columns)}" for metric, columns in chosen.items()
    ]


def _columns_lines(found: list[dict[str, Any]]) -> list[str]:
    lines = []
    for each in found:
        # Datasets that join the same way are one line.
        ways: dict[str, list[str]] = {}
        for way in each["datasets"]:
            told = [", ".join(way["joins"])] if way["joins"] else []
            if not way["keeps_rows"]:
                told.append("left out where a row finds nothing")
            if not way["only_way"]:
                told.append("refused by mb check: more than one way leads there")
            if way["left_out_of_counts"]:
                counts = ", ".join(way["left_out_of_counts"])
                told.append(f"left out of a list of what {counts} counts")
            if way["left_out_of_metrics"]:
                told.append(
                    f"left out of the lists of {', '.join(way['left_out_of_metrics'])}"
                )
            if way["row_rules_leave_it_out"]:
                told.append("left out under the dataset's row rules")
            ways.setdefault("; ".join(told), []).append(way["dataset"])
        lines.append(f"{each['model']}:")
        lines += [
            f"  in {', '.join(names)}: {way}" for way, names in ways.items() if way
        ]
        for column in each["columns"]:
            told = [str(column["label"] or ""), str(column["type"] or "")]
            if column["tags"]:
                names = ", ".join(tag["tag"] for tag in column["tags"])
                gets = column["without_the_tag"].replace("_", " ")
                told.append(f"{gets} without {names}")
            if column["left_out_in"]:
                told.append(f"left out in {', '.join(column['left_out_in'])}")
            lines.append(f"  {column['column']}: {'; '.join(filter(None, told))}")
    return lines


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
