from collections.abc import Callable

from metrics_book.output.result import Result, emit
from metrics_book.remote import JsonObject, JsonValue
from metrics_book.remote.client import execute_read
from metrics_book.remote.contracts import json_value, validate_response
from metrics_book.remote.display import cell
from metrics_book.semantic_rules.links import BRACKET_LINK, METRIC_LINK


def _object(value: JsonValue) -> JsonObject:
    if isinstance(value, dict):
        return value
    raise TypeError("The validated catalog response must contain an object.")


def _items(value: JsonValue) -> list[JsonValue]:
    if isinstance(value, list):
        return value
    raise TypeError("The validated catalog response must contain an array.")


def _fields(data: JsonObject, fields: tuple[tuple[str, str], ...]) -> list[str]:
    return [
        f"{label}: {_field_cell(data[key], owner=key == 'owner')}"
        for key, label in fields
    ]


def _field_cell(value: JsonValue, *, owner: bool = False) -> str:
    if value is None and owner:
        return "unknown"
    return cell(value)


def _anchor(value: JsonValue) -> str:
    item = _object(value)
    cells = [
        cell(item[key], table=True)
        for key in ("kind", "id", "name", "summary", "from_template")
    ]
    if item.get("label"):
        cells[2] = f"{cell(item['label'], table=True)} ({cells[2]})"
    cells.extend(
        f"{key}={cell(item[key], table=True)}"
        for key in ("use_instead", "not_the_same_as", "details")
        if item.get(key)
    )
    return " | ".join(cells)


def _anchors(label: str, value: JsonValue) -> list[str]:
    items = _items(value)
    return [f"{label}:", *([f"  {_anchor(item)}" for item in items] or ["  none"])]


def _freshness(value: JsonValue, *, table: bool = False) -> str:
    if value is None:
        return "Freshness: unknown"
    item = _object(value)
    run_id = item["run_id"]
    published_at = item["published_at"]
    if not isinstance(run_id, str) or not isinstance(published_at, str):
        raise TypeError("The validated freshness object must contain strings.")
    return cell(f"Freshness: run={run_id} published_at={published_at}", table=table)


def _stamp(data: JsonObject) -> list[str]:
    return [
        f"From template: {cell(data['from_template'])}",
        *_fields(
            _object(data["catalog"]),
            (("git_sha", "Catalog git_sha"), ("synced_at", "Catalog synced_at")),
        ),
    ]


def _truncation(data: JsonObject) -> list[str]:
    return (
        ["Truncated: more items exist; this preview is incomplete."]
        if data["truncated"]
        else []
    )


def search_text(data: JsonValue) -> str:
    validate_response("search", 200, data)
    answer = _object(data)
    lines = [f"Search mode={cell(answer['mode'])}"]
    if "notice" in answer:
        lines.append(f"Notice: {cell(answer['notice'])}")
    if "unsearched" in answer:
        kinds = ", ".join(cell(kind) for kind in _items(answer["unsearched"]))
        lines.append(f"Not searched by name: {kinds}")
    anchors = _items(answer["anchors"])
    lines.extend(
        ["KIND | ID | NAME | SUMMARY | FROM_TEMPLATE", *map(_anchor, anchors)]
        if anchors
        else ["No results."]
    )
    return "\n".join([*lines, *_truncation(answer)])


def metric_text(data: JsonValue) -> str:
    validate_response("get_metric", 200, data)
    answer = _object(data)
    labels = {
        str(item["name"]): item["label"] or item["name"]
        for key in ("built_from", "used_by", "mentions", "mentioned_by")
        for value in _items(_object(answer[key])["anchors"])
        for item in [_object(value)]
    }
    answer = dict(answer)
    for key in ("definition", "question", "formula"):
        value = answer[key]
        if isinstance(value, str):
            value = METRIC_LINK.sub(r"\g<words> (\g<metric>)", value)
            # An api before project format 7 still sends its [[key]] links.
            answer[key] = BRACKET_LINK.sub(
                lambda match: (
                    f"{labels[match[1]]} ({match[1]})"
                    if match[1] in labels
                    else match[0]
                ),
                value,
            )
    lines = _fields(
        answer,
        (
            ("name", "Metric"),
            ("id", "Id"),
            ("label", "Label"),
            ("summary", "Summary"),
            ("definition", "Definition"),
            ("question", "Question"),
            ("formula", "Formula"),
            ("aql", "AQL"),
            ("dataset", "Dataset"),
            ("format", "Format"),
            ("owner", "Owner"),
            ("tags", "Tags"),
        ),
    )
    for key, label in (
        ("built_from", "Built from"),
        ("used_by", "Used by"),
        ("mentions", "Mentions"),
        ("mentioned_by", "Mentioned by"),
    ):
        relation = _object(answer[key])
        lines.extend(_anchors(label, relation["anchors"]))
        lines.extend(_truncation(relation))
    lines.extend(_anchors("Related terms", answer["related_terms"]))
    lines.extend(_anchors("Reports", answer["reports"]))
    lineage = _object(answer["lineage_summary"])
    lines.extend(_anchors("Marts", lineage["marts"]))
    lines.extend(_anchors("Root columns", lineage["root_columns"]))
    return "\n".join(
        [
            *lines,
            *_truncation(lineage),
            _freshness(answer["freshness"]),
            *_stamp(answer),
        ]
    )


def dataset_text(data: JsonValue) -> str:
    validate_response("get_dataset", 200, data)
    answer = _object(data)
    lines = _fields(
        answer,
        (
            ("name", "Dataset"),
            ("id", "Id"),
            ("label", "Label"),
            ("description", "Description"),
            ("tags", "Tags"),
        ),
    )
    models = _items(answer["models"])
    lines.append("Models:")
    if not models:
        lines.append("  none")
    for value in models:
        model = _object(value)
        lines.append(f"  {_anchor(model)}")
        for field_value in _items(model["fields"]):
            field = _object(field_value)
            lines.append(
                "    "
                + cell(field["name"], table=True)
                + " | "
                + " | ".join(
                    f"{key}={cell(field[key], table=True)}"
                    for key in ("type", "label", "hidden")
                )
            )
    relationships = _items(answer["relationships"])
    lines.append("Relationships:")
    if not relationships:
        lines.append("  none")
    for value in relationships:
        relationship = _object(value)
        ends = [_object(relationship[key]) for key in ("from", "to")]
        lines.append(
            "  "
            + " -> ".join(
                f"{cell(end['model'], table=True)}.{cell(end['field'], table=True)}"
                for end in ends
            )
            + " | "
            + " | ".join(
                f"{key}={cell(relationship[key], table=True)}"
                for key in ("cardinality", "active", "direction")
            )
        )
    lines.extend(_anchors("Metrics", answer["metrics"]))
    lines.extend(_anchors("Dimensions", answer["dimensions"]))
    marts = _items(answer["marts"])
    lines.append("Marts:")
    if not marts:
        lines.append("  none")
    for value in marts:
        mart = _object(value)
        lines.append(
            f"  {cell(mart['id'], table=True)} | {cell(mart['name'], table=True)} | "
            f"{_freshness(mart['freshness'], table=True)}"
        )
    return "\n".join([*lines, *_truncation(answer), *_stamp(answer)])


def term_text(data: JsonValue) -> str:
    validate_response("get_term", 200, data)
    answer = _object(data)
    lines = _fields(
        answer,
        (
            ("name", "Term"),
            ("id", "Id"),
            ("kind", "Kind"),
            ("label", "Label"),
            ("summary", "Summary"),
            ("definition", "Definition"),
            ("aliases", "Aliases"),
            # An api older than 0.5.14 does not send it.
            *((("domain", "Domain"),) if "domain" in answer else ()),
        ),
    )
    return "\n".join(
        [
            *lines,
            *_anchors("Related metrics", answer["related_metrics"]),
            *_stamp(answer),
        ]
    )


def emit_detail(
    command: str,
    operation_id: str,
    name: str,
    url: str | None,
    json_output: bool,
    render: Callable[[JsonValue], str],
    *,
    path_key: str = "name",
) -> None:
    result: Result = execute_read(
        operation_id, url=url, path_parameters={path_key: name}
    )
    emit(
        command,
        result,
        json_output=json_output,
        text="" if json_output else render(json_value(result.details["data"])),
    )
