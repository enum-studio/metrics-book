from metrics_book.remote import JsonValue
from metrics_book.remote.display import cell, literal


def _field(key: str, value: JsonValue) -> str:
    if key in ("datasets", "metrics", "audience") and isinstance(value, list) and value:
        return ", ".join(map(literal, value))
    return cell(value)


def report_text(data: JsonValue) -> str:
    if not isinstance(data, dict):
        raise TypeError("The report response must be an object.")
    return "\n".join(
        f"{label}: {_field(key, data[key])}"
        for key, label in (
            ("label", "Label"),
            ("path", "Path"),
            ("answers", "Answers"),
            ("description", "Description"),
            ("datasets", "Datasets"),
            ("metrics", "Metrics"),
            ("link", "Link"),
            ("audience", "Audience"),
            ("owner", "Owner"),
            ("endorsed", "Endorsed"),
            ("order", "Order"),
            ("og_image", "Image"),
            ("folder", "Folder"),
        )
        # An order is often unset, and an owner is withheld from some callers.
        if key not in ("owner", "order") or key in data
    )


def reports_text(data: JsonValue) -> str:
    if not isinstance(data, list):
        raise TypeError("The reports response must be an array.")
    return "\n\n".join(map(report_text, data)) if data else "No reports."


def definition_text(data: JsonValue) -> str:
    if not isinstance(data, dict):
        raise TypeError("The definition response must be an object.")
    html = data["html"]
    if not isinstance(html, str):
        raise TypeError("The definition HTML must be a string.")
    source = "\n".join(cell(line) for line in html.split("\n"))
    return f"Path: {cell(data['path'])}\nHTML:\n{source}"
