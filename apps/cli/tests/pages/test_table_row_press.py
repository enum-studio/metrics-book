"""A table's row offers an action on an app's operation (D5): only where the rows are
the entity whose key the operation takes. mb check and mb build refuse the rest."""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

ENTITY = "partners.partner_id"
ACTION = "pause_partner"
OPERATION = {
    "path": "/operations/pause_partner",
    "object": "partner",
    "permission": "edit_partners",
}
APP: dict[str, Any] = {
    "label": "Purchasing",
    "owner": "supply@example.com",
    "contract": "trial-1",
    "origin": "https://purchasing.example.com",
    "permissions": {
        "edit_partners": {"label": "Edit partners", "roles": ["buyer"], "writes": True}
    },
    "screens": {
        "partners": {
            "label": "Partners",
            "path": "/partners",
            "permission": "edit_partners",
        }
    },
    "operations": {
        "pause_partner": {**OPERATION, "entity": ENTITY},
        "own_page": OPERATION,
    },
}


def write_action(root: Path, operation: str) -> None:
    (root / f"actions/{ACTION}.yml").write_text(
        yaml.safe_dump(
            {
                "label": "Pause partner",
                "target": {"app": "purchasing", "operation": operation},
            }
        )
    )


@pytest.fixture
def project(page_project: Path) -> Path:
    (page_project / "apps").mkdir(exist_ok=True)
    (page_project / "apps/purchasing.yml").write_text(yaml.safe_dump(APP))
    write_action(page_project, "pause_partner")
    return page_project


def write_table(root: Path, **more: Any) -> None:
    table = {
        "rows": ENTITY,
        "columns": ["number_of_partners"],
        "actions": [ACTION],
        **more,
    }
    (root / "pages/partners/overview.yml").write_text(
        yaml.safe_dump(
            {
                "page": "Partners overview",
                "filters": ["country"],
                "sections": [{"blocks": [{"table": table}]}],
            }
        )
    )


def refused(root: Path) -> list[Problem]:
    return [
        found
        for found in check_pages(root / "semantic", read_repo(root / "semantic"))
        if found.code == codes.PAGES_APP_ACTION
    ]


@pytest.mark.parametrize("rows", [ENTITY, "partner_id"])
def test_rows_that_are_the_operations_entity_offer_it(project: Path, rows: str) -> None:
    write_table(project, rows=rows)
    assert refused(project) == []


def test_the_build_keeps_the_action_on_the_table(project: Path) -> None:
    write_table(project)
    catalog = json.loads(page_catalog_json(project))
    page = next(p for p in catalog["pages"] if p["path"] == "partners/overview")
    assert page["sections"][0]["blocks"][0]["table"]["actions"] == [ACTION]
    action = next(each for each in catalog["actions"] if each["name"] == ACTION)
    assert action["entity"] == ENTITY


SPLIT = [
    {"dimension": ENTITY, "button": "Partner"},
    {"dimension": "partners.country", "button": "Country"},
]


@pytest.mark.parametrize(
    ("changes", "says"),
    [
        ({"rows": "partners.country"}, (ENTITY, "partners.country")),
        ({"rows": SPLIT}, (ENTITY, "a list of dimensions")),
        ({"draw": "bars"}, ("draws its own rows",)),
    ],
)
def test_any_other_table_is_refused_with_both_names(
    project: Path, changes: dict[str, Any], says: tuple[str, ...]
) -> None:
    write_table(project, **changes)
    [found] = refused(project)
    assert found.value == ACTION
    assert found.field == "sections.0.blocks.0.table.actions.0"
    for each in (ACTION, *says):
        assert each in str(found.rule)
    assert found.suggestion


def test_an_operation_without_an_entity_is_for_the_apps_own_page(
    project: Path,
) -> None:
    write_action(project, "own_page")
    write_table(project)
    [found] = refused(project)
    assert "operations.own_page in apps/purchasing.yml names no entity" in str(
        found.rule
    )


def test_apps_that_do_not_read_offer_nothing(project: Path) -> None:
    (project / "apps/purchasing.yml").write_text("label: [")
    write_table(project)
    [found] = refused(project)
    assert found.value == ACTION
    assert "apps/purchasing.yml is missing or cannot be read" in str(found.rule)


def test_an_operation_the_app_does_not_have_is_named(project: Path) -> None:
    write_action(project, "gone")
    write_table(project)
    [found] = refused(project)
    assert "apps/purchasing.yml has no operation gone" in str(found.rule)


def test_the_build_refuses_it_too(project: Path) -> None:
    write_table(project, rows="partners.country")
    with pytest.raises(RefusalError) as refusal:
        page_catalog_json(project)
    assert [each.code for each in refusal.value.refusals] == [codes.PAGES_APP_ACTION]


FIELDS = [
    {"name": "text", "type": "text", "max": 500},
    {"name": "size", "type": "number"},
    {"name": "done", "type": "bool"},
]
COLUMNS = ["number_of_partners", "partners.country"]


def write_fill(root: Path, fill: dict[str, Any], **more: Any) -> None:
    """A table whose action on the app's operation declares three fields."""
    write_action(root, "pause_partner")
    path = root / f"actions/{ACTION}.yml"
    path.write_text(
        yaml.safe_dump(yaml.safe_load(path.read_text()) | {"fields": FIELDS})
    )
    write_table(root, **{"columns": COLUMNS, "fill": fill, **more})


def visits(root: Path) -> None:
    """A model with many rows to a partner, so one row has many of its values."""
    model = root / "semantic/models/partners.aml"
    model.write_text(
        model.read_text().replace(
            "Dataset sales { models: [partners] ",
            "Model visits { dimension visit_id { type: 'text' primary_key: true } "
            "dimension partner_id { type: 'text' } "
            "dimension channel { type: 'text' } }\n"
            "Dataset sales { models: [partners, visits] relationships: "
            "[relationship(visits.partner_id > partners.partner_id, true)] ",
        )
    )


@pytest.mark.parametrize(
    ("fill", "more"),
    [
        ({"text": "partners.country", "size": "number_of_partners"}, {}),
        # A number may stand in a text field, as the row holds it.
        ({"text": "number_of_partners"}, {}),
        ({"size": "sales.number_of_partners"}, {}),
        ({"text": "partners.country"}, {"segments": {"partners.country": ["DK"]}}),
    ],
)
def test_fields_start_from_plain_columns(
    project: Path, fill: dict[str, str], more: dict[str, Any]
) -> None:
    write_fill(project, {ACTION: fill}, **more)
    assert refused(project) == []


@pytest.mark.parametrize(
    ("field", "column", "more", "says"),
    [
        ("gone", "partners.country", {}, "declares no field gone"),
        ("done", "partners.country", {}, "done is a bool"),
        ("text", "partners.joined_date", {}, "is no column of this table"),
        ("text", ENTITY, {}, "is the row's key"),
        ("text", ENTITY, {"columns": [ENTITY]}, "is the row's key"),
        ("size", "partners.country", {}, "is not numeric"),
        (
            "size",
            "number_of_partners.change",
            {"columns": [{"metric": "number_of_partners", "change": "percent"}]},
            "is a change column",
        ),
        (
            "text",
            "partner_note",
            {"columns": [{"record": "partner_note", "show": "count"}]},
            "is a record column",
        ),
        (
            "text",
            "stage",
            {"columns": [{"from": "purchasing.orders", "column": "stage"}]},
            "is a live column",
        ),
        (
            "size",
            "number_of_partners",
            {
                "columns": [
                    "number_of_partners",
                    {
                        "metric": "number_of_partners",
                        "where": {"country": ["DK"]},
                        "label": "Danish",
                    },
                ]
            },
            "names more than one column",
        ),
        (
            "size",
            "number_of_partners",
            {
                "columns": [
                    {
                        "metric": "number_of_partners",
                        "where": {"country": ["DK"]},
                        "label": "Danish",
                    }
                ]
            },
            "limited by where",
        ),
    ],
)
def test_a_field_that_cannot_start_from_its_column_is_refused(
    project: Path, field: str, column: str, more: dict[str, Any], says: str
) -> None:
    write_fill(project, {ACTION: {field: column}}, **more)
    [found] = refused(project)
    assert found.field == f"sections.0.blocks.0.table.fill.{ACTION}.{field}"
    assert says in str(found.rule)
    assert found.suggestion


@pytest.mark.parametrize("column", ["number_of_partners", "visits.channel"])
def test_segments_that_split_a_row_leave_nothing_to_fill(
    project: Path, column: str
) -> None:
    visits(project)
    write_fill(
        project,
        {ACTION: {"text": column}},
        columns=[column],
        segments={"visits.channel": ["web"]},
    )
    [found] = refused(project)
    assert "more than one value" in str(found.rule)


@pytest.mark.parametrize(
    ("action", "says"),
    [
        (
            "add_note",
            "is neither an action on an app's operation nor one with a handler",
        ),
        ("close_partner", "do not list"),
    ],
)
def test_fill_names_an_app_action_of_the_table(
    project: Path, action: str, says: str
) -> None:
    listed = [ACTION, "add_note"] if action == "add_note" else [ACTION]
    write_fill(project, {action: {"text": "partners.country"}}, actions=listed)
    [found] = refused(project)
    assert found.field == f"sections.0.blocks.0.table.fill.{action}"
    assert says in str(found.rule)


def test_the_build_keeps_fill_as_written_and_refuses_what_check_does(
    project: Path,
) -> None:
    # A field called `text` is a field's name, not a text the build reads.
    fill = {ACTION: {"text": "partners.country"}}
    write_fill(project, fill)
    catalog = json.loads(page_catalog_json(project))
    page = next(p for p in catalog["pages"] if p["path"] == "partners/overview")
    assert page["sections"][0]["blocks"][0]["table"]["fill"] == fill
    write_fill(project, {ACTION: {"done": "partners.country"}})
    with pytest.raises(RefusalError) as refusal:
        page_catalog_json(project)
    assert [each.code for each in refusal.value.refusals] == [codes.PAGES_APP_ACTION]


def tag_country(root: Path) -> None:
    """partners.country carries a policy tag, and so does a metric that reads it."""
    (root / "access").mkdir(exist_ok=True)
    pii = {
        "description": "Names a person.",
        "applies_when": "The value names a person.",
        "examples": ["a name"],
        "mask": "null",
        "aggregates": "allowed",
    }
    (root / "access/policy_tags.yml").write_text(yaml.safe_dump({"tags": {"pii": pii}}))
    model = root / "semantic/models/partners.aml"
    model.write_text(
        model.read_text()
        .replace(
            "dimension country { type: 'text' }",
            "@tag('policy:pii') dimension country { type: 'text' }",
        )
        .replace(
            "metric number_of_partners { type: 'number' } }",
            "metric number_of_partners { type: 'number' } "
            "@tag('domain:sales.partners') metric countries { type: 'number' "
            "definition: @aql count(partners.country) ;; } }",
        )
    )


@pytest.mark.parametrize("column", ["partners.country", "countries"])
def test_a_tagged_column_fills_only_where_the_operation_unmasks_it(
    project: Path, column: str
) -> None:
    tag_country(project)
    write_fill(project, {ACTION: {"text": column}}, columns=[column])
    [found] = refused(project)
    assert found.field == f"sections.0.blocks.0.table.fill.{ACTION}.text"
    assert "is tagged pii" in str(found.rule)
    assert "unmask: [pii]" in str(found.suggestion)
    with pytest.raises(RefusalError):
        page_catalog_json(project)

    operations = APP["operations"]
    unmasked = {**operations["pause_partner"], "unmask": ["pii"]}
    (project / "apps/purchasing.yml").write_text(
        yaml.safe_dump(APP | {"operations": operations | {"pause_partner": unmasked}})
    )
    assert refused(project) == []


HANDLED = "hold_partner"
FROM_NOTHING = [{"does": "create"}, {"does": "read", "entity": None}]


def write_handled(
    root: Path, fill: dict[str, str], columns: list[str] = COLUMNS, **changes: Any
) -> None:
    """A table that offers an action with a handler on a connection. A change to
    None leaves that key out of the action's file."""
    definition = {
        "label": "Hold partner",
        "entity": ENTITY,
        "roles": ["buyer"],
        "fields": FIELDS,
        "target": {"connection": "crm", "handler": HANDLED},
    } | changes
    (root / f"actions/{HANDLED}.yml").write_text(
        yaml.safe_dump({k: v for k, v in definition.items() if v is not None})
    )
    write_table(root, columns=columns, actions=[HANDLED], fill={HANDLED: fill})


@pytest.mark.parametrize(
    "target",
    [
        {"connection": "crm", "handler": HANDLED},
        {"connections": ["crm", "mail"], "handler": HANDLED},
    ],
)
def test_a_handlers_fields_start_from_plain_columns(
    project: Path, target: dict[str, Any]
) -> None:
    fill = {"text": "partners.country", "size": "number_of_partners"}
    write_handled(project, fill, target=target)
    assert refused(project) == []


@pytest.mark.parametrize(
    ("field", "column", "says"),
    [
        ("gone", "partners.country", "declares no field gone"),
        ("done", "partners.country", "done is a bool"),
        ("size", "partners.country", "is not numeric"),
        ("text", ENTITY, "is the row's key"),
    ],
)
def test_a_handlers_field_keeps_the_same_column_rules(
    project: Path, field: str, column: str, says: str
) -> None:
    write_handled(project, {field: column})
    [found] = refused(project)
    assert found.field == f"sections.0.blocks.0.table.fill.{HANDLED}.{field}"
    assert says in str(found.rule)


@pytest.mark.parametrize("changes", FROM_NOTHING)
def test_an_action_that_starts_from_nothing_has_no_fill(
    project: Path, changes: dict[str, Any]
) -> None:
    write_handled(project, {"text": "partners.country"}, **changes)
    [found] = refused(project)
    assert found.field == f"sections.0.blocks.0.table.fill.{HANDLED}"
    assert "starts from nothing" in str(found.rule)
    assert found.suggestion == f"Remove {HANDLED} from fill"


@pytest.mark.parametrize(
    ("operation", "changes", "says"),
    [
        ("pause_partner", {"does": "create"}, "starts from nothing"),
        ("pause_partner", {"does": "read"}, "starts from nothing"),
        ("own_page", {}, "names no entity, so no row offers"),
    ],
)
def test_an_apps_action_no_row_can_offer_has_no_fill(
    project: Path, operation: str, changes: dict[str, Any], says: str
) -> None:
    write_action(project, operation)
    path = project / f"actions/{ACTION}.yml"
    written = yaml.safe_load(path.read_text()) | {"fields": FIELDS} | changes
    path.write_text(yaml.safe_dump(written))
    write_table(project, columns=COLUMNS, fill={ACTION: {"text": "partners.country"}})
    [found] = [
        each
        for each in refused(project)
        if each.field == f"sections.0.blocks.0.table.fill.{ACTION}"
    ]
    assert says in str(found.rule)


@pytest.mark.parametrize("column", ["partners.country", "countries"])
def test_a_tagged_column_fills_no_field_of_a_handler(
    project: Path, column: str
) -> None:
    tag_country(project)
    write_handled(project, {"text": column}, columns=[column])
    [found] = refused(project)
    assert found.field == f"sections.0.blocks.0.table.fill.{HANDLED}.text"
    assert "is tagged pii" in str(found.rule)
    assert "names no tags" in str(found.rule)
    assert "no policy tag" in str(found.suggestion)
    # An `unmask` on the action is read as an operation's is. The action's schema
    # takes one only beside `from_row` (the test below).
    write_handled(project, {"text": column}, columns=[column], unmask=["pii"])
    assert refused(project) == []


@pytest.mark.parametrize("column", ["partners.country", "countries"])
def test_a_handlers_own_unmask_lets_a_tagged_column_fill(
    project: Path, column: str
) -> None:
    tag_country(project)
    row = {"from_row": ["partners.joined_date"]}
    write_handled(project, {"text": column}, columns=[column], **row)
    [found] = refused(project)
    assert found.field == f"sections.0.blocks.0.table.fill.{HANDLED}.text"
    assert "is tagged pii" in str(found.rule)
    assert f"unmask: [pii] to actions/{HANDLED}.yml" in str(found.suggestion)
    # Another tag than the column's own lets nothing out.
    write_handled(project, {"text": column}, columns=[column], **row, unmask=["pay"])
    [found] = refused(project)
    assert "is tagged pii" in str(found.rule)
    write_handled(project, {"text": column}, columns=[column], **row, unmask=["pii"])
    assert refused(project) == []


def test_a_metric_of_another_dataset_is_no_column_of_the_table(project: Path) -> None:
    model = project / "semantic/models/partners.aml"
    model.write_text(
        model.read_text() + " Dataset web { models: [partners] "
        "@tag('domain:sales.partners') metric number_of_partners { type: 'number' } }"
    )
    columns = [{"metric": "sales.number_of_partners"}]
    write_fill(project, {ACTION: {"size": "sales.number_of_partners"}}, columns=columns)
    assert refused(project) == []
    write_fill(project, {ACTION: {"size": "web.number_of_partners"}}, columns=columns)
    [found] = refused(project)
    assert "is no column of this table" in str(found.rule)


CONNECTED = [
    {"target": {"connection": "crm", "operation": "hold_partner"}},
    {"target": {"connection": "crm", "handler": HANDLED}},
    {"target": {"connections": ["crm", "mail"], "handler": HANDLED}},
    {"target": {"connection": "crm", "operation": "look_up"}, "does": "read"},
]


def write_connected(
    root: Path,
    changes: dict[str, Any],
    rows: str | list[dict[str, str]] = ENTITY,
    **more: Any,
) -> None:
    """A table that offers an action on a connection. A change to None leaves
    that key out of the action's file."""
    definition = {"label": "Hold partner", "entity": ENTITY} | changes
    (root / f"actions/{HANDLED}.yml").write_text(
        yaml.safe_dump({k: v for k, v in definition.items() if v is not None})
    )
    write_table(root, rows=rows, actions=[HANDLED], **more)


# Another dimension of the key's model, as the template's add note names an order.
NAMED = "partners.partner"


@pytest.mark.parametrize("changes", CONNECTED)
@pytest.mark.parametrize("entity", [ENTITY, NAMED])
@pytest.mark.parametrize("rows", [ENTITY, "partner_id", "partners.country"])
def test_a_connections_action_is_offered_where_the_key_is_the_primary_key(
    project: Path, changes: dict[str, Any], entity: str, rows: str
) -> None:
    write_connected(project, {**changes, "entity": entity}, rows)
    assert refused(project) == []


def test_a_hidden_primary_key_offers_it_on_no_other_dimension(project: Path) -> None:
    model = project / "semantic/models/partners.aml"
    model.write_text(
        model.read_text().replace(
            "dimension partner_id { type: 'text' primary_key: true }",
            "dimension partner_id { type: 'text' primary_key: true hidden: true }",
        )
    )
    write_connected(project, {"entity": NAMED}, NAMED)
    [found] = refused(project)
    assert "hidden" in str(found.rule)
    assert found.suggestion == (
        f"Remove hidden: true from {ENTITY}, or remove {HANDLED} from actions"
    )


def test_a_drawn_table_is_not_held_to_the_key(project: Path) -> None:
    write_connected(project, {}, "partners.country", draw="bars")
    assert refused(project) == []


def refused_on(root: Path, key: str) -> None:
    [found] = refused(root)
    assert found.value == HANDLED
    assert found.field == "sections.0.blocks.0.table.actions.0"
    for each in (HANDLED, key):
        assert each in str(found.rule)
    assert found.suggestion == f"Set rows: {key}, or remove {HANDLED} from actions"
    with pytest.raises(RefusalError) as raised:
        page_catalog_json(root)
    assert codes.PAGES_APP_ACTION in {each.code for each in raised.value.refusals}


@pytest.mark.parametrize("changes", CONNECTED)
@pytest.mark.parametrize(
    ("rows", "shown"),
    [
        ("visits.channel", "visits.channel"),
        # The entity's own foreign key in another model.
        ("visits.partner_id", "visits.partner_id"),
        # A name without its model keys the table by itself.
        ("country", "country"),
        (SPLIT, "a list of dimensions"),
    ],
)
def test_a_connections_action_is_refused_on_rows_with_another_key(
    project: Path,
    visits: None,
    changes: dict[str, Any],
    rows: str | list[dict[str, str]],
    shown: str,
) -> None:
    write_connected(project, {**changes, "entity": NAMED}, rows)
    [found] = refused(project)
    for each in (NAMED, shown):
        assert each in str(found.rule)
    refused_on(project, ENTITY)


LINKED = "markets/[market]"


@pytest.mark.parametrize(
    "more",
    [
        {"link": LINKED},
        {
            "columns": [
                {
                    "dimension": "partners.account_manager",
                    "key": "partners.country",
                    "link": LINKED,
                },
                "number_of_partners",
            ]
        },
        {"breakdown": NAMED},
    ],
)
def test_a_table_keyed_by_its_rows_offers_it_only_on_the_primary_key(
    project: Path, more: dict[str, Any]
) -> None:
    write_connected(project, CONNECTED[0], "partners.country", **more)
    refused_on(project, ENTITY)


def test_a_link_by_the_rows_own_name_leaves_the_primary_key(project: Path) -> None:
    write_connected(
        project, CONNECTED[0], "partners.country", link="countries/[country]"
    )
    assert refused(project) == []


@pytest.mark.parametrize(
    ("rows", "allowed"), [("notes.note", True), ("notes.author", False)]
)
def test_a_model_without_a_primary_key_offers_it_on_the_entitys_rows_alone(
    project: Path, rows: str, allowed: bool
) -> None:
    model = project / "semantic/models/partners.aml"
    model.write_text(
        model.read_text().replace(
            "Dataset sales { models: [partners] ",
            "Model notes { dimension note { type: 'text' } "
            "dimension author { type: 'text' } }\n"
            "Dataset sales { models: [partners, notes] ",
        )
    )
    write_connected(project, {**CONNECTED[0], "entity": "notes.note"}, rows)
    if allowed:
        assert refused(project) == []
    else:
        refused_on(project, "notes.note")


@pytest.mark.parametrize(
    "changes",
    [
        {**CONNECTED[0], "does": "create"},
        {**CONNECTED[3], "entity": None},
        {**CONNECTED[0], "entity": None},
    ],
)
def test_a_connections_action_from_nothing_or_without_an_entity_is_not_held(
    project: Path, changes: dict[str, Any]
) -> None:
    write_connected(project, changes, "partners.country")
    assert refused(project) == []


@pytest.mark.parametrize(("more", "warns"), [({}, False), ({"link": LINKED}, True)])
def test_a_record_action_on_rows_with_another_key_is_warned_of(
    project: Path, more: dict[str, Any], warns: bool
) -> None:
    changes = {"target": {"records": "partner_note"}, "entity": NAMED}
    write_connected(project, changes, "partners.country", **more)
    found = [
        each
        for each in check_pages(project / "semantic", read_repo(project / "semantic"))
        if each.code == codes.PAGES_RECORD_KEY
    ]
    assert [each.severity for each in found] == (["warning"] if warns else [])
    assert [each.suggestion for each in found] == (
        [f"Set rows: {ENTITY}, or remove {HANDLED} from actions"] if warns else []
    )
    assert refused(project) == []
