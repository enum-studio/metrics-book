import json
import subprocess
import sys
from pathlib import Path

import pytest
import testkit
import yaml
from typer.testing import CliRunner

from metrics_book.checks.project_files import project_of
from metrics_book.checks.semantic import is_semantic_input
from metrics_book.cli import app
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError, load_project
from metrics_book.project.app_files import app_file_problems, load_app_files
from metrics_book.project.pages import block_catalog, load_pages, load_shell
from metrics_book.semantic_rules.__main__ import main
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.rules import Problem

BLOCKS = {
    "kpi_tiles",
    "trend",
    "table",
    "notice",
    "alerts",
    "records",
    "prose",
    "equation",
    "bridge",
    "drivers",
    "areas",
    "metrics",
    "metric_card",
    "naming",
    "glossary",
    "metric_list",
    "statement",
    "map",
    "pivot",
    "profit_and_loss",
    "waterfall",
    "custom",
    "app",
}


def write_page(root: Path, blocks: list[dict[str, object]]) -> Path:
    path = root / "pages/partners/overview.yml"
    document = {
        "page": "Partners overview",
        "filters": ["period"],
        "sections": [{"blocks": blocks}],
    }
    path.write_text(yaml.safe_dump(document))
    return path


@pytest.mark.parametrize("setting", [True, False, "yes"])
def test_kpi_tiles_accept_boolean_query_together(
    page_project: Path, setting: bool | str
) -> None:
    write_page(
        page_project,
        [{"kpi_tiles": {"metrics": ["number_of_partners"], "query_together": setting}}],
    )
    if isinstance(setting, bool):
        assert findings(page_project) == []
    else:
        with pytest.raises(ProjectError, match=r"pages/partners/overview\.yml"):
            load_pages(page_project)


def findings(root: Path) -> list[Problem]:
    return check_pages(root / "semantic", read_repo(root / "semantic"))


def test_partner_dashboard_and_catalog_examples_pass(pivot_project: Path) -> None:
    (pivot_project / "blocks").mkdir(exist_ok=True)
    (pivot_project / "blocks/step_chart.js").write_text(
        "document.body.textContent = 'Chart';"
    )
    (pivot_project / "semantic/models/stock.aml").write_text(
        "Model inventory { dimension day { type: 'date' } }\n"
        "Dataset stock { models: [inventory] "
        "metric closing_stock { type: 'number' } "
        "metric units_received { type: 'number' } "
        "metric units_sold { type: 'number' } }"
    )
    (pivot_project / "semantic/metric_values.yml").write_text(
        "datasets:\n  sales:\n    date: partners.joined_date\n"
        "  stock:\n    date: inventory.day\n"
    )
    (pivot_project / "apps").mkdir()
    (pivot_project / "apps/purchasing.yml").write_text(
        yaml.safe_dump(
            {
                "label": "Purchasing",
                "owner": "supply@example.com",
                "contract": "trial-1",
                "origin": "https://purchasing.example.com",
                "permissions": {
                    "see_orders": {"label": "See orders", "roles": ["viewer"]}
                },
                "screens": {
                    "orders": {
                        "label": "Orders",
                        "path": "/orders",
                        "permission": "see_orders",
                    }
                },
                "views": {
                    "order_timeline": {
                        "path": "/views/timeline",
                        "permission": "see_orders",
                    }
                },
            }
        )
    )
    catalog = block_catalog()
    assert set(catalog) == BLOCKS
    write_page(
        pivot_project,
        [{name: schema["examples"][0]} for name, schema in catalog.items()],
    )
    load_project(pivot_project)
    assert findings(pivot_project) == []
    pages = load_pages(pivot_project)
    assert [(page.path, page.title, page.kind, page.parameter) for page in pages] == [
        ("partners/[partner]", "Partner", "dashboard", "partner"),
        ("partners/overview", "Partners overview", "dashboard", None),
    ]
    shell = load_shell(pivot_project)
    assert shell == yaml.safe_load((pivot_project / "shell.yml").read_text())


@pytest.mark.parametrize("component", ["__pycache__", ".git", "foo.key"])
def test_page_loader_ignores_digest_excluded_components(
    page_project: Path, component: str
) -> None:
    before = load_pages(page_project)
    path = page_project / "pages" / component / "unchecked.yml"
    path.parent.mkdir()
    path.write_text("page: Unchecked\nsections: []\n")
    assert load_pages(page_project) == before
    assert findings(page_project) == []


def test_example_pages_keep_their_paths_and_documents(tmp_path: Path) -> None:
    root = testkit.example(tmp_path / "project")
    loaded = load_pages(root)
    assert {page.path for page in loaded} == {
        "guides/how-the-shop-makes-money",
        "guides/how-we-work-here",
        "guides/reading-a-metric-name",
        "management/acquisition",
        "management/area/[city]",
        "management/areas",
        "management/funnel",
        "management/overview",
        "management/profit",
        "management/profit/by-market",
        "management/retention",
        "operations/[order]",
        "operations/city/[city]",
        "operations/city/[city]/orders",
        "operations/deliveries",
        "operations/follow-ups",
        "operations/orders",
        "operations/performance",
        "products/[product]",
        "products/inventory",
        "products/merchandising",
        "products/overview",
        "products/reorder",
    }
    for page in loaded:
        assert page.document == yaml.safe_load(
            (root / "pages" / f"{page.path}.yml").read_text()
        )


@pytest.mark.parametrize("dangling", [False, True])
def test_linked_page_has_a_structured_input_refusal(
    page_project: Path, dangling: bool
) -> None:
    path = page_project / "pages/x.yml"
    path.symlink_to("missing.yml" if dangling else "partners/overview.yml")
    with pytest.raises(RefusalError) as refused:
        load_pages(page_project)
    assert refused.value.refusals[0].code == "project.input_type"
    assert refused.value.refusals[0].field == "pages/x.yml"
    result = subprocess.run(
        [sys.executable, "-I", "-m", "metrics_book.semantic_rules", str(path)],
        capture_output=True,
        text=True,
        check=False,
        timeout=30,
    )
    assert result.returncode == 1, result.stderr
    assert "Traceback" not in result.stderr
    finding = json.loads(result.stdout)
    assert finding["code"] == "project.input_type"
    assert finding["field"] == "pages/x.yml"
    assert finding["file"] == str(path)


@pytest.mark.parametrize(
    "folder,name,block,code",
    [
        (
            "records",
            "partner_note",
            {"records": {"type": "partner_note"}},
            "pages.unknown_record_type",
        ),
        (
            "actions",
            "add_note",
            {"table": {"rows": "partners.partner", "actions": ["add_note"]}},
            "pages.unknown_action",
        ),
        (
            "alerts",
            "partner_alerts",
            {"alerts": {"rules": ["partner_alerts"]}},
            "pages.unknown_alert_rule",
        ),
    ],
)
def test_page_references_use_only_selected_write_definitions(
    page_project: Path, folder: str, name: str, block: dict[str, object], code: str
) -> None:
    write_page(page_project, [block])
    assert findings(page_project) == []
    source = page_project / folder / f"{name}.yml"
    nested = page_project / folder / "nested"
    nested.mkdir()
    source.rename(nested / source.name)
    assert any(problem.code == code for problem in findings(page_project))
    (nested / source.name).rename(source)
    assert findings(page_project) == []


@pytest.mark.parametrize("name", ["table", "custom"])
def test_a_page_block_offers_no_action_that_only_an_apps_page_takes(
    page_project: Path, name: str
) -> None:
    # A script no block names is a finding of its own.
    if name == "custom":
        (page_project / "blocks").mkdir(exist_ok=True)
        (page_project / "blocks/step_chart.js").write_text(
            "document.body.textContent = 'Chart';"
        )
    (page_project / "actions/approve_order.yml").write_text(
        "target: {app: purchasing, operation: approve_order}\n"
    )
    block = (
        {"rows": "partners.partner"}
        if name == "table"
        else {"script": "step_chart", "datasets": ["sales"]}
    )
    write_page(page_project, [{name: {**block, "actions": ["add_note"]}}])
    assert findings(page_project) == []
    write_page(page_project, [{name: {**block, "actions": ["approve_order"]}}])
    (problem,) = findings(page_project)
    assert (problem.code, problem.value) == ("pages.app_action", "approve_order")
    if name == "custom":
        assert "only a page's table" in str(problem.rule)
        assert "mb.action" in str(problem.suggestion)
        assert "mb actions run" in str(problem.suggestion)
    else:
        # The app's own file would say what its rows are about, and there is none.
        assert "nothing says what a row's key is" in str(problem.rule)


CREATE = """
label: Create partner
does: create
fields: [{name: title, type: text, max: 200}]
target: {connection: shop, operation: create_partner}
unscoped: Anyone with the role may add one.
roles: [admin]
"""


def test_a_page_and_a_records_block_offer_only_actions_that_start_from_nothing(
    page_project: Path,
) -> None:
    (page_project / "actions/create_partner.yml").write_text(CREATE)
    (page_project / "actions/look_up.yml").write_text(
        CREATE.replace("does: create", "does: read")
    )
    (page_project / "actions/look_at_partner.yml").write_text(
        CREATE.replace("does: create", "does: read\nentity: partners.partner")
    )
    page = page_project / "pages/partners/overview.yml"

    def offered(on_page: list[str], in_block: list[str]) -> list[Problem]:
        write_page(
            page_project, [{"records": {"type": "partner_note", "actions": in_block}}]
        )
        page.write_text(f"actions: [{', '.join(on_page)}]\n{page.read_text()}")
        return findings(page_project)

    own = ["create_partner", "look_up"]
    assert offered(own, own) == []
    wrong = offered(["look_at_partner", "add_note"], ["look_at_partner", "add_note"])
    assert [(each.code, each.value) for each in wrong] == [
        ("pages.action_needs_row", "look_at_partner"),
        ("pages.action_needs_row", "add_note"),
    ] * 2
    assert "under actions of a table whose rows are partners.partner" in str(
        wrong[0].suggestion
    )
    # The block offers the actions on its own record type without being told.
    assert wrong[3].suggestion == "Remove add_note: the block offers it already"
    (unknown,) = offered(["create_partnr"], own)
    assert (unknown.code, unknown.suggestion) == (
        "pages.unknown_action",
        "create_partner",
    )


def test_an_action_of_an_app_is_no_page_action(page_project: Path) -> None:
    (page_project / "actions/approve_order.yml").write_text(
        "target: {app: purchasing, operation: approve_order}\n"
    )
    write_page(page_project, [{"records": {"type": "partner_note"}}])
    page = page_project / "pages/partners/overview.yml"
    page.write_text(f"actions: [approve_order]\n{page.read_text()}")
    (problem,) = findings(page_project)
    assert (problem.code, problem.value) == ("pages.app_action", "approve_order")


def test_a_custom_block_reads_only_record_types_on_an_entity(
    page_project: Path,
) -> None:
    (page_project / "blocks").mkdir(exist_ok=True)
    (page_project / "blocks/step_chart.js").write_text(
        "document.body.textContent = 'Chart';"
    )
    (page_project / "records/budget.yml").write_text(
        "attach: {metrics: any, date: period}\n"
    )
    block = {"script": "step_chart", "datasets": ["sales"]}
    write_page(page_project, [{"custom": {**block, "records": ["partner_note"]}}])
    assert findings(page_project) == []
    write_page(page_project, [{"custom": {**block, "records": ["budget"]}}])
    assert [(problem.code, problem.value) for problem in findings(page_project)] == [
        ("pages.unknown_record_type", "budget")
    ]


@pytest.mark.parametrize(
    ("block", "code", "suggestion"),
    [
        (
            {"kpi_tiles": {"metrics": ["number_of_partner"]}},
            "pages.unknown_metric",
            "number_of_partners",
        ),
        (
            {"table": {"rows": "partners.partnr"}},
            "pages.unknown_dimension",
            "partners.partner",
        ),
        (
            {"table": {"rows": "partners.partner", "link": "partners/overviw"}},
            "pages.unknown_page",
            "partners/overview",
        ),
        ({"prose": {"text": "<b>Unsafe</b>"}}, "semantic_rule", "Use Markdown"),
        (
            {"prose": {"text": "[Unsafe](javascript:alert%281%29)"}},
            "semantic_rule",
            "Use an http",
        ),
        (
            {"prose": {"text": "[Unsafe](data:text/html,unsafe)"}},
            "semantic_rule",
            "Use an http",
        ),
        ({"trnd": {}}, "pages.unknown_block", "trend"),
        (
            {"records": {"type": "partner_not"}},
            "pages.unknown_record_type",
            "partner_note",
        ),
        (
            {"table": {"rows": "partners.partner", "actions": ["add_not"]}},
            "pages.unknown_action",
            "add_note",
        ),
        (
            {"alerts": {"rules": ["partner_alert"]}},
            "pages.unknown_alert_rule",
            "partner_alerts",
        ),
        ({"metrics": {"area": "sale"}}, "pages.unknown_area", "sales"),
        (
            {"notice": {"metric": "number_of_partners", "text": "Partners"}},
            "pages.notice_value",
            "{value}",
        ),
        (
            {"table": {"rows": "partners.country", "link": "partners/[partner]"}},
            "pages.link_parameter",
            "partners.partner",
        ),
        (
            {"prose": {"text": "Read [it](/catalog/metrics/sales/number_of_partner)."}},
            "pages.unknown_metric",
            "number_of_partners",
        ),
        (
            {"prose": {"text": "Read [[number_of_partners]]."}},
            "pages.link_spelling",
            "(/catalog/metrics/sales/number_of_partners)",
        ),
        (
            {"table": {"rows": "partners.partner", "columns": ["countri"]}},
            "pages.unknown_dimension",
            "country",
        ),
        (
            {
                "table": {
                    "rows": "partners.partner",
                    "segments": {"mine": "account_managr"},
                }
            },
            "pages.unknown_dimension",
            "account_manager",
        ),
    ],
)
def test_reference_refusals(
    page_project: Path, block: dict[str, object], code: str, suggestion: str
) -> None:
    write_page(page_project, [block])
    found = findings(page_project)
    match = next(problem for problem in found if problem.code == code)
    assert match.field and match.rule and match.value is not None
    assert suggestion in match.suggestion
    assert match.line > 0
    if code == "pages.link_parameter":
        assert match.field.endswith(".rows") and match.value == "partners.country"


def test_a_column_takes_a_heading_of_one_to_sixty_characters(
    page_project: Path,
) -> None:
    def columns(label: object) -> list[dict[str, object]]:
        return [
            {
                "table": {
                    "rows": "partners.partner",
                    "columns": [
                        {"metric": "number_of_partners", "label": label},
                        {"dimension": "country", "label": "Country"},
                    ],
                }
            }
        ]

    write_page(page_project, columns("Partners"))
    assert not [p for p in findings(page_project) if p.code.startswith("pages.column")]
    for label, code in (
        ("", "pages.column_label_empty"),
        ("   ", "pages.column_label_empty"),
        ("\ufeff", "pages.column_label_empty"),
        ("a\u202eb", "pages.column_label_empty"),
        ("x" * 61, "pages.column_label_long"),
    ):
        write_page(page_project, columns(label))
        (problem,) = [p for p in findings(page_project) if p.code == code]
        assert problem.field.endswith("columns.0.label") or "label" in problem.field
        assert problem.rule.startswith("A column label needs 1 to 60 characters")
        assert problem.suggestion


def test_a_statement_prints_facts_of_its_entity_only(page_project: Path) -> None:
    def statement(**inputs: object) -> list[dict[str, object]]:
        return [
            {"statement": {"label": "partners.partner", "dataset": "sales", **inputs}}
        ]

    entity = page_project / "pages/partners/[partner].yml"
    document = yaml.safe_load(entity.read_text())
    document["sections"] = [{"blocks": statement(facts=["partners.country"])}]
    entity.write_text(yaml.safe_dump(document))
    assert not [p for p in findings(page_project) if p.code.startswith("pages.")]
    document["sections"] = [{"blocks": statement(facts=["partners.countri"])}]
    entity.write_text(yaml.safe_dump(document))
    (problem,) = [
        p for p in findings(page_project) if p.code == "pages.unknown_dimension"
    ]
    assert problem.value == "partners.countri"
    (page_project / "semantic/models/visits.aml").write_text(
        "Model visits { dimension visit_date { type: 'date' } }"
    )
    document["sections"] = [{"blocks": statement(facts=["visits.visit_date"])}]
    entity.write_text(yaml.safe_dump(document))
    (problem,) = [
        p for p in findings(page_project) if p.code == "pages.unknown_dimension"
    ]
    assert problem.value == "visits.visit_date"
    document["sections"] = [
        {"blocks": [{"statement": {"facts": ["partners.country"]}}]}
    ]
    entity.write_text(yaml.safe_dump(document))
    assert [p.code for p in findings(page_project)] == ["pages.statement_fact"]


@pytest.mark.parametrize(
    "kind,default,suggestion",
    [
        ("period", "month_to_dat", "month_to_date"),
        ("compare", "prior_yea", "prior_year"),
        ("currency", "EU", "EUR"),
    ],
)
def test_shell_defaults(
    page_project: Path, kind: str, default: str, suggestion: str
) -> None:
    (page_project / "shell.yml").write_text(
        yaml.safe_dump({"filters": [{"name": kind, "kind": kind, "default": default}]})
    )
    problem = next(
        p for p in findings(page_project) if p.code == "shell.unknown_default"
    )
    assert problem.value == default
    assert suggestion in problem.suggestion
    assert problem.field and problem.rule


def test_filter_and_entity_refusals(page_project: Path) -> None:
    write_page(page_project, [])
    path = page_project / "pages/partners/overview.yml"
    path.write_text(path.read_text().replace("period", "perio"))
    problem = next(
        p for p in findings(page_project) if p.code == "pages.unknown_filter"
    )
    assert problem.suggestion == "period"
    entity = page_project / "pages/partners/[partner].yml"
    entity.rename(entity.with_name("[partnr].yml"))
    problem = next(
        p for p in findings(page_project) if p.code == "pages.entity_parameter"
    )
    assert problem.value == "partnr" and problem.suggestion == "partner"


def test_duplicate_entity_dimension_is_refused(page_project: Path) -> None:
    (page_project / "semantic/models/other.aml").write_text(
        "Model other { dimension partner { type: 'text' } }"
    )
    problem = next(
        p for p in findings(page_project) if p.code == "pages.entity_parameter"
    )
    assert "exactly one" in problem.rule
    assert problem.value == "partner" and problem.suggestion != problem.value
    assert "other.partner" in problem.suggestion
    assert "partners.partner" in problem.suggestion


def test_columns_resolve_metrics_before_row_model_dimensions(
    page_project: Path,
) -> None:
    write_page(
        page_project,
        [
            {
                "table": {
                    "rows": "partners.partner",
                    "columns": [
                        "number_of_partners",
                        "country",
                        {"dimension": "partners.country"},
                        {"metric": "number_of_partners", "bar": True},
                        {"record": "partner_note", "show": "count"},
                    ],
                    "segments": {"country": ["DK"], "mine": "account_manager"},
                }
            }
        ],
    )
    assert findings(page_project) == []
    (page_project / "semantic/models/other.aml").write_text(
        "Model other { dimension city { type: 'text' } }"
    )
    write_page(
        page_project, [{"table": {"rows": "partners.partner", "columns": ["city"]}}]
    )
    assert any(p.code == "pages.unknown_dimension" for p in findings(page_project))


@pytest.mark.parametrize(
    "document",
    [
        {"page": "Bad", "sections": [{"blocks": [{"trend": {"metrics": []}}]}]},
        {"page": "Bad", "sections": [{"blocks": [{"naming": {}, "glossary": {}}]}]},
        {"sections": []},
        {
            "page": "Bad",
            "sections": [
                {"blocks": [{"table": {"rows": "partners.partner", "page_size": 201}}]}
            ],
        },
    ],
)
def test_load_project_validates_pages(page_project: Path, document: object) -> None:
    (page_project / "pages/partners/overview.yml").write_text(yaml.safe_dump(document))
    with pytest.raises(ProjectError, match=r"pages/partners/overview\.yml"):
        load_project(page_project)


def test_trend_window_draws_steps_of_its_grain(page_project: Path) -> None:
    trend = {"metrics": ["number_of_partners"], "grain": "month", "window": 13}
    write_page(page_project, [{"trend": trend}])
    load_project(page_project)
    assert findings(page_project) == []


@pytest.mark.parametrize(
    "trend",
    [
        {"metrics": ["number_of_partners"], "window": 13},
        {"metrics": ["number_of_partners"], "grain": "month", "window": 1},
        {"metrics": ["number_of_partners"], "grain": "month", "window": 61},
    ],
    ids=["without grain", "one step", "over 60 steps"],
)
def test_trend_window_is_refused(page_project: Path, trend: dict[str, object]) -> None:
    write_page(page_project, [{"trend": trend}])
    with pytest.raises(ProjectError, match=r"pages/partners/overview\.yml"):
        load_project(page_project)


@pytest.mark.parametrize("audience", ["everyone", ["viewer", "finance_viewer"]])
def test_page_audience_is_everyone_or_role_names(
    page_project: Path, audience: str | list[str]
) -> None:
    write_page(page_project, [])
    path = page_project / "pages/partners/overview.yml"
    document = yaml.safe_load(path.read_text())
    path.write_text(yaml.safe_dump({**document, "audience": audience}))
    load_project(page_project)
    assert load_pages(page_project)[1].document["audience"] == audience


@pytest.mark.parametrize("audience", ["Everyone", "viewer", [], ["Viewer"], ["a", "a"]])
def test_page_audience_refuses_bad_spelling(
    page_project: Path, audience: str | list[str]
) -> None:
    write_page(page_project, [])
    path = page_project / "pages/partners/overview.yml"
    document = yaml.safe_load(path.read_text())
    path.write_text(yaml.safe_dump({**document, "audience": audience}))
    with pytest.raises(ProjectError, match=r"pages/partners/overview\.yml"):
        load_project(page_project)


@pytest.mark.parametrize(
    "text", ["csv: yes\n", "cache: {fresh_seconds: 3601}\n", "cache: {ttl: 60}\n"]
)
def test_load_project_validates_shell(page_project: Path, text: str) -> None:
    (page_project / "shell.yml").write_text(text)
    with pytest.raises(ProjectError, match=r"shell\.yml"):
        load_project(page_project)


def test_shell_navigation_teams_reach_the_page_catalog(page_project: Path) -> None:
    path = page_project / "shell.yml"
    shell = yaml.safe_load(path.read_text())
    teams = ["sales", "finance_viewer"]
    shell["groups"][0]["teams"] = teams
    path.write_text(yaml.safe_dump(shell))

    assert (
        json.loads(page_catalog_json(page_project))["shell"]["groups"][0]["teams"]
        == teams
    )


@pytest.mark.parametrize("teams", [[], ["Sales"], ["sales", "sales"], "sales"])
def test_shell_refuses_invalid_navigation_teams(
    page_project: Path, teams: list[str] | str
) -> None:
    path = page_project / "shell.yml"
    shell = yaml.safe_load(path.read_text())
    shell["groups"][0]["teams"] = teams
    path.write_text(yaml.safe_dump(shell))

    with pytest.raises(ProjectError, match=r"shell\.yml"):
        load_shell(page_project)


def test_optional_files_and_area_files(page_project: Path) -> None:
    (page_project / "shell.yml").unlink()
    write_page(page_project, [{"metrics": {"area": "sales"}}])
    # No filters are declared without a shell.
    path = page_project / "pages/partners/overview.yml"
    path.write_text(path.read_text().replace("filters:\n- period\n", ""))
    assert findings(page_project) == []
    area = page_project / "semantic/areas/partners.yml"
    area.parent.mkdir()
    area.write_text("{}\n")
    assert any(p.code == "pages.unknown_area" for p in findings(page_project))


def test_page_inputs_reach_both_checks(
    page_project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    path = write_page(page_project, [{"metric_card": {"metric": "number_of_partner"}}])
    for selected in (path, page_project / "shell.yml"):
        assert project_of(selected) == page_project
        assert is_semantic_input(selected)
    assert main([str(path)]) == 1
    output = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert any(p["code"] == "pages.unknown_metric" for p in output)


@pytest.mark.parametrize("path", ["guides/overview", "guides/overview.yml"])
def test_blocks_list_and_page_commands(page_project: Path, path: str) -> None:
    runner = CliRunner()
    result = runner.invoke(app, ["blocks", "list", "--json"])
    assert result.exit_code == 0, result.output
    listed = json.loads(result.output)["blocks"]
    assert {block["name"] for block in listed} == BLOCKS
    assert all(block["inputs"] and block["example"] is not None for block in listed)
    trend = next(block for block in listed if block["name"] == "trend")
    assert trend["inputs"]["properties"]["window"]["examples"] == [13]
    assert trend["example"]["window"] == 13
    answers = {"question": "How are we?", "decision": "Which.", "action": "Ask."}
    given = [word for name, text in answers.items() for word in (f"--{name}", text)]
    argv = ["page", "add", path, "--title", "Overview", *given, "--json"]
    result = runner.invoke(app, [*argv, "--dry-run"])
    assert result.exit_code == 0, result.output
    assert "+page: Overview" in json.loads(result.output)["diff"]
    assert not (page_project / "pages/guides").exists()
    result = runner.invoke(app, argv)
    assert result.exit_code == 0, result.output
    document = yaml.safe_load((page_project / "pages/guides/overview.yml").read_text())
    assert document == {
        "page": "Overview",
        "about": [answers],
        "sections": [{"blocks": []}],
    }
    result = runner.invoke(app, ["page", "list", "--json"])
    assert result.exit_code == 0, result.output
    listed = json.loads(result.output)["pages"]
    # Only an entity page has names to state; this one has no label yet.
    assert {item["entity_label"] for item in listed} == {None}
    assert {item["path"] for item in listed} == {
        "partners/overview",
        "partners/[partner]",
        "guides/overview",
    }
    result = runner.invoke(app, argv)
    assert result.exit_code == 1
    assert json.loads(result.output)["refusals"][0]["code"] == "pages.exists"


@pytest.mark.parametrize("path", ["../outside", "/absolute", "partners/../../outside"])
def test_page_add_stays_under_pages(page_project: Path, path: str) -> None:
    result = CliRunner().invoke(
        app, ["page", "add", path, "--title", "Outside", "--json"]
    )
    assert result.exit_code == 2, result.output
    assert json.loads(result.output)["refusals"][0]["code"] == "brand.outside_project"


def test_shell_page_badge_and_dimension_names(page_project: Path) -> None:
    shell = page_project / "shell.yml"
    shell.write_text(
        shell.read_text()
        .replace("partners/overview", "partners/overviw")
        .replace("number_of_partners", "number_of_partner")
        .replace("partners.country", "partners.countri")
    )
    found = {p.code: p for p in findings(page_project)}
    assert found["pages.unknown_page"].suggestion == "partners/overview"
    assert found["pages.unknown_metric"].suggestion == "number_of_partners"
    assert found["pages.unknown_dimension"].suggestion == "partners.country"


def test_equation_requires_a_tree_root(page_project: Path) -> None:
    write_page(page_project, [{"equation": {"metric": "number_of_partners"}}])
    assert findings(page_project) == []
    (page_project / "semantic/metric_tree/sales/metric_tree.yml").unlink()
    problem = next(
        p for p in findings(page_project) if p.code == "pages.unknown_metric"
    )
    assert "roots" in problem.rule and problem.suggestion


def test_prose_checks_term_links_and_ignores_code(page_project: Path) -> None:
    (page_project / "terms/cohort.md").write_text(
        "---\nname: Cohort\naliases: []\nrelated: []\n"
        "owner: data@example.com\n---\nA cohort.\n"
    )
    write_page(
        page_project,
        [
            {
                "prose": {
                    "text": "[Cohort](/catalog/terms/term%3Acohort), "
                    "[Country](/catalog/terms/dimension%3Apartners.country). "
                    "`[[not_a_metric]]`"
                }
            }
        ],
    )
    assert findings(page_project) == []
    write_page(
        page_project,
        [{"prose": {"text": "[Country](/catalog/terms/dimension%3Apartners.countri)"}}],
    )
    problem = next(
        p for p in findings(page_project) if p.code == "pages.unknown_dimension"
    )
    assert problem.suggestion == "partners.country"
    write_page(
        page_project, [{"prose": {"text": "[Cohort](/catalog/terms/term%3Acohrt)"}}]
    )
    problem = next(p for p in findings(page_project) if "term" in p.rule)
    assert "cohort" in problem.suggestion


def test_prose_links_a_page_of_the_project(page_project: Path) -> None:
    def problems(text: str) -> list[tuple[str | None, str | None]]:
        write_page(page_project, [{"prose": {"text": text}}])
        return [(p.code, p.suggestion) for p in findings(page_project)]

    assert problems("Read [the\n  guide](/pages/partners/overview).") == []
    assert problems("Read [the guide](/pages/partners/overvew).") == [
        ("pages.unknown_page", "partners/overview")
    ]


@pytest.mark.parametrize(
    "text",
    [
        "[a](/pages/x 'title')",
        "[a][x]\n\n[x]: /pages/x",
        "[a [b]](/pages/x)",
        "[a](</pages/x>)",
        "`[a](/pages/x)`",
        "\\[a](/pages/x)",
    ],
)
def test_prose_links_a_page_in_one_spelling(page_project: Path, text: str) -> None:
    write_page(page_project, [{"prose": {"text": text}}])
    assert [p.code for p in findings(page_project)] == ["pages.link_spelling"]


def test_deleted_and_dependent_definitions_select_semantic_check(
    page_project: Path,
) -> None:
    for relative in (
        "pages/missing.yml",
        "blocks/missing.js",
        "records/missing.yml",
        "actions/missing.yml",
        "alerts/missing.yml",
        "semantic/areas/missing.yml",
        "semantic/metric_tree/sales/metric_tree.yml",
    ):
        assert is_semantic_input(page_project / relative), relative


@pytest.mark.parametrize("is_template", [False, True])
def test_only_template_fragments_inherit_core_filters(
    page_project: Path, is_template: bool
) -> None:
    path = write_page(page_project, [])
    document = yaml.safe_load(path.read_text())
    document["filters"] = ["period", "compare"]
    path.write_text(yaml.safe_dump(document))
    (page_project / "shell.yml").write_text("groups: []\nfilters: []\n")
    (page_project / "template.yml").write_text("id: ecommerce\nversion: 1\nparts: []\n")
    if is_template:
        (page_project / "stack.yml").unlink()
    unknown = {
        p.value for p in findings(page_project) if p.code == "pages.unknown_filter"
    }
    assert unknown == (set() if is_template else {"period", "compare"})


@pytest.mark.parametrize("level", [2, 3])
def test_custom_block_levels_pass(page_project: Path, level: int) -> None:
    (page_project / "blocks").mkdir(exist_ok=True)
    (page_project / "blocks/step_chart.js").write_text(
        "document.body.textContent = 'Chart';"
    )
    block = (
        {"trend": {"metrics": ["number_of_partners"], "draw": "step_chart"}}
        if level == 2
        else {"custom": {"script": "step_chart", "datasets": ["sales"]}}
    )
    write_page(page_project, [block])
    load_pages(page_project)
    assert findings(page_project) == []


@pytest.mark.parametrize(
    ("block", "script", "code", "value"),
    [
        (
            {"custom": {"script": "step_chrt", "datasets": ["sales"]}},
            "",
            "blocks.unknown_script",
            "step_chrt",
        ),
        (
            {"custom": {"script": "step_chart", "datasets": ["sale"]}},
            "",
            "blocks.unknown_dataset",
            "sale",
        ),
        ({"prose": {"text": "Intro"}}, "", "blocks.unused_script", "step_chart"),
        (
            {"custom": {"script": "step_chart", "datasets": ["sales"]}},
            " " * (256 * 1024 + 1),
            "blocks.too_large",
            256 * 1024 + 1,
        ),
        (
            {"custom": {"script": "step_chart", "datasets": ["sales"]}},
            'import "https://cdn.jsdelivr.net/npm/chart.js";',
            "blocks.integrity_missing",
            "https://cdn.jsdelivr.net/npm/chart.js",
        ),
        (
            {"custom": {"script": "step_chart", "datasets": ["sales"]}},
            'const html = `<script src="https://cdn.jsdelivr.net/npm/chart.js"></script>`;',
            "blocks.integrity_missing",
            None,
        ),
    ],
)
def test_block_script_refusals(
    page_project: Path, block: dict[str, object], script: str, code: str, value: object
) -> None:
    (page_project / "blocks").mkdir(exist_ok=True)
    (page_project / "blocks/step_chart.js").write_text(script)
    write_page(page_project, [block])
    problem = next(p for p in findings(page_project) if p.code == code)
    assert problem.field and problem.rule and problem.suggestion
    assert problem.value == value
    if code == "blocks.unknown_script":
        assert problem.suggestion == "step_chart"
    if code == "blocks.unknown_dataset":
        assert problem.suggestion == "sales"


@pytest.mark.parametrize("link", ["partners/[partnr]", "partners/overview"])
def test_a_custom_blocks_link_names_an_entity_page(
    page_project: Path, link: str
) -> None:
    (page_project / "blocks").mkdir(exist_ok=True)
    (page_project / "blocks/step_chart.js").write_text("document.body.textContent = 1;")

    def linked(to: str) -> list[dict[str, object]]:
        custom = {"script": "step_chart", "datasets": ["sales"], "link": to}
        return [{"custom": custom}]

    write_page(page_project, linked("partners/[partner]"))
    assert findings(page_project) == []
    write_page(page_project, linked(link))
    [problem] = findings(page_project)
    assert problem.code == "pages.unknown_page"
    assert problem.field.endswith(".custom.link") and problem.value == link
    assert problem.suggestion == "partners/[partner]"


def test_a_custom_blocks_links_name_entity_pages(page_project: Path) -> None:
    (page_project / "blocks").mkdir(exist_ok=True)
    (page_project / "blocks/step_chart.js").write_text("document.body.textContent = 1;")

    def linked(*to: str) -> list[dict[str, object]]:
        custom = {
            "script": "step_chart",
            "datasets": ["sales"],
            "link": "partners/[partner]",
            "links": list(to),
        }
        return [{"custom": custom}]

    write_page(page_project, linked("partners/[partner]"))
    assert findings(page_project) == []
    # Each page is checked as `link` is: a typo and a page with no key both refuse.
    for wrong in ("partners/[partnr]", "partners/overview"):
        write_page(page_project, linked("partners/[partner]", wrong))
        [problem] = findings(page_project)
        assert problem.code == "pages.unknown_page"
        assert problem.field.endswith(".custom.links.1") and problem.value == wrong
        assert problem.suggestion == "partners/[partner]"


def metrics_page(root: Path, names: list[str]) -> None:
    (root / "blocks").mkdir(exist_ok=True)
    (root / "blocks/step_chart.js").write_text("document.body.textContent = 1;")
    write_page(
        root,
        [{"custom": {"script": "step_chart", "datasets": ["sales"], "metrics": names}}],
    )


def test_a_custom_block_names_the_metrics_its_script_is_told_of(
    page_project: Path,
) -> None:
    for names in (
        ["sales.number_of_partners"],
        # A bare name works where one dataset holds it.
        ["number_of_partners"],
    ):
        metrics_page(page_project, names)
        assert findings(page_project) == []


@pytest.mark.parametrize(
    ("name", "nearest"),
    [
        ("sales.number_of_partner", "sales.number_of_partners"),
        ("number_of_partnerz", "sales.number_of_partners"),
        # A metric in a dataset that does not hold it.
        ("members.number_of_partners", "sales.number_of_partners"),
    ],
)
def test_a_custom_blocks_metrics_must_exist_with_the_nearest_name(
    page_project: Path, name: str, nearest: str
) -> None:
    metrics_page(page_project, [name])
    [problem] = findings(page_project)
    assert problem.code == "pages.unknown_metric"
    assert problem.field.endswith(".custom.metrics.0") and problem.value == name
    assert problem.suggestion == nearest


def second_dataset(root: Path) -> None:
    models = root / "semantic/models/partners.aml"
    models.write_text(
        models.read_text() + "\nDataset ops { models: [partners] "
        "@tag('domain:sales.partners') metric number_of_visits { type: 'number' } }"
    )


def test_a_custom_blocks_metric_must_be_of_a_dataset_it_lists(
    page_project: Path,
) -> None:
    """A reader who may not open a listed dataset is not shown the block, so a
    metric of a dataset it does not list would reach a reader who may not open
    that one."""
    second_dataset(page_project)
    metrics_page(page_project, ["ops.number_of_visits"])
    [problem] = findings(page_project)
    assert problem.code == "pages.unknown_metric"
    assert problem.field.endswith(".custom.metrics.0")
    assert problem.value == "ops.number_of_visits"
    assert "ops is not listed" in problem.rule
    assert problem.suggestion.startswith("Add ops to the block's datasets")
    # A bare name is judged by the dataset that holds it.
    metrics_page(page_project, ["number_of_visits"])
    [bare] = findings(page_project)
    assert bare.code == "pages.unknown_metric" and "ops" in bare.suggestion
    # Listing the dataset is all it takes.
    (page_project / "pages/partners/overview.yml").write_text(
        "page: Partners overview\nfilters: [period]\nsections:\n  - blocks:\n"
        "      - custom:\n          script: step_chart\n"
        "          datasets: [sales, ops]\n"
        "          metrics: [sales.number_of_partners, ops.number_of_visits]\n"
    )
    assert findings(page_project) == []


def test_a_custom_blocks_metric_is_named_once(page_project: Path) -> None:
    metrics_page(page_project, ["number_of_partners", "sales.number_of_partners"])
    [problem] = findings(page_project)
    assert problem.code == "pages.figure_repeated"
    assert problem.field.endswith(".custom.metrics.1")
    assert "metrics[0]" in problem.rule


def test_a_custom_block_names_at_most_thirty_metrics(page_project: Path) -> None:
    metrics_page(page_project, [f"sales.metric_{n}" for n in range(31)])
    with pytest.raises(ProjectError, match="metrics"):
        load_pages(page_project)


def write_settings(root: Path, settings: str) -> None:
    (root / "blocks").mkdir(exist_ok=True)
    (root / "blocks/split_change.js").write_text("document.body.textContent = 1;")
    (root / "pages/partners/overview.yml").write_text(
        "page: Partners overview\nfilters: [period]\nsections:\n  - blocks:\n"
        "      - custom:\n          script: split_change\n"
        f"          datasets: [sales]\n          settings: {settings}\n"
    )


@pytest.mark.parametrize(
    "settings",
    [
        "{rows: partners.country, metric: sales.number_of_partners, floor: 30}",
        "{columns: [partners.partner, partners.country], share: true, top: 2.5}",
        # A dot alone makes no reference: no model or dataset has these names.
        "{title: 'v1.5 of the plan.', file: logo.svg, plain: country}",
    ],
)
def test_a_custom_block_takes_settings(page_project: Path, settings: str) -> None:
    write_settings(page_project, settings)
    load_pages(page_project)
    assert findings(page_project) == []


@pytest.mark.parametrize(
    ("settings", "field", "value", "nearest"),
    [
        ("{rows: partners.contry}", "rows", "partners.contry", "partners.country"),
        (
            "{show: [partners.partner, sales.number_of_partner]}",
            "show.1",
            "sales.number_of_partner",
            "sales.number_of_partners",
        ),
    ],
)
def test_a_setting_that_names_a_field_names_one_that_exists(
    page_project: Path, settings: str, field: str, value: str, nearest: str
) -> None:
    write_settings(page_project, settings)
    [problem] = findings(page_project)
    assert problem.code == "blocks.unknown_field"
    assert problem.field.endswith(f".custom.settings.{field}")
    assert (problem.value, problem.suggestion) == (value, nearest)


def test_a_setting_is_a_number_json_can_hold(page_project: Path) -> None:
    write_settings(page_project, "{floors: [30, .nan]}")
    [problem] = findings(page_project)
    assert (problem.code, problem.value) == ("blocks.setting_value", "nan")
    assert problem.field.endswith(".custom.settings.floors.1")


@pytest.mark.parametrize(
    "settings",
    [
        "{}",
        "[partners.country]",
        "{rows: {model: partners}}",
        "{rows: [[partners.country]]}",
        "{rows: []}",
        "{rows: null}",
        "{Rows: partners.country}",
        "{__proto__: partners.country}",
        "{floor: .inf}",
        "{floor: 1e16}",
        f"{{text: {'a' * 201}}}",
        f"{{list: [{', '.join('1' * 13)}]}}",
        f"{{{', '.join(f'key_{n}: 1' for n in range(17))}}}",
    ],
)
def test_settings_are_a_few_plain_values(page_project: Path, settings: str) -> None:
    write_settings(page_project, settings)
    with pytest.raises(ProjectError, match="settings"):
        load_pages(page_project)


def test_blocks_refuse_unshipped_file_types_without_reading(page_project: Path) -> None:
    (page_project / "blocks").mkdir(exist_ok=True)
    (page_project / "blocks/private.txt").write_text("not executable")
    problem = next(p for p in findings(page_project) if p.code == "blocks.invalid_file")
    assert problem.field and problem.value and problem.rule and problem.suggestion


def test_draw_requires_a_builtin_data_function(page_project: Path) -> None:
    write_page(
        page_project,
        [
            {
                "custom": {
                    "script": "step_chart",
                    "datasets": ["sales"],
                    "draw": "step_chart",
                }
            }
        ],
    )
    problem = next(
        p for p in findings(page_project) if p.code == "blocks.draw_unsupported"
    )
    assert problem.field.endswith(".custom.draw")
    assert problem.value == "custom" and problem.rule
    assert problem.suggestion == "Use draw on: " + ", ".join(
        sorted(BLOCKS - {"app", "custom", "waterfall"})
    )
    assert {
        name
        for name, definition in block_catalog().items()
        if "draw" in definition["properties"]
    } == BLOCKS - {"app", "custom", "waterfall"}


def test_block_script_refuses_invalid_utf8(page_project: Path) -> None:
    (page_project / "blocks").mkdir(exist_ok=True)
    (page_project / "blocks/step_chart.js").write_bytes(b"\xff")
    write_page(
        page_project, [{"custom": {"script": "step_chart", "datasets": ["sales"]}}]
    )
    problem = next(
        p for p in findings(page_project) if p.code == "blocks.invalid_encoding"
    )
    assert problem.field == "encoding" and problem.value == "invalid UTF-8"
    assert problem.rule and "UTF-8" in problem.suggestion


def test_metric_list_accepts_a_bounded_preview(page_project: Path) -> None:
    write_page(page_project, [{"metric_list": {"show": 10, "search": True}}])
    load_project(page_project)
    assert findings(page_project) == []


@pytest.mark.parametrize("allowed", [[], ["pdf"]])
def test_block_cannot_enable_a_page_export(
    page_project: Path, allowed: list[str]
) -> None:
    path = write_page(
        page_project, [{"prose": {"text": "Hello", "exports": ["markdown"]}}]
    )
    document = yaml.safe_load(path.read_text())
    document["exports"] = allowed
    path.write_text(yaml.safe_dump(document))
    problem = next(
        p for p in findings(page_project) if p.code == "pages.block_export_off"
    )
    assert problem.value == ["markdown"]
    assert "exports" in problem.field
    assert (
        problem.suggestion == yaml.safe_dump(allowed, default_flow_style=True).strip()
    )


def test_block_exports_inherit_shell_and_may_be_empty(page_project: Path) -> None:
    shell_path = page_project / "shell.yml"
    shell = yaml.safe_load(shell_path.read_text())
    shell["exports"] = ["pdf"]
    shell_path.write_text(yaml.safe_dump(shell))
    write_page(page_project, [{"prose": {"text": "Hello", "exports": []}}])
    assert findings(page_project) == []
    write_page(page_project, [{"prose": {"text": "Hello", "exports": ["markdown"]}}])
    assert any(p.code == "pages.block_export_off" for p in findings(page_project))


@pytest.mark.parametrize("shell_exports", [None, ["markdown", "pdf"], []])
def test_page_list_reports_resolved_exports_without_reading_metrics(
    page_project: Path, shell_exports: list[str] | None
) -> None:
    shell_path = page_project / "shell.yml"
    shell = yaml.safe_load(shell_path.read_text())
    if shell_exports is not None:
        shell["exports"] = shell_exports
    shell_path.write_text(yaml.safe_dump(shell))
    page_path = write_page(
        page_project, [{"kpi_tiles": {"metrics": ["not_defined_yet"]}}]
    )
    entity_path = page_project / "pages/partners/[partner].yml"
    entity = yaml.safe_load(entity_path.read_text())
    entity["exports"] = []
    entity_path.write_text(yaml.safe_dump(entity))
    before = {path: path.read_bytes() for path in (shell_path, page_path, entity_path)}
    result = CliRunner().invoke(app, ["page", "list", "--json"])
    assert result.exit_code == 0, result.output
    pages = {page["path"]: page for page in json.loads(result.output)["pages"]}
    assert pages["partners/overview"]["exports"] == (
        ["present", "markdown", "pdf", "pptx", "png"]
        if shell_exports is None
        else shell_exports
    )
    assert pages["partners/[partner]"]["exports"] == []
    assert {path: path.read_bytes() for path in before} == before


def test_table_can_change_only_its_drawing(page_project: Path) -> None:
    (page_project / "blocks").mkdir(exist_ok=True)
    (page_project / "blocks/step_chart.js").write_text(
        "document.body.textContent = 'Rows';"
    )
    write_page(
        page_project, [{"table": {"rows": "partners.partner", "draw": "step_chart"}}]
    )
    assert findings(page_project) == []
    assert "draw" in block_catalog()["table"]["properties"]


@pytest.mark.parametrize("name", sorted(BLOCKS - {"app", "custom", "waterfall"}))
def test_each_block_with_a_drawing_function_can_change_its_drawing(
    pivot_project: Path, name: str
) -> None:
    (pivot_project / "blocks").mkdir(exist_ok=True)
    (pivot_project / "blocks/step_chart.js").write_text(
        "document.body.textContent = 'Drawing';"
    )
    inputs = {**block_catalog()[name]["examples"][0], "draw": "step_chart"}
    write_page(pivot_project, [{name: inputs}])
    load_pages(pivot_project)
    assert findings(pivot_project) == []


def test_statement_label_names_a_dimension_of_its_entity(page_project: Path) -> None:
    path = page_project / "pages/partners/[partner].yml"
    path.write_text(
        yaml.safe_dump(
            {
                "page": "Partner",
                "sections": [
                    {"blocks": [{"statement": {"label": "partners.partner"}}]}
                ],
            }
        )
    )
    assert findings(page_project) == []
    path.write_text(path.read_text().replace("partners.partner", "partners.partnr"))
    problem = next(
        p for p in findings(page_project) if p.code == "pages.unknown_dimension"
    )
    assert problem.field.endswith(".statement.label")
    assert problem.suggestion == "partners.partner"


def test_statement_label_requires_an_entity_page(page_project: Path) -> None:
    write_page(page_project, [{"statement": {"label": "partners.partner"}}])
    problem = next(
        p for p in findings(page_project) if p.code == "pages.entity_parameter"
    )
    assert problem.field.endswith(".statement.label")
    assert problem.rule and problem.suggestion


@pytest.mark.parametrize("chosen", [None, "sales", "other", "unrelated"])
def test_statement_label_disambiguates_shared_models(
    page_project: Path, chosen: str | None
) -> None:
    (page_project / "semantic/models/other.aml").write_text(
        "Dataset other { models: [partners] }\n"
        "Model unrelated { dimension id { type: 'text' } }\n"
        "Dataset unrelated { models: [unrelated] }"
    )
    statement = {"label": "partners.partner"}
    if chosen is not None:
        statement["dataset"] = chosen
    (page_project / "pages/partners/[partner].yml").write_text(
        yaml.safe_dump(
            {"page": "Partner", "sections": [{"blocks": [{"statement": statement}]}]}
        )
    )
    load_pages(page_project)
    problems = findings(page_project)
    if chosen in ("sales", "other"):
        assert problems == []
    else:
        problem = next(p for p in problems if p.field.endswith(".statement.dataset"))
        assert problem.code == (
            "pages.entity_parameter" if chosen is None else "blocks.unknown_dataset"
        )
        assert "dataset" in problem.rule
        assert problem.suggestion


COSTS = (
    "Model managers { dimension manager_id { type: 'text' primary_key: true } "
    "dimension team { type: 'text' } }\n"
    "Dataset costs { models: [partners, managers] "
    "metric total_cost { type: 'number' } }"
)


def test_table_joins_metrics_from_a_dataset_that_holds_its_rows_and_filters(
    page_project: Path,
) -> None:
    (page_project / "semantic/models/costs.aml").write_text(COSTS)
    table = {
        "rows": "partners.partner",
        "columns": ["number_of_partners", {"metric": "total_cost", "bar": True}],
        "totals": True,
        "sort": "total_cost",
    }
    write_page(page_project, [{"table": table}])
    assert findings(page_project) == []
    # The team lives in costs alone, so costs decides the rows.
    table["columns"] = ["number_of_partners", "managers.team", "total_cost"]
    write_page(page_project, [{"table": table}])
    assert findings(page_project) == []
    write_page(page_project, [{"table": {**table, "dataset": "sales"}}])
    [problem] = findings(page_project)
    assert problem.code == "pages.table_dataset"
    assert problem.field.endswith(".table.dataset")
    assert problem.suggestion == "Set dataset to costs"


@pytest.mark.parametrize(
    "column", ["total_cost", {"metric": "total_cost", "bar": True}]
)
def test_table_names_the_filter_a_joined_dataset_lacks(
    page_project: Path, column: str | dict[str, object]
) -> None:
    (page_project / "semantic/models/costs.aml").write_text(
        COSTS.replace("partners, managers", "partners")
    )
    shell = page_project / "shell.yml"
    document = yaml.safe_load(shell.read_text())
    document["filters"].append({"name": "region", "dimension": "regions.region"})
    shell.write_text(yaml.safe_dump(document))
    (page_project / "semantic/models/regions.aml").write_text(
        "Model regions { dimension region { type: 'text' } }"
    )
    sales = page_project / "semantic/models/partners.aml"
    sales.write_text(
        sales.read_text().replace("models: [partners]", "models: [partners, regions]")
    )
    blocks = [
        {
            "table": {
                "rows": "partners.partner",
                "columns": ["number_of_partners", column],
            }
        }
    ]
    path = write_page(page_project, blocks)
    page = yaml.safe_load(path.read_text())
    path.write_text(
        yaml.safe_dump({**page, "filters": ["period", "country", "region"]})
    )
    [problem] = findings(page_project)
    assert problem.code == "pages.table_dataset"
    suffix = ".columns.1" if isinstance(column, str) else ".columns.1.metric"
    assert problem.field.endswith(suffix)
    assert problem.value == "total_cost"
    assert "total_cost comes from costs" in problem.rule
    assert "does not hold regions.region" in problem.rule
    assert problem.suggestion == (
        "Move total_cost to a page that is not filtered by regions.region, "
        "or add regions and its join to costs"
    )
    # The same holds for the dataset that decides the rows: named by its column,
    # or by `dataset` where it answers none.
    table = {"rows": "partners.partner", "columns": [column, "number_of_partners"]}
    for extra, at, value in (
        ({}, ".columns.0", "total_cost"),
        ({"dataset": "costs", "columns": ["number_of_partners"]}, ".dataset", "costs"),
    ):
        page["sections"] = [{"blocks": [{"table": {**table, **extra}}]}]
        path.write_text(
            yaml.safe_dump({**page, "filters": ["period", "country", "region"]})
        )
        [problem] = findings(page_project)
        assert problem.code == "pages.table_dataset"
        assert problem.field.removesuffix(".metric").endswith(at)
        assert problem.value == value
    # The suggestion passes: the same table on a page without the filter.
    path.write_text(yaml.safe_dump({**page, "filters": ["period", "country"]}))
    assert findings(page_project) == []


def test_table_refuses_a_total_over_segments(page_project: Path) -> None:
    table = {
        "rows": "partners.partner",
        "columns": ["number_of_partners"],
        "segments": {"country": ["DK", "SE"]},
        "totals": True,
    }
    write_page(page_project, [{"table": table}])
    [problem] = findings(page_project)
    assert problem.code == "pages.table_totals"
    assert problem.field.endswith(".table.totals")
    assert problem.value == "country"
    # A total of the shown rows is refused alike: a segment narrows them too.
    table["totals"] = "rows"
    write_page(page_project, [{"table": table}])
    assert [problem.code for problem in findings(page_project)] == [
        "pages.table_totals"
    ]
    table["totals"] = False
    write_page(page_project, [{"table": table}])
    assert findings(page_project) == []
    del table["segments"]
    for totals in ("rows", True):
        table["totals"] = totals
        write_page(page_project, [{"table": table}])
        assert findings(page_project) == []
    table["totals"] = "every"
    write_page(page_project, [{"table": table}])
    assert findings(page_project) != []


def test_table_refuses_a_metric_whose_dataset_does_not_contain_its_rows(
    page_project: Path,
) -> None:
    (page_project / "semantic/models/site.aml").write_text(
        "Model visits { dimension id { type: 'text' primary_key: true } }\n"
        "Dataset site { models: [visits] metric total_visits { type: 'number' } }"
    )
    write_page(
        page_project,
        [{"table": {"rows": "partners.partner", "columns": ["total_visits"]}}],
    )
    problem = next(p for p in findings(page_project) if p.code == "pages.table_dataset")
    assert problem.field.endswith(".columns.0")
    assert problem.value == "total_visits"
    assert "sales" in problem.suggestion


def test_table_keeps_metrics_together_when_its_row_model_is_shared(
    page_project: Path,
) -> None:
    (page_project / "semantic/models/profit.aml").write_text(
        "Dataset profit { models: [partners] metric net_profit { type: 'number' } "
        "metric total_cost { type: 'number' } }"
    )
    write_page(
        page_project,
        [
            {
                "table": {
                    "rows": "partners.partner",
                    "columns": ["net_profit", {"metric": "total_cost"}],
                }
            }
        ],
    )
    assert findings(page_project) == []


def test_table_checks_its_label_sort_and_declared_dataset(page_project: Path) -> None:
    (page_project / "semantic/models/costs.aml").write_text(
        "Model managers { dimension manager_id { type: 'text' primary_key: true } "
        "dimension team { type: 'text' } }\n"
        "Dataset costs { models: [partners, managers] "
        "metric total_cost { type: 'number' } }"
    )
    table = {
        "rows": "partners.partner_id",
        "label": "partners.partner",
        "columns": ["country"],
        "sort": "partners.partner",
        "direction": "asc",
    }
    write_page(page_project, [{"table": {**table, "dataset": "costs"}}])
    assert findings(page_project) == []
    write_page(
        page_project,
        [
            {
                "table": {
                    **table,
                    "label": "partners.trading_name",
                    "sort": "total_cost",
                    "columns": ["country", "managers.team"],
                    "dataset": "sales",
                }
            }
        ],
    )
    problems = {p.code: p for p in findings(page_project)}
    assert problems["pages.unknown_dimension"].field.endswith(".table.label")
    assert problems["pages.unknown_dimension"].suggestion.startswith("partners.")
    assert problems["pages.table_sort"].value == "total_cost"
    assert problems["pages.table_sort"].field.endswith(".table.sort")
    dataset = problems["pages.table_dataset"]
    assert dataset.field.endswith(".table.dataset")
    assert dataset.suggestion == "Set dataset to costs"


def test_table_refuses_columns_no_one_dataset_holds(page_project: Path) -> None:
    (page_project / "semantic/models/teams.aml").write_text(
        "Model managers { dimension manager_id { type: 'text' primary_key: true } "
        "dimension team { type: 'text' } }\n"
        "Dataset teams { models: [managers] }"
    )
    write_page(
        page_project,
        [
            {
                "table": {
                    "rows": "partners.partner",
                    "columns": ["number_of_partners", "managers.team"],
                }
            }
        ],
    )
    problem = next(p for p in findings(page_project) if p.code == "pages.table_dataset")
    assert problem.field.endswith(".table.rows")
    assert problem.value == "partners.partner"
    assert "sales" in problem.suggestion


def test_shell_accepts_goals_without_a_page_definition(page_project: Path) -> None:
    path = page_project / "shell.yml"
    shell = yaml.safe_load(path.read_text())
    shell["groups"][0]["pages"].insert(1, {"app": "goals"})
    path.write_text(yaml.safe_dump(shell))
    assert load_shell(page_project) == shell
    assert (
        check_pages(page_project / "semantic", read_repo(page_project / "semantic"))
        == []
    )
    built = json.loads(page_catalog_json(page_project))
    assert built["shell"]["groups"][0]["pages"][1] == {"app": "goals"}


@pytest.mark.parametrize("name", ["unknown", "golas"])
def test_shell_reads_an_app_no_file_declares_and_check_and_build_refuse_it(
    page_project: Path, name: str
) -> None:
    # shell.yml may name an app of the project, so the loader cannot tell.
    path = page_project / "shell.yml"
    shell = yaml.safe_load(path.read_text())
    shell["groups"][0]["pages"].append({"app": name})
    path.write_text(yaml.safe_dump(shell))
    assert load_shell(page_project) == shell

    [found] = app_file_problems(page_project, load_app_files(page_project), ())
    assert (found.code, found.severity, found.value, found.suggestion) == (
        codes.APPS_UNKNOWN_APP,
        "error",
        name,
        "goals",
    )
    with pytest.raises(RefusalError) as caught:
        page_catalog_json(page_project)
    assert [each.code for each in caught.value.refusals] == [codes.APPS_UNKNOWN_APP]


@pytest.mark.parametrize(
    "entry",
    [
        {"app": "goals", "page": "partners/overview"},
        {"app": "goals", "badge": "number_of_partners"},
    ],
)
def test_shell_refuses_unknown_or_mixed_app_entries(
    page_project: Path, entry: dict[str, str]
) -> None:
    path = page_project / "shell.yml"
    shell = yaml.safe_load(path.read_text())
    shell["groups"][0]["pages"].append(entry)
    path.write_text(yaml.safe_dump(shell))
    with pytest.raises(ProjectError, match=r"shell\.yml"):
        load_shell(page_project)


def home_findings(root: Path, metrics: list[str]) -> list[Problem]:
    (root / "shell.yml").write_text(yaml.safe_dump({"home": {"metrics": metrics}}))
    return [p for p in findings(root) if p.code.startswith("shell.home")]


def test_home_metrics_list_the_catalogs_metrics_in_order(page_project: Path) -> None:
    assert home_findings(page_project, ["sales.number_of_partners"]) == []
    assert home_findings(page_project, []) == []
    shell = load_shell(page_project)
    assert shell["home"] == {"metrics": []}


@pytest.mark.parametrize(
    "name", ["sales.number_of_partner", "number_of_partners", "partners.partner"]
)
def test_home_metric_must_be_a_dataset_metric(page_project: Path, name: str) -> None:
    (problem,) = home_findings(page_project, ["sales.number_of_partners", name])
    assert problem.code == "shell.home_metric_unknown"
    assert problem.field == "home.metrics.1"
    assert problem.value == name
    assert problem.rule and problem.line > 1
    assert problem.suggestion == "sales.number_of_partners"


def test_home_metric_never_names_a_hidden_metric(page_project: Path) -> None:
    aml = page_project / "semantic/models/partners.aml"
    aml.write_text(
        aml.read_text().replace(
            "metric number_of_partners { type: 'number' }",
            "metric number_of_partners { type: 'number' } "
            "metric partner_weight { type: 'number' hidden: true }",
        )
    )
    (problem,) = home_findings(page_project, ["sales.partner_weight"])
    assert problem.code == "shell.home_metric_unknown"
    assert problem.suggestion == "sales.number_of_partners"


def test_home_metric_shows_once(page_project: Path) -> None:
    name = "sales.number_of_partners"
    (problem,) = home_findings(page_project, [name, name])
    assert problem.code == "shell.home_metric_repeated"
    assert problem.field == "home.metrics.1"
    assert problem.value == name
    assert problem.rule and name in problem.suggestion


def test_home_shows_at_most_eight_key_numbers(page_project: Path) -> None:
    aml = page_project / "semantic/models/partners.aml"
    extra = [f"partners_{n}" for n in range(8)]
    aml.write_text(
        aml.read_text().replace(
            "metric number_of_partners { type: 'number' }",
            "metric number_of_partners { type: 'number' } "
            + " ".join(f"metric {name} {{ type: 'number' }}" for name in extra),
        )
    )
    names = ["sales.number_of_partners", *(f"sales.{name}" for name in extra)]
    (problem,) = home_findings(page_project, names)
    assert problem.code == "shell.home_metrics_too_many"
    assert problem.field == "home.metrics"
    assert problem.value == 9
    assert "sales.partners_7" in problem.suggestion
    assert home_findings(page_project, names[:8]) == []


def test_home_metrics_reach_the_page_catalog_and_a_bad_one_refuses_the_build(
    page_project: Path,
) -> None:
    path = page_project / "shell.yml"
    shell = yaml.safe_load(path.read_text())
    shell["home"] = {"metrics": ["sales.number_of_partners"]}
    path.write_text(yaml.safe_dump(shell))
    assert json.loads(page_catalog_json(page_project))["shell"]["home"] == {
        "metrics": [{"metric": "number_of_partners", "dataset": "sales"}]
    }

    shell["home"]["metrics"].append("sales.number_of_partners")
    path.write_text(yaml.safe_dump(shell))
    with pytest.raises(RefusalError) as refused:
        page_catalog_json(page_project)
    assert [r.code for r in refused.value.refusals] == ["shell.home_metric_repeated"]


def test_a_teams_key_numbers_reach_the_page_catalog_and_name_a_declared_team(
    page_project: Path,
) -> None:
    path = page_project / "shell.yml"
    shell = yaml.safe_load(path.read_text())
    shell["groups"][0]["teams"] = ["sales", "finance"]
    shell["home"] = {
        "teams": [{"team": "finance", "metrics": ["sales.number_of_partners"]}]
    }
    path.write_text(yaml.safe_dump(shell))
    assert json.loads(page_catalog_json(page_project))["shell"]["home"] == {
        "teams": [
            {
                "team": "finance",
                "metrics": [{"metric": "number_of_partners", "dataset": "sales"}],
            }
        ]
    }

    shell["home"]["teams"] += [
        {"team": "financ", "metrics": ["sales.number_of_partners"]},
        {"team": "finance", "metrics": ["sales.number_of_partner"]},
        {"team": "partnerships", "metrics": ["sales.number_of_partners"]},
    ]
    path.write_text(yaml.safe_dump(shell))
    found = {
        p.field: (p.code, p.suggestion)
        for p in findings(page_project)
        if p.code.startswith("shell.home")
    }
    assert found == {
        "home.teams.1.team": ("shell.home_team_unknown", "Use finance"),
        "home.teams.2.team": (
            "shell.home_team_repeated",
            "Merge the two finance entries into one",
        ),
        "home.teams.2.metrics.0": (
            "shell.home_metric_unknown",
            "sales.number_of_partners",
        ),
        "home.teams.3.team": (
            "shell.home_team_unknown",
            "Add teams: [partnerships] to a group in shell.yml",
        ),
    }


def test_a_tile_heading_is_a_few_words(page_project: Path) -> None:
    # A heading reads on one line; what the tiles mean goes in hint.
    def tiles(title: str) -> list[dict[str, object]]:
        return [{"kpi_tiles": {"metrics": ["number_of_partners"], "title": title}}]

    write_page(page_project, tiles("x" * 32))
    load_pages(page_project)
    write_page(page_project, tiles("x" * 33))
    with pytest.raises(ProjectError, match=r"overview\.yml: .*title") as refused:
        load_pages(page_project)
    assert refused.value.suggestion == (
        "Shorten the title to a few words, at most 32 characters; "
        "put the rest in the block's hint."
    )
