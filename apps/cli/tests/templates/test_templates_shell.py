import json
from pathlib import Path

import pytest
import testkit
import yaml
from cli_support import link_node_packages
from templates_support import (
    install,
    lock_edits,
    lock_files,
    run_templates,
    small_library,
    snapshot,
)
from typer.testing import CliRunner

from metrics_book.checks.runner import subprocess_runner
from metrics_book.cli import app
from metrics_book.commands.fmt import FORMATTERS
from metrics_book.project import load_project
from metrics_book.semantic_rules.__main__ import run_rules
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.templates import library
from metrics_book.templates.shell import undo_shell

# What a report is for: a page without it gets a warning.
ABOUT = (
    "about:\n  - question: Do orders go out on time?\n"
    "    decision: Which orders to chase.\n    action: Call the warehouse.\n"
)


@pytest.mark.parametrize("force", [False, True])
def test_project_navigation_survives_check_reinstall_and_template_removal(
    tmp_path: Path, force: bool
) -> None:
    project = testkit.project(tmp_path / "project")
    added = install(project)
    assert added.exit_code == 0, added.output
    shell = project / "shell.yml"
    core_filters = [
        f
        for f in yaml.safe_load(shell.read_text())["filters"]
        if f["name"] in {"period", "compare"}
    ]
    own_group = {"name": "Operations", "pages": ["operations/overview"]}
    own_filter = {"name": "currency", "kind": "currency", "default": "EUR"}
    text = shell.read_text()
    text = text.replace(
        "groups: [", "groups: [{name: Operations, pages: [operations/overview]},", 1
    )
    text += "csv: false\n"
    text = text.replace(
        "filters:\n",
        "filters:\n  - {name: currency, kind: currency, default: EUR}\n",
        1,
    )
    shell.write_text(text)
    page = project / "pages/operations/overview.yml"
    page.parent.mkdir(parents=True, exist_ok=True)
    page.write_text("page: Operations\nsections: []\n")
    before = snapshot(project)
    checked = install(project, "--check", "--json")
    assert checked.exit_code == 0, checked.output
    assert json.loads(checked.stdout)["ok"] is True
    reinstalled = install(project)
    assert reinstalled.exit_code == 0, reinstalled.output
    assert snapshot(project) == before
    removed = run_templates("remove", project, *(["--force"] if force else []))
    assert removed.exit_code == 0, removed.output
    assert yaml.safe_load(shell.read_text()) == {
        "groups": [own_group],
        "filters": [own_filter, *core_filters],
        "csv": False,
    }
    assert page.read_text() == "page: Operations\nsections: []\n"
    assert not (project / "pages/sales").exists()
    assert load_project(project).root == project


def test_shell_is_a_locked_block_and_removal_keeps_core_filters(tmp_path: Path) -> None:
    project = testkit.project(tmp_path / "project")
    added = install(project)
    assert added.exit_code == 0, added.output
    assert "shell.yml" not in lock_files(project)
    assert any(
        edit.startswith("shell:ecommerce:") for edit in lock_edits(project) or []
    )
    assert (
        "# template:ecommerce@1 shell groups begin"
        in (project / "shell.yml").read_text()
    )
    removed = run_templates("remove", project, "--keep-data")
    assert removed.exit_code == 0, removed.output
    assert yaml.safe_load((project / "shell.yml").read_text()) == {
        "groups": [],
        "filters": [
            {"name": "period", "kind": "period", "default": "month_to_date"},
            {"name": "compare", "kind": "compare", "default": "prior_period"},
        ],
    }
    load_project(project)


def test_force_preserves_new_groups_when_template_entries_change(
    tmp_path: Path,
) -> None:
    project = testkit.project(tmp_path / "project")
    added = install(project)
    assert added.exit_code == 0, added.output
    shell = project / "shell.yml"
    own_group = {"name": "Personal", "pages": []}
    text = shell.read_text().replace('"management/overview"', '"sales/missing"')
    text = text.replace("groups: [", "groups: [{name: Personal, pages: []},", 1)
    shell.write_text(text)
    before = snapshot(project)
    refused = run_templates("remove", project)
    assert refused.exit_code == 1, refused.output
    assert snapshot(project) == before
    removed = run_templates("remove", project, "--force", "--keep-data")
    assert removed.exit_code == 0, removed.output
    assert yaml.safe_load(shell.read_text())["groups"] == [own_group]


def test_shell_upgrade_keeps_existing_project_groups(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    template = small_library(tmp_path, monkeypatch, {})
    manifest = template / "template.yml"
    document = yaml.safe_load(manifest.read_text())
    document["parts"].append(
        {
            "name": "shell",
            "kind": "shell",
            "source": "shell.yml",
            "destination": "shell.yml",
        }
    )
    manifest.write_text(yaml.safe_dump(document))
    source = template / "shell.yml"
    source.write_text("groups: [{name: Sales, pages: []}]\nfilters: []\n")
    project = testkit.project(tmp_path / "project")
    (project / "shell.yml").write_text(
        "groups:\n  - {name: Personal, pages: []}\nfilters: []\ncsv: false\n"
    )
    added = install(project)
    assert added.exit_code == 0, added.output
    shell_path = project / "shell.yml"
    shell_path.write_text(
        shell_path.read_text().replace(
            "filters: []", "  - {name: Later, pages: []}\nfilters: []"
        )
    )
    source.write_text("groups: [{name: Commerce, pages: []}]\nfilters: []\n")
    document["version"] = 2
    manifest.write_text(yaml.safe_dump(document))
    upgraded = install(project)
    assert upgraded.exit_code == 0, upgraded.output
    shell = yaml.safe_load((project / "shell.yml").read_text())
    assert shell == {
        "groups": [
            {"name": "Personal", "pages": []},
            {"name": "Commerce", "pages": []},
            {"name": "Later", "pages": []},
        ],
        "filters": [],
        "csv": False,
    }
    assert install(project, "--check").exit_code == 0


@pytest.mark.parametrize("force", [False, True])
@pytest.mark.parametrize(
    "reference",
    ["group", "filter", "link", "badge", "metric", "metrics", "rules", "area", "areas"],
)
def test_removal_refuses_project_references(
    tmp_path: Path, force: bool, reference: str
) -> None:
    project = testkit.project(tmp_path / "project")
    assert install(project).exit_code == 0
    shell = project / "shell.yml"
    own_page = project / "pages/ops/overview.yml"
    own_page.parent.mkdir(parents=True, exist_ok=True)
    own_page.write_text(f"page: Operations\n{ABOUT}filters: [period]\nsections: []\n")
    if reference == "group":
        shell.write_text(
            shell.read_text().replace(
                "groups: [",
                "groups: [{name: Operations, pages: [management/overview]},",
                1,
            )
        )
        field, value = "shell.yml.groups[0].pages[0]", "management/overview"
    elif reference == "filter":
        own_page.write_text(
            "page: Operations\nfilters: [period, channel]\nsections: []\n"
        )
        field, value = "pages/ops/overview.yml.filters[1]", "channel"
    elif reference == "link":
        (project / "semantic/personal.aml").write_text(
            "Model personal { dimension region { definition: @sql region;; } }\n"
        )
        own_page.write_text(
            "page: Operations\nfilters: [period]\nsections:\n  - blocks:\n"
            "      - table: {rows: region, link: management/overview, period: false}\n"
        )
        field, value = (
            "pages/ops/overview.yml.sections[0].blocks[0].table.link",
            "management/overview",
        )
    elif reference == "badge":
        shell.write_text(
            shell.read_text().replace(
                "groups: [",
                "groups: [{name: Operations, pages: [{page: ops/overview, "
                "badge: total_net_sales_excl_vat}]},",
                1,
            )
        )
        field, value = (
            "shell.yml.groups[0].pages[0].badge",
            "total_net_sales_excl_vat",
        )
    else:
        block = {
            "metric": "notice",
            "metrics": "kpi_tiles",
            "rules": "alerts",
            "area": "metrics",
            "areas": "areas",
        }[reference]
        value = (
            "sales"
            if reference in {"area", "areas"}
            else "net_sales_down"
            if reference == "rules"
            else "total_net_sales_excl_vat"
        )
        inputs = {reference: value if reference in {"metric", "area"} else [value]}
        if reference == "metric":
            inputs["text"] = "Value: {value}"
        own_page.write_text(
            yaml.safe_dump(
                {"page": "Operations", "sections": [{"blocks": [{block: inputs}]}]}
            )
        )
        field = f"pages/ops/overview.yml.sections[0].blocks[0].{block}.{reference}"
        if reference not in {"metric", "area"}:
            field += "[0]"
    assert install(project, "--check").exit_code == 0
    assert check_pages(project / "semantic", read_repo(project / "semantic")) == []
    before = snapshot(project)
    refused = run_templates(
        "remove", project, "--json", *(["--force"] if force else [])
    )
    assert refused.exit_code == 1, refused.output
    refusal = json.loads(refused.stdout)["refusals"][0]
    assert refusal["code"] == "template.refused"
    assert refusal["field"] == field
    assert refusal["value"] == value
    assert refusal["suggestion"]
    assert snapshot(project) == before
    if reference == "group":
        shell.write_text(
            shell.read_text().replace(
                "pages: [management/overview]", "pages: [ops/overview]"
            )
        )
        removed = run_templates("remove", project, *(["--force"] if force else []))
        assert removed.exit_code == 0, removed.output
        assert (
            own_page.read_text()
            == f"page: Operations\n{ABOUT}filters: [period]\nsections: []\n"
        )
        assert run_rules(project / "semantic") == []


def test_removal_keeps_an_existing_problem_in_a_later_group(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = testkit.project(tmp_path / "project")
    assert install(project).exit_code == 0
    shell = project / "shell.yml"
    shell.write_text(
        shell.read_text().replace(
            "    # template:ecommerce@1 shell groups end\n",
            "    # template:ecommerce@1 shell groups end\n"
            "    {name: Operations, pages: [ops/overveiw]},\n",
            1,
        )
    )
    before = check_pages(project / "semantic", read_repo(project / "semantic"))
    assert [(p.code, p.field, p.value) for p in before] == [
        ("pages.unknown_page", "groups.5.pages.0", "ops/overveiw")
    ]

    removed = run_templates("remove", project, "--json")

    assert removed.exit_code == 0, removed.output
    assert yaml.safe_load(shell.read_text())["groups"] == [
        {"name": "Operations", "pages": ["ops/overveiw"]}
    ]
    after = check_pages(project / "semantic", read_repo(project / "semantic"))
    assert [(p.code, p.field, p.value) for p in after] == [
        ("pages.unknown_page", "groups.0.pages.0", "ops/overveiw")
    ]
    monkeypatch.chdir(project)
    checked = CliRunner().invoke(app, ["check", "--only", "semantic_rules", "--json"])
    assert checked.exit_code == 1, checked.output
    result = json.loads(checked.stdout)["checks"][0]
    assert result["name"] == "semantic_rules"
    assert result["passed"] is False
    assert "shell.yml:1: Names must exist in the project" in result["output_tail"]


@pytest.mark.parametrize("flow", [False, True])
def test_shell_splicing_keeps_project_bytes(tmp_path: Path, flow: bool) -> None:
    project = testkit.project(tmp_path / "project")
    groups = (
        "[{name: Personal, pages: []}]" if flow else "\n  - {name: Personal, pages: []}"
    )
    original = (
        f"# Navigation belongs to us\ngroups: {groups}\n"
        "# Keep these defaults\nfilters: []\ncsv: false # our choice\n"
    )
    shell = project / "shell.yml"
    shell.write_text(original)
    assert install(project).exit_code == 0
    installed = shell.read_text()
    assert "# Navigation belongs to us" in installed
    assert installed.index("Personal") < installed.index("Overview")
    assert "{name: Personal, pages: []}" in installed
    assert "csv: false # our choice\n" in installed
    assert install(project).exit_code == 0
    assert shell.read_text() == installed
    assert run_templates("remove", project).exit_code == 0
    assert shell.read_text() == original


def test_init_owns_period_and_comparison_filters(tmp_path: Path) -> None:
    project = testkit.project(tmp_path / "project")
    shell = yaml.safe_load((project / "shell.yml").read_text())
    assert {entry["name"] for entry in shell["filters"]} == {"period", "compare"}
    assert install(project).exit_code == 0
    page = project / "pages/ops/overview.yml"
    page.parent.mkdir(parents=True, exist_ok=True)
    page.write_text(
        f"page: Operations\n{ABOUT}filters: [period, compare]\nsections: []\n"
    )
    assert run_templates("remove", project).exit_code == 0
    assert run_rules(project / "semantic") == []


def test_force_keeps_a_project_group_added_inside_the_template_block(
    tmp_path: Path,
) -> None:
    project = testkit.project(tmp_path / "project")
    assert install(project).exit_code == 0
    shell = project / "shell.yml"
    shell.write_text(
        shell.read_text().replace(
            "    # template:ecommerce@1 shell groups end",
            "    {name: Personal, pages: []},\n"
            "    # template:ecommerce@1 shell groups end",
        )
    )
    before = snapshot(project)
    refused = run_templates("remove", project, "--force", "--json")
    assert refused.exit_code == 1, refused.output
    assert "project-owned" in refused.output
    assert snapshot(project) == before


def test_removing_the_last_block_entries_leaves_valid_empty_sequences(
    tmp_path: Path,
) -> None:
    project = testkit.project(tmp_path / "project")
    assert install(project).exit_code == 0
    shell = project / "shell.yml"
    text = shell.read_text()
    # A person can choose block lists without changing template entries.
    groups = yaml.safe_load(text)["groups"]
    group_text = yaml.safe_dump(groups, sort_keys=False)
    group_text = "".join("  " + line + "\n" for line in group_text.splitlines())
    shell.write_text(
        "groups:\n  # template:ecommerce@1 shell groups begin\n"
        + group_text
        + "  # template:ecommerce@1 shell groups end\n"
        + text[text.index("filters:") :]
    )
    assert install(project, "--check").exit_code == 0
    removed = run_templates("remove", project)
    assert removed.exit_code == 0, removed.output
    load_project(project)
    assert yaml.safe_load(shell.read_text())["groups"] == []


@pytest.mark.parametrize("change", ["delete", "move"])
def test_check_requires_labels_around_owned_entries(
    tmp_path: Path, change: str
) -> None:
    project = testkit.project(tmp_path / "project")
    assert install(project).exit_code == 0
    shell = project / "shell.yml"
    text = shell.read_text()
    begin = "    # template:ecommerce@1 shell groups begin\n"
    end = "    # template:ecommerce@1 shell groups end\n"
    text = text.replace(begin, "").replace(end, "")
    if change == "move":
        text += "\n" + begin + end
    shell.write_text(text)
    before = snapshot(project)
    checked = install(project, "--check", "--json")
    assert checked.exit_code == 1, checked.output
    assert json.loads(checked.stdout)["refusals"][0]["code"] == "template.refused"
    assert snapshot(project) == before


@pytest.mark.parametrize("formatted", [False, True])
@pytest.mark.parametrize("json_output", [False, True])
def test_removal_formats_only_edited_collections_when_previously_formatted(
    repo_root: Path, tmp_path: Path, formatted: bool, json_output: bool
) -> None:
    project = testkit.project(tmp_path / "project")
    link_node_packages(project, repo_root, ["prettier"], repo_root / "node_modules")
    prettier = next(item for item in FORMATTERS if item.name == "prettier")
    assert install(project).exit_code == 0
    shell = project / "shell.yml"
    text = shell.read_text().replace(
        "groups: [", "groups: [{name: Operations, pages: [ops/overview]},", 1
    )
    text = text.replace("filters:", "csv: false # project setting\nfilters:")
    shell.write_text("# Project navigation\n" + text + "exports: [present,pdf]\n")
    page = project / "pages/ops/overview.yml"
    page.parent.mkdir(parents=True, exist_ok=True)
    page.write_text("page: Operations\nfilters: [period]\nsections: []\n")
    written = subprocess_runner(
        (
            *prettier.argv,
            *prettier.write_flags,
            "--",
            shell.relative_to(project).as_posix(),
        ),
        project,
    )
    assert written.exit_code == 0, written.output
    assert "exports: [present, pdf]" in shell.read_text(), written.output
    if not formatted:
        shell.write_text(
            shell.read_text().replace(
                "exports: [present, pdf]", "exports: [present,pdf]"
            )
        )
    before = shell.read_text()
    prefix = before[: before.index("groups:")]
    middle = before[before.index("csv:") : before.index("filters:")]
    suffix = before[before.index("exports:") :]
    removed = run_templates("remove", project, *(["--json"] if json_output else []))
    assert removed.exit_code == 0, removed.output
    after = shell.read_text()
    assert after.startswith(prefix)
    assert middle in after
    assert after.endswith(suffix)
    assert yaml.safe_load(after)["groups"] == [
        {"name": "Operations", "pages": ["ops/overview"]}
    ]
    checked = subprocess_runner(
        (
            *prettier.argv,
            *prettier.check_flags,
            "--",
            shell.relative_to(project).as_posix(),
        ),
        project,
    )
    if formatted:
        assert checked.exit_code == 0, checked.output
    else:
        assert checked.exit_code == 1
        assert "groups: [\n" in after
        if json_output:
            warnings = json.loads(removed.stdout)["warnings"]
            assert any(
                item["file"] == "shell.yml" and item["suggestion"] == "mb fmt"
                for item in warnings
            )
        else:
            assert "shell.yml" in removed.output and "mb fmt" in removed.output


@pytest.mark.parametrize("declaration", ["file", "domain", "suppressed_domain"])
def test_removal_keeps_areas_the_project_still_declares(
    tmp_path: Path, declaration: str
) -> None:
    project = testkit.project(tmp_path / "project")
    assert install(project).exit_code == 0
    page = project / "pages/ops/overview.yml"
    page.parent.mkdir(parents=True, exist_ok=True)
    page.write_text(
        "page: Operations\nsections:\n  - blocks:\n      - areas: {areas: [sales]}\n"
    )
    if declaration == "file":
        area = project / "semantic/areas/personal/sales.yml"
        area.parent.mkdir()
        area.write_text("label: Personal sales\nquestion: How are sales?\n")
    else:
        # The metric's domain stays declared: the project takes the template's
        # domains over by dropping their markers, so removal leaves them.
        domains = project / "access/domains.yml"
        domains.write_text(
            "".join(
                line
                for line in domains.read_text().splitlines(keepends=True)
                if "template:ecommerce@1 domains" not in line
            )
        )
        (project / "semantic/personal.aml").write_text(
            "Model personal {\n @tag('domain:sales.personal')\n"
            " metric retained_sales { definition: @sql 1;; }\n}\n"
        )
        if declaration == "suppressed_domain":
            (project / "semantic/areas/personal.yml").write_text(
                "label: Operations\nquestion: How are operations?\n"
            )
    before = snapshot(project)
    removed = run_templates("remove", project, "--json")
    if declaration == "suppressed_domain":
        assert removed.exit_code == 1, removed.output
        refusal = json.loads(removed.stdout)["refusals"][0]
        assert refusal["code"] == "template.refused"
        assert refusal["value"] == "sales"
        assert refusal["field"].endswith(".areas.areas[0]")
        assert snapshot(project) == before
    else:
        assert removed.exit_code == 0, removed.output
        assert check_pages(project / "semantic", read_repo(project / "semantic")) == []


@pytest.mark.parametrize(
    "reference", ["dimension", "prose_metric", "prose_term", "table_column"]
)
@pytest.mark.parametrize("force", [False, True])
def test_removal_checks_remaining_pages_with_the_page_resolver(
    tmp_path: Path, reference: str, force: bool
) -> None:
    project = testkit.project(tmp_path / "project")
    assert install(project).exit_code == 0
    (project / "semantic/personal.aml").write_text(
        "Model personal { dimension channel { definition: @sql channel;; } }\n"
    )
    page = project / "pages/ops/overview.yml"
    page.parent.mkdir(parents=True, exist_ok=True)
    if reference == "dimension":
        block = {"table": {"rows": "fulfillment_status"}}
    elif reference == "prose_metric":
        block = {
            "prose": {
                "text": "Read [net sales](/catalog/metrics/ecommerce_sales/"
                "total_net_sales_excl_vat)."
            }
        }
    elif reference == "prose_term":
        block = {"prose": {"text": "Read [Cohort](/catalog/terms/term:cohort)."}}
    else:
        block = {
            "table": {
                "rows": "channel",
                "columns": [{"metric": "total_net_sales_excl_vat"}],
            }
        }
    page.write_text(
        yaml.safe_dump({"page": "Operations", "sections": [{"blocks": [block]}]})
    )
    assert check_pages(project / "semantic", read_repo(project / "semantic")) == []
    before = snapshot(project)
    removed = run_templates(
        "remove", project, "--json", *(["--force"] if force else [])
    )
    assert removed.exit_code == 1, removed.output
    refusal = json.loads(removed.stdout)["refusals"][0]
    assert refusal["code"] == "template.refused"
    assert refusal["field"].startswith("pages/ops/overview.yml.sections[0].blocks[0].")
    if reference == "table_column":
        assert refusal["field"].endswith(".table.columns[0].metric")
    assert refusal["value"]
    assert refusal["suggestion"]
    assert snapshot(project) == before


def test_template_guide_is_a_labelled_block_removal_takes_away(
    tmp_path: Path, repo_root: Path
) -> None:
    project = testkit.project(tmp_path / "project")
    assert install(project).exit_code == 0
    shell = project / "shell.yml"
    template = yaml.safe_load((repo_root / "templates/ecommerce/shell.yml").read_text())
    pages = template["guides"]["pages"]
    assert pages == ["guides/how-we-work-here"]
    assert yaml.safe_load(shell.read_text())["guides"]["pages"] == pages
    assert (project / "pages/guides/how-we-work-here.yml").is_file()
    assert "# template:ecommerce@1 shell guides begin" in shell.read_text()
    edits = lock_edits(project) or []
    assert "shell_guides:ecommerce:guides/how-we-work-here" in edits
    assert install(project, "--check").exit_code == 0
    removed = run_templates("remove", project)
    assert removed.exit_code == 0, removed.output
    load_project(project)
    # The key install added goes with it: the project falls back to the core's guides.
    assert "guides" not in yaml.safe_load(shell.read_text())
    assert not (project / "pages/guides/how-we-work-here.yml").exists()
    assert problems_of(project) == []


def test_a_guides_key_without_pages_takes_the_template_install(
    tmp_path: Path,
) -> None:
    for flow in (True, False):
        project = testkit.project(tmp_path / f"project-{flow}")
        shell = project / "shell.yml"
        text = shell.read_text()
        shell.write_text(
            text
            + (
                "guides: {hide: [budgets]}\n"
                if flow
                else "guides:\n  hide: [budgets]\n"
            )
        )
        assert install(project).exit_code == 0
        document = yaml.safe_load(shell.read_text())
        assert document["guides"]["hide"] == ["budgets"]
        assert document["guides"]["pages"] == ["guides/how-we-work-here"]
        removed = run_templates("remove", project)
        assert removed.exit_code == 0, removed.output
        assert yaml.safe_load(shell.read_text())["guides"]["hide"] == ["budgets"]


def problems_of(project: Path) -> list[str]:
    found = check_pages(project / "semantic", read_repo(project / "semantic"))
    return [p.code for p in found if p.severity == "error"]


@pytest.mark.parametrize("flow", [True, False])
def test_template_key_numbers_are_a_labelled_block_removal_takes_away(
    tmp_path: Path, repo_root: Path, flow: bool
) -> None:
    project = testkit.project(tmp_path / "project")
    assert install(project).exit_code == 0
    shell = project / "shell.yml"
    template = yaml.safe_load((repo_root / "templates/ecommerce/shell.yml").read_text())
    metrics = template["home"]["metrics"]
    assert yaml.safe_load(shell.read_text())["home"]["metrics"] == metrics
    edits = lock_edits(project) or []
    assert all(f"shell_home:ecommerce:{name}" in edits for name in metrics)
    if not flow:
        # A person can choose a block list without changing template entries.
        text = shell.read_text()
        listed = "".join(f"    - {name}\n" for name in metrics)
        shell.write_text(
            text[: text.index("home:")]
            + "home:\n  metrics:\n    # template:ecommerce@1 shell home begin\n"
            + listed
            + "    # template:ecommerce@1 shell home end\n"
            + text[text.index("guides:") :]
        )
    assert install(project, "--check").exit_code == 0
    removed = run_templates("remove", project)
    assert removed.exit_code == 0, removed.output
    load_project(project)
    # The home install added goes; a home the person shaped stays, empty.
    left = yaml.safe_load(shell.read_text()).get("home")
    assert left == (None if flow else {"metrics": []})


def test_removing_template_key_numbers_keeps_the_teams_lists(tmp_path: Path) -> None:
    project = testkit.project(tmp_path / "project")
    assert install(project).exit_code == 0
    shell = project / "shell.yml"
    text = shell.read_text()
    teams = "  teams:\n    - team: marketing\n      metrics: [shop.orders]\n"
    at = text.index("guides:")
    shell.write_text(text[:at] + teams + text[at:])
    before = shell.read_text()
    # The template's group declares the team, so removal refuses and changes nothing.
    removed = run_templates("remove", project)
    assert removed.exit_code == 1, removed.output
    assert "shell.yml.home.teams[0].team" in removed.output
    assert shell.read_text() == before
    # What removal writes keeps the person's list and drops only the template's.
    edits = lock_edits(project)
    assert edits is not None
    left = undo_shell(project, library.find_template("ecommerce"), edits, False)
    assert yaml.safe_load(left["shell.yml"] or "")["home"] == {
        "teams": [{"team": "marketing", "metrics": ["shop.orders"]}]
    }
