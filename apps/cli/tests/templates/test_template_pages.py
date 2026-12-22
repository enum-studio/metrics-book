import re
from pathlib import Path

import yaml
from testkit.projects import project

from metrics_book.project.pages import entity_label, load_pages
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.pages import check_pages
from metrics_book.semantic_rules.writes import check_writes


def statement_metrics(lines: list[dict[str, object]]) -> set[str]:
    """The metrics of a profit_and_loss block, including its nested groups (#293)."""
    found: set[str] = set()
    for line in lines:
        if "metric" in line:
            found.add(str(line["metric"]))
        found |= statement_metrics(line.get("lines", []))  # type: ignore[arg-type]
    return found


def test_every_report_metric_has_a_builtin_page_home(repo_root: Path) -> None:
    template = repo_root / "templates/ecommerce"
    metrics = {
        f.name
        for b in read_repo(template / "semantic")
        for f in b.fields
        if f.kind == "metric"
    }
    reports = repo_root / "stack/testkit/fixtures/reports/ecommerce"
    assert not (template / "semantic/apps").exists()
    pages = list((template / "pages").rglob("*.yml"))
    shown = set()
    for page in pages:
        document = yaml.safe_load(page.read_text())
        for section in document["sections"]:
            for block in section["blocks"]:
                for kind, options in block.items():
                    if kind in {"kpi_tiles", "trend", "pivot"}:
                        shown.update(options["metrics"])
                    if kind == "profit_and_loss":
                        shown.update(statement_metrics(options["lines"]))
                    if kind == "table":
                        shown.update(
                            c if isinstance(c, str) else c.get("metric", "")
                            for c in options.get("columns", [])
                        )
    report_files = list(reports.rglob("*.html"))
    assert len(report_files) == 8
    for report in report_files:
        required = metrics & set(re.findall(r"\b\w+\b", report.read_text()))
        assert required <= shown, (report.name, sorted(required - shown))
        assert (
            report.relative_to(reports).as_posix()
            in (repo_root / "docs/decisions/templates.md").read_text()
        )
    assert not check_pages(template / "semantic", read_repo(template / "semantic"))


def test_template_actions_and_records_are_valid(tmp_path: Path) -> None:
    # Owner-edited records use the project's base policies, installed by init.
    root = project(tmp_path / "project", template="ecommerce") / "semantic"
    assert not check_writes(root, read_repo(root))


def test_custom_trend_drawing_is_installed_locked_and_removed(tmp_path: Path) -> None:
    import testkit

    from metrics_book.project import load_project
    from metrics_book.templates.install import check_template
    from metrics_book.templates.library import find_template
    from metrics_book.templates.lock import file_digest, read_lock
    from metrics_book.templates.remove import remove_template

    template = find_template("ecommerce")
    relative = "blocks/step_chart.js"
    assert relative in template.files()
    root = testkit.project(tmp_path / "shop", template="ecommerce")
    project = load_project(root)
    drawing = root / relative
    assert drawing.read_text().startswith("// template: ecommerce@1\n")
    assert read_lock(root)[template.id].files[relative] == file_digest(
        relative, drawing.read_bytes()
    )
    inventory = yaml.safe_load((root / "pages/products/inventory.yml").read_text())
    assert any(
        block.get("trend", {}).get("draw") == "step_chart"
        for section in inventory["sections"]
        for block in section["blocks"]
    )
    # The other drawings are installed, labelled and locked the same way.
    for name in ("bullet", "net_sales_walk"):
        script = f"blocks/{name}.js"
        assert script in template.files()
        assert (root / script).read_text().startswith("// template: ecommerce@1\n")
        assert read_lock(root)[template.id].files[script] == file_digest(
            script, (root / script).read_bytes()
        )
    assert check_template(project, template) == []
    remove_template(project, template, False, [template], keep_data=True)
    assert not drawing.exists()
    assert not list((root / "pages").rglob("*.yml"))
    assert not check_pages(root / "semantic", read_repo(root / "semantic"))


def test_product_detail_identifies_the_product_and_list_shows_its_latest_note(
    repo_root: Path,
) -> None:
    pages = repo_root / "templates/ecommerce/pages/products"
    overview = yaml.safe_load((pages / "overview.yml").read_text())
    table = next(
        block["table"]
        for section in overview["sections"]
        for block in section["blocks"]
        if block.get("table", {}).get("link")
    )
    assert table["link"] == "products/[product]"
    # The list names each product, so the detail page's picker does too.
    loaded = {page.path: page for page in load_pages(pages.parents[1])}
    label = entity_label(loaded["products/[product]"], list(loaded.values()))
    assert label is not None
    assert label["dimension"] == "dim_products_base__products.product_title"
    assert {"record": "product_note", "show": "latest"} in table["columns"]
    detail = yaml.safe_load((pages / "[product].yml").read_text())
    # The product is named by its title, and its line says what it is.
    assert "dim_products_base__products.brand" in detail["header"]["facts"]
    # The notes offer the action that adds one, so no table has to.
    assert {"records": {"type": "product_note", "history": True}} in [
        block for section in detail["sections"] for block in section["blocks"]
    ]
