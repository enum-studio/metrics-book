"""mb apps: list and show read apps/<name>.yml, and say what is not served yet."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.output import codes
from metrics_book.project import FORMAT
from metrics_book.project.app_files import app_file_problems, load_app_files

APP: dict[str, Any] = {
    "label": "Purchasing",
    "owner": "supply@example.com",
    "contract": "trial-1",
    "origin": "https://purchasing.example.com",
    "permissions": {
        "see_orders": {"label": "See purchase orders", "roles": ["viewer"]},
        "edit_orders": {
            "label": "Create and change purchase orders",
            "roles": ["buyer"],
            "writes": True,
        },
        "configure": {"label": "Change the settings"},
    },
    "screens": {
        "orders": {
            "label": "Purchase orders",
            "path": "/orders",
            "permission": "see_orders",
        }
    },
    "reads": {
        "stock": {
            "permission": "see_orders",
            "rows": "products.product_sku",
            "metrics": ["stock_on_hand"],
        }
    },
    "work": {"order_to_approve": {"label": "Orders to approve", "screen": "orders"}},
}


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    (tmp_path / "stack.yml").write_text(f"format: {FORMAT}\n")
    (tmp_path / "apps").mkdir()
    (tmp_path / "apps/purchasing.yml").write_text(yaml.safe_dump(APP, sort_keys=False))
    monkeypatch.chdir(tmp_path)
    return tmp_path


def run(*arguments: str, exit_code: int = 0) -> dict[str, Any]:
    result = CliRunner().invoke(app, ["apps", *arguments, "--json"])
    assert result.exit_code == exit_code, result.output
    document: dict[str, Any] = json.loads(result.stdout)
    return document


def test_list_names_each_app_and_who_opens_it(root: Path) -> None:
    [row] = run("list")["apps"]

    assert row["name"] == "purchasing"
    assert row["screens"] == ["orders"]
    assert row["opened_by"] == ["buyer", "viewer"]
    assert row["served"] is True
    assert row["file"] == "apps/purchasing.yml"


def test_list_without_apps_says_where_one_is_declared(root: Path) -> None:
    (root / "apps/purchasing.yml").unlink()

    assert run("list")["apps"] == []
    text = CliRunner().invoke(app, ["apps", "list"]).stdout
    assert "apps/<name>.yml" in text


def test_an_app_is_served_until_its_own_section_is_off(root: Path) -> None:
    ui = {"ui": {"sections": {"off": ["pages"]}}}
    (root / "shell.yml").write_text(yaml.safe_dump(ui))
    assert [row["served"] for row in run("list")["apps"]] == [True]
    ui = {"ui": {"sections": {"off": ["apps"]}}}
    (root / "shell.yml").write_text(yaml.safe_dump(ui))

    assert [row["served"] for row in run("list")["apps"]] == [False]
    assert run("show", "purchasing")["served"] is False
    text = CliRunner().invoke(app, ["apps", "show", "purchasing"]).stdout
    assert "In the sidebar (off in shell.yml): not listed in shell.yml" in text
    assert "turns apps off" in CliRunner().invoke(app, ["apps", "list"]).stdout


def test_an_app_in_a_folder_is_found_there(root: Path) -> None:
    listed = {"app": "purchasing", "screen": "orders"}
    group = {"name": "Supply", "pages": [{"folder": "Buying", "pages": [listed]}]}
    (root / "shell.yml").write_text(yaml.safe_dump({"groups": [group]}))

    assert run("show", "purchasing")["sidebar"] == [
        {"group": "Supply", "folder": "Buying", "screen": "orders"}
    ]
    text = CliRunner().invoke(app, ["apps", "show", "purchasing"]).stdout
    assert "Supply, folder Buying" in text

    listed["screen"] = "ordres"
    (root / "shell.yml").write_text(yaml.safe_dump({"groups": [group]}))
    found = app_file_problems(root, load_app_files(root), [])
    assert [p.where for p in found if p.code == codes.APPS_UNKNOWN_SCREEN] == [
        ("groups", 0, "pages", 0, "pages", 0, "screen")
    ]


def test_show_says_who_can_do_what_and_what_is_not_served(root: Path) -> None:
    (root / "shell.yml").write_text(
        yaml.safe_dump(
            {
                "groups": [
                    {
                        "name": "Supply",
                        "pages": [
                            {"app": "purchasing", "screen": "orders"},
                            {"app": "goals"},
                        ],
                    }
                ]
            }
        )
    )

    document = run("show", "purchasing")
    assert document["not_served"] == []
    assert document["served"] is True
    assert document["sidebar"] == [{"group": "Supply", "screen": "orders"}]
    assert document["app"]["permissions"]["configure"]["roles"] == []

    text = CliRunner().invoke(app, ["apps", "show", "purchasing"]).stdout
    assert (
        "Create and change purchase orders (changes something): buyer  [edit_orders]"
        in text
    )
    assert "Change the settings: nobody  [configure]" in text
    assert "Governed numbers it may read:" in text
    assert "Work it tells people about:" in text
    assert "Screens:" in text
    assert "In the sidebar: Supply (orders)" in text


def test_a_feed_is_served_and_named_with_its_columns(root: Path) -> None:
    feed = {
        "path": "/metrics-book/feeds/orders",
        "key": "order_id",
        "columns": {"order_id": {"type": "text", "description": "Its number."}},
    }
    (root / "apps/purchasing.yml").write_text(
        yaml.safe_dump({**APP, "feeds": {"orders": feed}}, sort_keys=False)
    )

    assert run("show", "purchasing")["not_served"] == []
    text = CliRunner().invoke(app, ["apps", "show", "purchasing"]).stdout
    assert "Gives the warehouse:\n  orders: /metrics-book/feeds/orders" in text


def test_live_columns_for_a_page_are_served(root: Path) -> None:
    part = {
        "path": "/metrics-book/provides/on_order",
        "by": "products.product_sku",
        "permission": "see_orders",
        "columns": {"units": {"type": "integer", "label": "On order"}},
    }
    (root / "apps/purchasing.yml").write_text(
        yaml.safe_dump({**APP, "provides": {"on_order": part}}, sort_keys=False)
    )

    assert run("show", "purchasing")["not_served"] == []
    text = CliRunner().invoke(app, ["apps", "show", "purchasing"]).stdout
    assert "Live values for pages:" in text
    assert "needs see_orders; not served yet" not in text

    # One figure for a tile has no key, and a tile draws it.
    del part["by"]
    (root / "apps/purchasing.yml").write_text(
        yaml.safe_dump({**APP, "provides": {"on_order": part}}, sort_keys=False)
    )
    text = CliRunner().invoke(app, ["apps", "show", "purchasing"]).stdout
    assert "needs see_orders; not served yet" not in text
    assert run("show", "purchasing")["not_served"] == []


def test_the_entries_a_page_opens_are_served(root: Path) -> None:
    entry = {"path": "/orders/{key}", "permission": "see_orders"}
    (root / "apps/purchasing.yml").write_text(
        yaml.safe_dump({**APP, "opens": {"order": entry}}, sort_keys=False)
    )

    assert run("show", "purchasing")["not_served"] == []
    text = CliRunner().invoke(app, ["apps", "show", "purchasing"]).stdout
    # A contract this version does not run is marked before the colon.
    assert "Opened from a page or another app:" in text


def test_show_refuses_an_unknown_app_with_the_nearest(root: Path) -> None:
    [refusal] = run("show", "purchase", exit_code=1)["refusals"]

    assert refusal["code"] == codes.APPS_NOT_FOUND
    assert refusal["value"] == "purchase"
    assert "purchasing" in refusal["suggestion"]


def test_a_file_outside_the_schema_is_refused_by_both(root: Path) -> None:
    (root / "apps/purchasing.yml").write_text(yaml.safe_dump({**APP, "owner": "me"}))

    for arguments in (("list",), ("show", "purchasing")):
        [refusal] = run(*arguments, exit_code=1)["refusals"]
        assert refusal["code"] == codes.APPS_INVALID
        assert refusal["field"] == "apps/purchasing.yml:owner"
        assert refusal["suggestion"]
