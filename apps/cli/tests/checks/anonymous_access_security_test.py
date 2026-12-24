import shutil
from pathlib import Path

import pytest
import testkit
import yaml

from metrics_book.checks.access import check_root
from metrics_book.templates import library


def test_anonymous_off_without_file(tmp_path: Path) -> None:
    assert check_root(tmp_path) == []


def test_generated_sample_lock_bytes_require_an_upgrade_to_change(
    tmp_path: Path,
) -> None:

    root = tmp_path / "sample"
    testkit.project(root, "sample")
    assert (root / "transform/package-lock.yml").read_bytes() == (
        b"packages:\n"
        b"  - name: dbt_project_evaluator\n"
        b"    git: https://github.com/dbt-labs/dbt-project-evaluator.git\n"
        b"    revision: fb3b3bcb68a473d61f8f4c0da55f962080c48f14\n"
        b"  - name: dbt_utils\n"
        b"    git: https://github.com/dbt-labs/dbt-utils.git\n"
        b"    revision: 49b932cb1f6fd0f7dfbf9048512db6415f570b20\n"
        b"sha1_hash: 083dedcbbd73f325537c9d678e9632e8fe569aa1\n"
    )


@pytest.mark.parametrize("changed", [False, True])
def test_anonymous_checks_the_generated_init_lock(
    tmp_path: Path, changed: bool
) -> None:

    root = tmp_path / "sample"
    testkit.project(root, "sample")
    stack = root / "stack.yml"
    settings = yaml.safe_load(stack.read_text())
    settings.pop("search")
    stack.write_text(yaml.safe_dump(settings))
    (root / "access/anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
    if changed:
        lock = root / "transform/package-lock.yml"
        lock.write_text(lock.read_text() + "# changed\n")
    findings = check_root(root)
    if changed:
        assert any(f["field"] == "transform/package-lock.yml" for f in findings)
    else:
        assert findings == []


@pytest.mark.parametrize(
    ("document", "source", "secret", "code"),
    [
        ("version: 1\nroles: [admin]", None, None, "anonymous_role_not_viewer"),
        ("version: 1\nroles: [viewer]", "shopify", None, "anonymous_needs_sample_data"),
        (
            "version: 1\nroles: [viewer]",
            "sample_shopify",
            None,
            "anonymous_needs_sample_data",
        ),
        ("version: 1\nroles: [viewer]", None, "OPENAI_API_KEY", "anonymous_paid_key"),
        ("version: 1\nroles: [viewer]", None, "STRIPE_API_KEY", "anonymous_paid_key"),
        ("version: 2\nroles: [viewer]", None, None, "anonymous_schema"),
    ],
)
def test_anonymous_refusals(
    tmp_path: Path, document: str, source: str | None, secret: str | None, code: str
) -> None:
    (tmp_path / "access").mkdir()
    (tmp_path / "access/anonymous.yml").write_text(document)
    if source:
        package = tmp_path / "pipelines" / source
        package.mkdir(parents=True)
        (package / "__init__.py").write_text("")
    if secret:
        (tmp_path / "secrets.yml").write_text(
            f"- name: {secret}\n  description: paid\n  used_by: [jobs]\n"
            "  required: true\n  rotate_days: 90\n"
        )
    findings = check_root(tmp_path)
    assert code in [finding["code"] for finding in findings]
    assert all(
        {"code", "field", "value", "rule", "suggestion"} <= f.keys() for f in findings
    )


def test_anonymous_refuses_ask_ai_in_search(tmp_path: Path) -> None:
    root = tmp_path / "sample"
    testkit.project(root, "sample")
    (root / "access").mkdir(exist_ok=True)
    (root / "access/anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
    stack = yaml.safe_load((root / "stack.yml").read_text())
    stack["ask_in_search"] = {"provider": "anthropic", "model": "claude-sonnet-5-6"}
    (root / "stack.yml").write_text(yaml.safe_dump(stack))
    assert "ask_in_search" in [finding["field"] for finding in check_root(root)]


def test_sample_source_passes(sample_project: Path) -> None:
    assert check_root(sample_project) == []


@pytest.mark.parametrize("sample", [False, None], ids=["false", "missing"])
def test_installed_template_requires_explicit_sample_marker(
    sample_project: Path,
    monkeypatch: pytest.MonkeyPatch,
    sample: bool | None,
) -> None:
    installed = sample_project.parent / "library"
    template = installed / "ecommerce"
    shutil.copytree(library.find_template("ecommerce").root, template)
    monkeypatch.setattr(library, "PACKAGED", installed)
    assert check_root(sample_project) == []
    manifest = template / "template.yml"
    document = yaml.safe_load(manifest.read_text())
    if sample is None:
        document.pop("sample")
    else:
        document["sample"] = sample
    manifest.write_text(yaml.safe_dump(document))
    findings = check_root(sample_project)
    assert any(
        finding["code"] == "anonymous_not_sample_project"
        and finding["field"] == "project"
        and finding["value"] == "TemplateError"
        for finding in findings
    )


@pytest.mark.parametrize(
    "change", ["none", "fill", "removed", "pipeline", "model", "legacy"]
)
def test_anonymous_fills_stay_sample_only(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, change: str
) -> None:
    from dataclasses import replace

    monkeypatch.syspath_prepend(str(Path(__file__).parents[1] / "templates"))
    from templates_support import install, small_library, with_sample

    from metrics_book.templates.fills import FILLS, add_fills, read_fills, render_fills
    from metrics_book.templates.lock import read_lock, write_lock

    template = small_library(tmp_path, monkeypatch, {"__init__.py": ""})
    with_sample(template)
    manifest = template / "template.yml"
    document = yaml.safe_load(manifest.read_text())
    document["sample"] = True
    if change == "legacy":
        document.pop("sample_fills")
    manifest.write_text(yaml.safe_dump(document))
    sample = library.load_template(template)
    monkeypatch.setattr(
        "metrics_book.checks.access.installed_templates", lambda: [sample]
    )
    project = testkit.project(tmp_path / "project")
    assert install(project).exit_code == 0
    stack = project / "stack.yml"
    document = yaml.safe_load(stack.read_text())
    document.pop("search")
    stack.write_text(yaml.safe_dump(document))
    (project / "access/anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
    assert check_root(project) == []
    if change == "none":
        assert (project / FILLS).exists()
        return
    if change == "legacy":
        assert not (project / FILLS).exists()
        (project / FILLS).write_text(render_fills({}))
    field, code = FILLS, "anonymous_not_sample_project"
    if change == "fill":
        fills = add_fills(
            read_fills((project / FILLS).read_text()),
            {"stg_orders_base__orders": ["stg_orders_base__own_orders"]},
        )
        (project / FILLS).write_text(render_fills(fills))
    elif change == "removed":
        for relative in sample.sample_files():
            (project / relative).unlink()
        (project / FILLS).write_text(render_fills({}))
        locked = read_lock(project)
        locked[sample.id] = replace(locked[sample.id], sample_removed=True)
        write_lock(project, locked)
        field, code = "templates.lock.yml", "anonymous_needs_sample_data"
    elif change != "legacy":
        field = (
            "pipelines/own/__init__.py"
            if change == "pipeline"
            else "transform/models/stg_orders_base__own_orders.sql"
        )
        target = project / field
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("select 1 as order_id\n")
        if change == "pipeline":
            code = "anonymous_needs_sample_data"
    assert any(f["field"] == field and f["code"] == code for f in check_root(project))


def test_real_sample_removal_closes_anonymous_access(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.syspath_prepend(str(Path(__file__).parents[1] / "templates"))
    from templates_support import install, run_templates, small_library, with_sample

    from metrics_book.project import parse_yaml

    template = small_library(tmp_path, monkeypatch, {"__init__.py": ""})
    with_sample(template)
    manifest = template / "template.yml"
    document = yaml.safe_load(manifest.read_text())
    document["sample"] = True
    manifest.write_text(yaml.safe_dump(document))
    sample = library.load_template(template)
    monkeypatch.setattr(
        "metrics_book.checks.access.installed_templates", lambda: [sample]
    )
    project = testkit.project(tmp_path / "project")
    assert install(project).exit_code == 0
    stack = project / "stack.yml"
    settings = parse_yaml("stack.yml", stack.read_text())
    settings.pop("search")
    stack.write_text(yaml.safe_dump(settings))
    (project / "access/anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
    assert check_root(project) == []
    removed = run_templates("remove", project, "--sample-only")
    assert removed.exit_code == 0, removed.output
    assert any(
        finding["field"] == "templates.lock.yml"
        and finding["code"] == "anonymous_needs_sample_data"
        for finding in check_root(project)
    )


SEED = "transform/seeds/dbt_project_evaluator_exceptions.csv"


def _mutate_seed(text: str, change: str) -> str:
    header, *rows = text.splitlines()
    assert rows, "the sample project carries the template's exception rows"
    if change == "unlabelled_row":
        rows.append("fct_model_fanout,parent,fct_other,private,")
    elif change == "template_row":
        rows.append("fct_model_fanout,parent,fct_other,extra,ecommerce@1")
    elif change == "edited_row":
        rows[0] = rows[0].replace("fct_orders_base__orders", "fct_private")
    elif change == "duplicated_row":
        rows.append(rows[0])
    elif change == "header_moved":
        return "\n".join([rows[0], header, *rows[1:]]) + "\n"
    elif change == "reordered":
        rows.reverse()
    elif change == "emptied":
        return ""
    return "\n".join([header, *rows]) + "\n"


@pytest.mark.parametrize(
    "change",
    [
        "unlabelled_row",
        "template_row",
        "edited_row",
        "duplicated_row",
        "header_moved",
        "reordered",
        "emptied",
    ],
)
def test_anonymous_exceptions_seed_matches_rows_not_order(
    sample_project: Path, change: str
) -> None:
    seed = sample_project / SEED
    seed.write_text(_mutate_seed(seed.read_text(), change))
    findings = check_root(sample_project)
    if change == "reordered":
        assert findings == []
    else:
        assert any(
            finding["code"] == "anonymous_not_sample_project"
            and finding["field"] == SEED
            for finding in findings
        )
