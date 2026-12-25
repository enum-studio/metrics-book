"""`mb actions can` answers from the project's files as the api would, in the pinned
Cerbos, and `mb access policies new` writes a rule that passes."""

import json
import shutil
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

import pytest
import testkit
import yaml
from action_policy_support import ACTION, POLICY, SUITE, write_refund
from testkit.cerbos import Cerbos
from typer.testing import CliRunner
from writes_support import write

from metrics_book.assets import ASSETS
from metrics_book.checks import cerbos
from metrics_book.checks.cerbos import compile_access
from metrics_book.cli import app
from metrics_book.dev.images import base_images
from metrics_book.init.compose import project_compose
from metrics_book.project.action_questions import (
    Asker,
    permission_question,
    run_question,
    submit_question,
)
from metrics_book.project.connection_tests import run_connection_tests
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.writes import check_writes

ROOT = Path(__file__).parents[4]
QUESTIONS = ROOT / "apps/api/test/action-questions.json"
EXAMPLE = ROOT / "examples/ecommerce/demo/refund_order"
DK = ("--role", "support", "--attr", "markets=DK, SE")
PERSON = 'P.attr.principal_kind == "person"'
OPEN = ("--row", "status=open", "--row", "orders.country=DK")

type Can = Callable[..., tuple[int, dict[str, Any]]]


@pytest.fixture
def refund(declared: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    write_refund(declared)
    monkeypatch.chdir(declared)
    return declared


def invoke(*args: str) -> tuple[int, dict[str, Any]]:
    result = CliRunner().invoke(app, [*args, "--json"])
    return result.exit_code, json.loads(result.stdout)


def ask(*args: str, action: str = "refund") -> tuple[int, dict[str, Any]]:
    return invoke("actions", "can", action, *args)


@pytest.fixture
def can(testkit_cerbos: Cerbos) -> Can:
    """The command itself. It never pulls, and the fixture has the image here."""
    return ask


def compiles(root: Path, cerbos_here: Cerbos, tmp_path: Path) -> None:
    """The policies and their tests, which is what mb compiles, by its own function.
    access/ holds files of its own beside them that are no policies."""
    work = tmp_path / "compiled"
    for name in cerbos.MOUNTED:
        shutil.copytree(root / "access" / name, work / name)
    ran = cerbos.compile_folder(cerbos_here.image, work)
    assert ran.returncode == 0, ran.stdout + ran.stderr


def codes(document: dict[str, Any]) -> list[str]:
    return [each["code"] for each in document["refusals"]]


def edit(root: Path, path: str, old: str, new: str) -> None:
    text = (root / path).read_text()
    assert old in text
    (root / path).write_text(text.replace(old, new))


def add_total(
    root: Path, total: str = "{sum: amount, per: person, within: 1d}"
) -> None:
    edit(root, ACTION, "decide_on: {", f"totals: {{refunded: {total}}}\ndecide_on: {{")
    edit(root, ACTION, "fields: [amount],", "fields: [amount], totals: [refunded],")
    limit = "- expr: R.attr.fields.amount <= 1000.0"
    total_limit = "- expr: R.attr.totals.refunded <= 5000.0"
    edit(root, POLICY, limit, f"{limit}\n              {total_limit}")


def problems(root: Path) -> list[Problem]:
    return check_writes(root / "semantic", read_repo(root / "semantic"))


@pytest.mark.parametrize(
    "case", json.loads(QUESTIONS.read_text()), ids=lambda case: case["name"]
)
def test_it_asks_the_questions_the_api_asks(case: dict[str, Any]) -> None:
    # apps/api/src/access/action-question.test.ts holds the api to the same file.
    who, by = case["principal"], case["asker"]
    asker = Asker(
        who["id"],
        who["kind"],
        who["roles"],
        who["attributes"],
        by["email"],
        by["via"],
        by["asked_via"],
    )
    assert run_question(case["action"], asker) == case["run"]
    assert permission_question(case["action"], asker) == case.get("narrowed")
    asked = submit_question(
        case["action"],
        case["does"],
        asker,
        case["typed"],
        case["row"],
        case.get("totals", {}),
    )
    assert asked == case["submit"]


def test_the_rule_answers_on_both_sides_of_its_limit(refund: Path, can: Can) -> None:
    code, yes = can(*DK, *OPEN, "--field", "amount=1000")
    assert (code, yes["allowed"], yes["decided_by"]) == (0, True, "policy")
    assert (yes["policy"], yes["says"], yes["missing"]) == ("refund", None, [])
    # The rule has no name, so there is none to give.
    assert yes["rules"] == []

    code, no = can(*DK, *OPEN, "--field", "amount=1000.01")
    assert (code, no["allowed"], codes(no)) == (1, False, ["actions.refused"])
    assert no["says"] == (
        "Support refunds open orders in their own markets, up to 1,000."
    )


@pytest.mark.parametrize(
    "row", [("status=closed", "country=DK"), ("status=open", "country=NO")]
)
def test_the_row_decides_too(refund: Path, can: Can, row: tuple[str, str]) -> None:
    options = [each for value in row for each in ("--row", value)]
    _, no = can(*DK, *options, "--field", "amount=1")
    assert (no["allowed"], codes(no)) == (False, ["actions.refused"])


def test_a_total_is_asked_with_this_press_in_it(refund: Path, can: Can) -> None:
    add_total(refund)
    press = (*DK, *OPEN, "--field", "amount=0.2")
    code, yes = can(*press, "--total", "refunded=4999.8")
    assert (code, yes["allowed"], yes["decided_by"]) == (0, True, "policy")
    # Exactly the limit, where floats would add up to a little more or less.
    assert yes["questions"][1]["resource"]["attr"]["totals"] == {"refunded": 5000.0}
    assert "what counts in each total by now" in yes["not_asked"]
    code, no = can(*press, "--total", "refunded=4999.81")
    assert (code, no["allowed"], codes(no)) == (1, False, ["actions.refused"])


def test_a_total_nobody_gave_is_missing(refund: Path, can: Can) -> None:
    add_total(refund)
    code, no = can(*DK, *OPEN, "--field", "amount=1")
    assert (code, no["allowed"]) == (1, None)
    assert no["missing"] == ["--total refunded=<sum before this press>"]


def test_a_total_may_count(refund: Path, can: Can) -> None:
    add_total(refund, "{count: true, per: everyone, within: 24h}")
    press = (*DK, *OPEN, "--field", "amount=900")
    _, yes = can(*press, "--total", "refunded=4999")
    assert yes["allowed"] is True
    _, no = can(*press, "--total", "refunded=5000")
    assert no["allowed"] is False


def test_a_role_the_action_does_not_list_is_refused_first(
    refund: Path, can: Can
) -> None:
    code, no = can("--role", "viewer")
    assert (code, no["allowed"], no["decided_by"]) == (1, False, "roles")
    assert codes(no) == ["actions.refused"]


def test_everyone_is_any_person_and_no_service_account(refund: Path, can: Can) -> None:
    shared = refund / "access/policies/actions.yaml"
    shared.write_text((ASSETS / "project/access/policies/actions.yaml").read_text())
    edit(refund, ACTION, "roles: [support]", "roles: everyone")
    edit(refund, POLICY, "roles: [support]", 'roles: ["*"]')
    visitor = ("--role", "visitor", "--attr", "markets=DK", *OPEN)

    code, yes = can(*visitor, "--field", "amount=800")
    assert (code, yes["allowed"], yes["decided_by"]) == (0, True, "policy")
    code, no = can(*visitor, "--field", "amount=1200")
    assert (code, no["allowed"], no["decided_by"]) == (1, False, "policy")

    # Whatever the project made of the shared policy.
    for person in ('P.attr.principal_kind == "person"', "1 == 1"):
        edit(refund, "access/policies/actions.yaml", PERSON, person)
        code, no = can(*visitor, "--field", "amount=800", "--service-account")
        assert (code, no["allowed"], no["decided_by"]) == (1, False, "roles")
        assert "never a service account" in no["refusals"][0]["rule"]


def test_everyone_without_the_line_of_the_shared_policy_is_nobody(
    refund: Path, can: Can
) -> None:
    text = (ASSETS / "project/access/policies/actions.yaml").read_text()
    shared = refund / "access/policies/actions.yaml"
    shared.write_text("".join(text.partition("P.roles)\n")[:2]))
    edit(refund, ACTION, "roles: [support]", "roles: everyone")
    for role in ("visitor", "everyone"):
        code, no = can("--role", role, *OPEN, "--field", "amount=800")
        assert (code, no["allowed"], no["decided_by"]) == (1, False, "roles")
        assert no["refusals"][0]["suggestion"].startswith("Add under rules: ")


@pytest.mark.parametrize("on_a_record", [False, True])
def test_everyone_where_the_api_would_not_start_is_no_yes(
    refund: Path, monkeypatch: pytest.MonkeyPatch, on_a_record: bool
) -> None:
    def started(*_: object) -> None:
        raise AssertionError("Cerbos was started")

    monkeypatch.setattr("metrics_book.action_answers.compile_folder", started)
    action = yaml.safe_load((refund / ACTION).read_text())
    del action["decide_on"], action["policy"]
    if on_a_record:
        action["target"] = {"records": "customer_note"}
    write(refund, ACTION, {**action, "roles": "everyone"})
    code, refused = ask("--role", "support", "--field", "amount=1")
    assert (code, codes(refused)) == (1, ["actions.everyone_invalid"])
    # The same words as mb check has for it.
    [said] = [
        each for each in problems(refund) if each.code == "actions.everyone_invalid"
    ]
    assert refused["refusals"][0]["rule"] == said.rule
    assert refused["refusals"][0]["suggestion"] == said.suggestion


def test_a_missing_value_is_said_to_be_missing(refund: Path, can: Can) -> None:
    code, unknown = can(*DK, "--row", "status=open")
    assert (code, unknown["allowed"]) == (1, None)
    assert unknown["missing"] == ["--field amount=<value>", "--row country=<value>"]
    assert codes(unknown) == ["actions.value_missing"] * 2


def test_a_rule_is_named_when_it_has_a_name_and_an_output(
    refund: Path, can: Can
) -> None:
    edit(
        refund,
        POLICY,
        "    - actions: [submit]",
        "    - name: open_orders\n      actions: [submit]",
    )
    edit(
        refund,
        POLICY,
        "        when:\n",
        "        when:\n          ruleActivated: '\"Fine.\"'\n",
    )
    given = (*DK, *OPEN, "--field")
    _, yes = can(*given, "amount=1")
    assert yes["rules"] == [{"name": "open_orders", "says": "Fine."}]
    _, no = can(*given, "amount=2000")
    assert [rule["name"] for rule in no["rules"]] == ["open_orders"]


def test_a_limit_may_be_the_persons_own_number(refund: Path, can: Can) -> None:
    edit(refund, POLICY, "<= 1000.0", "<= P.attr.refund_limit")
    given = (*DK, *OPEN, "--field", "amount=5000", "--number")
    assert can(*given, "refund_limit=5000")[1]["allowed"] is True
    assert can(*given, "refund_limit=4999.99")[1]["allowed"] is False
    _, unknown = can(*given[:-1])
    either = "--attr refund_limit=<values> or --number refund_limit=<number>"
    assert (unknown["allowed"], unknown["missing"]) == (None, [either])
    assert can(*given, "refund_limit=")[1]["allowed"] is False


GUARDED = "- expr: '!has(R.attr.fields.note) || R.attr.fields.note != \"no\"'"


def test_a_yes_that_only_did_not_hear_a_value_is_no_answer(
    refund: Path, can: Can
) -> None:
    note = "  - {name: note, type: text, max: 20}\n"
    edit(refund, ACTION, "target:", f"{note}target:")
    edit(refund, ACTION, "fields: [amount]", "fields: [amount, note]")
    limit = "- expr: R.attr.fields.amount <= 1000.0"
    edit(refund, POLICY, limit, f"{limit}\n              {GUARDED}")
    given = (*DK, *OPEN, "--field", "amount=1")
    code, unknown = can(*given)
    assert (code, unknown["allowed"]) == (1, None)
    assert unknown["missing"] == ["--field note=<value>"]
    assert "--field note= where there is none" in (unknown["refusals"][0]["suggestion"])
    _, none = can(*given, "--field", "note=")
    assert (none["allowed"], none["missing"]) == (True, [])
    assert none["questions"][1]["resource"]["attr"]["fields"] == {"amount": 1}
    assert can(*given, "--field", "note=no")[1]["allowed"] is False


def test_none_is_asked_without_the_value_as_the_api_asks(
    refund: Path, can: Can
) -> None:
    support = ("--role", "support", "--field", "amount=1")
    none = ("--attr", "markets=", "--row", "status=", "--row", "country=")
    _, no = can(*support, *none)
    assert (no["allowed"], no["missing"]) == (False, [])
    run, submit = no["questions"]
    assert "markets" not in run["principal"]["attr"]
    assert "markets" not in submit["principal"]["attr"]
    assert submit["resource"]["attr"]["row"] == {}


def test_an_empty_list_is_held_and_sent_as_the_api_sends_it(
    refund: Path, can: Can
) -> None:
    given = ("--role", "support", "--attr", "markets=[]", *OPEN, "--field", "amount=1")
    _, no = can(*given)
    assert (no["allowed"], no["missing"]) == (False, [])
    run, submit = no["questions"]
    assert run["principal"]["attr"]["markets"] == []
    assert submit["principal"]["attr"]["markets"] == []


def test_a_value_written_out_in_full_is_one_the_answer_knows(
    refund: Path, can: Can
) -> None:
    edit(refund, POLICY, "P.attr.markets", "request.principal.attr.salesAreas")
    given = ("--role", "support", *OPEN, "--field", "amount=1")
    assert can(*given)[1]["missing"] == ["--attr salesAreas=<values>"]
    assert can(*given, "--attr", "salesAreas=DK")[1]["allowed"] is True


def test_a_required_field_that_was_left_out_is_named(refund: Path, can: Can) -> None:
    """The api refuses a press without it, also where no policy reads it."""
    task = "actions/create_task.yml"
    edit(refund, task, "max: 500", "max: 500\n  required: true")
    viewer = ("--role", "sales_viewer")
    for given in ((), ("--field", "note=")):
        code, unknown = can(*viewer, *given, action="create_task")
        assert (code, unknown["allowed"], unknown["decided_by"]) == (1, None, "fields")
        assert unknown["missing"] == ["--field note=<value>"]
    said = (*viewer, "--field", "note=call")
    assert can(*said, action="create_task")[1]["allowed"] is True


def test_somebody_without_the_values_of_a_within_is_refused(
    refund: Path, can: Can
) -> None:
    field = "{name: market, type: text, max: 2, required: true, within: markets}"
    edit(refund, ACTION, "fields:\n", f"fields:\n  - {field}\n")
    given = ("--role", "support", *OPEN, "--field", "amount=1", "--field", "market=DK")
    assert can(*given)[1]["missing"] == ["--attr markets=<values>"]
    _, no = can(*given, "--attr", "markets=")
    assert (no["allowed"], codes(no)) == (False, ["actions.outside_within"])


def test_the_question_names_the_door(refund: Path, can: Can) -> None:
    given = (*DK, *OPEN, "--field", "amount=1")

    def door(*options: str) -> tuple[object, object]:
        attr = can(*given, *options)[1]["questions"][1]["principal"]["attr"]
        return attr["via"], attr["asked_via"]

    assert door() == ("browser", "browser")
    # As doorOf in apps/api/src/access/action-question.ts says of one.
    assert door("--service-account") == ("api", "api")
    assert door("--via", "assistant") == ("assistant", "assistant")


def test_a_value_only_another_roles_rule_reads_is_not_missing(
    refund: Path, can: Can
) -> None:
    policy = yaml.safe_load((refund / POLICY).read_text())
    policy["resourcePolicy"]["rules"].append(
        {
            "actions": ["submit"],
            "effect": "EFFECT_ALLOW",
            "roles": ["support_lead"],
            "condition": {"match": {"expr": 'P.attr.email == "lead@example.com"'}},
        }
    )
    write(refund, POLICY, policy)
    edit(refund, ACTION, "roles: [support]", "roles: [support, support_lead]")
    given = (*OPEN, "--field", "amount=2000")
    assert can(*DK, *given)[1]["allowed"] is False
    lead = ("--role", "support_lead", *given)
    assert can(*lead)[1]["missing"] == ["--email <address>"]
    assert can(*lead, "--email", "lead@example.com")[1]["allowed"] is True
    assert can(*lead, "--service-account")[1]["allowed"] is False


def test_a_rule_may_read_the_door_and_the_clock(refund: Path, can: Can) -> None:
    edit(
        refund,
        POLICY,
        "- expr: R.attr.fields.amount <= 1000.0",
        '- expr: P.attr.via != "assistant"\n'
        '              - expr: now() > timestamp("2020-01-01T00:00:00Z")\n'
        "              - expr: R.attr.fields.amount <= 1000.0",
    )
    given = (*DK, *OPEN, "--field", "amount=1")
    assert can(*given)[1]["allowed"] is True
    assert can(*given, "--via", "assistant")[1]["allowed"] is False


def test_a_value_outside_what_they_were_given_is_refused(
    refund: Path, can: Can
) -> None:
    field = "{name: market, type: text, max: 2, required: true, within: markets}"
    edit(refund, ACTION, "fields:\n", f"fields:\n  - {field}\n")
    given = (*DK, *OPEN, "--field", "amount=1")
    assert can(*given)[1]["missing"] == ["--field market=<value>"]
    _, no = can(*given, "--field", "market=NO")
    assert (no["decided_by"], codes(no)) == ("within", ["actions.outside_within"])
    assert can(*given, "--field", "market=SE")[1]["allowed"] is True


def test_an_action_without_a_policy_is_decided_by_its_roles(
    refund: Path, can: Can
) -> None:
    _, yes = can("--role", "sales_viewer", action="create_task")
    assert (yes["allowed"], yes["decided_by"], yes["policy"]) == (True, "roles", None)
    assert [each["action"] for each in yes["questions"]] == ["run"]


def test_a_policy_that_does_not_compile_is_named(refund: Path, can: Can) -> None:
    edit(refund, POLICY, "R.attr.row.status ==", "R.attr.row.status = =")
    code, refused = can(*DK, *OPEN, "--field", "amount=1")
    assert (code, codes(refused)) == (1, ["actions.policy_invalid"])


@pytest.mark.parametrize(
    "args,field,suggestion",
    [
        (("--attr", "market=DK"), "--attr", "markets"),
        (("--field", "amoun=1"), "--field", "amount"),
        (("--field", "amount=1e3"), "--field", "--field amount=1000.50"),
        (("--row", "contry=DK"), "--row", "country"),
        (("--row", "other.country=DK"), "--row", "country"),
        (("--number", "markets=many"), "--number", "--number markets=1000"),
        (("--number", "markets=9007199254740992"), "--number", "markets=1000"),
        (("--service-account", "--via", "browser"), "--via", "Leave out --via"),
        (("--attr", "email=a@example.com"), "--attr", "--email"),
        (("--field", "amount"), "--field", "--field amount=<value>"),
        (("--does", "delete"), "--does", "Leave out --does"),
    ],
)
def test_a_name_no_file_has_is_a_mistake_and_no_answer(
    refund: Path, args: Sequence[str], field: str, suggestion: str
) -> None:
    code, refused = ask("--role", "support", *args)
    assert (code, codes(refused)) == (2, ["usage"])
    [refusal] = refused["refusals"]
    assert refusal["field"] == field
    assert suggestion in refusal["suggestion"]


def test_without_cerbos_there_is_no_answer(
    refund: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(cerbos, "installed_binary", lambda _: None)
    monkeypatch.setattr("shutil.which", lambda _: None)
    code, refused = ask("--role", "support")
    assert (code, codes(refused)) == (1, ["actions.cerbos_unavailable"])


def test_another_cerbos_than_the_one_mb_writes_is_never_started(
    refund: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def started(*_: object) -> None:
        raise AssertionError("Cerbos was started")

    monkeypatch.setattr("metrics_book.action_answers.compile_folder", started)
    compose = refund / "compose.yml"
    pinned = base_images(compose)["cerbos"]
    other = f"registry.example.com/cerbos@sha256:{'0' * 64}"
    edit(refund, "compose.yml", pinned, other)
    code, refused = ask("--role", "support")
    assert (code, codes(refused)) == (1, ["actions.cerbos_unavailable"])
    assert f"is {other}, and mb writes {pinned}" in refused["refusals"][0]["rule"]


def test_a_policy_that_is_not_there_names_the_command(refund: Path) -> None:
    (refund / POLICY).unlink()
    code, refused = ask("--role", "support")
    assert (code, codes(refused)) == (1, ["actions.policy_missing"])
    assert "mb access policies new refund" in refused["refusals"][0]["suggestion"]


def new(name: str, *options: str) -> tuple[int, dict[str, Any]]:
    return invoke("access", "policies", "new", name, *options)


def unfinished(root: Path) -> bool:
    """Whether all mb check says is that nobody wrote the rule's sentence."""
    return [(each.code, each.severity) for each in problems(root)] == [
        ("actions.policy_placeholder", "warning")
    ]


def test_a_new_policy_passes_for_the_action_that_names_it(
    refund: Path, testkit_cerbos: Cerbos, tmp_path: Path
) -> None:
    (refund / POLICY).unlink()
    (refund / SUITE).unlink()
    code, shown = new("refund", "--dry-run")
    assert (code, shown["changed"]) == (0, [])
    assert not (refund / POLICY).exists()

    code, made = new("refund")
    assert (code, made["changed"], made["action"]) == (0, [POLICY, SUITE], "refund")
    assert made["narrows"] is True
    assert unfinished(refund)
    compiles(refund, testkit_cerbos, tmp_path)


def test_a_new_policy_passes_once_an_action_names_it(
    refund: Path, testkit_cerbos: Cerbos, tmp_path: Path
) -> None:
    code, made = new("closing_time")
    assert (code, made["narrows"]) == (0, False)
    assert "narrows nothing yet" in made["next"][0]
    action = yaml.safe_load((refund / "actions/create_task.yml").read_text())
    write(refund, "actions/create_task.yml", {**action, "policy": "closing_time"})
    assert unfinished(refund)
    compiles(refund, testkit_cerbos, tmp_path)
    path = "access/policies/actions/closing_time.yaml"
    edit(refund, path, "Write here what the rule allows.", "Only people.")
    assert problems(refund) == []


def test_a_new_policy_for_everyone_is_for_any_role(refund: Path) -> None:
    edit(refund, ACTION, "roles: [support]", "roles: everyone")
    (refund / POLICY).unlink()
    (refund / SUITE).unlink()
    new("refund")
    policy = yaml.safe_load((refund / POLICY).read_text())["resourcePolicy"]
    assert [rule["roles"] for rule in policy["rules"]] == [["*"]]
    # Tested with the question the api asks, where the word is no list.
    suite = yaml.safe_load((refund / SUITE).read_text())
    assert {each["attr"]["roles"] for each in suite["resources"].values()} == {
        "everyone"
    }


@pytest.mark.parametrize(
    "option", ["late: by a day", "late #1", "late \U0001f600", "it's", 'a "b" \\ c']
)
def test_a_new_policy_compares_with_an_option_whatever_it_holds(
    refund: Path, testkit_cerbos: Cerbos, option: str, tmp_path: Path
) -> None:
    (refund / POLICY).unlink()
    (refund / SUITE).unlink()
    action = yaml.safe_load((refund / ACTION).read_text())
    action["fields"] = [{"name": "reason", "type": "choice", "options": [option]}]
    action["decide_on"] = {"fields": ["reason"]}
    write(refund, ACTION, action)
    assert new("refund")[0] == 0
    assert unfinished(refund)
    # Its suite holds the option allowed, and another refused.
    compiles(refund, testkit_cerbos, tmp_path)


@pytest.mark.parametrize("there", [POLICY, SUITE])
def test_a_new_policy_overwrites_nothing(refund: Path, there: str) -> None:
    other = SUITE if there == POLICY else POLICY
    (refund / other).unlink()
    before = (refund / there).read_text()
    code, refused = new("refund")
    assert (code, codes(refused)) == (1, ["access.policy_exists"])
    assert there in refused["refusals"][0]["suggestion"]
    assert (refund / there).read_text() == before
    assert not (refund / other).exists()


@pytest.mark.parametrize("name", ["default", "refund_test", "Refund", "../refund"])
def test_a_new_policy_has_a_name_an_action_can_give(refund: Path, name: str) -> None:
    code, refused = new(name)
    assert (code, codes(refused)) == (2, ["access.policy_name"])


@pytest.fixture
def example(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """The example project with the refund example switched on, as its README says."""
    root: Path = testkit.example(tmp_path / "project")
    shutil.copytree(EXAMPLE, root, dirs_exist_ok=True, ignore=lambda *_: ["README.md"])
    name = yaml.safe_load((root / "stack.yml").read_text())["name"]
    (root / "compose.yml").write_text(
        project_compose(name, connection_actions_enabled=True)
    )
    monkeypatch.chdir(root)
    return root


def test_the_refund_example_passes_what_mb_check_asks(
    example: Path, testkit_cerbos: Cerbos
) -> None:
    assert problems(example) == []
    assert compile_access(example) is None
    [test] = run_connection_tests(example, "shop")
    assert test.refusals == ()


def test_the_refund_example_answers_as_its_readme_says(example: Path, can: Can) -> None:
    order = ("--row", "financial_status=paid", "--row", "shipping_country_code=DK")
    given = ("--attr", "markets=DK", *order, "--field", "amount=1001")
    _, no = can("--role", "support", *given, action="refund_order")
    assert (no["allowed"], no["rules"][0]["name"]) == (
        False,
        "paid_in_own_market_up_to_the_limit",
    )
    assert can("--role", "support_lead", *given, action="refund_order")[0] == 0


def test_a_row_that_says_no_unit_is_refused_though_the_policy_allows_it(
    refund: Path, can: Can
) -> None:
    edit(refund, ACTION, "unit: EUR", "unit: {column: country}")
    guarded = 'P.id != "" || R.attr.row.country == ""'
    edit(refund, POLICY, "R.attr.row.country in P.attr.markets", guarded)
    given = ("--role", "support", "--row", "status=open", "--field", "amount=1")
    _, no = can(*given, "--id", "u1", "--row", "country=")
    assert (no["allowed"], codes(no)) == (False, ["actions.refused"])
    assert "says nothing" in no["refusals"][0]["rule"]
    _, yes = can(*given, "--id", "u1", "--row", "country= dk ")
    assert yes["allowed"] is True
    assert yes["questions"][1]["resource"]["attr"]["row"]["country"] == "DK"
