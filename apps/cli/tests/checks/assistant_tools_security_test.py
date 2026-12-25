"""What a file may give a person's assistant, and what mb check says of each level."""

import copy
import json
import re
from pathlib import Path
from typing import Any

import pytest
import testkit
import yaml

from metrics_book.checks.apps import app_file_findings
from metrics_book.checks.assistants import assistant_findings
from metrics_book.output import codes
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project.assistant_tools import CORE_TOOLS, assistant_tools
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.writes import check_writes

APP: dict[str, Any] = {
    "label": "Purchasing",
    "owner": "supply@example.com",
    "contract": "trial-1",
    "origin": "https://purchasing.example.com",
    "permissions": {
        "see_orders": {"label": "See orders", "roles": ["viewer"]},
        "edit_orders": {"label": "Edit orders", "roles": ["viewer"], "writes": True},
    },
    "screens": {
        "orders": {"label": "Orders", "path": "/orders", "permission": "see_orders"}
    },
    "operations": {
        "approve_order": {
            "path": "/metrics-book/operations/approve_order",
            "object": "purchase_order",
            "permission": "edit_orders",
        }
    },
    "reads": {
        "stock": {
            "permission": "see_orders",
            "description": "Units on hand for each product, by its SKU.",
            "metrics": ["total_net_sales_excl_vat"],
            "assistants": "look",
        }
    },
}
APPROVE: dict[str, Any] = {
    "label": "Approve order",
    "summary": "Approve a purchase order so that it can be sent.",
    "target": {"app": "purchasing", "operation": "approve_order"},
    "assistants": "ask",
}
LOOK_UP: dict[str, Any] = {
    "label": "Find an order",
    "summary": "Find an order at the shop by its number.",
    "roles": ["viewer"],
    "does": "read",
    "unscoped": "Every order may be looked up",
    "target": {"connection": "shop", "operation": "get_order"},
    "fields": [{"name": "number", "type": "text", "max": 40}],
    "assistants": "look",
}


@pytest.fixture
def root(tmp_path: Path) -> Path:
    made: Path = testkit.project(tmp_path / "project", template="ecommerce")
    write(made, "apps/purchasing.yml", APP)
    return made


def write(root: Path, name: str, document: object) -> None:
    path = root / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(yaml.safe_dump(document, sort_keys=False))


def said(root: Path) -> list[tuple[object, object]]:
    return [(each["code"], each["value"]) for each in assistant_findings(root)]


def test_a_level_that_fits_has_nothing_to_say(root: Path) -> None:
    write(root, "actions/approve_order.yml", APPROVE)
    assert said(root) == []
    tools = {each.name: each for each in assistant_tools(root) if each.level}
    assert {name: each.level for name, each in tools.items()} == {
        "purchasing_approve_order": "ask",
        "purchasing_stock": "look",
    }
    assert tools["purchasing_stock"].label == "Stock"
    assert tools["purchasing_stock"].switches == ("purchasing",)


def test_a_file_that_says_nothing_gives_an_assistant_nothing(root: Path) -> None:
    write(root, "actions/look_up.yml", {**LOOK_UP, "assistants": None})
    left_out = {key: each for key, each in APPROVE.items() if key != "assistants"}
    write(root, "actions/approve_order.yml", left_out)
    levels = {each.name: each.level for each in assistant_tools(root)}
    assert levels["purchasing_approve_order"] is None
    assert "look_up" not in levels  # An empty key is no level, and its file is refused.


@pytest.mark.parametrize("level", ["run", {"level": "run", "limit": 20}])
def test_no_file_lets_an_assistant_change_something_by_itself(
    root: Path, level: object
) -> None:
    write(root, "actions/approve_order.yml", {**APPROVE, "assistants": level})
    app = copy.deepcopy(APP)
    app["reads"]["stock"]["assistants"] = level
    write(root, "apps/purchasing.yml", app)
    semantic = root / "semantic"
    (action,) = [
        each
        for each in check_writes(semantic, read_repo(semantic))
        if each.path.stem == "approve_order"
    ]
    assert action.code == codes.ASSISTANTS_RUN_NOT_ALLOWED
    assert action.field == "assistants"
    assert "by itself" in action.what
    read = [
        each
        for each in app_file_findings(root)
        if each["code"] == codes.ASSISTANTS_RUN_NOT_ALLOWED
    ]
    assert [each["field"] for each in read] == ["reads.stock.assistants"]
    assert all(each.level is None for each in assistant_tools(root))


def test_another_word_is_refused_as_any_wrong_value(root: Path) -> None:
    write(root, "actions/approve_order.yml", {**APPROVE, "assistants": "always"})
    semantic = root / "semantic"
    assert [
        each.code
        for each in check_writes(semantic, read_repo(semantic))
        if each.path.stem == "approve_order"
    ] == ["actions.invalid"]


@pytest.mark.parametrize(
    ("name", "document", "level", "fits"),
    [
        ("actions/approve_order.yml", APPROVE, "look", "assistants: ask"),
        ("actions/look_up.yml", LOOK_UP, "ask", "assistants: look"),
    ],
)
def test_a_level_that_does_not_fit_names_the_one_that_does(
    root: Path, name: str, document: dict[str, Any], level: str, fits: str
) -> None:
    write(root, name, {**document, "assistants": level})
    (finding,) = assistant_findings(root)
    assert finding["code"] == codes.ASSISTANTS_LEVEL_NOT_FITTING
    assert "severity" not in finding
    assert fits in str(finding["suggestion"])
    text = (root / name).read_text().splitlines()
    assert text[int(str(finding["line"])) - 1] == f"assistants: {level}"


def test_a_read_may_not_be_asked_for(root: Path) -> None:
    app = copy.deepcopy(APP)
    app["reads"]["stock"]["assistants"] = "ask"
    write(root, "apps/purchasing.yml", app)
    assert said(root) == [(codes.ASSISTANTS_LEVEL_NOT_FITTING, "ask")]


@pytest.mark.parametrize(
    "key",
    [
        {"confirm": True},
        {
            "entity": "orders.order_id",
            "from_row": ["orders.order_date"],
            "target": {"connection": "shop", "handler": "look_up"},
            "uses": ["get_order"],
        },
    ],
)
def test_a_look_that_a_person_confirms_is_refused(
    root: Path, key: dict[str, object]
) -> None:
    write(root, "actions/look_up.yml", {**LOOK_UP, **key})
    assert (codes.ASSISTANTS_LEVEL_NOT_FITTING, "look") in said(root)


def test_what_an_assistant_types_to_a_service_is_named_in_review(root: Path) -> None:
    write(root, "actions/look_up.yml", LOOK_UP)
    (finding,) = assistant_findings(root)
    assert (finding["code"], finding["value"]) == (
        codes.ASSISTANTS_SENDS_OUT,
        "number",
    )
    assert finding["severity"] == "warning"
    assert "shop" in str(finding["rule"])


def test_a_name_that_only_one_of_two_gives_an_assistant_is_refused(root: Path) -> None:
    unnamed = {key: each for key, each in LOOK_UP.items() if key != "assistants"}
    write(root, "actions/purchasing_stock.yml", unnamed)
    # The api drops both, so the read of the app would be gone without a word.
    (finding,) = assistant_findings(root)
    assert (finding["code"], finding["value"], finding["field"]) == (
        codes.ASSISTANTS_NAME_TAKEN,
        "purchasing_stock",
        "reads.stock.assistants",
    )
    assert "action purchasing_stock" in str(finding["rule"])
    app = copy.deepcopy(APP)
    del app["reads"]["stock"]["assistants"]
    write(root, "apps/purchasing.yml", app)
    # Neither names a level, so no tool is lost.
    assert assistant_findings(root) == []


def test_a_name_that_is_taken_is_refused(root: Path) -> None:
    write(root, "actions/search.yml", {**LOOK_UP, "fields": []})
    write(root, "actions/purchasing_stock.yml", {**LOOK_UP, "fields": []})
    long = "a" * 60
    app = copy.deepcopy(APP)
    app["reads"][long] = {
        **APP["reads"]["stock"],
        "description": "Another sentence about the same stock.",
    }
    write(root, "apps/purchasing.yml", app)
    taken = [
        each["value"]
        for each in assistant_findings(root)
        if each["code"] == codes.ASSISTANTS_NAME_TAKEN
    ]
    assert sorted(map(str, taken)) == [
        f"purchasing_{long}",
        "purchasing_stock",
        "search",
    ]


@pytest.mark.parametrize("text", [None, "Stock.", APPROVE["summary"]])
def test_words_an_assistant_cannot_choose_by_are_warned_about(
    root: Path, text: str | None
) -> None:
    write(root, "actions/approve_order.yml", APPROVE)
    app = copy.deepcopy(APP)
    app["reads"]["stock"].pop("description")
    if text is not None:
        app["reads"]["stock"]["description"] = text
    write(root, "apps/purchasing.yml", app)
    (finding,) = assistant_findings(root)
    assert finding["code"] == codes.ASSISTANTS_HARD_TO_CHOOSE
    assert finding["severity"] == "warning"


def test_the_connectors_own_tools_are_all_known(repo_root: Path) -> None:
    folder = repo_root / "apps/api/src/mcp/tools"
    named: set[str] = set()
    for path in folder.glob("*.ts"):
        if not path.name.endswith("test.ts"):
            named |= set(
                re.findall(r'registerTool\(\s*\w+,\s*\w+,\s*"(\w+)"', path.read_text())
            )
    assert len(named) > 15
    assert named <= CORE_TOOLS


def test_the_catalog_carries_the_level(root: Path) -> None:
    write(root, "actions/approve_order.yml", APPROVE)
    catalog = json.loads(page_catalog_json(root))
    levels = {each["name"]: each.get("assistants") for each in catalog["actions"]}
    assert levels.pop("approve_order") == "ask"
    assert set(levels.values()) <= {None}
    (app,) = catalog["apps"]
    assert app["reads"]["stock"]["assistants"] == "look"
