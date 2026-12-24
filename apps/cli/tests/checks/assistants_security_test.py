"""mb check holds a project's ceiling on assistants to what it can really do
(docs/specs/2026-12-23-what-an-assistant-may-do.md)."""

import json
import re
from pathlib import Path

import pytest

from metrics_book.checks.assistants import KINDS, assistant_findings, main
from metrics_book.checks.registry import checks_for
from metrics_book.output import codes

POLICY = "access/policies/assistant.yaml"
NAMED = 'R.attr.kind == "metric" && R.attr.name == "{}"'


def deny(condition: str, actions: str = "look", effect: str = "EFFECT_DENY") -> str:
    return (
        f"    - actions: [{actions}]\n      effect: {effect}\n      roles: ['*']\n"
        f"      condition:\n        match:\n          expr: >-\n"
        f"            {condition}\n"
    )


def rule(root: Path, text: str) -> list[dict[str, object]]:
    path = root / POLICY
    path.write_text(path.read_text() + text)
    return assistant_findings(root)


def test_the_shipped_policy_has_nothing_to_say(sample_project: Path) -> None:
    assert assistant_findings(sample_project) == []
    assert main([str(sample_project / "stack.yml")]) == 0


@pytest.mark.parametrize(
    "change",
    [
        None,
        ("version: default", "version: draft"),
        ("version: default", "version: default\n  scope: support"),
        ("resource: assistant", "resource: assistants"),
    ],
)
def test_a_project_without_the_policy_is_refused_and_told_what_to_do(
    sample_project: Path,
    capsys: pytest.CaptureFixture[str],
    change: tuple[str, str] | None,
) -> None:
    path = sample_project / POLICY
    text = path.read_text()
    path.unlink()
    if change is not None:
        path.write_text(text.replace(*change))
    assert main([str(sample_project / "stack.yml")]) == 1
    (finding,) = map(json.loads, capsys.readouterr().out.splitlines())
    assert finding["code"] == codes.ASSISTANTS_POLICIES_OUTDATED
    assert finding["value"] == "assistant.yaml"
    if change is None:
        assert "mb upgrade" in finding["suggestion"]
        assert "mb access policies sync" in finding["suggestion"]
    else:
        assert "version: default" in finding["suggestion"]


def test_the_policy_may_stand_in_a_file_of_any_name(sample_project: Path) -> None:
    folder = sample_project / "access/policies/people"
    folder.mkdir()
    (sample_project / POLICY).rename(folder / "agents.yaml")
    assert assistant_findings(sample_project) == []


def test_every_change_to_a_project_asks_for_it(sample_project: Path) -> None:
    for name in ("stack.yml", "transform/models/new.sql", "access/apps.yml"):
        selected = checks_for([sample_project / name], all=False)
        assert "assistants" in {check.name for check in selected}, name
    assert next(c for c in selected if c.name == "assistants").required


@pytest.mark.parametrize(
    "condition",
    [
        NAMED.format("total_net_sales_excl_vat"),
        NAMED.format("ecommerce_sales.total_net_sales_excl_vat"),
        'R.id == "metric:ecommerce_sales.total_net_sales_excl_vat:look"'
        ' || R.attr.name == "ecommerce_sales.total_net_sales_excl_vat"',
        "request.resource.attr['name'] in ['total_net_sales_excl_vat']",
    ],
)
def test_a_metric_withheld_by_name_is_refused_with_its_columns(
    sample_project: Path, condition: str
) -> None:
    found = rule(sample_project, deny(condition))
    finding = next(f for f in found if "total_net_sales" in str(f["value"]))
    assert finding["code"] == codes.ASSISTANTS_METRIC_BY_NAME
    assert "severity" not in finding
    assert finding["field"] == "resourcePolicy.rules.1.condition"
    text = (sample_project / POLICY).read_text().splitlines()
    assert "condition:" in text[int(str(finding["line"])) - 1]
    suggestion = str(finding["suggestion"])
    assert re.search(r"Give \w+\.\w+", suggestion), suggestion
    assert 'R.attr.kind == "policy_tag"' in suggestion


def test_a_metric_the_project_lacks_is_refused_as_well(sample_project: Path) -> None:
    (finding,) = rule(sample_project, deny(NAMED.format("margin")))
    assert (finding["code"], finding["value"]) == (
        codes.ASSISTANTS_METRIC_BY_NAME,
        "margin",
    )


def test_a_name_kept_in_a_variable_is_read(sample_project: Path) -> None:
    path = sample_project / POLICY
    path.write_text(
        path.read_text().replace(
            "  rules:",
            "  variables:\n    local:\n"
            "      withheld: R.attr.name == 'total_net_sales_excl_vat'\n  rules:",
        )
    )
    found = rule(sample_project, deny("V.withheld"))
    assert [f["code"] for f in found] == [codes.ASSISTANTS_METRIC_BY_NAME]


@pytest.mark.parametrize(
    "text",
    [
        deny('R.attr.kind == "policy_tag" && R.attr.name == "margin"'),
        deny('R.attr.kind == "dataset" && R.attr.name == "ecommerce_sales"'),
        deny('R.attr.name == "ecommerce_sales"'),
        deny('R.attr.app == "payroll"', "look, ask"),
        deny('R.attr.action == "remove_order"', "look, ask"),
        deny('R.attr.kind == "record_type" && R.attr.name == "budget"', "ask"),
        # Who owns a metric is a change to it, and no number.
        deny(NAMED.format("total_net_sales_excl_vat"), "ask"),
        "    - {actions: [ask], effect: EFFECT_DENY, roles: ['*'], condition: "
        "{match: {expr: '\"support\" in P.roles'}}}\n",
    ],
)
def test_the_rules_of_the_spec_pass(sample_project: Path, text: str) -> None:
    assert rule(sample_project, text) == []


@pytest.mark.parametrize(
    ("condition", "value", "instead"),
    [
        (
            'R.attr.kind == "action" && R.attr.name == "approve_order"',
            "action",
            'R.attr.action == "<name>"',
        ),
        (
            "R.attr['does'] == 'delete' && 'action' == request.resource.attr.kind",
            "action",
            'R.attr.action != ""',
        ),
        ('R.attr.kind in ["action", "sync"]', "action", "R.attr.action"),
        ('R.attr.kind == "recordtype"', "recordtype", "record_type"),
        ('R.id == "record_type:budget:write"', "R.id", "R.attr.kind"),
        ('R.attr.kind.startsWith("act")', "R.attr.kind", 'R.attr.kind == "<kind>"'),
        ('R.attr.kind == "app" && R.attr.name == "desk"', "ask", "R.attr.app"),
        ('R.attr.kind in ["page", "dataset"]', "ask", "actions: [look]"),
    ],
)
def test_a_deny_the_api_never_asks_about_is_refused(
    sample_project: Path, condition: str, value: str, instead: str
) -> None:
    (finding,) = rule(sample_project, deny(condition, "ask"))
    assert (finding["code"], finding["value"]) == (codes.ASSISTANTS_NEVER_ASKED, value)
    assert "severity" not in finding
    assert instead in str(finding["suggestion"])


@pytest.mark.parametrize(
    "condition",
    [
        'R.attr.name == "approve_order"',
        'R.attr.kind == "app_permission" && R.attr.name == "approve_order"',
        'R.attr.kind in ["action", "app_permission"] && R.attr.name == "approve_order"',
    ],
)
def test_a_deny_on_the_name_of_an_apps_action_is_refused(
    sample_project: Path, condition: str
) -> None:
    (sample_project / "actions/approve_order.yml").write_text(
        "target: {app: purchasing, operation: approve_order}\n"
    )
    (finding,) = rule(sample_project, deny(condition, "ask"))
    assert (finding["code"], finding["value"]) == (
        codes.ASSISTANTS_NEVER_ASKED,
        "approve_order",
    )
    assert 'R.attr.action == "approve_order"' in str(finding["suggestion"])


def test_a_name_an_app_action_shares_with_a_record_type_passes(
    sample_project: Path,
) -> None:
    (sample_project / "actions/budget.yml").write_text(
        "target: {app: purchasing, operation: budget}\n"
    )
    condition = 'R.attr.kind == "record_type" && R.attr.name == "budget"'
    assert rule(sample_project, deny(condition, "ask")) == []


def test_a_kind_kept_in_a_variable_is_read(sample_project: Path) -> None:
    path = sample_project / POLICY
    path.write_text(
        path.read_text().replace(
            "  rules:",
            "  variables:\n    local:\n"
            "      pressed: R.attr.kind == 'action'\n  rules:",
        )
    )
    (finding,) = rule(sample_project, deny("V.pressed", "ask"))
    assert finding["code"] == codes.ASSISTANTS_NEVER_ASKED


@pytest.mark.parametrize(
    "condition",
    [
        'R.attr["action"] == "remove_order" && R.attr.kind == "record_type"',
        'R.attr.action != "" && R.attr.does == "delete"',
        'R.attr.kind in ["action", "app_permission"]',
    ],
)
def test_a_deny_that_holds_for_every_action_passes(
    sample_project: Path, condition: str
) -> None:
    assert rule(sample_project, deny(condition, "ask")) == []


@pytest.mark.parametrize(
    "text",
    [
        "    - {actions: [look], effect: EFFECT_ALLOW, roles: [support]}\n",
        "    - {actions: ['*'], effect: EFFECT_ALLOW, roles: ['*']}\n",
        deny('R.attr.app == "payroll"', "look, ask", "EFFECT_ALLOW"),
    ],
)
def test_an_allow_the_default_covers_is_warned_about(
    sample_project: Path, capsys: pytest.CaptureFixture[str], text: str
) -> None:
    (finding,) = rule(sample_project, text)
    assert finding["code"] == codes.ASSISTANTS_ALLOW_WITHOUT_EFFECT
    assert finding["severity"] == "warning"
    assert finding["field"] == "resourcePolicy.rules.1.effect"
    assert "EFFECT_DENY" in str(finding["suggestion"])
    assert main([str(sample_project / "stack.yml")]) == 0
    assert codes.ASSISTANTS_ALLOW_WITHOUT_EFFECT in capsys.readouterr().out


def test_allows_that_stand_in_for_the_default_are_not(sample_project: Path) -> None:
    path = sample_project / POLICY
    path.write_text(
        path.read_text().replace("- actions: [look, ask]", "- actions: [look]")
    )
    text = "    - {actions: [ask], effect: EFFECT_ALLOW, roles: [buyer]}\n"
    assert rule(sample_project, text) == []


@pytest.mark.parametrize(
    ("condition", "value"),
    [
        ('R.attr.client == "claude"', "claude"),
        ("'claude' != request.resource.attr.client", "claude"),
        ('!(R.attr.client in ["portal", "claude"])', "claude"),
        ('R.attr["client"] == "claude"', "claude"),
        ('R.attr.client == "mb"', "mb"),
        ('R.attr.client.startsWith("por")', 'R.attr.client.startsWith("por")'),
        ("R.attr.client in P.attr.clients", "R.attr.client in P.attr.clients"),
        ('R.attr.client == "por" + "tal"', 'R.attr.client == "por" + "tal"'),
    ],
)
def test_a_client_nobody_registered_is_refused(
    sample_project: Path, condition: str, value: str
) -> None:
    declare(sample_project)
    (finding,) = rule(sample_project, deny(condition))
    assert (finding["code"], finding["value"]) == (
        codes.ASSISTANTS_CLIENT_UNPROVEN,
        value,
    )
    assert "severity" not in finding
    assert '"portal"' in str(finding["suggestion"])


@pytest.mark.parametrize(
    "condition",
    [
        'R.attr.client == "portal"',
        'R.attr.client != "portal"',
        'R.attr.client in ["portal", ""]',
        'R.attr.client == ""',
    ],
)
def test_a_declared_client_and_all_the_others_pass(
    sample_project: Path, condition: str
) -> None:
    declare(sample_project)
    assert rule(sample_project, deny(condition)) == []


def declare(root: Path) -> None:
    (root / "access/apps.yml").write_text(
        "apps:\n  - name: portal\n"
        "    redirect_uris: [https://portal.example.com/callback]\n"
        "    scopes: [metrics:read]\n"
    )


def test_it_knows_the_kinds_the_api_asks_about(repo_root: Path) -> None:
    source = (repo_root / "apps/api/src/access/assistant-ceiling.ts").read_text()
    levels = source.split("export const LEVELS", 1)[1].split("\n};", 1)[0]
    # `action` and `app_permission` work theirs out, so either may be asked.
    blocks = re.findall(r"^  (\w+): \{(.*?)\n?(?:  )?\},$", levels, re.M | re.S)
    assert {
        kind: frozenset(re.findall(r'"(look|ask)"', body)) or {"look", "ask"}
        for kind, body in blocks
    } == KINDS


@pytest.mark.parametrize(
    ("who", "condition"),
    [
        ("roles: [support]", '"support" in P.roles'),
        ("roles: [support, sales]", '"support" in P.roles || "sales" in P.roles'),
        ("derivedRoles: [desk]", '"support" in P.roles'),
    ],
)
def test_a_deny_for_a_named_role_is_refused_with_the_rule_to_write(
    sample_project: Path, who: str, condition: str
) -> None:
    (sample_project / "access/policies/desk.yaml").write_text(
        "apiVersion: api.cerbos.dev/v1\nderivedRoles:\n  name: desk_roles\n"
        "  definitions:\n    - {name: desk, parentRoles: [support]}\n"
    )
    text = f"    - {{actions: [ask], effect: EFFECT_DENY, {who}}}\n"
    (finding,) = rule(sample_project, text)
    assert finding["code"] == codes.ASSISTANTS_DENY_BY_ROLE
    assert "severity" not in finding
    written = json.loads(str(finding["suggestion"]).split("as: ", 1)[1])
    assert written == {
        "actions": ["ask"],
        "effect": "EFFECT_DENY",
        "roles": ["*"],
        "condition": {"match": {"expr": condition}},
    }


def test_a_rewritten_rule_keeps_its_condition_and_passes(sample_project: Path) -> None:
    text = deny('R.attr.app == "payroll"').replace("['*']", "[support]")
    path = sample_project / POLICY
    shipped = path.read_text()
    (finding,) = rule(sample_project, text)
    written = str(finding["suggestion"]).split("as: ", 1)[1]
    assert written.count('"expr"') == 2
    path.write_text(f"{shipped}    - {written}\n")
    assert assistant_findings(sample_project) == []


@pytest.mark.parametrize(
    "condition",
    [
        'R.attr.kind != "dataset" && R.attr.name == "total_net_sales_excl_vat"',
        '!(R.attr.kind == "page") && R.attr.name == "total_net_sales_excl_vat"',
    ],
)
def test_a_metric_named_beside_a_kind_it_excludes_is_found(
    sample_project: Path, condition: str
) -> None:
    (finding,) = rule(sample_project, deny(condition))
    assert finding["code"] == codes.ASSISTANTS_METRIC_BY_NAME
