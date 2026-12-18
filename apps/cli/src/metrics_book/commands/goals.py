"""Read the deployed company or team goal plan."""

from typing import Annotated

import typer

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import emit, refusing
from metrics_book.remote import JsonValue
from metrics_book.remote.client import execute_read
from metrics_book.remote.contracts import json_value
from metrics_book.remote.display import cell
from metrics_book.remote.options import JsonOption, UrlOption

app = typer.Typer(help="Read goals, their targets, pace and status.")

# The columns of the Goals page: its headers and `sort=` in the address.
SORTS = ("so_far", "target", "progress", "landing", "name")


def _against(node: dict[str, JsonValue], gap: str) -> str:
    """The gap to target as text: the pace, or so far minus target to date."""
    if gap == "absolute":
        return f"gap {cell(node.get('gap'))}"
    return f"pace {cell(node.get('pace'))}"


def _sort_text(applied: JsonValue) -> list[str]:
    """One line saying which order the rows are in, when one was applied."""
    if not isinstance(applied, dict):
        return []
    by = str(applied["by"])
    reads = f" ({applied['gap']} gap)" if by in ("progress", "gap") else ""
    way = {"asc": "lowest first", "desc": "highest first"}.get(
        str(applied["direction"]), "furthest behind first"
    )
    where = (
        " (the plan's split_sort, splits only)" if applied["source"] == "plan" else ""
    )
    return [f"Sorted by {by}{reads}, {way}{where}"]


def _tree_text(nodes: JsonValue, gap: str, depth: int = 0) -> list[str]:
    assert isinstance(nodes, list)
    lines = []
    for node in nodes:
        assert isinstance(node, dict)
        metric = node["metric"]
        assert isinstance(metric, dict)
        lines.append(
            f"{'  ' * depth}{cell(metric['label'] or metric['name'])}: "
            f"{cell(node['so_far'])} / {cell(node['target_to_date'])} "
            f"{_against(node, gap)} {cell(node['status'])}"
        )
        lines.extend(_tree_text(node["children"], gap, depth + 1))
    return lines


@app.command("show")
@refusing("goals show", (*codes.REMOTE_CODES, codes.USAGE))
def show(
    year: Annotated[
        int | None,
        typer.Option(help="Plan year; default period year or current UTC year."),
    ] = None,
    plan: Annotated[
        str | None, typer.Option(help="company or a team; default your team's plan.")
    ] = None,
    period: Annotated[
        str | None,
        typer.Option(help="YYYY, YYYY-Qn or YYYY-MM; default current quarter."),
    ] = None,
    split: Annotated[
        list[str] | None,
        typer.Option(help="Open metric=dimension; repeat for several splits."),
    ] = None,
    gap: Annotated[
        str | None,
        typer.Option(
            help="How the text shows the gap to target: absolute or percent; "
            "default the plan file's target_gap. --json always holds both. "
            "Sent to the API only with --sort, where progress reads it."
        ),
    ] = None,
    sort: Annotated[
        str | None,
        typer.Option(
            help="Order each level's rows by so_far, target, progress, landing "
            "or name, as the Goals page's headers do; default the plan's order, "
            "or its split_sort for a split. progress reads --gap."
        ),
    ] = None,
    desc: Annotated[
        bool, typer.Option("--desc", help="With --sort: the largest first.")
    ] = False,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read goals through the same governed queries as the Goals page.

    Hidden goals are left out and counted without names. Split rows follow
    your row permissions. Plan numbers are never spread over a breakdown.
    Every node carries `gap` (so far minus target to date, in the metric's own
    unit) beside `pace`; a small market's miss reads best as the gap.
    `--sort` orders sibling goals and each split's rows among themselves,
    never flattening the tree; a level that mixes units keeps its order for
    so_far, target and landing. Rows with no value come last. The JSON `sort`
    says which order was applied.

    Example: mb goals show --period 2026-Q4 --split revenue=country --json
    """
    if gap is not None and gap not in ("absolute", "percent"):
        raise refuse(
            codes.USAGE,
            "The gap is absolute or percent.",
            field="gap",
            value=gap,
            suggestion="Use --gap absolute or --gap percent.",
            exit_code=2,
        )
    if sort is not None and sort not in SORTS:
        raise refuse(
            codes.USAGE,
            "The sort is one of the columns of the Goals page.",
            field="sort",
            value=sort,
            suggestion=f"Use --sort {', '.join(SORTS)}.",
            exit_code=2,
        )
    if desc and sort is None:
        raise refuse(
            codes.USAGE,
            "--desc reverses --sort and has nothing to reverse alone.",
            field="desc",
            suggestion="Add --sort so_far (or target, progress, landing, name).",
            exit_code=2,
        )
    parameters: dict[str, str | list[str]] = {}
    if sort is not None:
        parameters["sort"] = sort
        parameters["direction"] = "desc" if desc else "asc"
        # The API reads the gap only to sort by progress. Alone, --gap changes
        # how this command prints, so an API that predates --sort still works.
        if gap is not None:
            parameters["gap"] = gap
    if year is not None:
        parameters["year"] = str(year)
    if plan is not None:
        parameters["plan"] = plan
    if period is not None:
        parameters["period"] = period
    if split:
        entries = []
        for entry in split:
            metric, separator, dimension = entry.partition("=")
            if not separator or not metric or not dimension or "=" in dimension:
                raise refuse(
                    codes.USAGE,
                    "A split is metric=dimension.",
                    field="split",
                    value=entry,
                    suggestion="Use --split total_net_sales_excl_vat=country.",
                    exit_code=2,
                )
            entries.append(f"{metric}:{dimension}")
        parameters["split"] = entries
    result = execute_read("get_goals", url=url, parameters=parameters)
    data = json_value(result.details["data"])
    assert isinstance(data, dict)
    period_data = data["period"]
    assert isinstance(period_data, dict)
    plan_data = data["plan"]
    assert isinstance(plan_data, dict)
    shown = gap or str(plan_data.get("target_gap", "percent"))
    lines = [
        f"{cell(period_data['key'])}, through {cell(period_data['through'])}",
        *_sort_text(data.get("sort")),
        *_tree_text(data["tree"], shown),
    ]
    guardrails = _tree_text(data["guardrails"], shown)
    if guardrails:
        lines.extend(["Guardrails", *guardrails])
    splits = data["splits"]
    assert isinstance(splits, list)
    for block in splits:
        assert isinstance(block, dict)
        lines.append(
            f"{cell(block['metric'])} by {cell(block['dimension'])}"
            + ("" if block["budgeted"] else ": No budget at this level")
        )
        rows = block["rows"]
        assert isinstance(rows, list)
        for row in rows:
            assert isinstance(row, dict)
            lines.append(
                f"  {cell(row['value'])}: {cell(row['so_far'])} / "
                f"{cell(row['target_to_date'])} {_against(row, shown)} "
                f"{cell(row['status'])}"
            )
    if data["left_out"]:
        lines.append(
            f"{cell(data['left_out'])} "
            f"{'goal is' if data['left_out'] == 1 else 'goals are'} left out "
            "because you cannot read their metrics."
        )
    emit(
        "goals show",
        result,
        json_output=json_output,
        text="\n".join(lines) if lines else "No goals are visible in this plan.",
    )
