"""What a project's action tests ask, before anything answers, and what answers prove.

The answers here are made up. `action_decisions_security_test.py` asks the real api and
Cerbos."""

import shutil
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
import testkit
import yaml
from handler_support import NAME, handler_action
from handler_support import test_file as write_test
from writes_support import write

from metrics_book.action_scenarios import (
    Scenario,
    missing_sides,
    scenarios,
    verdicts,
)
from metrics_book.output.refusal import RefusalError
from metrics_book.project.action_policies import refusal_proves
from metrics_book.project.action_tests import run_action_tests
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.writes import check_writes

ROOT = Path(__file__).parents[4]
EXAMPLE = ROOT / "examples/ecommerce/demo/refund_order"
ACTION = "refund_order"
TESTS = f"tests/actions/{ACTION}.yml"
PEOPLE = "tests/people.yml"
POLICY = f"access/policies/actions/{ACTION}.yaml"
ORDERS = (
    "semantic/models/templates/ecommerce/orders_base/fct_orders_base__orders.model.aml"
)


@pytest.fixture
def example(tmp_path: Path) -> Path:
    root: Path = testkit.example(tmp_path / "project")
    shutil.copytree(EXAMPLE, root, dirs_exist_ok=True, ignore=lambda *_: ["README.md"])
    return root


def change(root: Path, path: str, edit: Callable[[Any], None]) -> None:
    document = yaml.safe_load((root / path).read_text())
    edit(document)
    write(root, path, document)


def faults(root: Path) -> list[tuple[str, object, str | None]]:
    _, found, people = scenarios(root, [ACTION])
    refusals = [*(each.refusal for each in found), *people]
    return [(each.code, each.value, each.suggestion) for each in refusals]


def answered(
    asked: list[Scenario], changed: dict[str, dict[str, Any]] | None = None
) -> dict[str, dict[str, Any]]:
    """What each case expects, but for the ones named by a part of what they do."""

    def one(each: Scenario) -> dict[str, Any]:
        for part, answer in (changed or {}).items():
            if part in each.where:
                return answer
        if each.allowed:
            return {"allowed": True}
        reason = "run_not_allowed" if each.by == "role" else "submit_not_allowed"
        said = {"allowed": False, "by": each.by or "policy", "reason": reason}
        return {**said, "message": "No.", "rule": each.rule or "a_rule"}

    return {each.case["id"]: one(each) for each in asked}


def test_the_example_asks_what_it_says_and_what_nobody_wrote(example: Path) -> None:
    cases, found, people = scenarios(example, [ACTION])
    assert (found, people) == ([], [])
    unwritten = [each for each in cases if each.made_from]
    one_base = [
        ("by somebody with none of its roles)", "role"),
        ("by an administrator without its roles)", "role"),
        ("with financial_status masked)", "missing_value"),
        ("with shipping_country_code masked)", "missing_value"),
    ]
    # Once for the support role and once for the lead, whose rules differ.
    assert [(each.where.rpartition("(")[2], each.by) for each in unwritten] == (
        one_base * 2
    )
    assert [each.case["person"]["roles"] for each in unwritten[::4]] == [
        ["viewer", "holds_no_role_of_the_action"],
        ["viewer", "holds_no_role_of_the_action"],
    ]
    first = cases[0].case
    assert first["entity_key"] == "1001"
    assert "key" not in first["row"]
    # The action is the project's own, as the build gives it to the api.
    assert first["action"]["roles"] == ["support", "support_lead"]
    assert all(each["attr"]["declared"] for each in first["datasets"])
    assert list(verdicts(cases, answered(cases))) == []


def test_the_example_has_both_sides_and_runs_what_it_sends(example: Path) -> None:
    action = yaml.safe_load((example / f"actions/{ACTION}.yml").read_text())
    assert list(missing_sides(example, ACTION, action)) == []
    ran = run_action_tests(example, ACTION, unwritten=True)
    assert [refusal for each in ran for refusal in each.refusals] == []
    assert not all(each.ran for each in ran)


@pytest.mark.parametrize("side", ["done", "refused"])
def test_a_policy_with_one_side_tested_is_refused(example: Path, side: str) -> None:
    change(
        example,
        TESTS,
        lambda tests: tests.__setitem__(
            slice(None),
            [each for each in tests if each["expect"]["outcome"] != side],
        ),
    )
    action = yaml.safe_load((example / f"actions/{ACTION}.yml").read_text())
    [refusal] = missing_sides(example, ACTION, action)
    assert refusal.code == "scenarios.missing"
    assert f"outcome: {side}" in str(refusal.suggestion)
    # The policy's check counts a suite in access/tests too, until that is gone.
    (example / f"access/tests/{ACTION}_test.yaml").unlink()
    problems = check_writes(example / "semantic", read_repo(example / "semantic"))
    expected = [] if side == "done" else ["scenarios.missing"]
    assert [each.code for each in problems] == expected


@pytest.mark.parametrize(
    ("path", "edit", "name", "nearest"),
    [
        (PEOPLE, lambda d: d["anna"].update(roles=["suport"]), "suport", "support"),
        (
            PEOPLE,
            lambda d: d["anna"].update(assigned={"market": ["DK"]}),
            "market",
            "markets",
        ),
        (TESTS, lambda d: d[0].update(who="ana"), "ana", "anna"),
        (TESTS, lambda d: d[0].update(fields={"amuont": 1}), "amuont", "amount"),
        (
            TESTS,
            lambda d: d[0]["row"].update(financial_statsu="paid"),
            "financial_statsu",
            "financial_status",
        ),
        (
            TESTS,
            lambda d: d[0].update(missing=["shiping_country_code"]),
            "shiping_country_code",
            "shipping_country_code",
        ),
        (TESTS, lambda d: d[0].update(so_far={"refunded": 1}), "refunded", None),
    ],
)
def test_a_name_no_file_has_is_refused_with_the_nearest(
    example: Path,
    path: str,
    edit: Callable[[Any], None],
    name: str,
    nearest: str | None,
) -> None:
    change(example, path, edit)
    found = [each for each in faults(example) if each[0] == "scenarios.unknown_name"]
    assert [each[1] for each in found] == [name]
    if nearest is not None:
        assert found[0][2] == nearest


def test_a_value_the_policy_reads_is_given_or_said_to_be_missing(example: Path) -> None:
    def forget(tests: Any) -> None:
        del tests[3]["row"]["shipping_country_code"]

    change(example, TESTS, forget)
    [(code, value, _)] = faults(example)
    assert (code, value) == ("scenarios.value_missing", "shipping_country_code")
    change(example, TESTS, lambda d: d[3].update(missing=["shipping_country_code"]))
    assert faults(example) == []


NO = {"allowed": False, "by": "within", "reason": "x", "message": "Not yours."}


@pytest.mark.parametrize(
    ("answers", "code", "value"),
    [
        ({"One more needs": {"allowed": True}}, "scenarios.failed", "allowed"),
        ({"One more needs": NO}, "scenarios.wrong_reason", "within"),
        ({"A lead refunds": NO}, "scenarios.failed", "refused by within"),
        ({"A lead refunds": {"undecided": "submit"}}, "scenarios.failed", "undecided"),
        (
            {"own market (by somebody with none": {"allowed": True}},
            "scenarios.failed",
            "allowed",
        ),
        # Refused for a dataset and not for the role, so the role proved nothing.
        (
            {
                "own market (by somebody with none": {
                    **NO,
                    "by": "role",
                    "reason": "dataset_not_queryable",
                }
            },
            "scenarios.wrong_reason",
            "refused by role",
        ),
        (
            {"own market (with financial_status masked": {"allowed": True}},
            "scenarios.failed",
            "allowed",
        ),
    ],
)
def test_an_answer_that_is_not_the_tests_fails_it(
    example: Path, answers: dict[str, Any], code: str, value: str
) -> None:
    cases, _, _ = scenarios(example, [ACTION])
    [found] = verdicts(cases, answered(cases, answers))
    assert (found.refusal.code, found.refusal.value) == (code, value)
    assert not found.warning


def test_another_rule_of_the_policy_is_another_reason(example: Path) -> None:
    cases, _, _ = scenarios(example, [ACTION])
    other = {**NO, "by": "policy", "rule": "another"}
    [found] = verdicts(cases, answered(cases, {"One more needs": other}))
    assert (found.refusal.code, found.refusal.value) == (
        "scenarios.wrong_reason",
        "another",
    )


def test_an_administrator_who_may_is_said_and_stops_nothing(example: Path) -> None:
    cases, _, _ = scenarios(example, [ACTION])
    may = {"own market (by an administrator": {"allowed": True}}
    [found] = verdicts(cases, answered(cases, may))
    assert found.warning
    assert "wider" in found.refusal.rule


def test_what_is_made_from_a_failing_test_says_nothing_more(example: Path) -> None:
    cases, _, _ = scenarios(example, [ACTION])
    # Each made case names the test it is made from, so all of them turn too.
    found = list(verdicts(cases, answered(cases, {"Support refunds": NO})))
    assert len(found) == 1


def test_a_value_nobody_gave_them_is_a_fact_beside_the_no(example: Path) -> None:
    change(example, TESTS, lambda d: d[5]["expect"].update(by="role"))
    cases, _, _ = scenarios(example, [ACTION])
    no = {**NO, "by": "policy"}
    [found] = verdicts(cases, answered(cases, {"Somebody without": no}))
    said = "The policy said no. This person has no value for markets."
    assert said in found.refusal.rule


def test_within_and_a_number_without_a_min_are_asked(example: Path) -> None:
    def widen(action: Any) -> None:
        amount = action["fields"][0]
        del amount["min"]
        country = {"name": "country", "type": "text", "max": 2, "required": True}
        action["fields"].append({**country, "within": "markets"})

    change(example, f"actions/{ACTION}.yml", widen)

    def typed(tests: Any) -> None:
        for each in tests:
            each["fields"]["country"] = "DK"

    change(example, TESTS, typed)
    cases, found, _ = scenarios(example, [ACTION])
    assert found == []
    made = {each.where.rpartition("(")[2]: each for each in cases if each.made_from}
    other = made["with a country that is not theirs)"]
    assert other.by == "within"
    assert "DK" not in other.case["person"]["assigned"]["markets"]
    none = made["by somebody who was given no markets)"]
    assert "markets" not in none.case["person"]["assigned"]
    assert made["with amount: 0)"].case["fields"]["amount"] == 0
    assert "min:" in made["with amount: -1)"].suggestion


def test_a_refused_test_says_who_and_what_it_proves(example: Path) -> None:
    for wrong in (
        {"outcome": "refused"},
        {"outcome": "refused", "by": "policy", "requests": []},
        {"outcome": "done", "by": "policy"},
        {"outcome": "refused", "by": "somebody"},
    ):
        change(example, TESTS, lambda d, wrong=wrong: d[0].update(expect=wrong))
        assert {code for code, _, _ in faults(example)} == {"actions.test_invalid"}


@pytest.mark.parametrize(
    ("column", "value"),
    [
        ("order_number", "500"),
        ("order_number", True),
        ("order_number", 2**60),
        ("is_cancelled_order", "true"),
        ("financial_status", 5),
        ("order_created_date", "2026-02-30"),
        ("order_created_timestamp", "2026-01-31"),
    ],
)
def test_a_row_value_of_another_type_than_its_column_is_refused(
    example: Path, column: str, value: object
) -> None:
    change(example, TESTS, lambda d: d[0]["row"].update({column: value}))
    [(code, given, suggestion)] = faults(example)
    assert (code, given) == ("actions.test_invalid", str(value))
    assert str(suggestion).startswith(f"Write {column}: ")


def test_a_date_arrives_as_its_day_and_a_time_as_written(example: Path) -> None:
    columns = ["order_created_date", "order_created_timestamp", "order_number"]
    change(
        example,
        f"actions/{ACTION}.yml",
        lambda action: action["decide_on"]["row"].extend(
            f"fct_orders_base__orders.{column}" for column in columns
        ),
    )
    at = "2026-01-31T13:45:00Z"
    given = dict(zip(columns, [at, at, 500], strict=True))
    change(example, TESTS, lambda d: d[0]["row"].update(given))
    cases, found, _ = scenarios(example, [ACTION])
    assert found == []
    row = cases[0].case["row"]
    assert [row[column] for column in columns] == ["2026-01-31", at, 500]


@pytest.mark.parametrize(
    ("action", "test", "code", "where"),
    [
        (
            ACTION,
            {"row": {"financial_status": "paid", "shipping_country_code": "DK"}},
            "actions.test_invalid",
            ".row.key",
        ),
        ("add_order_note", {}, "actions.test_invalid", ".row.key"),
        ("add_annotation", {}, "actions.test_invalid", ".metric"),
        (
            "add_annotation",
            {"metric": "total_net_sales"},
            "scenarios.unknown_name",
            ".metric",
        ),
        # The route refuses an empty key as it does a missing one.
        (
            ACTION,
            {"row": {"key": "", "financial_status": "paid"}},
            "actions.test_invalid",
            ".row.key",
        ),
        (
            "add_annotation",
            {"metric": "total_net_sales_excl_vat", "row": {"key": ""}},
            "actions.test_invalid",
            ".row.key",
        ),
        # A send to a connection and a record of a row take no metric.
        (
            ACTION,
            {"row": {"key": "1001"}, "metric": "total_net_sales_excl_vat"},
            "actions.test_invalid",
            ".metric",
        ),
        (
            "add_order_note",
            {"row": {"key": "1001"}, "metric": "total_net_sales_excl_vat"},
            "actions.test_invalid",
            ".metric",
        ),
        # The route refuses a metric named with its dataset.
        (
            "add_annotation",
            {"metric": "ecommerce_high_level.total_net_sales_excl_vat"},
            "scenarios.unknown_name",
            ".metric",
        ),
        (
            "add_annotation",
            {"metric": "total_net_sales_excl_vat", "row": {"key": "1001"}},
            "actions.test_invalid",
            ".row.key",
        ),
    ],
)
def test_a_press_the_route_refuses_before_it_decides_is_no_refused_test(
    example: Path, action: str, test: dict[str, Any], code: str, where: str
) -> None:
    field = {"amount": 1} if action == ACTION else {}
    refused = {"outcome": "refused", "by": "role"}
    case = {"name": "a press", "who": "vera", "fields": field, **test}
    write(example, f"tests/actions/{action}.yml", [{**case, "expect": refused}])
    cases, found, _ = scenarios(example, [action])
    assert cases == []
    assert [
        (each.refusal.code, each.refusal.field.endswith(where)) for each in found
    ] == [(code, True)]


def test_a_number_where_a_within_reads_a_list_is_said(example: Path) -> None:
    def narrow(action: Any) -> None:
        country = {"name": "country", "type": "text", "max": 2, "required": True}
        action["fields"].append({**country, "within": "markets"})

    change(example, f"actions/{ACTION}.yml", narrow)

    def typed(tests: Any) -> None:
        for each in tests:
            each["fields"]["country"] = "DK"

    change(example, TESTS, typed)
    change(example, PEOPLE, lambda d: d["anna"].update(assigned={"markets": 5}))
    _, _, people = scenarios(example, [ACTION])
    assert [(each.code, each.field) for each in people] == [
        ("actions.test_invalid", f"{PEOPLE}:anna.assigned.markets")
    ]


@pytest.mark.parametrize("value", [float("nan"), float("inf")])
def test_a_number_that_json_cannot_hold_is_refused_where_it_is(
    example: Path, value: float
) -> None:
    change(example, TESTS, lambda d: d[0]["fields"].update(amount=value))
    [(code, _, _)] = faults(example)
    assert code == "actions.test_invalid"
    change(example, PEOPLE, lambda d: d["anna"].update(assigned={"markets": value}))
    with pytest.raises(RefusalError) as raised:
        scenarios(example, [ACTION])
    assert "anna.assigned.markets" in raised.value.refusals[0].field


@pytest.mark.parametrize(
    ("who", "by"),
    [("Somebody without", "policy"), ("One more needs", "missing_value")],
)
def test_a_refusal_for_a_value_that_is_not_there_is_no_refused_side(
    example: Path, who: str, by: str
) -> None:
    def keep(tests: Any) -> None:
        tests[:] = [
            each
            for each in tests
            if each["expect"]["outcome"] != "refused" or each["name"].startswith(who)
        ]
        [refused] = [e for e in tests if e["expect"]["outcome"] == "refused"]
        refused["expect"] = {"outcome": "refused", "by": by}

    change(example, TESTS, keep)
    action = yaml.safe_load((example / f"actions/{ACTION}.yml").read_text())
    [refusal] = missing_sides(example, ACTION, action)
    assert refusal.code == "scenarios.missing"
    assert "every value the policy reads" in str(refusal.suggestion)
    (example / f"access/tests/{ACTION}_test.yaml").unlink()
    problems = check_writes(example / "semantic", read_repo(example / "semantic"))
    assert [each.code for each in problems] == ["scenarios.missing"]


def test_a_field_the_decision_lets_by_is_a_test_to_remove(example: Path) -> None:
    change(
        example,
        TESTS,
        lambda d: d[1].update(expect={"outcome": "refused", "by": "field"}),
    )
    cases, _, _ = scenarios(example, [ACTION])
    yes = {"One more needs": {"allowed": True}}
    [found] = verdicts(cases, answered(cases, yes))
    assert found.refusal.value == "allowed"
    assert str(found.refusal.suggestion).startswith("Remove the test")


def kinds(root: Path) -> list[tuple[str, str]]:
    return [
        (refusal.code, refusal.field.rpartition("(")[2])
        for each in run_action_tests(root, NAME, unwritten=True)
        for refusal in each.refusals
    ]


def handled(root: Path, body: str) -> None:
    handler_action(root, body)
    write_test(root, responses=[{"operation": "create_task", "json": {"id": "t1"}}])
    change(
        root,
        f"tests/actions/{NAME}.yml",
        lambda d: d[0].update(expect={"outcome": "done"}),
    )


def test_a_handler_that_reads_an_error_as_an_answer_is_named(declared: Path) -> None:
    handled(
        declared,
        "made = call('create_task', json={})\nmade.json['id']\nreturn action.done()",
    )
    assert kinds(declared) == [
        ("scenarios.failed", "an error from call 1, crm.create_task)")
    ]
    handled(
        declared,
        "made = call('create_task', json={})\n"
        "if not made.ok:\n    return action.fail('It did not work.')\n"
        "return action.done()",
    )
    assert kinds(declared) == []


def test_a_lost_answer_of_a_call_that_writes_ends_as_unknown(declared: Path) -> None:
    handled(declared, "call('create_task', json={})\nreturn action.done()")
    made = {
        each.name: each for each in run_action_tests(declared, NAME, unwritten=True)
    }
    lost = made["no answer to call 1, crm.create_task"]
    assert (lost.ended["status"], lost.refusals) == ("unknown", ())


def test_a_secret_in_an_answer_goes_nowhere(declared: Path) -> None:
    # It sends on, and tells the person, whatever the service said.
    handled(
        declared,
        "said = call('create_task', json={})\n"
        "again = call('create_task', json={'said': said.text})\n"
        "return action.fail(said.text or 'none') if not said.ok else action.done()",
    )
    change(
        declared,
        f"tests/actions/{NAME}.yml",
        lambda d: d[0].update(responses=[d[0]["responses"][0]] * 2),
    )
    assert kinds(declared) == []


def test_the_outcome_of_a_handler_is_held(declared: Path) -> None:
    handled(declared, "return action.fail('No.')")
    path = f"tests/actions/{NAME}.yml"
    change(declared, path, lambda d: d[0].update(responses=[]))
    assert [code for code, _ in kinds(declared)] == ["scenarios.failed"]
    change(declared, path, lambda d: d[0].update(expect={"outcome": "failed"}))
    assert kinds(declared) == []


def test_the_body_of_an_action_without_a_handler_is_the_cores(example: Path) -> None:
    def claim(tests: Any) -> None:
        tests[0]["expect"]["requests"][0]["json"] = {"order": "1001"}

    change(example, TESTS, claim)
    with pytest.raises(RefusalError) as raised:
        run_action_tests(example, ACTION)
    assert raised.value.refusals[0].code == "actions.test_invalid"


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("amount", "abc"),
        ("amount", "1000"),
        ("amount", True),
        ("note", 5),
        ("shipped_on", "2026-02-30"),
        ("shipped_on", "2026-01-31T13:45:00Z"),
        ("urgent", "true"),
        ("reason", 1),
    ],
)
def test_a_field_value_of_another_type_than_its_field_is_refused(
    example: Path, field: str, value: object
) -> None:
    more: list[dict[str, Any]] = [
        {"name": "note", "type": "text", "max": 80},
        {"name": "shipped_on", "type": "date"},
        {"name": "urgent", "type": "bool"},
        {"name": "reason", "type": "choice", "options": ["damaged", "late"]},
    ]
    change(example, f"actions/{ACTION}.yml", lambda d: d["fields"].extend(more))
    change(example, TESTS, lambda d: d[1]["fields"].update({field: value}))
    [(code, given, suggestion)] = faults(example)
    assert (code, given) == ("actions.test_invalid", str(value))
    assert str(suggestion).startswith(f"Write {field}: ")


@pytest.mark.parametrize(
    ("value", "fits"),
    [
        ("120000.25", True),
        (120000, False),
        ("abc", False),
        ("1e3", False),
        ("1" * 39, False),
    ],
)
def test_a_budget_amount_in_a_test_is_exact_decimal_text(
    example: Path, value: object, fits: bool
) -> None:
    case = {
        "name": "a budget",
        "who": "vera",
        "metric": "total_net_sales_excl_vat",
        "fields": {"value": value},
        "expect": {"outcome": "refused", "by": "role"},
    }
    write(example, "tests/actions/set_budget.yml", [case])
    cases, found, _ = scenarios(example, ["set_budget"])
    assert [each.refusal.field.rpartition(".")[2] for each in found] == (
        [] if fits else ["value"]
    )
    assert len(cases) == int(fits)


@pytest.mark.parametrize("typed", ["", "    type: 'money'\n"])
def test_a_row_value_of_a_column_without_a_known_type_is_refused(
    example: Path, typed: str
) -> None:
    before = "    label: 'Financial status'\n    type: 'text'\n"
    text = (example / ORDERS).read_text()
    assert before in text
    after = before.replace("    type: 'text'\n", typed)
    (example / ORDERS).write_text(text.replace(before, after))
    _, found, _ = scenarios(example, [ACTION])
    assert found
    assert {
        (each.refusal.code, each.refusal.field.rpartition(".")[2]) for each in found
    } == {("actions.test_invalid", "financial_status")}


def test_a_service_account_is_asked_without_an_address(example: Path) -> None:
    account = {"kind": "service_account", "email": "anna@example.com"}
    change(example, PEOPLE, lambda d: d["anna"].update(account))
    cases, _, _ = scenarios(example, [ACTION])
    assert cases[0].case["person"]["kind"] == "service_account"
    assert cases[0].case["person"]["email"] is None


def proves(root: Path, person: dict[str, Any]) -> bool:
    refused = {"expect": {"outcome": "refused", "by": "policy"}}
    return refusal_proves(root, root / POLICY, person, refused)


def ruled(root: Path, old: str, new: str) -> None:
    text = (root / POLICY).read_text()
    assert old in text
    (root / POLICY).write_text(text.replace(old, new))


@pytest.mark.parametrize(
    ("kind", "proven"), [("person", True), ("service_account", False)]
)
def test_a_refusal_of_a_service_account_has_no_address_to_read(
    example: Path, kind: str, proven: bool
) -> None:
    ruled(example, "R.attr.fields.amount <= 1000.0", 'P.attr.email != ""')
    person = {
        "kind": kind,
        "roles": ["support"],
        "assigned": {"markets": ["DK"]},
        "email": "anna@example.com",
    }
    assert proves(example, person) is proven


@pytest.mark.parametrize(
    "rule",
    [
        "R.attr.fields.amount <= P.attr.ceiling",
        "R.attr.fields.amount < P.attr.ceiling",
        "P.attr.ceiling >= R.attr.fields.amount",
        "P.attr.ceiling > R.attr.fields.amount",
        "request.principal.attr . ceiling >= 500.0",
    ],
)
def test_a_list_compared_by_order_is_no_refused_side(example: Path, rule: str) -> None:
    ruled(example, "R.attr.fields.amount <= 1000.0", rule)

    def person(ceiling: object) -> dict[str, Any]:
        assigned = {"markets": ["DK"], "ceiling": ceiling}
        return {"roles": ["support"], "assigned": assigned}

    assert proves(example, person(500))
    assert not proves(example, person(["500"]))


@pytest.mark.parametrize(
    "rule",
    [
        "R.attr.row.country in P.attr.regions",
        'P.attr.regions.exists(r, r == "DK")',
        'request.principal.attr . regions[0] == "DK"',
    ],
)
def test_no_list_where_a_rule_reads_one_is_no_refused_side(
    example: Path, rule: str
) -> None:
    ruled(example, "R.attr.fields.amount <= 1000.0", rule)

    def person(regions: object) -> dict[str, Any]:
        assigned = {"markets": ["DK"], "regions": regions}
        return {"roles": ["support"], "assigned": assigned}

    assert proves(example, person(["DK"]))
    assert not proves(example, person(5))
    assert not proves(example, person("DK"))


def test_an_address_read_as_a_list_is_no_refused_side(example: Path) -> None:
    ruled(
        example, "R.attr.fields.amount <= 1000.0", "R.attr.row.country in P.attr.email"
    )
    person = {
        "roles": ["support"],
        "assigned": {"markets": ["DK"]},
        "email": "anna@example.com",
    }
    assert not proves(example, person)


def test_an_empty_list_a_rule_indexes_is_no_refused_side(example: Path) -> None:
    ruled(example, "R.attr.fields.amount <= 1000.0", 'P.attr.regions[0] == "DK"')

    def person(regions: list[str]) -> dict[str, Any]:
        assigned = {"markets": ["DK"], "regions": regions}
        return {"roles": ["support"], "assigned": assigned}

    assert proves(example, person(["DK"]))
    assert not proves(example, person([]))


def test_a_text_a_rule_reads_by_a_call_still_proves_the_refused_side(
    example: Path,
) -> None:
    ruled(example, "R.attr.fields.amount <= 1000.0", 'P.attr.region.startsWith("D")')
    assigned = {"markets": ["DK"], "region": "DK"}
    assert proves(example, {"roles": ["support"], "assigned": assigned})


@pytest.mark.parametrize("value", [2**53, -(2**53)])
def test_an_assigned_number_beyond_what_the_api_holds_is_refused(
    example: Path, value: int
) -> None:
    change(example, PEOPLE, lambda d: d["anna"].update(assigned={"markets": value}))
    with pytest.raises(RefusalError) as raised:
        scenarios(example, [ACTION])
    assert "anna.assigned.markets" in raised.value.refusals[0].field
