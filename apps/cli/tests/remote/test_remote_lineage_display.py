import copy
import json

from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.remote import JsonObject
from metrics_book.remote.contracts import json_value
from metrics_book.remote.lineage_display import lineage_text


def graph() -> JsonObject:
    return {
        "node": "metric:sales.net",
        "direction": "up",
        "level": "column",
        "depth": 3,
        "hidden_count": 2,
        "truncated": True,
        "catalog": {"git_sha": "sample", "synced_at": "2026-10-28T00:00:00Z"},
        "nodes": [
            {
                "kind": "node",
                "id": "metric:sales.net",
                "node_kind": "metric",
                "name": "net",
                "label": "Net sales",
                "layer": "semantic",
                "depth": 0,
                "from_template": False,
                "table": None,
            },
            {
                "kind": "group",
                "id": "group:upstream",
                "first": "column:z",
                "last": "column:a",
                "members": [
                    {
                        "kind": "node",
                        "id": "column:z",
                        "node_kind": "dbt_column",
                        "name": "upstream",
                        "label": None,
                        "layer": "mart",
                        "depth": 2,
                        "from_template": True,
                        "table": {"id": "model:orders", "name": "orders"},
                    },
                    {
                        "kind": "node",
                        "id": "column:a",
                        "node_kind": "dimension",
                        "name": "downstream",
                        "label": None,
                        "layer": "semantic",
                        "depth": 1,
                        "from_template": False,
                        "table": None,
                    },
                ],
            },
        ],
        "edges": [
            {
                "child_id": "metric:sales.net",
                "parent_id": "group:upstream",
                "edge_type": "uses",
                "level": "column",
            },
            {
                "child_id": "group:upstream",
                "parent_id": "column:outside",
                "edge_type": "transformation",
                "level": "column",
            },
        ],
    }


def test_lineage_preview_preserves_group_provenance_and_typed_edges() -> None:
    data = graph()
    before = copy.deepcopy(data)
    text = lineage_text(data)
    assert text == "\n".join(
        [
            'Lineage: direction="up" level="column" depth=3',
            "hidden_count: 2; truncated: true",
            "Nodes:",
            '  "metric:sales.net" ["metric"; "semantic"; depth=0; template=false] '
            '"net" ("Net sales")',
            '  "group:upstream" [group; first="column:z"; last="column:a"]',
            '    "column:z" ["dbt_column"; "mart"; depth=2; template=true] '
            '"upstream"; table="model:orders" ("orders")',
            '    "column:a" ["dimension"; "semantic"; depth=1; template=false] '
            '"downstream"',
            "Edges (child -> parent):",
            '  "metric:sales.net" -> "group:upstream" ["uses"; "column"]',
            '  "group:upstream" -> "column:outside" ["transformation"; "column"]',
        ]
    )
    assert data == before
    assert "hidden:" not in text
    assert text.count("column:outside") == 1


def test_lineage_preview_escapes_controls_in_every_displayed_field() -> None:
    data = graph()

    # All remote strings, including ids selected from responses, are data.
    def hostile(value: object) -> object:
        if isinstance(value, str):
            return value + "\x1b\n\r\t\x00\x7f\x9b\u202e"
        if isinstance(value, list):
            return [hostile(item) for item in value]
        if isinstance(value, dict):
            return {
                key: item if key == "kind" else hostile(item)
                for key, item in value.items()
            }
        return value

    text = lineage_text(json_value(hostile(data)))
    for control in ("\x1b", "\r", "\t", "\x00", "\x7f", "\x9b", "\u202e"):
        assert control not in text
    assert r"\u001b\n\r\t\u0000\u007f\u009b\u202e" in text
    assert text.count("\n") == 9


def test_lineage_preview_distinguishes_controls_from_literal_backslashes() -> None:
    data = graph()
    nodes = data["nodes"]
    assert isinstance(nodes, list) and isinstance(nodes[0], dict)
    nodes[0]["name"] = "\x1b"
    escaped = lineage_text(data)
    nodes[0]["name"] = r"\u001b"
    literal = lineage_text(data)
    assert escaped != literal
    assert r'"\u001b"' in escaped
    assert r'"\\u001b"' in literal


def test_lineage_preview_quotes_separators() -> None:
    data = graph()
    nodes = data["nodes"]
    assert isinstance(nodes, list) and isinstance(nodes[0], dict)
    nodes[0]["name"] = 'net" -> other; table=finance'
    assert r'"net\" -> other; table=finance"' in lineage_text(data)


def test_lineage_preview_bounds_long_names() -> None:
    data = graph()
    nodes = data["nodes"]
    assert isinstance(nodes, list) and isinstance(nodes[0], dict)
    nodes[0]["name"] = "x" * 200_000
    text = lineage_text(data)
    assert 'x[truncated; full text in --json]"' in text
    assert max(map(len, text.splitlines())) < 1200
    assert nodes[0]["name"] == "x" * 200_000


def test_lineage_help_exposes_options_example_and_refusal_codes() -> None:
    result = CliRunner().invoke(app, ["--help", "--json"])
    assert result.exit_code == 0
    command = next(
        item
        for item in json.loads(result.stdout)["commands"]
        if item["name"] == "lineage"
    )
    assert command["example"].startswith("mb lineage ")
    assert {"--direction", "--level", "--depth", "--url", "--json"} <= {
        name for option in command["options"] for name in option["names"]
    }
    assert {"remote.not_found", "auth.missing", "usage"} <= set(
        command["refusal_codes"]
    )
    help_text = CliRunner().invoke(app, ["lineage", "--help"])
    assert help_text.exit_code == 0
    assert "remote.not_found" in help_text.stdout
