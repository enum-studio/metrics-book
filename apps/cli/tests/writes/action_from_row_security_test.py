"""What an action's `from_row` may send out of the warehouse, as `mb check` and
`mb build` hold it, and how a handler and its test meet the values."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml
from handler_support import NAME, handler_action, test_file
from writes_support import KEY, METRIC, write

from metrics_book.action_scenarios import scenarios
from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError
from metrics_book.project.action_kinds import load_declared_action
from metrics_book.project.action_tests import ActionTest, run_action_tests
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.from_row import build_refusals, filled
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.row_fill import names_of
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.writes import check_writes

MODEL = "dim_customers_base__customers"
CREATED = f"{MODEL}.customer_created_date"
CONSENT = f"{MODEL}.has_marketing_consent"
# Personal: its source column carries the tag pii.
EMAIL = f"{MODEL}.customer_email"
DONE = "return action.done()"


def found(root: Path) -> list[Problem]:
    return check_writes(root / "semantic", read_repo(root / "semantic"))


def codes(root: Path) -> list[str]:
    return [problem.code for problem in found(root)]


def sends(root: Path, *columns: str, body: str = DONE, **changes: Any) -> None:
    handler_action(root, body, entity=KEY, from_row=list(columns), **changes)
    row = {"key": "1001", **{each.rpartition(".")[2]: "x" for each in columns}}
    test_file(root, entity_key=None, row=row)
    path = root / f"tests/actions/{NAME}.yml"
    [case] = yaml.safe_load(path.read_text())
    write(root, f"tests/actions/{NAME}.yml", [{k: v for k, v in case.items() if v}])


def app_lists(root: Path, *actions: str) -> None:
    write(root, "apps/shop_desk.yml", {"label": "Desk", "actions": list(actions)})


def page_fills(root: Path, column: str) -> None:
    table = {
        "rows": KEY,
        "columns": [{"dimension": KEY}],
        "actions": [NAME],
        "fill": {NAME: {"note": column}},
    }
    page = {"title": "Desk", "sections": [{"blocks": [{"table": table}]}]}
    write(root, "pages/desk.yml", page)


def test_columns_of_the_row_without_a_tag_may_leave(declared: Path) -> None:
    sends(declared, CREATED, CONSENT)
    assert codes(declared) == []
    action = load_declared_action(declared, NAME)
    assert action.from_row == (CREATED, CONSENT)


def test_a_tagged_column_leaves_only_where_the_action_says_so(declared: Path) -> None:
    sends(declared, CREATED, EMAIL)
    [problem] = found(declared)
    assert (problem.code, problem.value) == ("actions.from_row_tagged", EMAIL)
    assert "unmask: [pii]" in str(problem.suggestion)
    blocks = read_repo(declared / "semantic")
    document = yaml.safe_load((declared / f"actions/{NAME}.yml").read_text())
    [refusal] = build_refusals(declared, blocks, NAME, document)
    assert refusal.code == "actions.from_row_tagged"
    with pytest.raises(RefusalError):
        page_catalog_json(declared)
    sends(declared, CREATED, EMAIL, unmask=["pii"])
    assert codes(declared) == []
    # Another tag than the column's own lets nothing out.
    sends(declared, EMAIL, unmask=["no_such_tag"])
    assert sorted(codes(declared)) == [
        "actions.from_row_tagged",
        "actions.unknown_policy_tag",
    ]


def test_no_app_lists_an_action_that_unmasks_a_column(declared: Path) -> None:
    app_lists(declared, NAME)
    blocks = read_repo(declared / "semantic")
    for unmask, refused in ((None, []), (["pii"], ["actions.unmask_in_app"])):
        sends(declared, EMAIL if unmask else CREATED, unmask=unmask)
        assert codes(declared) == refused
        document = yaml.safe_load((declared / f"actions/{NAME}.yml").read_text())
        built = build_refusals(declared, blocks, NAME, document)
        assert [each.code for each in built] == refused


def test_a_change_of_what_leaves_is_another_handler(declared: Path) -> None:
    digests = set()
    for columns, unmask in (
        ([], None),
        ([CREATED], None),
        ([CONSENT], None),
        ([CONSENT], ["pii"]),
    ):
        handler_action(
            declared, DONE, entity=KEY, from_row=columns or None, unmask=unmask
        )
        digests.add(load_declared_action(declared, NAME).digest)
    assert len(digests) == 4


@pytest.mark.parametrize(
    ("column", "code"),
    [
        # No dot: the file's own schema refuses it, before any name is looked up.
        (METRIC, "actions.invalid"),
        (f"{MODEL}.{METRIC}", "actions.unknown_dimension"),
        ("fct_orders_base__orders.shipping_country_code", "actions.entity_mismatch"),
    ],
)
def test_only_a_dimension_of_the_rows_own_model(
    declared: Path, column: str, code: str
) -> None:
    sends(declared, column)
    assert code in codes(declared)


@pytest.mark.parametrize(
    "changes",
    [
        {"does": "create"},
        {"confirm": False},
        {"target": {"connection": "crm", "operation": "create_task"}, "uses": None},
        {"target": {"records": "customer_note"}, "uses": None, "does": None},
        {
            "target": {"app": "desk", "operation": "approve"},
            **{key: None for key in ("uses", "does", "roles", "entity")},
        },
        {"from_row": None, "unmask": ["pii"]},
        {"from_row": []},
        {"from_row": [CREATED, CREATED]},
    ],
)
def test_only_a_handler_that_starts_from_a_row_has_columns_of_it(
    declared: Path, changes: dict[str, Any]
) -> None:
    handler_action(declared, DONE, **{"entity": KEY, "from_row": [CREATED], **changes})
    assert codes(declared)
    with pytest.raises((ProjectError, RefusalError)):
        page_catalog_json(declared)


@pytest.mark.parametrize("column", [CREATED, "customer_created_date"])
def test_a_column_is_a_field_or_our_own_word_never_both(
    declared: Path, column: str
) -> None:
    sends(declared, CREATED)
    page_fills(declared, column)
    [problem] = [
        each for each in found(declared) if each.code == "actions.from_row_filled"
    ]
    assert problem.value == CREATED
    assert "If the person may change it, it is a field; if it must be what" in str(
        problem
    )
    page_fills(declared, CONSENT)
    assert "actions.from_row_filled" not in codes(declared)


@pytest.mark.parametrize(
    "fill", [None, "x", [], {NAME: None}, {NAME: ["note"]}, {NAME: {"note": 1}}, {1: 2}]
)
def test_a_fill_of_another_shape_is_left_to_its_own_check(
    tmp_path: Path, fill: Any
) -> None:
    write(tmp_path, "pages/desk.yml", {"sections": [{"table": {"fill": fill}}]})
    assert list(filled(tmp_path, NAME)) == []


def table_fills(root: Path, column: str, **more: Any) -> None:
    """A page that builds, whose table lists the column that starts the field."""
    table = {
        "rows": KEY,
        "columns": ["number_of_ordering_customers", column],
        "actions": [NAME],
        "fill": {NAME: {"note": column}},
        **more,
    }
    page = {"page": "Desk", "sections": [{"blocks": [{"table": table}]}]}
    write(root, "pages/desk.yml", page)


def fill_refusals(root: Path) -> list[Problem]:
    semantic = root / "semantic"
    return [
        each
        for each in check_pages(semantic, read_repo(semantic))
        if each.code == "pages.app_action"
    ]


def test_a_tagged_column_fills_no_field_and_leaves_under_from_row(
    declared: Path,
) -> None:
    # The first two are refused also with `unmask`, which was allowed before: what fills
    # a field is kept with the send and in backups for good. The way out passes.
    table_fills(declared, EMAIL)
    for unmask in (None, ["pii"]):
        sends(declared, CREATED, unmask=unmask)
        [problem] = fill_refusals(declared)
        assert f"{EMAIL} is tagged pii" in str(problem.rule)
        assert "List it under from_row instead" in str(problem.suggestion)
        with pytest.raises(RefusalError):
            page_catalog_json(declared)

    sends(declared, EMAIL, unmask=["pii"])
    table_fills(declared, CREATED)
    assert codes(declared) == []
    assert fill_refusals(declared) == []
    catalog = json.loads(page_catalog_json(declared))
    [action] = [each for each in catalog["actions"] if each["name"] == NAME]
    assert (action["from_row"], action["unmask"]) == ([EMAIL], ["pii"])
    [page] = [each for each in catalog["pages"] if each["path"] == "desk"]
    table = page["sections"][0]["blocks"][0]["table"]
    assert table["fill"] == {NAME: {"note": CREATED}}


@pytest.mark.parametrize("rows", [KEY, "customer_id"])
def test_fill_and_from_row_read_a_name_alike(declared: Path, rows: str) -> None:
    sends(declared, CREATED)
    names = names_of(read_repo(declared / "semantic"))
    # A bare name is a field of the model the table's rows are of.
    table_fills(declared, "customer_created_date", rows=rows)
    assert list(filled(declared, NAME, names)) == [("pages/desk.yml", "note", CREATED)]
    assert "actions.from_row_filled" in codes(declared)
    # A metric column fills with a number of ours, which is no column of the row.
    table_fills(declared, "number_of_ordering_customers", rows=rows)
    assert list(filled(declared, NAME, names)) == []
    assert "actions.from_row_filled" not in codes(declared)


BODY = f"""
row = action.row
call("crm.create_task", json={{
    "day": row["{CREATED}"], "may": row["{CONSENT}"], "mail": row["{EMAIL}"],
}})
return action.done()
"""


def try_row(root: Path, row: dict[str, Any], **expect: Any) -> ActionTest:
    case = {
        "name": "a task",
        "row": row,
        "responses": [{"operation": "create_task", "json": {}}],
        "expect": {"result": {}, **expect},
    }
    write(root, f"tests/actions/{NAME}.yml", [case])
    [test] = run_action_tests(root, NAME)
    return test


def test_a_handlers_test_gives_the_values_as_the_api_would(declared: Path) -> None:
    sends(declared, CREATED, CONSENT, EMAIL, body=BODY, unmask=["pii"])
    row = {
        "key": "1001",
        "customer_created_date": "2026-01-31",
        "has_marketing_consent": True,
        "customer_email": None,
    }
    sent = {"day": "2026-01-31", "may": True, "mail": None}
    test = try_row(declared, row, requests=[{"operation": "create_task", "json": sent}])
    assert (test.ended, test.refusals) == ({"result": {}}, ())
    # A number is what every governed read gives: its exact text.
    test = try_row(
        declared,
        {**row, "customer_email": 120.50},
        requests=[{"operation": "create_task", "json": {**sent, "mail": "120.5"}}],
    )
    assert (test.ended, test.refusals) == ({"result": {}}, ())


def test_a_handlers_test_leaves_no_column_out(declared: Path) -> None:
    sends(declared, CREATED, CONSENT)
    row = {"key": "1001", "customer_created_date": "2026-01-31"}
    with pytest.raises(RefusalError) as refused:
        try_row(declared, row)
    [refusal] = refused.value.refusals
    assert refusal.field.endswith(".row.has_marketing_consent")
    row["has_marketing_consent"] = "true"
    with pytest.raises(RefusalError) as refused:
        try_row(declared, {**row, "customer_name": "Ida"})
    [refusal] = refused.value.refusals
    assert refusal.field.endswith(".row.customer_name")


def test_a_column_named_key_is_given_like_any_other(declared: Path) -> None:
    column = f"{MODEL}.key"
    body = f'call("crm.create_task", json={{"mail": action.row["{column}"]}})\n{DONE}'
    sends(declared, column, body=body)
    sent = {"operation": "create_task", "json": {"mail": "1001"}}
    test = try_row(declared, {"key": "1001"}, requests=[sent])
    assert (test.ended, test.refusals) == ({"result": {}}, ())


def test_a_handler_that_asks_for_another_column_is_told(declared: Path) -> None:
    sends(declared, CREATED, body=f'action.row["{CONSENT}"]\n{DONE}')
    test = try_row(declared, {"key": "1001", "customer_created_date": "2026-01-31"})
    assert test.ended["status"] == "failed"
    assert "from_row" in str(test.ended)


def test_a_handler_without_from_row_has_an_empty_row(declared: Path) -> None:
    handler_action(declared, "assert not action.row\nreturn action.done()")
    [test] = run_action_tests(declared, NAME)
    assert test.ended == {"result": {}}


def test_an_empty_value_is_no_fault_of_a_test_that_names_a_person(
    declared: Path,
) -> None:
    sends(declared, CREATED)
    write(declared, "tests/people.yml", {"ida": {"roles": ["sales_viewer"]}})
    write(
        declared,
        f"tests/actions/{NAME}.yml",
        [
            {
                "name": "it goes",
                "who": "ida",
                "row": {"key": "1001", "customer_created_date": None},
                "expect": {"result": {}},
            }
        ],
    )
    asked, faults, _ = scenarios(declared, [NAME])
    assert [each.refusal for each in faults] == []
    assert asked
