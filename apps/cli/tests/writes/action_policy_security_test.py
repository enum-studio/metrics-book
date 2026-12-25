"""An action's own policy narrows who may run it, and `mb check` holds the policy,
its `decide_on` and its tests to each other."""

import json
from pathlib import Path

import pytest
import yaml
from action_policy_support import ACTION, POLICY, SUITE, write_refund
from typer.testing import CliRunner
from writes_support import declarations, write

from metrics_book.assets import ASSETS
from metrics_book.checks.semantic import is_semantic_input
from metrics_book.cli import app
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import action_policies
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.writes import check_writes

SHARED = "access/policies/actions.yaml"


@pytest.fixture
def refund(declared: Path) -> Path:
    write_refund(declared)
    return declared


def found(root: Path) -> list[Problem]:
    return check_writes(root / "semantic", read_repo(root / "semantic"))


def codes(root: Path) -> list[tuple[str, object]]:
    return [(problem.code, problem.value) for problem in found(root)]


def edit(root: Path, path: str, old: str, new: str) -> None:
    text = (root / path).read_text()
    assert old in text
    (root / path).write_text(text.replace(old, new))


def test_the_example_of_the_help_topic_passes(refund: Path) -> None:
    assert found(refund) == []


def test_the_catalog_carries_policy_and_decide_on_as_written(refund: Path) -> None:
    catalog = json.loads(page_catalog_json(refund))["actions"]
    actions = {each["name"]: each for each in catalog}
    assert actions["refund"]["policy"] == "refund"
    assert actions["refund"]["decide_on"] == {
        "fields": ["amount"],
        "row": ["orders.status", "orders.country"],
    }
    assert not {"policy", "decide_on"} & actions["create_task"].keys()


@pytest.mark.parametrize(
    ("condition", "warned"),
    [
        ('P.attr.asked_via != "assistant"', True),
        ("P.attr.via == 'assistant'", True),
        ('P.attr.principal_kind == "assistant"', True),
        ('P.attr.asked_via in ["assistant", "api"]', True),
        ('P.attr.asked_via == "browser"', False),
        ('R.attr.does != "assistant"', False),
    ],
)
def test_a_rule_that_tells_an_assistant_apart_is_warned_about(
    refund: Path, condition: str, warned: bool
) -> None:
    path = refund / "access/policies/actions/refund.yaml"
    document = yaml.safe_load(path.read_text())
    rule = document["resourcePolicy"]["rules"][0]
    rule["condition"] = {"match": {"expr": condition}}
    path.write_text(yaml.safe_dump(document))

    said = [each for each in found(refund) if each.code == "actions.assistant_door"]

    assert [each.severity for each in said] == (["warning"] if warned else [])


@pytest.mark.parametrize("level", ["look", "ask"])
def test_a_rule_about_the_assistant_of_an_action_it_may_use_holds(
    refund: Path, level: str
) -> None:
    policy = refund / "access/policies/actions/refund.yaml"
    document = yaml.safe_load(policy.read_text())
    rule = document["resourcePolicy"]["rules"][0]
    rule["condition"] = {"match": {"expr": 'P.attr.asked_via != "assistant"'}}
    policy.write_text(yaml.safe_dump(document))
    action = refund / "actions/refund.yml"
    action.write_text(
        yaml.safe_dump(yaml.safe_load(action.read_text()) | {"assistants": level})
    )

    assert "actions.assistant_door" not in {each.code for each in found(refund)}


def test_a_policy_that_is_named_exists(refund: Path) -> None:
    (refund / POLICY).unlink()
    assert codes(refund) == [("actions.policy_missing", "refund")]


@pytest.mark.parametrize(
    "old,new,value",
    [
        ("actions: [submit]", "actions: [run]", "['run']"),
        ("actions: [submit]", 'actions: [submit, "*"]', "['submit', '*']"),
        ("resource: action", "resource: dataset", "dataset"),
        ("version: refund", "version: default", "default"),
        (
            """'"Support refunds open orders in their own markets, up to 1,000."'""",
            """'"Not in " + R.attr.row.country'""",
            '"Not in " + R.attr.row.country',
        ),
        ('R.attr.row.status == "open"', "size(R.attr.row) > 0", "R.attr.row"),
        ('R.attr.row.status == "open"', 'R.attr.row["status"] == "open"', "R.attr.row"),
        ('R.attr.row.status == "open"', 'R.attr["row"].status == "open"', "R.attr"),
        # The same read, in a form the reader would otherwise pass over.
        ('R.attr.row.status == "open"', "P.id == .R.attr.row.owner", ".R"),
        ('R.attr.row.status == "open"', "P.id in .R.attr.row.owners", "in .R"),
        (
            'R.attr.row.status == "open"',
            ".request.resource.attr.row.owner == P.id",
            ".request",
        ),
        (
            'R.attr.row.status == "open"',
            "size([request]) == 1",
            "request",
        ),
        (
            'R.attr.row.status == "open"',
            """'r"\\" != "" || R.attr.row.owner == "x"'""",
            'r"',
        ),
        (
            'R.attr.row.status == "open"',
            """'""\"a" + R.attr.row.owner == ""\"b""\"'""",
            '"""',
        ),
        # A person's value read by an index or whole names no value either, and
        # `mb actions can` would answer as for somebody without it.
        (
            "R.attr.row.country in P.attr.markets",
            'R.attr.row.country in P.attr["markets"]',
            "P.attr",
        ),
        ("R.attr.row.country in P.attr.markets", "'\"markets\" in P.attr'", "P.attr"),
        (
            "R.attr.row.country in P.attr.markets",
            'R.attr.row.country in P["attr"].markets',
            "P",
        ),
        (
            "R.attr.row.country in P.attr.markets",
            'R.attr.row.country in request.principal.attr["markets"]',
            "request.principal.attr",
        ),
        (
            "R.attr.row.country in P.attr.markets",
            "R.attr.row.country in .P.attr.markets",
            "in .P",
        ),
        ("  version: refund\n", "  version: refund\n  scope: shop\n", "shop"),
        ("resourcePolicy:\n", "disabled: true\nresourcePolicy:\n", "True"),
    ],
)
def test_a_policy_of_another_shape_is_refused(
    refund: Path, old: str, new: str, value: str
) -> None:
    edit(refund, POLICY, old, new)
    assert ("actions.policy_invalid", value) in codes(refund)


@pytest.mark.parametrize("name", ["refund.yml", "more/refund.yaml", "default.yaml"])
def test_a_file_among_the_action_policies_is_named_for_one(
    refund: Path, name: str
) -> None:
    write(refund, f"access/policies/actions/{name}", {})
    assert "actions.policy_invalid" in [code for code, _ in codes(refund)]


ALLOW_ALL = {"actions": ["*"], "effect": "EFFECT_ALLOW", "roles": ["*"]}


def principal(resource: str, action: str) -> dict[str, object]:
    asked = {"action": action, "effect": "EFFECT_ALLOW"}
    rules = [{"resource": resource, "actions": [asked]}]
    policy = {"principal": "u1", "version": "default", "rules": rules}
    return {"principalPolicy": policy}


def role(resource: str, action: str) -> dict[str, object]:
    rules = [{"resource": resource, "allowActions": [action]}]
    return {"rolePolicy": {"role": "support", "rules": rules}}


def shared(version: str, action: str, resource: str = "action") -> dict[str, object]:
    rules = [{**ALLOW_ALL, "actions": [action]}]
    policy = {"resource": resource, "version": version, "rules": rules}
    return {"resourcePolicy": policy}


@pytest.mark.parametrize("name", ["other.yaml", "more/other.yml", "other.JSON"])
@pytest.mark.parametrize(
    "document",
    [
        principal("action", "submit"),
        principal("*", "*"),
        principal("act{ion,or}", "sub*"),
        role("a*", "submit"),
        shared("default", "*"),
        shared("default", "submit"),
        shared("refund", "run"),
        {"resource_policy": shared("default", "submit")["resourcePolicy"]},
    ],
)
def test_no_other_policy_answers_submit(
    refund: Path, name: str, document: dict[str, object]
) -> None:
    write(refund, f"access/policies/{name}", document)
    problems = found(refund)
    assert {problem.code for problem in problems} == {"actions.policy_invalid"}
    assert {problem.path for problem in problems} == {refund / "access/policies" / name}


def test_a_policy_that_cannot_be_read_answers_nothing_unseen(refund: Path) -> None:
    path = refund / "access/policies/other.json"
    path.write_text('{\n\t"principalPolicy": {}\n}')
    assert codes(refund) == [("actions.policy_invalid", "unreadable")]


def test_policies_about_something_else_stay_as_they_are(refund: Path) -> None:
    for at, document in enumerate(
        [
            principal("dataset", "*"),
            principal("action", "run"),
            role("page", "submit"),
            shared("default", "run"),
            shared("strict", "*", "dataset"),
        ]
    ):
        write(refund, f"access/policies/other_{at}.yaml", document)
    shipped = ASSETS / "project/access/policies/actions.yaml"
    (refund / "access/policies/actions.yaml").write_text(shipped.read_text())
    assert found(refund) == []


def test_a_project_without_a_policy_of_an_action_keeps_its_own(declared: Path) -> None:
    write(declared, "access/policies/other.yaml", principal("*", "*"))
    assert "actions.policy_invalid" not in [code for code, _ in codes(declared)]


def test_what_the_policy_reads_is_listed(refund: Path) -> None:
    edit(
        refund,
        POLICY,
        'R.attr.row.status == "open"',
        'R.attr.row.status == "open" && request.resource.attr.row . owner != ""',
    )
    [problem] = found(refund)
    assert (problem.code, problem.value) == ("actions.decide_on_missing", "owner")
    assert "orders.owner" in problem.suggestion


def test_what_is_listed_is_read(refund: Path) -> None:
    # A comment and a string that names a value read nothing.
    edit(
        refund,
        POLICY,
        "- expr: R.attr.fields.amount <= 1000.0",
        """- expr: '"R.attr.fields.amount" != "" // R.attr.fields.amount'""",
    )
    assert codes(refund) == [("actions.decide_on_unused", "amount")]


SUM = "{sum: amount, per: person, within: 1d}"


def with_total(root: Path, total: str = SUM, listed: str = "refunded") -> None:
    limit = "- expr: R.attr.fields.amount <= 1000.0"
    more = f"{limit}\n              - expr: R.attr.totals.refunded <= 5000.0"
    edit(root, POLICY, limit, more)
    edit(root, ACTION, "fields: [amount],", f"fields: [amount], totals: [{listed}],")
    edit(root, ACTION, "decide_on: {", f"totals: {{refunded: {total}}}\ndecide_on: {{")


@pytest.mark.parametrize(
    "total",
    [SUM, "{count: true, per: everyone, within: 744h}", SUM.replace("1d", "31d")],
)
def test_a_total_that_the_policy_reads_passes(refund: Path, total: str) -> None:
    with_total(refund, total)
    assert found(refund) == []


def test_the_catalog_carries_totals_as_written(refund: Path) -> None:
    # Names that mean something else in a page.
    names = ["refunded", "settings", "ignores", "text", "split_by"]
    count = {"count": True, "per": "everyone", "within": "24h"}
    totals = {name: count for name in names}
    listed = ", ".join(names)
    edit(refund, ACTION, "fields: [amount],", f"fields: [amount], totals: [{listed}],")
    edit(refund, ACTION, "decide_on: {", f"totals: {json.dumps(totals)}\ndecide_on: {{")
    catalog = json.loads(page_catalog_json(refund))["actions"]
    [action] = [each for each in catalog if each["name"] == "refund"]
    assert action["totals"] == totals
    assert action["decide_on"]["totals"] == names


def test_a_total_is_declared_listed_and_read(refund: Path) -> None:
    with_total(refund)
    edit(refund, ACTION, ", totals: [refunded]", "")
    assert codes(refund) == [("actions.decide_on_missing", "refunded")]
    edit(refund, ACTION, "fields: [amount],", "fields: [amount], totals: [refundet],")
    assert sorted(codes(refund), key=str) == [
        ("actions.decide_on_missing", "refunded"),
        ("actions.decide_on_unused", "refundet"),
        ("actions.total_invalid", "refundet"),
    ]
    edit(refund, ACTION, "refundet", "refunded")
    edit(refund, POLICY, "R.attr.totals.refunded <= 5000.0", "P.id != R.id")
    assert codes(refund) == [("actions.decide_on_unused", "refunded")]


def test_a_total_the_action_does_not_have_is_not_read(refund: Path) -> None:
    edit(refund, POLICY, "R.attr.fields.amount <= 1000.0", "R.attr.totals.all <= 5.0")
    assert ("actions.decide_on_missing", "all") in codes(refund)


def test_the_totals_are_not_read_as_a_whole(refund: Path) -> None:
    with_total(refund)
    edit(refund, POLICY, "R.attr.totals.refunded <= 5000.0", "size(R.attr.totals) > 0")
    assert ("actions.policy_invalid", "R.attr.totals") in codes(refund)


@pytest.mark.parametrize(
    "old,new",
    [
        ("min: 0, required: true", "required: true"),
        ("min: 0, required: true", "min: -1, required: true"),
        ("min: 0, required: true", "min: 0"),
        ("min: 0, required: true", "min: 0, required: false"),
        ("sum: amount", "sum: amounts"),
    ],
)
def test_nothing_typed_can_lower_a_total(refund: Path, old: str, new: str) -> None:
    with_total(refund)
    edit(refund, ACTION, old, new)
    assert "actions.total_invalid" in [code for code, _ in codes(refund)]


@pytest.mark.parametrize(
    "total",
    [
        "{per: person, within: 1d}",
        "{sum: amount, count: true, per: person, within: 1d}",
        "{count: false, per: person, within: 1d}",
        "{sum: amount, per: team, within: 1d}",
        "{sum: amount, per: person}",
        "{sum: amount, within: 1d}",
        "{sum: amount, per: person, within: 32d}",
        "{sum: amount, per: person, within: 745h}",
        "{sum: amount, per: person, within: 0d}",
        "{sum: amount, per: person, within: 30m}",
    ],
)
def test_the_schema_holds_a_total_to_its_form(refund: Path, total: str) -> None:
    with_total(refund, total)
    assert "actions.invalid" in [code for code, _ in codes(refund)]


def test_a_number_that_a_total_sums_has_a_unit(refund: Path) -> None:
    with_total(refund)
    # The policy reads the sum alone, so no rule about the number itself asks for one.
    edit(refund, POLICY, "- expr: R.attr.fields.amount <= 1000.0\n              ", "")
    edit(refund, ACTION, "fields: [amount], ", "")
    assert found(refund) == []
    edit(refund, ACTION, "required: true, unit: EUR", "required: true")
    assert codes(refund) == [("actions.unit_missing", "missing")]


def test_a_total_needs_a_policy(refund: Path) -> None:
    edit(refund, ACTION, "policy: refund\n", f"totals: {{refunded: {SUM}}}\n")
    edit(
        refund,
        ACTION,
        "decide_on: {fields: [amount], row: [orders.status, orders.country]}\n",
        "",
    )
    assert "actions.invalid" in [code for code, _ in codes(refund)]


def test_budgets_sent_together_are_warned_about_without_a_total(refund: Path) -> None:
    edit(refund, ACTION, "{connection: crm, operation: refund}", "{records: budget}")

    def warnings() -> list[object]:
        return [
            problem.value
            for problem in found(refund)
            if (problem.code, problem.severity)
            == ("actions.batch_unlimited", "warning")
        ]

    edit(refund, ACTION, ", row: [orders.status, orders.country]", "")
    assert warnings() == ["amount"]
    edit(refund, ACTION, "{fields: [amount]", "{fields: [amount], totals: [refunded]")
    edit(refund, ACTION, "decide_on: {", f"totals: {{refunded: {SUM}}}\ndecide_on: {{")
    assert warnings() == []


LEAST = "R.attr.fields.amount >= P.attr.lowest"


def warned(root: Path) -> list[object]:
    problems = found(root)
    for problem in problems:
        assert (problem.code, problem.severity, problem.path) == (
            "actions.assigned_minimum",
            "warning",
            root / POLICY,
        )
    return [problem.value for problem in problems]


@pytest.mark.parametrize(
    "written,read",
    [
        (LEAST, LEAST),
        ("R.attr.fields.amount > P.attr.lowest", None),
        ("P.attr.lowest <= R.attr.fields.amount", None),
        ("P.attr.lowest < R.attr.fields.amount", None),
        (
            "request.resource.attr.fields . amount>=request.principal.attr.lowest",
            "request.resource.attr.fields.amount>=request.principal.attr.lowest",
        ),
        (f"P.id != 'a || b' && (P.id == 'c' || ({LEAST}))", LEAST),
    ],
)
def test_an_assigned_number_as_a_minimum_is_warned_about(
    refund: Path, written: str, read: str | None
) -> None:
    edit(refund, POLICY, "R.attr.fields.amount <= 1000.0", written)
    assert warned(refund) == [read or written]


def test_a_column_that_must_be_at_least_an_assigned_number_is_too(
    refund: Path,
) -> None:
    least = "P.attr.lowest <= R.attr.row.status"
    edit(refund, POLICY, 'R.attr.row.status == "open"', least)
    assert warned(refund) == [least]


@pytest.mark.parametrize(
    "written",
    [
        # A ceiling, and a minimum the policy holds itself.
        "R.attr.fields.amount <= P.attr.refund_limit",
        "R.attr.fields.amount < P.attr.refund_limit",
        "P.attr.refund_limit >= R.attr.fields.amount",
        "R.attr.fields.amount >= 10.0 && P.attr.level >= 3.0",
        # What the api says of a person is not assigned.
        "R.attr.fields.amount >= P.attr.via",
        # Forms that turn a comparison round, or may.
        f"!({LEAST})",
        f"({LEAST}) == false",
        f"{LEAST} || P.id == 'a' ? false : true",
        f"[1].exists(one, {LEAST})",
        "R.attr.fields.amount >= P.attr.lowest * -1.0",
        "R.attr.fields.amount != 0.0 // " + LEAST,
    ],
)
def test_a_ceiling_or_a_form_nobody_can_read_is_not_warned_about(
    refund: Path, written: str
) -> None:
    edit(
        refund,
        POLICY,
        "expr: R.attr.fields.amount <= 1000.0",
        f"expr: >-\n{' ' * 18}{written}",
    )
    assert found(refund) == []


def test_a_rule_that_refuses_reads_the_other_way_round(refund: Path) -> None:
    text = (refund / POLICY).read_text()
    policy = yaml.safe_load(text)

    def denied(expression: str, over: str = "all") -> list[object]:
        match = {over: {"of": [{"expr": expression}]}}
        rule = {
            "actions": ["submit"],
            "effect": "EFFECT_DENY",
            "roles": ["*"],
            "condition": {"match": match},
        }
        rules = [*policy["resourcePolicy"]["rules"], rule]
        write(
            refund,
            POLICY,
            {**policy, "resourcePolicy": {**policy["resourcePolicy"], "rules": rules}},
        )
        return warned(refund)

    below = "R.attr.fields.amount < P.attr.lowest"
    assert denied(below) == [below]
    assert denied(LEAST) == []
    assert denied(LEAST, "none") == [LEAST]
    assert denied(below, "none") == []


def test_a_derived_role_the_policy_imports_is_read(refund: Path) -> None:
    write(
        refund,
        "access/policies/owners.yaml",
        {
            "apiVersion": "api.cerbos.dev/v1",
            "derivedRoles": {
                "name": "owners",
                "definitions": [
                    {
                        "name": "owner",
                        "parentRoles": ["support"],
                        "condition": {
                            "match": {"expr": "R.attr.row.owner == P.attr.email"}
                        },
                    },
                    {
                        "name": "unused",
                        "parentRoles": ["support"],
                        "condition": {"match": {"expr": "R.attr.row.other == 1"}},
                    },
                ],
            },
        },
    )
    edit(refund, POLICY, "  rules:\n", "  importDerivedRoles: [owners]\n  rules:\n")
    edit(refund, POLICY, "roles: [support]", "derivedRoles: [owner]")
    assert codes(refund) == [("actions.decide_on_missing", "owner")]


@pytest.mark.parametrize(
    "old,new,missing",
    [
        ("{submit: EFFECT_DENY}", "{submit: EFFECT_ALLOW}", "refused"),
        ("{submit: EFFECT_ALLOW}", "{submit: EFFECT_DENY}", "allowed"),
        ("actions: [submit]}", "actions: [run]}", "allowed"),
        ("- name: Support", "- skip: true\n    name: Support", "allowed"),
        ("policyVersion: refund", "policyVersion: other", "allowed"),
    ],
)
def test_both_answers_are_tested(
    refund: Path, old: str, new: str, missing: str
) -> None:
    edit(refund, SUITE, old, new)
    problems = found(refund)
    assert {problem.code for problem in problems} == {"scenarios.missing"}
    assert any(missing in problem.rule for problem in problems)


def test_fixtures_and_groups_count_as_tests(refund: Path) -> None:
    suite = yaml.safe_load((refund / SUITE).read_text())
    write(
        refund,
        "access/tests/testdata/resources.yaml",
        {
            "resources": suite.pop("resources"),
        },
    )
    asked = suite["tests"][0]["input"]
    del asked["resources"]
    asked["resourceGroups"] = ["both"]
    # Cerbos reads groups from the suite as from its fixtures.
    suite["resourceGroups"] = {"both": {"resources": ["small", "too_large"]}}
    write(refund, SUITE, suite)
    assert found(refund) == []


def test_a_folder_above_the_project_hides_no_suite(tmp_path: Path) -> None:
    root = tmp_path / "testdata" / "project"
    suite = {
        "resources": {"one": {"kind": "action", "policyVersion": "refund"}},
        "tests": [
            {
                "input": {"resources": ["one"], "actions": ["submit"]},
                "expected": [{"resource": "one", "actions": {"submit": "EFFECT_DENY"}}],
            }
        ],
    }
    write(root, SUITE, suite)
    assert action_policies.tested_answers(root, "refund") == {"EFFECT_DENY"}


@pytest.mark.parametrize(
    "old,new,code,value",
    [
        ("fields: [amount]", "fields: [amount, total]", "field_unknown", "total"),
        ("orders.country]", "orders.countr]", "unknown_dimension", "orders.countr"),
        (
            "orders.country]",
            "orders.country, dim_customers_base__customers.customer_id]",
            "entity_mismatch",
            "dim_customers_base__customers.customer_id",
        ),
    ],
)
def test_decide_on_names_the_actions_own_fields_and_row(
    refund: Path, old: str, new: str, code: str, value: str
) -> None:
    edit(refund, ACTION, old, new)
    assert (f"actions.{code}", value) in codes(refund)


def test_an_action_without_a_row_reads_none(refund: Path) -> None:
    edit(
        refund,
        ACTION,
        "entity: orders.order_id",
        "does: create\nunscoped: Every buyer may refund in one shop.",
    )
    assert ("actions.invalid", "decide_on.row") in [
        (problem.code, problem.field) for problem in found(refund)
    ]


def test_an_action_on_a_metrics_record_has_no_row(refund: Path) -> None:
    edit(
        refund, ACTION, "{connection: crm, operation: refund}", "{records: annotation}"
    )
    assert ("actions.invalid", "decide_on.row") in [
        (problem.code, problem.field) for problem in found(refund)
    ]


@pytest.mark.parametrize(
    "name", ["orders.Status", "Orders.status", f"orders.{'a' * 64}"]
)
def test_the_schema_takes_the_columns_the_api_starts_with(
    refund: Path, name: str
) -> None:
    edit(refund, ACTION, "orders.country]", f"{name}]")
    assert "actions.invalid" in [code for code, _ in codes(refund)]


@pytest.mark.parametrize(
    "old,new",
    [
        ("policy: refund\n", ""),
        ("policy: refund", "policy: default"),
        ("policy: refund", "policy: refund_test"),
        ("policy: refund", "policy: ../refund"),
    ],
)
def test_the_schema_holds_the_policy_name(refund: Path, old: str, new: str) -> None:
    edit(refund, ACTION, old, new)
    assert "actions.invalid" in [code for code, _ in codes(refund)]


@pytest.mark.parametrize("name", ["email", "via", "asked_via"])
def test_what_the_api_says_of_a_person_is_no_assigned_value(
    refund: Path, name: str
) -> None:
    edit(refund, POLICY, "R.attr.row.country in P.attr.markets", f"P.attr.{name} != ''")
    edit(refund, ACTION, ", orders.country]", "]")
    edit(
        refund,
        ACTION,
        "  - {name: amount",
        "  - {name: to, type: text, max: 9, required: true, within: " + name + "}\n"
        "  - {name: amount",
    )
    assert codes(refund) == [("actions.within_unknown", name)]


@pytest.mark.parametrize("path", [POLICY, SUITE])
def test_a_change_to_a_policy_or_its_test_runs_the_rules(
    refund: Path, path: str
) -> None:
    assert is_semantic_input(refund / path)


@pytest.mark.parametrize(
    "config",
    [
        ASSETS / "stack/cerbos/config.yaml",
        Path(__file__).parents[4] / "stack/cerbos/config.yaml",
    ],
)
def test_cerbos_keeps_no_decision_log(config: Path) -> None:
    # A question holds what was typed, a row's columns and an email.
    audit = yaml.safe_load(config.read_text())["audit"]
    assert audit["decisionLogsEnabled"] is False


def test_a_row_is_read_only_where_its_model_has_a_primary_key(refund: Path) -> None:
    edit(refund, "semantic/models/orders.model.aml", "    primary_key: true\n", "")
    assert ("actions.invalid", ["orders.status", "orders.country"]) in codes(refund)


UNIT = "required: true, unit: EUR"
BY_ROW = "required: true, unit: {column: currency}"
CURRENCY = """  dimension currency {
    type: 'text'
    definition: @sql {{ #SOURCE.currency }};;
  }
}
"""


@pytest.fixture
def by_row(refund: Path) -> Path:
    """The refund, where each order says its currency."""
    model = refund / "semantic/models/orders.model.aml"
    model.write_text(model.read_text().rstrip().removesuffix("}") + CURRENCY)
    edit(refund, ACTION, UNIT, BY_ROW)
    edit(refund, ACTION, "orders.country]", "orders.country, orders.currency]")
    edit(
        refund,
        POLICY,
        'R.attr.row.status == "open"',
        'R.attr.row.status == "open" && R.attr.row.currency in ["DKK", "EUR"]',
    )
    return refund


def test_a_number_a_policy_decides_on_has_a_unit(refund: Path) -> None:
    edit(refund, ACTION, UNIT, "required: true")
    assert codes(refund) == [("actions.unit_missing", "missing")]


@pytest.mark.parametrize("unit", ["count", "duration", "DKK"])
def test_a_unit_is_a_word_of_a_metric_or_a_currency(refund: Path, unit: str) -> None:
    edit(refund, ACTION, UNIT, f"required: true, unit: {unit}")
    assert found(refund) == []


@pytest.mark.parametrize(
    "unit,suggested",
    [
        ("money", "unit: EUR"),
        ("eur", "EUR"),
        ("counts", "count"),
        ("XXY", "EUR"),
    ],
)
def test_another_unit_is_refused_with_one_that_would_pass(
    refund: Path, unit: str, suggested: str
) -> None:
    edit(refund, ACTION, UNIT, f"required: true, unit: {unit}")
    [problem] = found(refund)
    assert (problem.code, problem.value) == ("actions.unit_unknown", unit)
    assert suggested in problem.suggestion


def test_only_a_number_has_a_unit(refund: Path) -> None:
    edit(
        refund,
        ACTION,
        "fields:\n",
        "fields:\n  - {name: paid, type: bool, unit: EUR}\n",
    )
    assert [code for code, _ in codes(refund)] == ["actions.invalid"]


def test_the_row_may_say_the_unit(by_row: Path) -> None:
    assert found(by_row) == []
    catalog = json.loads(page_catalog_json(by_row))["actions"]
    [refund] = [each for each in catalog if each["name"] == "refund"]
    assert refund["fields"][0]["unit"] == {"column": "currency"}


IN = 'R.attr.row.currency in ["DKK", "EUR"]'


@pytest.mark.parametrize(
    "rule,value,right",
    [
        ('R.attr.row.currency != "dkk"', "dkk", "DKK"),
        ('R.attr.row.currency == " EUR"', " EUR", "EUR"),
        ("'eur' == request.resource.attr.row.currency", "eur", "EUR"),
        ('!((R.attr.row . currency) == ("dkk"))', "dkk", "DKK"),
        ('R.attr.row.currency in ["DKK", "eur"]', "eur", "EUR"),
    ],
)
def test_a_unit_is_compared_with_the_form_the_policy_meets(
    by_row: Path, rule: str, value: str, right: str
) -> None:
    edit(by_row, POLICY, IN, rule)
    [problem] = found(by_row)
    assert (problem.code, problem.value) == ("actions.unit_unknown", value)
    assert f'Write "{right}"' in problem.suggestion


@pytest.mark.parametrize(
    "rule",
    [
        'R.attr.row.currency != "DKK"',
        # Another column stands as the row writes it.
        f'{IN} && R.attr.row.country != "dk"',
        # Said, not compared, and changed before it is compared.
        f"""{IN} && P.id != 'R.attr.row.currency == "dkk"'""",
        'R.attr.row.currency.lowerAscii() == "dkk"',
        'R.attr.row.currency == "dkk".upperAscii()',
        'R.attr.row.currency + "x" != "dkkx"',
    ],
)
def test_text_that_can_equal_a_unit_passes(by_row: Path, rule: str) -> None:
    edit(by_row, POLICY, IN, rule)
    assert found(by_row) == []


def test_a_unit_is_never_a_field_somebody_types(by_row: Path) -> None:
    edit(
        by_row,
        ACTION,
        "fields:\n",
        "fields:\n  - {name: chosen, type: choice, options: [EUR, DKK]}\n",
    )
    edit(by_row, ACTION, "{column: currency}", "{column: chosen}")
    assert codes(by_row) == [("actions.unit_unknown", "chosen")]


@pytest.mark.parametrize(
    "roles,field,warned",
    [
        (["support"], "currency", True),
        (["finance"], "currency", False),
        (["support"], "comment", False),
    ],
)
def test_a_role_that_may_write_the_unit_is_warned_about(
    by_row: Path, roles: list[str], field: str, warned: bool
) -> None:
    fields = [{"name": field, "type": "text", "max": 100}]
    about = {"entity": "orders.order_id", "fields": fields}
    record = {**about, "key": "orders.order_id", "edit": "own"}
    write(by_row, "records/order_detail.yml", record)
    target = {"records": "order_detail"}
    action = {**about, "label": "Set", "target": target, "roles": roles}
    write(by_row, "actions/set_order_detail.yml", action)
    problems = [each for each in found(by_row) if each.code.startswith("actions.unit")]
    assert [(each.code, each.severity) for each in problems] == (
        [("actions.unit_editable", "warning")] if warned else []
    )


@pytest.fixture
def for_all(refund: Path) -> Path:
    """The refund, with its policy as the only thing that decides."""
    (refund / SHARED).write_text((ASSETS / "project" / SHARED).read_text())
    edit(refund, ACTION, "roles: [support]", "roles: everyone")
    edit(refund, POLICY, "roles: [support]", 'roles: ["*"]')
    edit(
        refund,
        SUITE,
        "{name: refund, roles: [support]",
        "{name: refund, roles: everyone",
    )
    return refund


def test_everyone_with_a_policy_passes_and_stays_a_word(for_all: Path) -> None:
    assert found(for_all) == []
    catalog = json.loads(page_catalog_json(for_all))["actions"]
    # A list would be a role of that name.
    assert {each["name"]: each["roles"] for each in catalog}["refund"] == "everyone"


def test_everyone_needs_a_policy(for_all: Path) -> None:
    text = (for_all / ACTION).read_text()
    kept = [
        line
        for line in text.splitlines()
        if not line.startswith(("policy:", "decide_on:"))
    ]
    (for_all / ACTION).write_text("\n".join(kept) + "\n")
    [problem] = found(for_all)
    assert (problem.code, problem.value) == ("actions.everyone_invalid", "everyone")
    assert "has none" in str(problem.rule)
    assert problem.severity == "error"


@pytest.mark.parametrize("roles", ["[everyone]", "[everyone, support]"])
def test_everyone_is_no_role_of_a_list(for_all: Path, roles: str) -> None:
    edit(for_all, ACTION, "roles: everyone", f"roles: {roles}")
    [problem] = found(for_all)
    assert (problem.code, problem.severity) == ("actions.everyone_invalid", "error")
    assert "Write roles: everyone" in str(problem.suggestion)


def test_a_role_of_that_name_goes_on_without_a_policy(declared: Path) -> None:
    action = declarations()["actions/create_task.yml"]
    write(declared, "actions/create_task.yml", {**action, "roles": ["everyone"]})
    assert [(each.code, each.severity) for each in found(declared)] == [
        ("actions.everyone_invalid", "warning")
    ]


def test_another_word_is_no_role(for_all: Path) -> None:
    edit(for_all, ACTION, "roles: everyone", "roles: support")
    assert [problem.field for problem in found(for_all)] == ["roles"]


def test_everyone_writes_no_record(for_all: Path) -> None:
    name, action = next(
        (path, each)
        for path, each in declarations().items()
        if path.startswith("actions/") and "records" in each["target"]
    )
    write(for_all, name, {**action, "roles": "everyone"})
    assert ("actions.everyone_invalid", "everyone") in codes(for_all)


def test_a_rule_for_a_role_named_everyone_is_named(for_all: Path) -> None:
    edit(for_all, POLICY, 'roles: ["*"]', "roles: [everyone]")
    assert codes(for_all) == [("actions.policy_invalid", "everyone")]


def without_everyone(root: Path) -> None:
    """The shared policy as a project had it before the word was there."""
    text = (root / SHARED).read_text()
    kept, marker, _ = text.partition("P.roles)\n")
    assert marker
    (root / SHARED).write_text(kept + marker)


def test_a_shared_policy_without_the_line_is_named_with_it(for_all: Path) -> None:
    without_everyone(for_all)
    [problem] = found(for_all)
    assert problem.code == "actions.everyone_closed"
    assert problem.path == for_all / SHARED

    # What it says to add is enough.
    lines = str(problem.suggestion).removeprefix("Add under rules: ")
    with (for_all / SHARED).open("a") as shared:
        shared.write(f"    {lines}\n")
    assert found(for_all) == []


@pytest.mark.parametrize(
    ("old", "new"),
    [
        ('P.attr.principal_kind == "person"', "1 == 1"),
        ('R.attr.roles == "everyone"', 'R.attr.roles == "anyone"'),
        (
            'P.attr.principal_kind == "person"',
            '1 == 1 || P.attr.principal_kind == "person"',
        ),
    ],
)
def test_a_line_that_asks_something_else_is_not_the_line(
    for_all: Path, old: str, new: str
) -> None:
    edit(for_all, SHARED, old, new)
    assert codes(for_all) == [("actions.everyone_closed", "missing")]


def test_a_project_without_the_word_keeps_its_shared_policy(refund: Path) -> None:
    (refund / SHARED).write_text((ASSETS / "project" / SHARED).read_text())
    without_everyone(refund)
    assert found(refund) == []


def test_a_rule_nobody_finished_is_refused_where_it_decides_alone(
    refund: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (refund / SHARED).write_text((ASSETS / "project" / SHARED).read_text())
    action = declarations()["actions/create_task.yml"]
    open_to = {**action, "roles": "everyone", "policy": "open_task"}
    write(refund, "actions/create_task.yml", open_to)
    monkeypatch.chdir(refund)
    made = CliRunner().invoke(app, ["access", "policies", "new", "open_task", "--json"])
    assert made.exit_code == 0
    assert "whoever may sign in passes it" in json.loads(made.stdout)["next"][0]
    # It lets in every person, and its one refusal is of a service account.
    problems = {each.code: each for each in found(refund)}
    assert {code: each.severity for code, each in problems.items()} == {
        "actions.policy_placeholder": "error",
        "scenarios.missing": "error",
    }
    assert "principal_kind: person" in str(problems["scenarios.missing"].suggestion)

    # The same files for a role: a warning, as before.
    write(refund, "actions/create_task.yml", {**open_to, "roles": ["sales_viewer"]})
    assert [(each.code, each.severity) for each in found(refund)] == [
        ("actions.policy_placeholder", "warning")
    ]


def test_only_a_refused_person_tests_a_policy_for_everyone(for_all: Path) -> None:
    edit(for_all, SUITE, "principal_kind: person", "principal_kind: service_account")
    [problem] = found(for_all)
    assert (problem.code, problem.value) == ("scenarios.missing", "refund")
    assert "EFFECT_DENY" in str(problem.suggestion)

    # A person who stands in the suite and is not the one refused changes nothing.
    suite = yaml.safe_load((for_all / SUITE).read_text())
    person = {"id": "ida", "roles": ["viewer"], "attr": {"principal_kind": "person"}}
    suite["principals"]["ida"] = person
    suite["tests"][0]["input"]["principals"].append("ida")
    write(for_all, SUITE, suite)
    assert codes(for_all) == [("scenarios.missing", "refund")]

    refused = suite["tests"][0]["expected"][1]
    refused["principalGroups"] = ["people"]
    del refused["principal"]
    suite["principalGroups"] = {"people": {"principals": ["ida"]}}
    write(for_all, SUITE, suite)
    assert found(for_all) == []


def test_a_person_in_the_fixtures_counts_for_everyone(for_all: Path) -> None:
    suite = yaml.safe_load((for_all / SUITE).read_text())
    people = {"principals": suite.pop("principals")}
    write(for_all, "access/tests/testdata/principals.yaml", people)
    write(for_all, SUITE, suite)
    assert found(for_all) == []


@pytest.mark.parametrize(
    ("total", "limit", "named"),
    [
        ("{sum: amount, per: everyone, within: 1d}", "", True),
        ("{sum: amount, per: everyone, within: 1d}", "max: 1000, ", False),
        ("{count: true, per: everyone, within: 1d}", "", False),
    ],
)
def test_one_total_for_all_is_warned_about_where_everyone_may_ask(
    for_all: Path, total: str, limit: str, named: bool
) -> None:
    with_total(for_all, total)
    edit(for_all, ACTION, "min: 0, ", f"min: 0, {limit}")
    [problem] = found(for_all)
    assert (problem.code, problem.value) == ("actions.everyone_total", "refunded")
    assert problem.severity == "warning"
    assert ("Give amount a max:" in str(problem.suggestion)) is named


def test_a_total_of_their_own_is_no_warning_for_everyone(for_all: Path) -> None:
    with_total(for_all)
    assert found(for_all) == []


def test_one_total_for_all_is_no_warning_for_a_role(refund: Path) -> None:
    with_total(refund, "{sum: amount, per: everyone, within: 1d}")
    assert found(refund) == []
