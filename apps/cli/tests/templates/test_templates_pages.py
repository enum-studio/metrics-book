import shutil
from pathlib import Path

from templates_support import lock_files, run_templates

from metrics_book.project import load_project
from metrics_book.project.pages import load_pages, load_shell
from metrics_book.semantic_rules.__main__ import run_rules
from metrics_book.templates.library import load_template


def test_sample_shell_groups_pages_into_team_views(repo_root: Path) -> None:
    template = load_shell(repo_root / "templates/ecommerce")
    example = load_shell(repo_root / "examples/ecommerce")
    assert example["groups"] == template["groups"]
    assert {
        tuple(group["teams"]): group["pages"]
        for group in example["groups"]
        if "teams" in group
    } == {
        ("finance",): ["management/profit"],
        ("marketing",): [
            "management/acquisition",
            "management/retention",
            "management/funnel",
        ],
    }
    shared = [group["name"] for group in example["groups"] if "teams" not in group]
    assert shared == ["Overview", "Operational", "Metrics Book"]


def test_the_template_owns_its_pages_and_shell_and_removes_their_references(
    repo_root: Path, tmp_path: Path
) -> None:
    template = load_template(repo_root / "templates/ecommerce")
    owned = {
        "alerts/net_sales_down.yml",
        "blocks/step_chart.js",
        "actions/add_order_note.yml",
        "actions/set_budget.yml",
        "records/order_note.yml",
        "pages/guides/how-the-shop-makes-money.yml",
        "pages/guides/reading-a-metric-name.yml",
        "pages/management/overview.yml",
        "pages/operations/[order].yml",
    }
    assert owned <= template.files().keys()
    naming_term = "terms/templates/ecommerce/metric_naming_pattern.md"
    assert naming_term in template.files()
    for name in owned:
        assert template.files()[name].read_text().splitlines()[0] == (
            "// template: ecommerce@1"
            if name.endswith(".js")
            else "# template: ecommerce@1"
        )
    project = tmp_path / "project"
    shutil.copytree(repo_root / "examples/ecommerce", project)
    assert owned <= lock_files(project).keys()
    assert naming_term in lock_files(project)
    removed = run_templates("remove", project)
    assert removed.exit_code == 0, removed.output
    assert (project / "shell.yml").read_text().startswith("groups: []\n")
    assert not (project / "pages").exists()
    assert not (project / "blocks/step_chart.js").exists()
    assert load_project(project).root == project
    assert load_shell(project) == {
        "groups": [],
        "filters": [
            {"name": "period", "kind": "period", "default": "year_to_date"},
            {"name": "compare", "kind": "compare", "default": "prior_year"},
        ],
    }
    assert load_pages(project) == ()
    assert run_rules(project / "semantic") == []
