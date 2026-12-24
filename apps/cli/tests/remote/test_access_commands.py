import json
from pathlib import Path
from types import SimpleNamespace
from typing import cast

import pytest
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.output.refusal import RefusalError
from metrics_book.remote import JsonObject, store
from metrics_book.remote.access import (
    action_rights_text,
    person_actions_text,
    person_id,
    person_text,
    preview_text,
)
from metrics_book.remote.client import ApiClient

ASSIGNMENT = "f6cce546-f39c-444e-9d01-65ab4af16c7a"


@pytest.mark.parametrize(
    "arguments",
    [
        [
            "assignments",
            "create",
            "--domain",
            "example.com",
            "--provider",
            "oidc",
            "--role",
            "viewer",
        ],
        [
            "invitations",
            "create",
            "--email",
            "a@example.com",
            "--provider",
            "oidc",
            "--role",
            "viewer",
        ],
        ["assignments", "edit", ASSIGNMENT, "--revision", "1", "--role", "viewer"],
        ["assignments", "revoke", ASSIGNMENT, "--revision", "1"],
        ["invitations", "revoke", ASSIGNMENT, "--revision", "1"],
        ["people", "suspend", "person", "--reason", "Requested by operator"],
        ["people", "unsuspend", "person"],
        ["password-link", "a@example.com"],
        ["pause", "connection", "shop", "--reason", "Double orders"],
        ["resume", "app", "purchasing"],
    ],
)
def test_access_write_preview_needs_no_login_or_connection(
    arguments: list[str],
) -> None:
    result = CliRunner().invoke(app, ["access", *arguments, "--dry-run", "--json"])
    assert result.exit_code == 0, result.stdout
    document = json.loads(result.stdout)
    assert document["authorization_checked"] is False
    assert document["dry_run"] is True
    assert document["changed"] == []
    assert document["changes"]
    assert document["diff"]
    assert not store.credentials_path().parent.exists()


def test_preview_and_dry_run_together_are_refused_before_any_request() -> None:
    result = CliRunner().invoke(
        app,
        ["access", "people", "unsuspend", "one", "--preview", "--dry-run", "--json"],
    )
    assert result.exit_code == 2, result.stdout
    [refusal] = json.loads(result.stdout)["refusals"]
    assert (refusal["code"], refusal["field"]) == ("usage", "--preview")


def test_access_preview_redacts_address_reason_and_attributes(tmp_path: Path) -> None:
    attributes = tmp_path / "attributes.json"
    attributes.write_text('{"regions": ["sensitive-region"]}')
    result = CliRunner().invoke(
        app,
        [
            "access",
            "assignments",
            "create",
            "--email",
            "private@example.com",
            "--provider",
            "oidc",
            "--role",
            "viewer",
            "--role",
            "sales_viewer",
            "--attributes",
            str(attributes),
            "--dry-run",
            "--json",
        ],
    )
    assert result.exit_code == 0, result.stdout
    assert "private@example.com" not in result.stdout
    assert "sensitive-region" not in result.stdout
    assert "sales_viewer" in result.stdout


@pytest.mark.parametrize(
    ("value", "exit_code"), [("1000", 0), ("0.5", 0), ('"1000"', 2), ("[1000]", 2)]
)
def test_an_attribute_may_be_one_number(
    tmp_path: Path, value: str, exit_code: int
) -> None:
    attributes = tmp_path / "attributes.json"
    attributes.write_text(f'{{"markets": ["DK"], "refund_limit": {value}}}')
    invited = ["access", "invitations", "create", "--email", "ida@example.com"]
    signs_in = ["--provider", "oidc", "--role", "support"]
    file = ["--attributes", str(attributes), "--dry-run", "--json"]
    result = CliRunner().invoke(app, [*invited, *signs_in, *file])
    assert result.exit_code == exit_code, result.stdout


def test_access_write_without_scope_refuses_before_target_or_connection() -> None:
    result = CliRunner().invoke(
        app,
        [
            "access",
            "people",
            "suspend",
            "unknown",
            "--reason",
            "Requested",
            "--url",
            "https://metrics.example.com",
            "--json",
        ],
    )
    assert result.exit_code == 1, result.stdout
    document = json.loads(result.stdout)
    assert document["refusals"][0] == {
        "code": "access.scope_required",
        "field": "scope",
        "value": "",
        "rule": "access changes require access:write",
        "suggestion": "mb login --scopes access:write --url https://metrics.example.com",
    }


def test_password_link_preview_redacts_the_address_and_holds_no_link() -> None:
    result = CliRunner().invoke(
        app,
        ["access", "password-link", "private@example.com", "--dry-run", "--json"],
    )
    assert result.exit_code == 0, result.stdout
    assert "private@example.com" not in result.stdout
    assert "token=" not in result.stdout
    assert json.loads(result.stdout)["authorization_checked"] is False


def test_password_link_without_scope_refuses_before_any_request() -> None:
    result = CliRunner().invoke(
        app,
        [
            "access",
            "password-link",
            "a@example.com",
            "--url",
            "https://metrics.example.com",
            "--json",
        ],
    )
    assert result.exit_code == 1, result.stdout
    document = json.loads(result.stdout)
    assert document["refusals"][0]["code"] == "access.scope_required"
    assert "data" not in document or not document["data"]


def test_access_local_preview_and_help_exclude_remote_url() -> None:
    for command in ("bootstrap", "recover-admin"):
        help_result = CliRunner().invoke(app, ["access", command, "--help", "--json"])
        assert help_result.exit_code == 0, help_result.stdout
        assert '"--url"' not in help_result.stdout
        arguments = [
            "access",
            command,
            "--email",
            "a@example.com",
            "--provider",
            "oidc",
        ]
        if command == "recover-admin":
            arguments.extend(["--reason", "Operator recovery"])
        result = CliRunner().invoke(app, [*arguments, "--dry-run", "--json"])
        assert result.exit_code == 0, result.stdout
        assert json.loads(result.stdout)["authorization_checked"] is False
        assert "a@example.com" not in result.stdout
        if command == "recover-admin":
            assert "Operator recovery" not in result.stdout


RIGHTS: JsonObject = {
    "admin_actions": [],
    "ops_actions": [],
    "datasets": 0,
    "restricted_datasets": 0,
    "restricted_domains": [],
    "restricted_domain_datasets": {},
    "pages": [],
    "reports": [],
    "actions": [],
    "record_types": [],
    "target_folders": [],
    "policy_tags": [],
    "secrets": False,
}


def test_action_rights_text_has_a_line_for_each_role() -> None:
    line: JsonObject = {
        "role": "support",
        "everyone": False,
        "people": 1,
        "on": "Own markets, status is open",
        "each_time": "1,000 DKK",
        "in_total": [{"amount": "5,000 DKK", "span": "in 7 days"}],
        "more_rules": False,
        "reads_data": True,
    }
    everyone: JsonObject = {
        **line,
        "role": "everyone",
        "everyone": True,
        "people": 12,
        "on": "More rules apply",
        "in_total": [{"amount": "More rules apply", "span": None}],
        "more_rules": True,
        "reads_data": False,
    }
    data: JsonObject = {
        "actions": [
            {
                "action": "refund",
                "label": "Refund order",
                "services": ["Example Shop"],
                "roles": [line, everyone],
            },
            {"action": "note", "label": "Add note", "services": [], "roles": []},
        ]
    }
    assert action_rights_text(data).splitlines() == [
        "Refund order (Example Shop)",
        "  support, 1 person. On: Own markets, status is open. "
        "Each time: 1,000 DKK. In total: 5,000 DKK in 7 days.",
        "  Everyone signed in, 12 people. On: More rules apply. "
        "Each time: 1,000 DKK. In total: More rules apply.",
        "    Needs another role that may read its data.",
        "Add note",
    ]
    assert action_rights_text({"actions": []}) == "The project has no actions."


def test_person_actions_text_says_what_they_may_and_why_not() -> None:
    data: JsonObject = {
        "email": "sam@example.com",
        "suspended": False,
        "roles": ["support", "viewer"],
        "attributes": {"refund_limit": 1000, "markets": ["DK", "SE"]},
        "actions": [
            {
                "label": "Refund order",
                "services": ["Example Shop"],
                "text": "Up to 1,000 DKK each time.",
                "through": ["support"],
            },
            {
                "label": "Close order",
                "services": [],
                "text": "Not allowed. Lead may.",
                "through": [],
            },
        ],
    }
    assert person_actions_text(data).splitlines() == [
        "sam@example.com",
        "Roles: support, viewer",
        "markets: DK, SE",
        "refund_limit: 1000",
        "Refund order (Example Shop): Up to 1,000 DKK each time. (through support)",
        "Close order: Not allowed. Lead may.",
    ]


def test_person_text_names_the_roles_that_give_each_right() -> None:
    data: JsonObject = {
        "email": "dina@example.com",
        "suspended": False,
        "datasets": 9,
        "roles": [
            {**RIGHTS, "role": "viewer", "datasets": 7},
            {
                **RIGHTS,
                "role": "sales_budget_owner",
                "target_folders": ["sales"],
            },
            {**RIGHTS, "role": "email_reader", "policy_tags": ["email"]},
        ],
        "together": {
            **RIGHTS,
            "datasets": 7,
            "target_folders": ["sales"],
            "policy_tags": ["email", "pay"],
        },
        "hidden_policy_tags": ["salary"],
        "attributes": {"markets": ["dk", "se"], "typo": ["x"]},
        "row_limits": [
            {"attribute": "brand", "values": [], "datasets": ["stock"]},
            {"attribute": "markets", "values": ["dk", "se"], "datasets": ["sales"]},
        ],
        "assignments": [
            {
                "id": ASSIGNMENT,
                "email": None,
                "domain": "example.com",
                "idp_group": None,
                "roles": ["viewer"],
            }
        ],
        "truncated": False,
    }
    assert person_text(data).splitlines() == [
        "dina@example.com",
        "Roles: viewer, sales_budget_owner, email_reader",
        f"Rule for everyone at example.com: viewer ({ASSIGNMENT})",
        "Reads datasets: 7 of 9 (viewer)",
        "Sees hidden values: email (email_reader)",
        "Sees hidden values: pay (several roles together)",
        "Sets targets for: sales, except for metrics whose values they cannot see "
        "(sales_budget_owner)",
        "Hidden from them: salary",
        # An attribute no row rule reads limits nothing, so it is not claimed.
        "Only these rows: brand has no value, so no row (in stock)",
        "Only these rows: markets dk, se (in sales)",
    ]
    # Past the listed roles, one of them may give it alone.
    assert "a role past the first ones listed" in person_text(
        {**data, "truncated": True}
    )


def test_person_text_names_the_assignment_that_gives_a_number() -> None:
    def rule(identifier: str, attributes: JsonObject, **matcher: str) -> JsonObject:
        who: JsonObject = {"email": None, "domain": None, "idp_group": None, **matcher}
        return {"id": identifier, "roles": ["viewer"], "attributes": attributes, **who}

    data: JsonObject = {
        "email": "dina@example.com",
        "suspended": False,
        "datasets": 0,
        "roles": [],
        "together": RIGHTS,
        "hidden_policy_tags": [],
        "attributes": {"refund_limit": 5000, "none_at_all": 0, "markets": ["dk"]},
        "row_limits": [],
        "assignments": [
            rule(
                "own",
                {"refund_limit": 1000, "markets": ["dk"], "both": 7},
                email="dina@example.com",
            ),
            rule("leads", {"refund_limit": 5000, "both": ["dk"]}, idp_group="leads"),
            rule("everyone", {"none_at_all": 0}, domain="example.com"),
        ],
        "truncated": False,
    }
    said = [line for line in person_text(data).splitlines() if "At most" in line]
    assert said == [
        "At most: both has no value, a number in one rule and a list in another, so a "
        "policy that needs it refuses (this address, own; group leads, leads)",
        "At most: none_at_all 0 (everyone at example.com, everyone)",
        "At most: refund_limit 5000 (group leads, leads)",
    ]
    # A number nobody gave them is not made up.
    bare = person_text({**data, "attributes": {}, "assignments": []})
    assert "At most" not in bare


def test_person_text_counts_a_restricted_domain_open_in_part() -> None:
    def opens(role: str, domain: str, count: int) -> JsonObject:
        return {
            **RIGHTS,
            "role": role,
            "datasets": count,
            "restricted_datasets": count,
            "restricted_domains": [domain],
            "restricted_domain_datasets": {domain: count},
        }

    data: JsonObject = {
        "email": "dina@example.com",
        "suspended": False,
        "datasets": 4,
        "restricted_domain_datasets": {"finance": 3, "people": 1},
        "roles": [
            opens("finance_viewer", "finance", 1),
            opens("auditor", "finance", 1),
            opens("people_viewer", "people", 1),
        ],
        "together": {
            **RIGHTS,
            "datasets": 3,
            "restricted_datasets": 3,
            "restricted_domains": ["finance", "people"],
            "restricted_domain_datasets": {"finance": 2, "people": 1},
        },
        "hidden_policy_tags": [],
        "attributes": {},
        "row_limits": [],
        "assignments": [],
        "truncated": False,
    }
    assert person_text(data).splitlines()[-2:] == [
        "Reads restricted data: finance, 2 of 3 datasets (finance_viewer, auditor)",
        "Reads restricted data: people (people_viewer)",
    ]
    # An api before 0.5.25 counts no domain, and each is named as before.
    together: JsonObject = {**RIGHTS, "restricted_domains": ["finance"]}
    del together["restricted_domain_datasets"]
    old: JsonObject = {**data, "together": together}
    assert person_text(old).splitlines()[-1] == (
        "Reads restricted data: finance (finance_viewer, auditor)"
    )


def test_person_id_finds_an_address_on_a_later_page_and_sends_it_nowhere() -> None:
    pages: dict[str | None, dict[str, object]] = {
        None: {"people": [{"id": None, "email": "a@x.test"}], "next_cursor": "two"},
        "two": {
            "people": [{"id": "person_1", "email": "Dina@x.test"}],
            "next_cursor": None,
        },
    }
    asked: list[dict[str, str]] = []

    class Client:
        def call(self, operation: str, *, parameters: dict[str, str]) -> object:
            assert operation == "list_people"
            asked.append(dict(parameters))
            return SimpleNamespace(data=pages[parameters.get("cursor")])

    client = cast(ApiClient, Client())
    assert person_id(client, "person_1") == "person_1"
    assert asked == []
    assert person_id(client, "dina@x.test") == "person_1"
    assert "dina" not in str(asked).casefold()
    # The database keeps these two apart, so the one is never shown for the other.
    pages[None]["people"] = [{"id": "other", "email": "straße@x.test"}]
    with pytest.raises(RefusalError):
        person_id(client, "strasse@x.test")
    # An address without an account is refused, as nobody has an ID for it.
    for missing in ("a@x.test", "nobody@x.test"):
        with pytest.raises(RefusalError) as refused:
            person_id(client, missing)
        assert refused.value.refusals[0].code == "access.target_unavailable"


def test_person_text_names_restricted_datasets_without_a_domain() -> None:
    def opens(role: str, restricted: int) -> JsonObject:
        return {
            **RIGHTS,
            "role": role,
            "datasets": restricted,
            "restricted_datasets": restricted,
        }

    data: JsonObject = {
        "email": "dina@example.com",
        "suspended": False,
        "datasets": 4,
        "restricted_datasets": 2,
        "roles": [opens("admin_of_the_rest", 1), opens("viewer", 0)],
        "together": {**RIGHTS, "datasets": 1, "restricted_datasets": 1},
        "hidden_policy_tags": [],
        "attributes": {},
        "row_limits": [],
        "assignments": [],
        "truncated": False,
        "restricted_domain_datasets": {},
    }
    assert person_text(data).splitlines()[-1] == (
        "Reads restricted data: 1 of 2 datasets without a domain (admin_of_the_rest)"
    )


def test_person_text_keeps_a_folder_role_s_targets_and_says_what_they_wait_for() -> (
    None
):
    finance: JsonObject = {**RIGHTS, "role": "finance_viewer", "datasets": 2}
    partners: JsonObject = {
        **RIGHTS,
        "role": "partners_budget_owner",
        "target_folders": ["partners"],
    }
    data: JsonObject = {
        "email": "dina@example.com",
        "suspended": False,
        "datasets": 2,
        "roles": [finance, partners],
        "together": {**RIGHTS, "datasets": 2, "target_folders": ["partners"]},
        "unread_target_folders": [],
        "hidden_policy_tags": [],
        "attributes": {},
        "row_limits": [],
        "assignments": [],
        "truncated": False,
    }
    limit = "except for metrics whose values they cannot see"
    assert f"Sets targets for: partners, {limit} (partners_budget_owner)" in (
        person_text(data).splitlines()
    )
    waits: JsonObject = {**data, "unread_target_folders": ["partners"]}
    assert (
        f"Sets targets for: partners, once they can read its data, {limit} "
        "(partners_budget_owner)"
    ) in person_text(waits).splitlines()


def test_preview_text_says_who_gains_what_who_is_told_and_who_could_do_it() -> None:
    cost: JsonObject = {
        "app": "purchasing",
        "app_label": "Purchasing",
        "permission": "change_cost",
        "label": "Change costs",
        "writes": True,
        "sensitive": True,
    }
    orders: JsonObject = {**cost, "label": "See orders", "writes": False}
    orders["sensitive"] = False
    lead: JsonObject = {"role": "lead", "label": "Supply leads"}
    person: JsonObject = {
        "id": "one",
        "name": "Ada Example",
        "email": "ada@example.com",
        "roles_added": [lead],
        "roles_removed": [],
        "opens": [cost, orders],
    }
    owner: JsonObject = {"name": None, "email": "supply@example.com"}
    told: JsonObject = {
        "app": "purchasing",
        "app_label": "Purchasing",
        "owner": owner,
        "has_account": False,
        "now": True,
    }
    data: JsonObject = {
        "people": [
            person,
            {
                **person,
                "id": None,
                "name": None,
                "email": "new@example.com",
                "opens": [],
            },
        ],
        "complete": True,
        "later": [cost],
        "told": [told, {**told, "has_account": True, "now": False}],
        "refused": {
            "code": "access.sensitive_self",
            "message": "Another administrator must make the change: Bo Example.",
            "administrators": ["Bo Example"],
            "unnamed": 0,
        },
        "suspended": None,
    }
    allowed: JsonObject = {
        "message": "It would be refused, had Bo Example not been suspended.",
        "administrators": ["Bo Example"],
        "unnamed": 0,
    }
    assert (
        preview_text({**data, "refused": None, "suspended": allowed}).splitlines()[0]
        == allowed["message"]
    )
    assert preview_text(data).splitlines() == [
        "Refused (access.sensitive_self): "
        "Another administrator must make the change: Bo Example.",
        "Ada Example <ada@example.com>: +lead",
        "  opens Purchasing: Change costs (sensitive, writes)",
        "  opens Purchasing: See orders",
        "new@example.com, once they sign in: +lead",
        "  opens nothing more in the apps",
        "Whoever signs in later and matches the rule:",
        "  opens Purchasing: Change costs (sensitive, writes)",
        "supply@example.com owns Purchasing and has no account here, "
        "so nobody is told. The audit records it.",
        "supply@example.com owns Purchasing "
        "and is told once somebody signs in with it.",
    ]
