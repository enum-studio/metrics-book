"""The budget record type: a period record whose owners come from a metric tag.

mb check refuses a listed metric without a budget: tag, a budget: tag on a
metric the type does not list, a listed metric without plan_<metric>, and a
listed metric that does not sum over days. Each refusal names the code, the
field, the measured value, the rule and a suggestion that would pass.
"""

import json
from pathlib import Path
from typing import Any

import pytest
import yaml
from writes_support import write

from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError, load_project
from metrics_book.project.owner_policies import owner_roles
from metrics_book.semantic_rules.__main__ import main
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import Problem
from metrics_book.semantic_rules.writes import check_writes

BUDGET = "records/budget.yml"
SALES = "semantic/datasets/templates/ecommerce/ecommerce_sales.dataset.aml"


def findings(root: Path) -> list[Problem]:
    return check_writes(root / "semantic", read_repo(root / "semantic"))


def budget(root: Path) -> dict[str, Any]:
    document = yaml.safe_load((root / BUDGET).read_text())
    assert isinstance(document, dict)
    return document


def budget_problems(root: Path, area: str = "budgets") -> list[Problem]:
    return [p for p in findings(root) if p.code.startswith(f"{area}.")]


def test_the_template_budget_type_passes(declared: Path) -> None:
    assert budget(declared)["attach"]["date"] == "period"
    assert budget_problems(declared) == []
    load_project(declared)


def test_a_listed_metric_without_a_budget_tag_names_the_teams_in_use(
    declared: Path,
) -> None:
    path = declared / SALES
    path.write_text(
        path.read_text().replace(
            "  @tag('budget:finance')\n  metric number_of_orders {",
            "  metric number_of_orders {",
        )
    )
    [problem] = budget_problems(declared)
    assert (problem.code, problem.field, problem.value) == (
        "budgets.no_owner_tag",
        "attach.metrics",
        "number_of_orders",
    )
    assert "@tag('budget:finance')" in problem.suggestion
    assert "finance, marketing" in problem.suggestion


def test_a_budget_tag_on_an_unlisted_metric_is_refused(declared: Path) -> None:
    document = budget(declared)
    document["attach"]["metrics"].remove("number_of_orders")
    document.get("split_by", {}).pop("number_of_orders", None)
    write(declared, BUDGET, document)
    [problem] = budget_problems(declared)
    assert (problem.code, problem.field, problem.value) == (
        "budgets.owner_tag_unlisted",
        "attach.metrics",
        "number_of_orders",
    )
    assert "Add number_of_orders to attach.metrics" in problem.suggestion


def test_a_metric_without_a_plan_metric_is_refused(declared: Path) -> None:
    path = declared / SALES
    path.write_text(
        path.read_text().replace(
            "  metric total_gross_sales_excl_vat {",
            "  @tag('budget:finance')\n  metric total_gross_sales_excl_vat {",
        )
    )
    document = budget(declared)
    document["attach"]["metrics"].append("total_gross_sales_excl_vat")
    write(declared, BUDGET, document)
    [problem] = budget_problems(declared)
    assert (problem.code, problem.field, problem.value) == (
        "budgets.no_plan_metric",
        "attach.metrics",
        "total_gross_sales_excl_vat",
    )
    assert "plan_total_gross_sales_excl_vat" in problem.suggestion
    assert "plan_variance_of_total_gross_sales_excl_vat" in problem.suggestion


def test_a_rate_is_refused_with_its_rollup_as_the_value(declared: Path) -> None:
    document = budget(declared)
    document["attach"]["metrics"].append("average_order_value_excl_vat")
    write(declared, BUDGET, document)
    by_code = {p.code: p for p in budget_problems(declared)}
    problem = by_code["budgets.not_additive"]
    assert (problem.field, problem.value) == ("attach.metrics", "ratio")
    assert "rollup:sum" in problem.rule
    assert set(by_code) == {
        "budgets.not_additive",
        "budgets.no_owner_tag",
        "budgets.no_plan_metric",
    }


@pytest.mark.parametrize(
    "change",
    [
        # A period record covers the whole metric: no dimension.
        {
            "attach": {
                "metrics": ["number_of_orders"],
                "date": "period",
                "narrow_by": [],
            }
        },
        # Grains belong to a period.
        {
            "attach": {
                "metrics": ["number_of_orders"],
                "date": "range",
                "narrow_by": [],
                "grains": ["month"],
            }
        },
        {"attach": {"metrics": ["number_of_orders"], "date": "period", "grains": []}},
        {
            "attach": {
                "metrics": ["number_of_orders"],
                "date": "period",
                "grains": ["fortnight"],
            }
        },
        # Owners come from a tag key, never from labels, and only with edit: owner.
        {"owners_from": ["label"]},
        {"owners_from": []},
        {"edit": "role", "roles": ["admin"]},
        {"owners_from": None},
    ],
)
def test_schema_refuses_a_misdeclared_period_or_owner(
    declared: Path, change: dict[str, Any]
) -> None:
    document = budget(declared)
    for key, value in change.items():
        if value is None:
            del document[key]
        else:
            document[key] = value
    write(declared, BUDGET, document)
    with pytest.raises(ProjectError):
        load_project(declared)
    assert any(p.code == "records.invalid" for p in findings(declared))


def test_a_metric_with_two_teams_budget_tags_is_refused(declared: Path) -> None:
    path = declared / SALES
    path.write_text(
        path.read_text().replace(
            "  @tag('budget:finance')\n  metric number_of_orders {",
            "  @tag('budget:finance')\n  @tag('budget:marketing')\n"
            "  metric number_of_orders {",
        )
    )
    [problem] = budget_problems(declared)
    assert (problem.code, problem.field, problem.value) == (
        "budgets.several_owner_tags",
        "attach.metrics",
        ["finance", "marketing"],
    )
    assert "@tag('budget:finance')" in problem.suggestion
    assert "@tag('budget:marketing')" in problem.suggestion


OWNERS = "access/policies/record_owners.yaml"
RECORD_TYPE = "access/policies/record_type.yaml"


def outdated(root: Path) -> list[Problem]:
    return [p for p in budget_problems(root) if p.code == "budgets.policies_outdated"]


def test_the_shipped_policies_decide_owner_writes(declared: Path) -> None:
    assert (declared / OWNERS).is_file()
    assert outdated(declared) == []


@pytest.mark.parametrize(
    ("path", "old", "new", "gap"),
    [
        # A project made before owner-edited types: no budget_owner role.
        (OWNERS, None, None, "record_owners.yaml derived role budget_owner"),
        # A service account would hold <team>_budget_owner.
        (
            OWNERS,
            "              - expr: has(P.attr.principal_kind)"
            ' && P.attr.principal_kind == "person"\n',
            "",
            'record_owners.yaml budget_owner: P.attr.principal_kind == "person"',
        ),
        # The writers rule lets the action's roles write every budget.
        (
            RECORD_TYPE,
            """              - expr: >-
                  has(R.attr.edit)
                  && !(type(R.attr.edit) == string && R.attr.edit == "owner")
""",
            "",
            'record_type.yaml writers rule: R.attr.edit == "owner" excluded',
        ),
        # No rule names the roles an allow rested on, so the api refuses all.
        (
            RECORD_TYPE,
            """      output:
        when:
          ruleActivated: '{"matched_roles": ["admin"]}'
""",
            "",
            "record_type.yaml write rule for admin with an output",
        ),
    ],
)
def test_older_policies_are_refused_for_an_owner_edited_type(
    declared: Path, path: str, old: str | None, new: str | None, gap: str
) -> None:
    file = declared / path
    if old is None:
        file.unlink()
    else:
        text = file.read_text()
        assert old in text
        file.write_text(text.replace(old, new or ""))
    [problem] = outdated(declared)
    assert (problem.path, problem.field) == (declared / BUDGET, "edit")
    assert gap in problem.value
    assert "mb access policies sync --dry-run" in problem.suggestion


def test_a_template_folder_is_not_asked_for_policies_of_its_own(
    declared: Path,
) -> None:
    # A template ships no access/policies: the project it is installed into
    # supplies them, and that project is checked with its own policies.
    (declared / OWNERS).unlink()
    (declared / "template.yml").write_text("name: ecommerce\n")
    assert outdated(declared) == []


def test_older_policies_pass_without_an_owner_edited_type(declared: Path) -> None:
    (declared / OWNERS).unlink()
    (declared / BUDGET).unlink()
    assert outdated(declared) == []


@pytest.mark.parametrize(
    "metric,dimension",
    [
        ("total_net_sales_excl_vat", "country"),
        ("number_of_orders", "channel"),
        ("total_marketing_spend_excl_vat", "channel"),
    ],
)
def test_split_uses_metric_values_breakdown_keys(
    declared: Path, metric: str, dimension: str
) -> None:
    document = budget(declared)
    document["split_by"] = {metric: [dimension]}
    write(declared, BUDGET, document)
    load_project(declared)
    assert budget_problems(declared) == []


@pytest.mark.parametrize(
    "override,allowed",
    [(None, ["channel", "country"]), ([], []), (["channel"], ["channel"])],
)
def test_split_refuses_unavailable_dimension_with_available_keys(
    declared: Path, override: list[str] | None, allowed: list[str]
) -> None:
    metric = "number_of_orders"
    document = budget(declared)
    document["split_by"] = {metric: ["country" if override is not None else "device"]}
    write(declared, BUDGET, document)
    if override is not None:
        path = "semantic/metric_values.yml"
        values = yaml.safe_load((declared / path).read_text())
        values.setdefault("metrics", {})[f"ecommerce_sales.{metric}"] = {
            "breakdowns": override
        }
        write(declared, path, values)
    [problem] = budget_problems(declared)
    assert problem.code == "budgets.split_not_a_dimension"
    assert problem.field == f"split_by.{metric}"
    assert all(key in problem.suggestion for key in allowed)
    assert problem.value == document["split_by"][metric][0]


def test_split_metric_must_be_attached(declared: Path) -> None:
    document = budget(declared)
    document["split_by"] = {"total_gross_sales_excl_vat": ["country"]}
    write(declared, BUDGET, document)
    [problem] = budget_problems(declared)
    assert (problem.code, problem.field, problem.value) == (
        "budgets.split_unlisted",
        "split_by.total_gross_sales_excl_vat",
        "total_gross_sales_excl_vat",
    )


@pytest.mark.parametrize(
    "attachment",
    [
        {"metrics": ["number_of_orders"], "date": "point", "narrow_by": []},
        {"metrics": ["number_of_orders"], "date": "range", "narrow_by": []},
    ],
)
def test_split_by_belongs_only_to_period_types(
    declared: Path, attachment: dict[str, Any]
) -> None:
    document = budget(declared)
    document["attach"] = attachment
    document["split_by"] = {"number_of_orders": ["country"]}
    write(declared, BUDGET, document)
    with pytest.raises(ProjectError):
        load_project(declared)


def test_split_keys_compile_to_the_stored_attachment_metric(declared: Path) -> None:
    import json

    document = budget(declared)
    document["attach"]["metrics"] = [
        f"ecommerce_sales.{metric}" if metric == "number_of_orders" else metric
        for metric in document["attach"]["metrics"]
    ]
    document["split_by"] = {"ecommerce_sales.number_of_orders": ["country"]}
    write(declared, BUDGET, document)
    assert budget_problems(declared) == []
    catalog = json.loads(page_catalog_json(declared))
    [record_type] = [
        value for value in catalog["record_types"] if value["name"] == "budget"
    ]
    assert record_type["split_by"] == {"number_of_orders": ["country"]}


def test_split_by_a_key_the_plan_contract_carries_passes(declared: Path) -> None:
    # country relates the plan to the countries dimension in ecommerce_sales.
    document = budget(declared)
    document["split_by"] = {"total_net_sales_excl_vat": ["country"]}
    write(declared, BUDGET, document)
    assert budget_problems(declared) == []


def split_customers_by_country(declared: Path) -> None:
    # A breakdown exists on ecommerce_customers, but its plan joins by date only.
    document = budget(declared)
    document["split_by"] = {"number_of_new_customers": ["country"]}
    write(declared, BUDGET, document)


def test_split_by_a_key_the_plan_contract_lacks_is_refused(declared: Path) -> None:
    split_customers_by_country(declared)
    [problem] = budget_problems(declared)
    assert problem.code == "budgets.split_not_in_plan"
    assert problem.path == declared / BUDGET
    assert problem.field == "split_by.number_of_new_customers"
    assert problem.value == "country"
    assert "fct_planning_base__daily_targets" in problem.rule
    assert "ecommerce_customers" in problem.rule
    assert problem.suggestion.startswith(
        "Remove split_by.number_of_new_customers; the plan contract carries no key"
    )
    assert "fct_orders_base__orders.shipping_country_code" in problem.suggestion


def test_the_refusal_lists_the_keys_the_plan_does_carry(declared: Path) -> None:
    # Drop the channel relationship so country is the one key left.
    path = declared / SALES
    text = path.read_text()
    line = next(
        row
        for row in text.splitlines()
        if "fct_planning_base__daily_targets.channel >" in row
    )
    path.write_text(text.replace(line + "\n", ""))
    document = budget(declared)
    document["split_by"] = {"number_of_orders": ["channel"]}
    write(declared, BUDGET, document)
    [problem] = budget_problems(declared)
    assert problem.code == "budgets.split_not_in_plan"
    assert problem.value == "channel"
    assert problem.suggestion == "Use one of: country."

    document["split_by"] = {"number_of_orders": ["country"]}
    write(declared, BUDGET, document)
    assert budget_problems(declared) == []


def test_the_refusal_is_reported_as_json(
    declared: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    split_customers_by_country(declared)
    assert main([str(declared / "semantic")]) == 1
    reported = [
        json.loads(line)
        for line in capsys.readouterr().out.splitlines()
        if line.startswith("{")
    ]
    [refusal] = [
        row for row in reported if row.get("code") == "budgets.split_not_in_plan"
    ]
    assert refusal["field"] == "split_by.number_of_new_customers"
    assert refusal["value"] == "country"
    assert refusal["rule"]
    assert refusal["suggestion"]


def hold_orders_in_a_second_dataset(declared: Path, country: str) -> None:
    """A second dataset holds number_of_orders and binds country to `country`."""
    path = (
        declared
        / "semantic/datasets/templates/ecommerce/ecommerce_sales_copy.dataset.aml"
    )
    path.write_text(
        "Dataset ecommerce_sales_copy {\n"
        "  data_source_name: 'serve'\n"
        "  models: [fct_orders_base__orders]\n"
        "  relationships: []\n\n"
        "  @tag('rollup:sum')\n"
        "  @tag('budget:finance')\n"
        "  metric number_of_orders {\n"
        "    type: 'number'\n"
        "    definition: @aql fct_orders_base__orders.number_of_orders ;;\n"
        "  }\n"
        "}\n"
    )
    values_path = declared / "semantic/metric_values.yml"
    values = yaml.safe_load(values_path.read_text())
    values["datasets"]["ecommerce_sales_copy"] = {
        "date": "dim_ecommerce_high_level__dates.calendar_date",
        "breakdowns": {"country": country},
    }
    write(declared, "semantic/metric_values.yml", values)


def test_a_split_key_bound_to_two_fields_is_refused(declared: Path) -> None:
    hold_orders_in_a_second_dataset(declared, "fct_orders_base__orders.region")
    document = budget(declared)
    document["split_by"] = {"number_of_orders": ["country"]}
    write(declared, BUDGET, document)
    problems = budget_problems(declared)
    assert [p.code for p in problems] == ["budgets.split_binding_conflict"]
    [problem] = problems
    assert problem.code == "budgets.split_binding_conflict"
    assert problem.path == declared / BUDGET
    assert problem.field == "split_by.number_of_orders"
    assert problem.value == (
        "dim_ecommerce_high_level__countries.shipping_country_code, "
        "fct_orders_base__orders.region"
    )
    assert "one field in every dataset" in problem.rule
    assert "number_of_orders" in problem.suggestion


def test_a_split_key_bound_to_the_same_field_in_every_dataset_passes(
    declared: Path,
) -> None:
    hold_orders_in_a_second_dataset(
        declared, "dim_ecommerce_high_level__countries.shipping_country_code"
    )
    document = budget(declared)
    document["split_by"] = {"number_of_orders": ["country"]}
    write(declared, BUDGET, document)
    # The bare copy has no plan contract, another refusal; this proves the binding only.
    codes = [problem.code for problem in budget_problems(declared)]
    assert "budgets.split_binding_conflict" not in codes


def by_folder(root: Path) -> None:
    """Every metric takes a target, set by the roles on its catalog folder."""
    document = budget(root)
    document["attach"]["metrics"] = "any"
    document["owners_from"] = ["domain"]
    document.pop("split_by", None)
    write(root, BUDGET, document)


def test_any_metric_takes_a_target_owned_by_its_folder(declared: Path) -> None:
    by_folder(declared)
    assert budget_problems(declared) == []
    load_project(declared)


def test_the_build_writes_out_the_metrics_any_names(declared: Path) -> None:
    by_folder(declared)
    catalog = json.loads(page_catalog_json(declared))
    [compiled] = [t for t in catalog["record_types"] if t["name"] == "budget"]
    listed = compiled["attach"]["metrics"]
    names = [each["metric"] for each in listed]
    shown = {
        field.name: field.hidden
        for block in read_repo(declared / "semantic")
        if block.kind == "dataset"
        for field in block.fields
        if field.kind == "metric"
    }
    # A ratio takes a target too; a plan and a hidden metric take none.
    assert {"average_order_value_excl_vat", "number_of_orders"} <= set(names)
    assert all(not shown[name] and not name.startswith("plan_") for name in names)
    assert len(names) == len(set(names))


def test_a_folder_owner_needs_policies_that_match_folders(declared: Path) -> None:
    # Policies from before folder roles match a team by its whole name, so a
    # folder's role would set nothing: the check says so.
    by_folder(declared)
    for path in (OWNERS, RECORD_TYPE):
        file = declared / path
        text = file.read_text()
        assert '.replace(".", "__")' in text
        file.write_text(
            text.replace('.replace(".", "__")', "").replace(
                'role.endsWith("_budget_owner")',
                'tag.substring(size(key) + 1) + "_budget_owner" in P.roles',
            )
        )
    [problem] = outdated(declared)
    assert 'record_owners.yaml budget_owner: .replace(".", "__")' in problem.value
    assert 'record_type.yaml budget_owner output: .replace(".", "__")' in problem.value
    # The same policies decide a team's flat tag, as they did.
    document = budget(declared)
    document["owners_from"] = ["budget"]
    write(declared, BUDGET, document)
    assert outdated(declared) == []


@pytest.mark.parametrize(
    "team", ["sales__orders", "sales_.orders", "sales..orders", "sales.", "Sales.a"]
)
def test_a_folder_whose_role_could_be_another_folders_is_refused(
    declared: Path, team: str
) -> None:
    path = declared / SALES
    text = path.read_text()
    old = "  @tag('budget:finance')\n  metric number_of_orders {"
    assert old in text
    path.write_text(text.replace(old, old.replace("finance", team)))
    [problem] = budget_problems(declared)
    assert (problem.code, problem.field, problem.value) == (
        "budgets.owner_tag_invalid",
        "owners_from",
        team,
    )
    assert "@tag('budget:sales.orders')" in problem.suggestion
    assert owner_roles(team) == []


def test_a_folders_roles_run_from_the_top_folder_to_its_own() -> None:
    assert owner_roles("sales.orders.returns") == [
        "sales_budget_owner",
        "sales__orders_budget_owner",
        "sales__orders__returns_budget_owner",
    ]
    assert owner_roles("sales_ops") == ["sales_ops_budget_owner"]


def owned_action(root: Path, name: str = "set_budget", **keys: object) -> None:
    path = root / "actions/set_budget.yml"
    document = yaml.safe_load(path.read_text())
    document.pop("owners", None)
    document |= keys
    (root / f"actions/{name}.yml").write_text(yaml.safe_dump(document))


def action_roles(root: Path) -> dict[str, list[str]]:
    actions = json.loads(page_catalog_json(root))["actions"]
    assert not any("owners" in action for action in actions)
    return {action["name"]: action["roles"] for action in actions}


def test_owners_true_lets_every_owner_role_run_the_action(declared: Path) -> None:
    # An owner holds a role no action file names, so the file names the owners.
    def roles() -> list[str]:
        return action_roles(declared)["set_budget"]

    listed = ["admin"]
    assert roles() == ["admin", "finance_budget_owner", "marketing_budget_owner"]
    by_folder(declared)
    assert budget_problems(declared) == []
    path = declared / SALES
    text = path.read_text()
    old = "  @tag('domain:sales.orders')"
    assert old in text
    path.write_text(text.replace(old, "  @tag('domain:sales.orders.returns')", 1))
    added = roles()
    assert added[: len(listed)] == listed
    assert {
        "sales_budget_owner",
        "sales__orders_budget_owner",
        "sales__orders__returns_budget_owner",
    } <= set(added)
    assert all(role.endswith("_budget_owner") for role in added[1:])
    assert len(added) == len(set(added))


def test_an_action_runs_for_the_roles_it_names_and_nobody_else(declared: Path) -> None:
    # A project closes its targets, or keeps an approval, by naming admin alone;
    # an action on the same type that names the owners must not open it.
    by_folder(declared)
    owned_action(declared, "approve_budget", roles=["admin"])
    owned_action(declared, "freeze_budget", roles=["admin"], owners=False)
    owned_action(declared, owners=False)
    before = action_roles(declared)
    owned_action(declared, owners=True)
    after = action_roles(declared)
    assert after["approve_budget"] == after["freeze_budget"] == ["admin"]
    assert {name for name in before if before[name] != after[name]} == {"set_budget"}


def test_owners_true_needs_a_type_its_owners_edit(declared: Path) -> None:
    path = declared / "actions/add_order_note.yml"
    path.write_text(yaml.safe_dump(yaml.safe_load(path.read_text()) | {"owners": True}))
    found = [p.code for p in budget_problems(declared, "actions")]
    assert found == ["actions.owners_not_owned"]


def test_a_connection_action_has_no_owners_to_open_it_to(declared: Path) -> None:
    path = declared / "actions/add_order_note.yml"
    document = yaml.safe_load(path.read_text()) | {
        "owners": True,
        "target": {"connection": "crm", "operation": "create_task"},
    }
    path.write_text(yaml.safe_dump(document))
    found = [p.code for p in budget_problems(declared, "actions")]
    assert "actions.owners_not_owned" in found


def test_an_owner_role_no_action_names_is_a_warning(declared: Path) -> None:
    path = declared / "actions/set_budget.yml"
    document = yaml.safe_load(path.read_text())
    del document["owners"]
    roles = ["admin", "finance_budget_owner"]
    path.write_text(yaml.safe_dump(document | {"roles": roles}))
    [problem] = budget_problems(declared)
    assert (problem.code, problem.severity, problem.value) == (
        "budgets.owner_cannot_run",
        "warning",
        ["marketing_budget_owner"],
    )
    # An approval beside it neither takes the blame nor hides the gap.
    for keys in ({}, {"owners": False}, {"roles": ["marketing_budget_owner"]}):
        approval = document | {"roles": ["admin"]} | keys
        (declared / "actions/approve_budget.yml").write_text(yaml.safe_dump(approval))
        [problem] = budget_problems(declared)
        assert problem.path.name == "set_budget.yml"
    (declared / "actions/approve_budget.yml").unlink()
    # Saying so closes the action on purpose.
    path.write_text(yaml.safe_dump(document | {"roles": roles, "owners": False}))
    assert budget_problems(declared) == []


def test_a_listed_type_may_take_its_owners_from_the_folder(declared: Path) -> None:
    # Every metric carries a domain: tag, so an unlisted one is no mistake.
    document = budget(declared)
    document["owners_from"] = ["domain"]
    write(declared, BUDGET, document)
    assert budget_problems(declared) == []


def test_any_lets_a_metric_without_a_plan_split(declared: Path) -> None:
    by_folder(declared)
    document = budget(declared)
    document["split_by"] = {"average_number_of_orders_per_customer": ["country"]}
    write(declared, BUDGET, document)
    assert budget_problems(declared) == []


def test_any_still_asks_a_plan_to_carry_the_split(declared: Path) -> None:
    by_folder(declared)
    split_customers_by_country(declared)
    codes = [problem.code for problem in budget_problems(declared)]
    assert codes == ["budgets.split_not_in_plan"]


def test_a_flat_team_keeps_its_spelling_under_the_policies_that_read_it(
    declared: Path,
) -> None:
    # A project made before folder roles keeps its policies, which match
    # ops__emea by its whole name: an upgrade alone refuses nothing it passed.
    path = declared / SALES
    text = path.read_text()
    old = "  @tag('budget:finance')\n  metric number_of_orders {"
    path.write_text(text.replace(old, old.replace("finance", "ops__emea")))
    assert [p.code for p in budget_problems(declared)] == ["budgets.owner_tag_invalid"]
    for name in (OWNERS, RECORD_TYPE):
        file = declared / name
        file.write_text(
            file.read_text()
            .replace('.replace(".", "__")', "")
            .replace(
                'role.endsWith("_budget_owner")',
                'tag.substring(size(key) + 1) + "_budget_owner" in P.roles',
            )
        )
    assert budget_problems(declared) == []
