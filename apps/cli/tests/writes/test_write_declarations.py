from dataclasses import replace
from pathlib import Path

import pytest
import yaml
from writes_support import BY, ENTITY, KEY, METRIC, declarations, write

from metrics_book.checks import cerbos
from metrics_book.checks.project_files import project_of
from metrics_book.checks.semantic import is_semantic_input
from metrics_book.project import ProjectError, load_project, parse_yaml
from metrics_book.project.slack_channels import alert_channels
from metrics_book.secrets import SecretsError, load_manifest
from metrics_book.semantic_rules.__main__ import run_rules
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.writes import check_writes


def findings(root: Path) -> list[Problem]:
    return check_writes(root / "semantic", read_repo(root / "semantic"))


def test_ecommerce_declarations_pass(declared: Path) -> None:
    assert findings(declared) == []
    load_project(declared)
    assert load_manifest(declared).get("CONNECTION__CRM__TOKEN") is not None
    # No page of this project offers the two actions the test adds, and nothing
    # names the rows they start from.
    said = [
        (p.code, p.value)
        for p in run_rules(declared / "semantic")
        if p.code.startswith(("actions.", "records.", "connections.", "alerts."))
    ]
    assert said == [
        ("actions.no_button", "create_task"),
        ("actions.no_button", "log_follow_up"),
        ("actions.row_unnamed", "dim_customers_base__customers.customer_country_code"),
    ]


@pytest.mark.parametrize(
    "relative,field,value,code,suggestion",
    [
        (
            "actions/log_follow_up.yml",
            "entity",
            ENTITY + "x",
            "actions.unknown_dimension",
            ENTITY,
        ),
        (
            "records/customer_note.yml",
            "entity",
            ENTITY + "x",
            "records.unknown_dimension",
            ENTITY,
        ),
        ("records/customer_note.yml", "key", ENTITY, "records.key_not_unique", KEY),
        ("records/customer_note.yml", "key", BY, "records.key_other_model", KEY),
        (
            "records/customer_note.yml",
            "key",
            KEY + "x",
            "records.unknown_dimension",
            KEY,
        ),
        (
            "actions/log_follow_up.yml",
            "target",
            {"records": "customer_not"},
            "actions.unknown_record_type",
            "customer_note",
        ),
        (
            "actions/log_follow_up.yml",
            "target",
            {"records": "order_note"},
            "actions.entity_mismatch",
            "customer_note",
        ),
        (
            "actions/log_follow_up.yml",
            "fields",
            [{"name": "not", "type": "text", "max": 10}],
            "actions.field_unknown",
            "note",
        ),
        (
            "actions/log_follow_up.yml",
            "fields",
            [{"name": "note", "type": "text", "max": 2001}],
            "actions.field_wider",
            "2000",
        ),
        (
            "actions/create_task.yml",
            "target",
            {"connection": "cr", "operation": "create_task"},
            "actions.unknown_connection",
            "crm",
        ),
        (
            "actions/create_task.yml",
            "target",
            {"connection": "crm", "operation": "create_tas"},
            "actions.unknown_operation",
            "create_task",
        ),
        (
            "actions/create_task.yml",
            "fields",
            [],
            "connections.path_field_unknown",
            "note",
        ),
        (
            "connections/crm.yml",
            "kind",
            "database",
            "connections.kind_unsupported",
            "http",
        ),
        (
            "connections/crm.yml",
            "origin",
            "http://crm.example.com",
            "connections.origin_invalid",
            "https://crm.example.com",
        ),
        (
            "connections/crm.yml",
            "secret_names",
            ["CONNECTION__OTHER__TOKEN"],
            "connections.secret_name_invalid",
            "CONNECTION__CRM__TOKEN",
        ),
        (
            "connections/crm.yml",
            "secret_names",
            ["CONNECTION__CRM__API_KEY"],
            "connections.secret_undeclared",
            "secrets.yml",
        ),
        (
            "connections/crm.yml",
            "allow",
            [{"operation": "create_task", "method": "POST", "path": "/a//b"}],
            "connections.path_invalid",
            "/tasks",
        ),
        (
            "alerts/net_sales_up.yml",
            "metric",
            METRIC + "x",
            "alerts.unknown_metric",
            METRIC,
        ),
        ("alerts/net_sales_up.yml", "by", [BY + "x"], "alerts.unknown_dimension", BY),
        (
            "alerts/net_sales_up.yml",
            "by",
            [ENTITY],
            "alerts.dimension_other_dataset",
            "fct_orders_base__orders.customer_type",
        ),
        (
            "alerts/net_sales_up.yml",
            "follow_up",
            {"records": "metric_follow_u", "assign": "owner"},
            "alerts.unknown_record_type",
            "metric_follow_up",
        ),
        (
            "alerts/net_sales_up.yml",
            "follow_up",
            {"records": "customer_note", "assign": "owner"},
            "alerts.follow_up_type",
            "metric_follow_up",
        ),
        (
            "alerts/net_sales_up.yml",
            "when",
            {"outside": "expected"},
            "alerts.expected_range_undeclared",
            "above",
        ),
        (
            "records/annotation.yml",
            "attach",
            {"metrics": [METRIC + "x"], "date": "point", "narrow_by": []},
            "records.unknown_metric",
            METRIC,
        ),
        (
            "records/annotation.yml",
            "attach",
            {"metrics": "any", "date": "point", "narrow_by": [BY + "x"]},
            "records.unknown_dimension",
            BY,
        ),
        (
            "records/metric_follow_up.yml",
            "fields",
            [{"name": "status", "type": "choice", "options": ["open"]}],
            "alerts.follow_up_type",
            "done",
        ),
    ],
)
def test_refusals_name_the_rule_and_a_passing_suggestion(
    declared: Path, relative: str, field: str, value: object, code: str, suggestion: str
) -> None:
    document = declarations()[relative]
    document[field] = value
    write(declared, relative, document)
    matches = [p for p in findings(declared) if p.code == code]
    assert matches, findings(declared)
    problem = matches[0]
    assert problem.field and problem.value is not None and problem.rule
    assert suggestion in problem.suggestion
    if code == "actions.field_wider":
        assert problem.suggestion == "max: 2000"


def test_an_alert_on_a_hidden_metric_is_warned_about(declared: Path) -> None:
    declaration = f"metric {METRIC} {{\n"
    hidden = [
        path
        for path in (declared / "semantic").rglob("*.dataset.aml")
        if declaration in path.read_text()
    ]
    assert len(hidden) == 1
    text = hidden[0].read_text()
    hidden[0].write_text(text.replace(declaration, declaration + "    hidden: true\n"))
    warned = [p for p in findings(declared) if p.code == "alerts.hidden_metric"]
    assert warned
    assert {(p.value, p.severity) for p in warned} == {(METRIC, "warning")}


@pytest.mark.parametrize("relative", [p for p in declarations() if p != "secrets.yml"])
def test_project_checks_select_each_definition(declared: Path, relative: str) -> None:
    path = declared / relative
    assert is_semantic_input(path)
    assert project_of(path) == declared
    write(declared, relative, {"unexpected": True})
    assert f"{path.parent.name}.invalid" in {p.code for p in findings(declared)}
    with pytest.raises(ProjectError):
        load_project(declared)


@pytest.mark.parametrize(
    "field",
    [
        {"name": "note", "type": "number"},
        {"name": "kind", "type": "choice", "options": ["call", "email"]},
        {"name": "due", "type": "date"},
    ],
)
def test_action_type_options_and_required_cannot_widen(
    declared: Path, field: dict[str, object]
) -> None:
    doc = declarations()["actions/log_follow_up.yml"]
    doc["fields"] = [field]
    write(declared, "actions/log_follow_up.yml", doc)
    assert "actions.field_wider" in {p.code for p in findings(declared)}


def test_follow_up_must_allow_this_metric(declared: Path) -> None:
    doc = declarations()["records/metric_follow_up.yml"]
    doc["attach"]["metrics"] = ["number_of_orders"]
    write(declared, "records/metric_follow_up.yml", doc)
    assert "alerts.follow_up_type" in {p.code for p in findings(declared)}


def test_connection_name_is_scoped_to_jobs_and_its_declaration(declared: Path) -> None:
    assert load_manifest(declared).get("CONNECTION__CRM__TOKEN") is not None
    doc = declarations()["secrets.yml"]
    doc[0]["used_by"] = ["api"]
    write(declared, "secrets.yml", doc)
    with pytest.raises(SecretsError, match="jobs"):
        load_manifest(declared)
    doc[0]["used_by"] = ["jobs"]
    write(declared, "secrets.yml", doc)
    (declared / "connections/crm.yml").unlink()
    with pytest.raises(SecretsError):
        load_manifest(declared)


@pytest.mark.parametrize(
    "relative,field,value",
    [
        ("actions/log_follow_up.yml", "fields", [{"name": "note", "type": "text"}]),
        (
            "actions/log_follow_up.yml",
            "fields",
            [{"name": "note", "type": "text", "max": 10001}],
        ),
        ("actions/log_follow_up.yml", "fields", [{"name": "kind", "type": "choice"}]),
        ("actions/log_follow_up.yml", "roles", []),
        ("actions/log_follow_up.yml", "roles", ["Sales"]),
        (
            "actions/log_follow_up.yml",
            "target",
            {
                "records": "customer_note",
                "connection": "crm",
                "operation": "create_task",
            },
        ),
        ("records/customer_note.yml", "edit", "role"),
        ("records/customer_note.yml", "fields", [{"name": "Bad", "type": "bool"}]),
        (
            "records/customer_note.yml",
            "fields",
            [{"name": f"field_{i}", "type": "bool"} for i in range(31)],
        ),
        ("connections/crm.yml", "secret_names", []),
        (
            "connections/crm.yml",
            "allow",
            [
                {
                    "operation": "create_task",
                    "method": "GET",
                    "path": "/tasks",
                    "reads": True,
                }
            ],
        ),
        (
            "connections/crm.yml",
            "allow",
            [{"operation": "create_task", "method": "HEAD", "path": "/tasks"}],
        ),
        ("alerts/net_sales_up.yml", "when", {"above": 10, "below": 20}),
        ("alerts/net_sales_up.yml", "when", {"change": "10%", "against": "prior_year"}),
    ],
)
def test_schema_refusals(
    declared: Path, relative: str, field: str, value: object
) -> None:
    doc = declarations()[relative]
    doc[field] = value
    write(declared, relative, doc)
    with pytest.raises(ProjectError):
        load_project(declared)


@pytest.mark.parametrize(
    "path",
    [
        "tasks",
        "/a?x=y",
        "/a/../b",
        "/a//b",
        "/{missing}",
        "/a\r\nX",
        "/a\x00",
        "/a b",
        "/café",
    ],
)
def test_connection_paths_and_placeholders(declared: Path, path: str) -> None:
    doc = declarations()["connections/crm.yml"]
    doc["allow"][0]["path"] = path
    write(declared, "connections/crm.yml", doc)
    code = (
        "connections.path_invalid"
        if path != "/{missing}"
        else "connections.path_field_unknown"
    )
    assert code in {p.code for p in findings(declared)}


@pytest.mark.parametrize(
    "origin",
    ["http://crm.example.com", "https://localhost", "https://crm.example.com/tasks"],
)
def test_connection_origins_use_the_existing_guard(declared: Path, origin: str) -> None:
    doc = declarations()["connections/crm.yml"]
    doc["origin"] = origin
    write(declared, "connections/crm.yml", doc)
    p = next(p for p in findings(declared) if p.code == "connections.origin_invalid")
    assert "https://" in p.suggestion


def test_connection_kind_refusal(declared: Path) -> None:
    doc = declarations()["connections/crm.yml"]
    doc["kind"] = "postgres"
    write(declared, "connections/crm.yml", doc)
    p = next(p for p in findings(declared) if p.code == "connections.kind_unsupported")
    assert p.suggestion == "http"


def test_duplicate_fields_and_operations_refused(declared: Path) -> None:
    for relative, field, code in [
        ("records/customer_note.yml", "fields", "records.field_duplicate"),
        ("actions/log_follow_up.yml", "fields", "actions.field_duplicate"),
        ("connections/crm.yml", "allow", "connections.operation_duplicate"),
    ]:
        doc = declarations()[relative]
        doc[field].append(doc[field][0])
        write(declared, relative, doc)
        assert code in {p.code for p in findings(declared)}


def test_linked_declarations_are_refused_before_reading(declared: Path) -> None:
    path = declared / "actions/log_follow_up.yml"
    path.unlink()
    path.symlink_to(declared / "missing")
    with pytest.raises(ProjectError, match="regular"):
        load_project(declared)


@pytest.mark.parametrize("folder", ["actions", "records"])
def test_field_limit_refusals(declared: Path, folder: str) -> None:
    relative = (
        "actions/log_follow_up.yml"
        if folder == "actions"
        else "records/customer_note.yml"
    )
    doc = declarations()[relative]
    doc["fields"] = [
        {
            "name": "note",
            "type": "number",
            "min": 2,
            "max": 1,
            **({"scale": 2} if folder == "records" else {}),
        }
    ]
    write(declared, relative, doc)
    p = next(p for p in findings(declared) if p.code == f"{folder}.field_limits")
    assert p.value == 2 and "1" in p.suggestion and p.field and p.rule


@pytest.mark.parametrize("folder", ["actions", "records"])
@pytest.mark.parametrize("bound", ["min", "max"])
@pytest.mark.parametrize("number", [float("nan"), float("inf"), float("-inf")])
def test_a_bound_that_is_no_finite_number_is_refused(
    declared: Path, folder: str, bound: str, number: float
) -> None:
    relative = (
        "actions/log_follow_up.yml"
        if folder == "actions"
        else "records/customer_note.yml"
    )
    doc = declarations()[relative]
    doc["fields"] = [
        {
            "name": "note",
            "type": "number",
            bound: number,
            **({"scale": 2} if folder == "records" else {}),
        }
    ]
    write(declared, relative, doc)
    p = next(p for p in findings(declared) if p.code == f"{folder}.field_bound")
    assert p.value == str(number) and f"leave {bound} out" in p.suggestion
    assert p.field == f"fields.note.{bound}"


def test_semantic_command_checks_changed_action(
    declared: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    from metrics_book.semantic_rules.__main__ import main

    doc = declarations()["actions/log_follow_up.yml"]
    doc["entity"] = ENTITY + "x"
    path = write(declared, "actions/log_follow_up.yml", doc)
    assert main([str(path)]) == 1
    assert "actions.unknown_dimension" in capsys.readouterr().out


@pytest.mark.parametrize("edit", ["everyone", None])
def test_invalid_schema_finding_keeps_the_value_and_allowed_edits(
    declared: Path, edit: object
) -> None:
    doc = declarations()["records/customer_note.yml"]
    doc["edit"] = edit
    write(declared, "records/customer_note.yml", doc)
    p = next(p for p in findings(declared) if p.code == "records.invalid")
    assert p.value == edit
    assert all(value in p.suggestion for value in ("own", "role", "none"))


def test_missing_schema_key_suggestion_names_the_key(declared: Path) -> None:
    doc = declarations()["actions/log_follow_up.yml"]
    del doc["label"]
    write(declared, "actions/log_follow_up.yml", doc)
    p = next(p for p in findings(declared) if p.code == "actions.invalid")
    assert p.value == doc
    assert "label" in p.suggestion


@pytest.mark.parametrize("manifest", [None, "[", "{}", "directory"])
def test_connection_manifest_errors_are_structured(
    declared: Path, manifest: str | None, capsys: pytest.CaptureFixture[str]
) -> None:
    from metrics_book.semantic_rules.__main__ import main

    path = declared / "secrets.yml"
    if manifest is None:
        path.unlink()
    elif manifest == "directory":
        path.unlink()
        path.mkdir()
    else:
        path.write_text(manifest)
    assert main([str(declared / "connections/crm.yml")]) == 1
    output = capsys.readouterr().out
    assert '"code": "connections.secrets_invalid"' in output
    assert "secrets.yml" in output and "used_by: [jobs]" in output


@pytest.mark.parametrize("name", ["crm__sales", "crm_", "crm_sales"])
def test_connection_stems_keep_secret_names_unambiguous(
    declared: Path, name: str
) -> None:
    doc = declarations()["connections/crm.yml"]
    doc["secret_names"] = [f"CONNECTION__{name.upper()}__TOKEN"]
    (declared / "connections/crm.yml").unlink()
    write(declared, f"connections/{name}.yml", doc)
    if name == "crm_sales":
        load_project(declared)
    else:
        with pytest.raises(ProjectError, match="file stem"):
            load_project(declared)


def test_findings_point_to_the_key_and_nested_field(declared: Path) -> None:
    doc = declarations()["records/customer_note.yml"]
    doc["key"] = ENTITY
    path = write(declared, "records/customer_note.yml", doc)
    p = next(p for p in findings(declared) if p.code == "records.key_not_unique")
    assert p.line == 2
    doc = declarations()["actions/log_follow_up.yml"]
    doc["fields"][1]["max"] = 2001
    path = write(declared, "actions/log_follow_up.yml", doc)
    p = next(p for p in findings(declared) if p.code == "actions.field_wider")
    assert p.line == next(
        i
        for i, line in enumerate(path.read_text().splitlines(), 1)
        if "name: note" in line
    )


def test_invalid_property_reports_its_own_value(declared: Path) -> None:
    write(declared, "actions/invalid.yml", {"unexpected": "remove this property"})
    problems = [p for p in findings(declared) if p.path.name == "invalid.yml"]
    assert problems
    assert all(p.code == "actions.invalid" for p in problems)
    assert (
        next(p for p in problems if p.field == "unexpected").value
        == "remove this property"
    )


def test_alert_expected_range_refusal_has_the_agreed_fields(declared: Path) -> None:
    document = declarations()["alerts/net_sales_up.yml"]
    document["when"] = {"outside": "expected"}
    write(declared, "alerts/net_sales_up.yml", document)
    problem = next(p for p in findings(declared) if p.field == "when.outside")
    assert problem.code == "alerts.expected_range_undeclared"
    assert problem.value == "expected"
    assert problem.rule
    assert problem.suggestion == "use above or below with a threshold"


@pytest.mark.parametrize(
    "when", [{"above": 50, "at_most": 100}, {"below": 50, "at_least": 10}]
)
def test_alert_accepts_a_range(declared: Path, when: dict[str, object]) -> None:
    document = declarations()["alerts/net_sales_up.yml"]
    document["when"] = when
    write(declared, "alerts/net_sales_up.yml", document)
    assert findings(declared) == []


@pytest.mark.parametrize(
    ("when", "field"),
    [
        ({"above": 50, "at_most": 50}, "when.at_most"),
        ({"above": 50, "at_most": 49.5}, "when.at_most"),
        ({"below": 50, "at_least": 50}, "when.at_least"),
        ({"below": 50, "at_least": 60}, "when.at_least"),
        # JavaScript reads both as one number, so the API would refuse the catalog.
        (
            {"above": 9007199254740992, "at_most": 9007199254740993},
            "when.at_most",
        ),
        ({"above": float("nan")}, "when.above"),
        ({"above": 10**400}, "when.above"),
        ({"below": float("inf")}, "when.below"),
        ({"above": 50, "at_most": float("inf")}, "when.at_most"),
        ({"below": 50, "at_least": float("-inf")}, "when.at_least"),
    ],
)
def test_alert_range_must_lie_past_its_near_bound(
    declared: Path, when: dict[str, object], field: str
) -> None:
    document = declarations()["alerts/net_sales_up.yml"]
    document["when"] = when
    write(declared, "alerts/net_sales_up.yml", document)
    problem = next(p for p in findings(declared) if p.field == field)
    assert problem.code == "alerts.invalid"
    assert problem.suggestion


@pytest.mark.parametrize(
    "when", [{"at_most": 5}, {"at_least": 5}, {"above": 5, "below": 9}]
)
def test_alert_range_needs_its_near_bound(
    declared: Path, when: dict[str, object]
) -> None:
    document = declarations()["alerts/net_sales_up.yml"]
    document["when"] = when
    write(declared, "alerts/net_sales_up.yml", document)
    with pytest.raises(ProjectError) as raised:
        load_project(declared)
    assert "at_most" in str(raised.value.suggestion)


def test_alert_takes_a_limit_on_its_messages(declared: Path) -> None:
    document = declarations()["alerts/net_sales_up.yml"]
    for limit in ({"count": 1, "per": "day"}, {"count": 100, "per": "month"}, None):
        document["max_messages"] = limit
        write(declared, "alerts/net_sales_up.yml", document)
        assert findings(declared) == []


@pytest.mark.parametrize(
    "limit",
    [
        {"count": 0, "per": "week"},
        {"count": 101, "per": "week"},
        {"count": 1.5, "per": "week"},
        {"count": 3, "per": "hour"},
        {"count": 3},
        {"per": "week"},
        {"count": 3, "per": "week", "for": "email"},
        3,
        "3/week",
    ],
)
def test_alert_refuses_a_limit_that_is_none(declared: Path, limit: object) -> None:
    document = declarations()["alerts/net_sales_up.yml"]
    document["max_messages"] = limit
    write(declared, "alerts/net_sales_up.yml", document)
    with pytest.raises(ProjectError) as raised:
        load_project(declared)
    assert ":max_messages" in str(raised.value.field)
    assert "max_messages: {count: 3, per: week}" in str(raised.value.suggestion)


def test_skip_empty_needs_a_breakdown(declared: Path) -> None:
    document = declarations()["alerts/net_sales_up.yml"]
    document.pop("by", None)
    document["skip_empty"] = True
    write(declared, "alerts/net_sales_up.yml", document)
    problem = next(p for p in findings(declared) if p.field == "skip_empty")
    assert problem.code == "alerts.invalid"
    document["by"] = [BY]
    write(declared, "alerts/net_sales_up.yml", document)
    assert findings(declared) == []


def test_alert_accepts_the_expected_range_of_its_metric(declared: Path) -> None:
    document = declarations()["alerts/net_sales_up.yml"]
    document["when"] = {"outside": "expected"}
    document["metric"] = f"ecommerce_sales.{METRIC}"
    write(declared, "alerts/net_sales_up.yml", document)
    values = yaml.safe_load((declared / "semantic/metric_values.yml").read_text())
    values["metrics"].setdefault(document["metric"], {})["expected"] = {
        "min": "1",
        "max": "2",
    }
    write(declared, "semantic/metric_values.yml", values)
    assert findings(declared) == []


@pytest.mark.parametrize("scale", [None, -1, 10])
def test_number_field_requires_a_supported_scale(
    declared: Path, scale: int | None
) -> None:
    doc = declarations()["records/customer_note.yml"]
    doc["fields"] = [
        {
            "name": "amount",
            "type": "number",
            **({"scale": scale} if scale is not None else {}),
        }
    ]
    write(declared, "records/customer_note.yml", doc)
    problems = [p for p in findings(declared) if p.path.name == "customer_note.yml"]
    assert len(problems) == 1
    assert problems[0].code == "records.invalid"


@pytest.mark.parametrize("same_key", [False, True])
def test_entity_record_types_share_one_key(declared: Path, same_key: bool) -> None:
    doc = declarations()["records/customer_note.yml"]
    other_key = KEY if same_key else ENTITY
    doc["key"] = other_key
    path = write(declared, "records/customer_call.yml", doc)
    problems = [
        p for p in findings(declared) if p.code == "records.entity_key_conflict"
    ]
    if same_key:
        assert not problems
    else:
        assert len(problems) == 1
        problem = problems[0]
        assert problem.path == path
        assert problem.field == "key"
        assert problem.value == sorted([KEY, other_key])
        assert problem.rule and problem.suggestion == KEY
        doc["key"] = problem.suggestion
        write(declared, "records/customer_call.yml", doc)
        assert not findings(declared)


def test_distinct_primary_keys_on_one_entity_are_refused(declared: Path) -> None:
    blocks = tuple(
        replace(
            block,
            fields=tuple(
                replace(field, primary_key=True)
                if f"{field.model or field.owner}.{field.name}" == ENTITY
                else field
                for field in block.fields
            ),
        )
        for block in read_repo(declared / "semantic")
    )
    doc = declarations()["records/customer_note.yml"]
    doc["key"] = ENTITY
    write(declared, "records/customer_call.yml", doc)
    problems = check_writes(declared / "semantic", blocks)
    assert len(problems) == 1
    problem = problems[0]
    assert problem.code == "records.entity_key_conflict"
    assert problem.field == "key" and problem.value == sorted([KEY, ENTITY])
    assert problem.suggestion in (KEY, ENTITY)
    doc["key"] = problem.suggestion
    write(declared, problem.path.relative_to(declared).as_posix(), doc)
    assert not check_writes(declared / "semantic", blocks)


def test_follow_up_type_refusal_has_one_complete_contract(declared: Path) -> None:
    doc = declarations()["alerts/net_sales_up.yml"]
    doc["follow_up"]["records"] = "customer_note"
    write(declared, "alerts/net_sales_up.yml", doc)
    problem = next(p for p in findings(declared) if p.code == "alerts.follow_up_type")
    assert problem.field == "follow_up.records"
    assert problem.value == "customer_note"
    assert problem.rule
    assert problem.suggestion == "metric_follow_up"


def test_close_action_can_version_a_metric_follow_up(declared: Path) -> None:
    write(
        declared,
        "actions/close_follow_up.yml",
        {
            "label": "Close follow-up",
            "entity": ENTITY,
            "fields": [{"name": "status", "type": "choice", "options": ["done"]}],
            "target": {"records": "metric_follow_up"},
            "roles": ["sales_viewer"],
        },
    )
    assert findings(declared) == []


@pytest.mark.parametrize(
    "attachment,code",
    [
        ("compatible", None),
        ("qualified", None),
        ("missing", "actions.unknown_record_type"),
        ("entity", "actions.invalid"),
        ("other_metric", "actions.invalid"),
    ],
)
def test_explanation_action_targets_a_matching_annotation(
    declared: Path, attachment: str, code: str | None
) -> None:
    if attachment == "missing":
        (declared / "records/annotation.yml").unlink()
    elif attachment == "entity":
        write(
            declared,
            "records/annotation.yml",
            declarations()["records/customer_note.yml"],
        )
    elif attachment in ("qualified", "other_metric"):
        annotation = declarations()["records/annotation.yml"]
        annotation["attach"]["metrics"] = [
            f"ecommerce_sales.{METRIC}"
            if attachment == "qualified"
            else "number_of_orders"
        ]
        write(declared, "records/annotation.yml", annotation)
    path = write(
        declared,
        "actions/explain_follow_up.yml",
        {
            "label": "Explain follow-up",
            "entity": ENTITY,
            "fields": [{"name": "text", "type": "text", "max": 280, "required": True}],
            "target": {"records": "metric_follow_up", "explanation": "annotation"},
            "roles": ["sales_viewer"],
        },
    )
    problems = [p for p in findings(declared) if p.path == path]
    if code is None:
        assert problems == []
    else:
        assert [(p.field, p.code) for p in problems] == [("target.explanation", code)]


def test_explanation_target_is_the_type_read_by_trends(declared: Path) -> None:
    action = declarations()["actions/log_follow_up.yml"]
    action["target"] = {"records": "metric_follow_up", "explanation": "customer_note"}
    path = write(declared, "actions/explain_follow_up.yml", action)
    assert any(
        p.path == path and p.code == "actions.invalid" for p in findings(declared)
    )


def to_channel(root: Path, notify: list[str], listed: dict[str, str] | None) -> None:
    document = declarations()["alerts/net_sales_up.yml"]
    write(root, "alerts/net_sales_up.yml", {**document, "notify": notify})
    stack = parse_yaml("stack.yml", (root / "stack.yml").read_text())
    stack["notifications"] = {"slack": True}
    if listed is not None:
        stack["notifications"]["slack_channels"] = listed
    write(root, "stack.yml", stack)


def test_an_alert_names_a_channel_stack_yml_lists(declared: Path) -> None:
    to_channel(declared, ["owner", "channel:leadership"], {"leadership": "C0123ABCD"})
    assert findings(declared) == []
    load_project(declared)


@pytest.mark.parametrize(
    ("listed", "suggestion"),
    [
        ({"leadership": "C0123ABCD"}, "channel:leadership"),
        (None, "Add leaders: <Slack channel id> under "),
    ],
)
def test_a_channel_stack_yml_does_not_list_is_refused(
    declared: Path, listed: dict[str, str] | None, suggestion: str
) -> None:
    to_channel(declared, ["channel:leaders"], listed)
    [problem] = findings(declared)
    assert problem.code == "alerts.channel_unlisted"
    assert (problem.field, problem.value) == ("notify", "channel:leaders")
    assert problem.suggestion.startswith(suggestion)


def test_the_sender_reads_which_alert_names_which_channel(declared: Path) -> None:
    assert alert_channels(declared) == {}
    to_channel(declared, ["owner", "channel:leadership"], {"leadership": "C0123ABCD"})
    [name] = alert_channels(declared)
    assert alert_channels(declared) == {name: ("leadership",)}
    for unread, text in (
        ("broken", "notify: [channel:leadership\n"),
        ("empty", "notify:\n"),
        ("odd", "notify: [1, {a: b}]\n"),
        ("number", "notify: 5\n"),
        ("flag", "notify: true\n"),
    ):
        (declared / f"alerts/{unread}.yml").write_text(text)
    assert alert_channels(declared) == {name: ("leadership",)}


def test_an_alert_names_each_slack_channel_once(declared: Path) -> None:
    listed = {"leadership": "C0123ABCD", "boss": "C0123ABCD", "other": "C0999WXYZ"}
    to_channel(declared, ["channel:leadership", "channel:other"], listed)
    assert findings(declared) == []
    to_channel(declared, ["channel:leadership", "channel:boss"], listed)
    [problem] = findings(declared)
    assert problem.code == "alerts.channel_twice"
    assert problem.value == "channel:leadership, channel:boss"


def test_a_channel_gets_no_number_of_a_dataset_with_a_row_rule(declared: Path) -> None:
    to_channel(declared, ["channel:leadership"], {"leadership": "C0123ABCD"})
    blocks = [
        replace(block, row_rules=((BY, "country"),))
        if block.kind == "dataset" and any(f.name == METRIC for f in block.fields)
        else block
        for block in read_repo(declared / "semantic")
    ]
    [problem] = check_writes(declared / "semantic", blocks)
    assert problem.code == "alerts.channel_row_rule"
    assert (problem.field, problem.value) == ("notify", "channel:leadership")


@pytest.mark.parametrize(
    "notifications",
    [
        # A name, not an id, and an id no channel has.
        {"slack": True, "slack_channels": {"leadership": "#leadership"}},
        {"slack": True, "slack_channels": {"leadership": "U0123ABCD"}},
        {"slack": True, "slack_channels": {"Leadership": "C0123ABCD"}},
        # A channel without the Slack sender would stay silent.
        {"slack": False, "slack_channels": {"leadership": "C0123ABCD"}},
        {"slack_channels": {"leadership": "C0123ABCD"}},
    ],
)
def test_a_channel_list_slack_could_not_use_is_refused(
    declared: Path, notifications: dict[str, object]
) -> None:
    stack = parse_yaml("stack.yml", (declared / "stack.yml").read_text())
    write(declared, "stack.yml", {**stack, "notifications": notifications})
    with pytest.raises(ProjectError, match="notifications"):
        load_project(declared)


def test_renaming_a_channel_or_moving_a_dataset_checks_the_alerts_that_name_one(
    declared: Path,
) -> None:
    stack, dataset = declared / "stack.yml", next(declared.glob("semantic/**/*.aml"))
    assert not is_semantic_input(stack)
    assert cerbos.project_of(dataset) is None

    to_channel(declared, ["channel:leadership"], {"leadership": "C0123ABCD"})

    assert is_semantic_input(stack)
    assert cerbos.project_of(dataset) == declared
    assert [
        p.code for p in run_rules(declared / "semantic") if p.code.startswith("alerts.")
    ] == []
