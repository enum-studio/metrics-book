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


def _against(node: dict[str, JsonValue], gap: str) -> str:
    """The gap to target as text: the pace, or so far minus target to date."""
    if gap == "absolute":
        return f"gap {cell(node.get('gap'))}"
    return f"pace {cell(node.get('pace'))}"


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
            "default the plan file's target_gap. --json always holds both."
        ),
    ] = None,
    url: UrlOption = None,
    json_output: JsonOption = False,
) -> None:
    """Read goals through the same governed queries as the Goals page.

    Hidden goals are left out and counted without names. Split rows follow
    your row permissions. Plan numbers are never spread over a breakdown.
    Every node carries `gap` (so far minus target to date, in the metric's own
    unit) beside `pace`; a small market's miss reads best as the gap.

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
    parameters: dict[str, str | list[str]] = {}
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
