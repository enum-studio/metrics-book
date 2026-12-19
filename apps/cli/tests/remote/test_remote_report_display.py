import json

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.remote import JsonObject
from metrics_book.remote.report_display import (
    definition_text,
    report_text,
    reports_text,
)


def test_report_previews_keep_visible_metadata_and_order() -> None:
    data: JsonObject = {
        "label": "Sales",
        "path": "folder/sales.html",
        "answers": "How much?",
        "description": "How much? Full description.",
        "datasets": ["sales"],
        "metrics": ["sales.net"],
        "link": "/reports/folder/sales.html",
        "audience": ["viewer", "sales_viewer"],
        "owner": "sales@example.com",
        "endorsed": True,
        "order": 2,
        "og_image": "https://example.com/sales.png",
        "folder": {"path": "folder", "label": "Sales reports", "order": 1},
    }
    expected = (
        "Label: Sales\nPath: folder/sales.html\nAnswers: How much?\n"
        'Description: How much? Full description.\nDatasets: "sales"\n'
        'Metrics: "sales.net"\nLink: /reports/folder/sales.html\n'
        'Audience: "viewer", "sales_viewer"\nOwner: sales@example.com\n'
        "Endorsed: true\nOrder: 2\nImage: https://example.com/sales.png\n"
        'Folder: {"label":"Sales reports","order":1,"path":"folder"}'
    )
    assert report_text(data) == expected
    assert reports_text([data, data]) == expected + "\n\n" + expected
    assert reports_text([]) == "No reports."
    data.update(datasets=None, metrics=[], description="")
    assert "Datasets: none\nMetrics: none" in report_text(data)
    assert "Description: none" in report_text(data)
    del data["order"]
    assert "Order:" not in report_text(data)
    # A service account is answered no owner.
    del data["owner"]
    text = report_text(data)
    assert "Owner:" not in text and "Endorsed: true" in text


def test_remote_text_is_inert_bounded_and_does_not_change_json() -> None:
    html = '<script>alert("inert")</script>\n\x1b[2J\r\u202e\ue000\\end'
    data: JsonObject = {"path": "nested/report.html", "html": html}
    before = json.dumps(data)
    assert definition_text(data) == (
        'Path: nested/report.html\nHTML:\n<script>alert("inert")</script>\n'
        r"\u001b[2J\r\u202e\ue000\\end"
    )
    fields: JsonObject = dict.fromkeys(
        (
            "label",
            "path",
            "answers",
            "description",
            "datasets",
            "metrics",
            "link",
            "audience",
            "owner",
            "endorsed",
            "order",
            "og_image",
            "folder",
        ),
        "safe",
    )
    for field in fields:
        preview = report_text({**fields, field: html})
        assert "\x1b" not in preview and "\u202e" not in preview
        assert r"\u001b" in preview
    assert json.dumps(data) == before
    assert "[truncated; full text in --json]" in definition_text(
        {"path": "report.html", "html": "x" * 1001}
    )


def test_definition_keeps_lines_and_bounds_each_one() -> None:
    marker = "[truncated; full text in --json]"
    source = ["a" * 600, "b" * 600, "c" * 1200, "hostile\x1b[2J", "</html>"]
    data: JsonObject = {"path": "nested/report.html", "html": "\n".join(source)}
    before = json.dumps(data)
    assert definition_text(data).split("\n") == [
        "Path: nested/report.html",
        "HTML:",
        source[0],
        source[1],
        "c" * (1000 - len(marker)) + marker,
        r"hostile\u001b[2J",
        "</html>",
    ]
    assert json.dumps(data) == before


@pytest.mark.parametrize("field", ["datasets", "metrics"])
def test_report_references_keep_each_name_distinct(field: str) -> None:
    data: JsonObject = dict.fromkeys(
        (
            "label",
            "path",
            "answers",
            "description",
            "datasets",
            "metrics",
            "link",
            "audience",
            "owner",
            "endorsed",
            "og_image",
            "folder",
        ),
        "safe",
    )
    data[field] = ["a, b", "c"]
    assert f'{field.capitalize()}: "a, b", "c"' in report_text(data)


def test_definition_help_explains_line_caps_and_exact_source() -> None:
    result = CliRunner().invoke(app, ["reports", "definition", "--help"])
    help_text = " ".join(result.stdout.split())
    assert "escapes and caps each line" in help_text
    assert "--json gives the exact source for saving to a file" in help_text


@pytest.mark.parametrize("leaf", ["list", "show", "definition"])
def test_report_help_documents_leaf_options_and_refusals(leaf: str) -> None:
    result = CliRunner().invoke(app, ["reports", leaf, "--help"])
    assert result.exit_code == 0
    for text in ("--url", "--json", "Example:", "Refusal codes:", "Exit codes:"):
        assert text in result.stdout
