"""Show how the deployed API reads a page: its planned queries and their times."""

import io
import json
import time
from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.remote import JsonObject, JsonValue
from metrics_book.remote.client import remote_client
from metrics_book.remote.contracts import json_value
from metrics_book.remote.display import cell
from metrics_book.remote.options import JsonOption, UrlOption
from metrics_book.remote.results import remote_result

app = typer.Typer(
    help=(
        "See how the API reads a deployed page's data: the queries it plans, "
        "top of the page first, and with --measure what each one cost. "
        "Pages of kind guide are shown under Guides: the core's guides sit at "
        "help/<slug> in every project, and the shell.yml key guides changes "
        "them with hide: [slug], pages: [guides/own, {page, replaces: slug, "
        "reviewed: digest, section: start|book|read|plan|follow}]. "
        "mb check refuses a page under help/ and an app guide over 3 minutes."
    ),
    no_args_is_help=True,
)

# anfra's first timing step; the next step starts when compiling ends.
FIRST_STEP = "compiling_query"
# anfra's step for the SQL running in the warehouse, until the query's end.
EXECUTE_STEP = "executing_query"


def _filters(values: list[str] | None) -> dict[str, str | list[str]]:
    selected: dict[str, list[str]] = {}
    for value in values or []:
        name, separator, member = value.partition("=")
        if not separator or not name:
            raise refuse(
                codes.USAGE,
                "A filter is name=value.",
                field="--filter",
                value=value,
                suggestion="Use --filter period=last_30_days.",
                exit_code=2,
            )
        selected.setdefault(name, []).append(member)
    return {
        name: members[0] if len(members) == 1 else members
        for name, members in selected.items()
    }


def _times(timings: JsonValue) -> dict[str, float | None]:
    """anfra's compile and run time for one query, in milliseconds."""
    assert isinstance(timings, dict)
    steps = timings["steps"]
    end = timings["end_ms"]
    assert isinstance(steps, list) and isinstance(end, int | float)
    starts = []
    for step in steps:
        assert isinstance(step, dict)
        starts.append((step["step"], step["start_ms"]))
    compile_ms: float | None = None
    warehouse_ms: float | None = None
    for index, (name, start) in enumerate(starts):
        if name == FIRST_STEP and isinstance(start, int | float):
            following = starts[index + 1][1] if index + 1 < len(starts) else end
            assert isinstance(following, int | float)
            compile_ms = following - start
        if name == EXECUTE_STEP and isinstance(start, int | float):
            warehouse_ms = end - start
    return {
        "compile_ms": compile_ms,
        "run_ms": None if compile_ms is None else end - compile_ms,
        "warehouse_ms": warehouse_ms,
        "total_ms": end,
    }


def _measured(body: bytes) -> tuple[JsonObject | None, list[JsonObject]]:
    """The read's done line, or None when it stopped early, and its error lines."""
    done: JsonObject | None = None
    errors: list[JsonObject] = []
    for raw in body.decode().splitlines():
        if not raw:
            continue
        line = json_value(json.loads(raw))
        assert isinstance(line, dict)
        if line.get("done") is True:
            done = line
        elif "error" in line:
            errors.append(line)
    return done, errors


def _text(data: JsonObject) -> str:
    queries = data["queries"]
    refused = data["refused"]
    assert isinstance(queries, list) and isinstance(refused, list)
    lines = [f"{len(queries)} {'query' if len(queries) == 1 else 'queries'}"]
    for index, query in enumerate(queries):
        assert isinstance(query, dict)
        heading = (
            f"{index}. {cell(query['dataset'])}, priority {cell(query['priority'])}"
        )
        if "sql_kept" in query:
            heading += f", SQL kept {cell(query['sql_kept'])}"
        measured = query.get("measured")
        if isinstance(measured, dict):
            heading += (
                f", compile {cell(measured['compile_ms'])} ms, "
                f"run {cell(measured['run_ms'])} ms"
            )
        lines.append(heading)
        parts = query["parts"]
        assert isinstance(parts, list)
        for part in parts:
            assert isinstance(part, dict)
            lines.append(f"   {cell(part['block'])} {cell(part['part'])}")
        aql = query["aql"]
        assert isinstance(aql, str)
        lines.extend(f"   | {row}" for row in aql.splitlines())
    opens = data.get("opens", [])
    assert isinstance(opens, list)
    for query in opens:
        assert isinstance(query, dict)
        lines.append(
            f"When a row is opened (no screen opens one yet): {cell(query['dataset'])}"
        )
        lines.append(f"   {cell(query['block'])} {cell(query['part'])}")
        aql = query["aql"]
        assert isinstance(aql, str)
        lines.extend(f"   | {row}" for row in aql.splitlines())
    for part in refused:
        assert isinstance(part, dict)
        error = part["error"]
        assert isinstance(error, dict)
        lines.append(
            f"Refused {cell(part['block'])} {cell(part['part'])}: {cell(error['code'])}"
        )
    dated = data.get("dated_sql")
    if isinstance(dated, dict) and dated.get("kept") is False:
        lines.append(
            f"Dated SQL is not kept ({cell(dated.get('code'))}): "
            f"{cell(dated.get('suggestion'))}"
        )
    measured = data.get("measured")
    timing = measured.get("timing") if isinstance(measured, dict) else None
    if isinstance(timing, dict):
        lines.append(
            f"Read {cell(timing['total_ms'])} ms: "
            f"warehouse {cell(timing['warehouse_ms'])} ms, "
            f"overhead {cell(timing['overhead_ms'])} ms"
        )
        path = timing["critical_path"]
        stages = timing["stages"]
        assert isinstance(path, dict) and isinstance(stages, dict)
        for stage, spent in sorted(path.items(), key=lambda item: -float(str(item[1]))):
            each = stages.get(stage)
            calls = (
                f", {cell(each['count'])} calls, {cell(each['wall_ms'])} ms wall"
                if isinstance(each, dict)
                else ""
            )
            lines.append(f"   {stage} {cell(spent)} ms{calls}")
    return "\n".join(lines)


@app.command("plan")
@refusing(
    "pages plan",
    (*codes.REMOTE_CODES, codes.USAGE, codes.PAGE_TOO_MANY_QUERIES),
)
def plan(
    path: Annotated[
        str, typer.Argument(help="The page's path, such as management/overview.")
    ],
    filters: Annotated[
        list[str] | None,
        typer.Option(
            "--filter",
            help="Apply name=value; repeat for several values. "
            "A bare name= clears the default a dimension filter opens on.",
        ),
    ] = None,
    parameter: Annotated[
        str | None, typer.Option(help="The entity an entity page is for.")
    ] = None,
    measure: Annotated[
        bool,
        typer.Option(
            "--measure",
            help=(
                "Run the read too: each query's compile, run and warehouse "
                "time, and where the whole read's time went."
            ),
        ),
    ] = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Show the queries the API runs to read a deployed page.

    Asks the page read for its plan without running it: each query's dataset,
    priority (0 is the top of the page), the blocks and parts it serves and its
    AQL and sql_kept, the longest its compiled SQL may be kept for the next read
    (every_day, utc_day, or undated_only: only if it compiles to no date bound;
    never if it has a timestamp bound), plus the parts refused before any query.
    opens lists what a table with a breakdown will ask when a reader opens its
    first row. No screen opens a row yet, no read runs these, and they are
    outside the limit of 40.
    dated_sql.kept is false when an AML token stops this deployment keeping
    dated SQL; its semantic.sql_not_kept code and suggestion say how to fix it.
    The plan is decided and audited as the read is, for this credential. With
    --measure the read runs too, charged as a page read, and each query gains
    anfra's compile, run and warehouse time in milliseconds. measured.timing
    says where the read's time went: total_ms, warehouse_ms (SQL running in the
    warehouse, overlaps counted once), overhead_ms (the rest), each stage's
    calls and wall time, and critical_path, the total split by what runs at each
    instant: warehouse time whole, the rest shared by the work running side by
    side. measured.client_ms is the read as this command waited for
    it. A page that needs more than 40 queries is refused with
    page.too_many_queries naming the blocks to split; a page this credential may
    not open answers remote.not_found or remote.forbidden.
    Example: mb pages plan management/overview --filter period=last_30_days --json
    """
    body: JsonObject = {"filters": json_value(_filters(filters))}
    if parameter is not None:
        body["parameter"] = parameter
    client = remote_client(url)
    reply = client.call(
        "read_page", path_parameters={"path": path}, body={**body, "plan": True}
    )
    data = json_value(reply.data)
    assert isinstance(data, dict)
    if measure:
        sink = io.BytesIO()
        started = time.perf_counter()
        client.call(
            "read_page",
            path_parameters={"path": path},
            body={**body, "plan": False},
            sink=sink,
        )
        client_ms = round((time.perf_counter() - started) * 1000, 1)
        done, errors = _measured(sink.getvalue())
        stopped = [line for line in errors if "block" not in line]
        if done is None:
            reason = stopped[0]["error"] if stopped else None
            raise refuse(
                codes.REMOTE_PROTOCOL,
                "The page read stopped before its last line.",
                field="read",
                value=(
                    str(reason["code"])
                    if isinstance(reason, dict) and "code" in reason
                    else None
                ),
                suggestion="Run it again, or read the plan alone without --measure.",
            )
        timings = done["timings"]
        queries = data["queries"]
        assert isinstance(timings, list) and isinstance(queries, list)
        for entry in timings:
            assert isinstance(entry, dict)
            index = entry["query"]
            assert isinstance(index, int)
            query = queries[index]
            assert isinstance(query, dict)
            query["measured"] = json_value(
                {**_times(entry["timings"]), "timings": entry["timings"]}
            )
        timing = done.get("timing")
        data["measured"] = json_value(
            {
                "queries": done["queries"],
                "refused_parts": len(errors),
                "client_ms": client_ms,
                **({"timing": timing} if isinstance(timing, dict) else {}),
            }
        )
    result: Result = remote_result(
        data, status_code=reply.status_code, request_id=reply.request_id
    )
    emit("pages plan", result, json_output=json_output, text=_text(data))
