import json
import re
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml
from typer.testing import CliRunner

from metrics_book.checks.access import check_admin_guard, check_root
from metrics_book.checks.registry import checks_for
from metrics_book.cli import app
from metrics_book.dataset_catalog import catalog_json
from metrics_book.dev.images import CoreImages, project_build_commands
from metrics_book.dev.workspace import locate
from metrics_book.output.refusal import RefusalError
from metrics_book.page_catalog import page_catalog_json
from metrics_book.project import ProjectError, load_project, parse_yaml
from metrics_book.templates.dbt_files import template_packages_text
from metrics_book.templates.library import HubPackage, find_template
from metrics_book.templates.lock import sha256
from metrics_book.templates.look import put_on

FORGED = (
    ("pipelines/shopify.py", "anonymous_needs_sample_data"),
    ("pipelines/sample_ecommerce/__init__.py", "anonymous_needs_sample_data"),
    ("transform/seeds/customers.csv", "anonymous_not_sample_project"),
    ("transform/models/external.sql", "anonymous_not_sample_project"),
    ("semantic/models/private.model.aml", "anonymous_not_sample_project"),
    (
        "semantic/datasets/templates/ecommerce/private.dataset.aml",
        "anonymous_not_sample_project",
    ),
    ("access/policies/dataset.yaml", "anonymous_not_sample_project"),
    ("jobs/shopify.py", "anonymous_not_sample_project"),
    ("terms/private.md", "anonymous_not_sample_project"),
    ("brand/logo.svg", "anonymous_not_sample_project"),
    ("transform/packages.yml", "anonymous_not_sample_project"),
)


def test_forged_lock_cannot_bless_project_bytes(
    sample_project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    lock_path = sample_project / "templates.lock.yml"
    lock = parse_yaml("templates.lock.yml", lock_path.read_text())
    entry = lock["templates"]["ecommerce"]
    for relative, _ in FORGED:
        path = sample_project / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        if relative.startswith("access/policies/"):
            # Valid policy syntax reaches the forged-lock check after the admin guard.
            path.write_text(path.read_text() + "# forged policy bytes\n")
        elif relative == "transform/packages.yml":
            path.write_text(path.read_text() + "# forged package\n")
            entry["edits"].append("hub_package:attacker/data@1.0.0")
        else:
            path.write_text(
                "---\nname: Private\naliases: []\nrelated: []\n"
                "owner: demo@example.invalid\n---\nChanged term.\n"
                if relative.startswith("terms/")
                else "changed data or policy\n"
            )
        entry["files"][relative] = sha256(path.read_bytes())
    lock_path.write_text(yaml.safe_dump(lock))
    expected = set(FORGED)
    assert expected <= {(f["field"], f["code"]) for f in check_root(sample_project)}
    assert check_admin_guard(sample_project) == []
    with pytest.raises(RefusalError) as caught:
        project_build_commands(
            locate(sample_project),
            "test",
            CoreImages("api", "jobs"),
            {"anfra": "anfra", "cerbos": "cerbos"},
        )
    assert expected <= {(f.field, f.code) for f in caught.value.refusals}
    monkeypatch.chdir(sample_project)
    result = CliRunner().invoke(app, ["build", "--json"])
    assert result.exit_code == 1, result.output
    assert expected <= {
        (f["field"], f["code"]) for f in json.loads(result.output)["refusals"]
    }


def test_lock_version_must_match_installed_template(sample_project: Path) -> None:
    path = sample_project / "templates.lock.yml"
    lock = parse_yaml(path.name, path.read_text())
    for version in (2, True, 1.0, "1"):
        lock["templates"]["ecommerce"]["version"] = version
        path.write_text(yaml.safe_dump(lock))
        assert any(
            f["code"] == "anonymous_not_sample_project"
            for f in check_root(sample_project)
        ), version


def test_lock_edits_cannot_bless_dependencies(sample_project: Path) -> None:
    path = sample_project / "templates.lock.yml"
    lock = parse_yaml(path.name, path.read_text())
    lock["templates"]["ecommerce"]["edits"].append("hub_package:attacker/data@1.0.0")
    path.write_text(yaml.safe_dump(lock))
    packages = sample_project / "transform/packages.yml"
    packages.write_text(
        template_packages_text(
            packages.read_text(), [HubPackage("attacker/data", "1.0.0")]
        )
    )
    assert any(
        f["field"] == "transform/packages.yml" for f in check_root(sample_project)
    )


def test_no_secret_files_reach_anonymous_images(sample_project: Path) -> None:
    relatives = ("secrets/jobs.enc.yaml", "secrets/deep/names.yaml")
    for relative in relatives:
        path = sample_project / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
    refused = {
        f["field"]
        for f in check_root(sample_project)
        if f["code"] == "anonymous_paid_key"
    }
    assert set(relatives) <= refused


def test_unreadable_project_files_refuse(sample_project: Path) -> None:
    for relative in ("templates.lock.yml", "stack.yml", "secrets.yml"):
        path = sample_project / relative
        path.chmod(0)
        try:
            assert check_root(sample_project), relative
        finally:
            path.chmod(0o644)


def test_sensitive_names_are_refused_without_reading(sample_project: Path) -> None:
    relatives = ("pipelines/.env-probe", "pipelines/value.key")
    for relative in relatives:
        (sample_project / relative).touch(mode=0)
    findings = check_root(sample_project)
    for relative in relatives:
        assert any(f["field"] == relative and f["value"] == "extra" for f in findings)


def test_image_excluded_outputs_do_not_break_the_demo(sample_project: Path) -> None:
    for relative in (
        "pipelines/__pycache__/cached.pyc",
        "transform/target/run.json",
        "transform/logs/dbt.log",
        "transform/dbt_packages/package.sql",
        "semantic/.DS_Store",
    ):
        path = sample_project / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
    assert check_root(sample_project) == []


def test_closed_project_keeps_the_required_access_checks(
    sample_project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (sample_project / "access/anonymous.yml").unlink()
    path = sample_project / "stack.yml"
    stack = parse_yaml(path.name, path.read_text())
    stack["search"] = {"provider": "openai", "model": "text-embedding-3-large"}
    path.write_text(yaml.safe_dump(stack))
    monkeypatch.chdir(sample_project)
    # Sorted: the order follows which check another test imported first.
    assert sorted(
        (check.name, check.required) for check in checks_for([], all=False)
    ) == [
        ("access_admin_guard", True),
        ("agent_readonly_access", True),
        ("assignments_retired", True),
        ("assistants", True),
        ("definition_files", True),
        ("sync_definitions", True),
    ]
    stack["checks"] = {"off": ["no_such_check"]}
    path.write_text(yaml.safe_dump(stack))
    with pytest.raises(ProjectError) as caught:
        checks_for([], all=False)
    assert "anonymous_access" not in str(caught.value)


def test_only_anonymous_projects_may_omit_search(sample_project: Path) -> None:
    assert load_project(sample_project).stack.search_provider == ""
    (sample_project / "access/anonymous.yml").unlink()
    with pytest.raises(ProjectError, match="search"):
        load_project(sample_project)


def test_nested_project_check_returns_structured_refusal(
    sample_project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (sample_project / "pipelines/private.py").touch()
    shutil.rmtree(sample_project / ".git")
    repository = sample_project.parent
    subprocess.run(
        ["git", "init", "-b", "main", str(repository)], check=True, capture_output=True
    )
    # The nested project must use its parent's repository, as an organisation may.
    subprocess.run(
        ["git", "-C", str(sample_project), "rev-parse", "--show-toplevel"],
        check=True,
        capture_output=True,
    )
    monkeypatch.chdir(sample_project)
    result = CliRunner().invoke(app, ["check", "--json", "--staged"])
    assert result.exit_code == 1, result.output
    document = json.loads(result.stdout)
    assert any(
        f["code"] == "anonymous_needs_sample_data"
        and f["field"] == "pipelines/private.py"
        and f["value"] == '"extra"'
        for f in document["refusals"]
    )
    assert any(
        f["file"].endswith("access/anonymous.yml")
        for c in document["checks"]
        for f in c.get("findings", [])
    )


def test_unreadable_secrets_document_refuses(sample_project: Path) -> None:
    (sample_project / "secrets.yml").write_text("[invalid")
    assert any(
        f["code"] == "anonymous_schema" and f["field"] == "secrets.yml"
        for f in check_root(sample_project)
    )


def test_shipped_dependency_lock_is_accepted(
    sample_project: Path, repo_root: Path
) -> None:
    (sample_project / "transform/package-lock.yml").write_bytes(
        (repo_root / "templates/ecommerce/transform/package-lock.yml").read_bytes()
    )
    assert check_root(sample_project) == []


def test_default_brand_is_required(sample_project: Path) -> None:
    path = sample_project / "stack.yml"
    stack = parse_yaml(path.name, path.read_text())
    stack["brand"] = {"name": "Another product"}
    path.write_text(yaml.safe_dump(stack))
    assert any(
        f["field"] == "brand" and f["code"] == "anonymous_not_sample_project"
        for f in check_root(sample_project)
    )


def test_default_palette_is_required(sample_project: Path) -> None:
    path = sample_project / "stack.yml"
    stack = parse_yaml(path.name, path.read_text())
    stack["palette"] = "harbor"
    path.write_text(yaml.safe_dump(stack))
    assert [(f["field"], f["code"]) for f in check_root(sample_project)] == [
        ("palette", "anonymous_not_sample_project")
    ]


def test_the_sample_look_passes_whole(sample_project: Path) -> None:
    put_on(sample_project, find_template("ecommerce"))
    assert check_root(sample_project) == []


@pytest.mark.parametrize(
    ("relative", "value"),
    [
        ("brand/sign-in.jpg", "changed"),
        ("brand/fonts/figtree-400.woff2", "changed"),
        ("palettes/ecommerce.yml", "changed"),
        ("brand/logo.svg", "extra"),
        ("palettes/own.yml", "extra"),
    ],
)
def test_the_sample_look_is_compared_byte_for_byte(
    sample_project: Path, relative: str, value: str
) -> None:
    put_on(sample_project, find_template("ecommerce"))
    target = sample_project / relative
    existing = target.read_bytes() if target.exists() else b""
    target.write_bytes(existing + b" ")
    found = [(f["field"], f["value"]) for f in check_root(sample_project)]
    assert found == [(relative, value)]


@pytest.mark.parametrize("change", ["name", "headline", "boolean", "palette"])
def test_a_changed_setting_loses_the_whole_look(
    sample_project: Path, change: str
) -> None:
    put_on(sample_project, find_template("ecommerce"))
    path = sample_project / "stack.yml"
    stack = parse_yaml(path.name, path.read_text())
    components = stack["brand"]["components"]
    if change == "name":
        stack["brand"]["name"] = "Another product"
    elif change == "headline":
        components["sign_in"]["headline"] = "Sign in with your bank"
    elif change == "boolean":
        components["section_titles"]["numbered"] = 1
    else:
        stack["palette"] = "harbor"
    path.write_text(yaml.safe_dump(stack))
    refused = {f["field"] for f in check_root(sample_project)}
    # The files were expected only with the look, so every one is refused too.
    assert {"brand", "palette", "brand/sign-in.jpg", "palettes/ecommerce.yml"} <= (
        refused
    )


def test_a_look_taken_before_plain_tile_labels_is_told_the_one_key_to_set(
    sample_project: Path,
) -> None:
    put_on(sample_project, find_template("ecommerce"))
    path = sample_project / "stack.yml"
    stack = parse_yaml(path.name, path.read_text())
    stack["brand"]["components"]["kpi_tiles"]["label"] = "dotted"
    path.write_text(yaml.safe_dump(stack))
    brand = next(f for f in check_root(sample_project) if f["field"] == "brand")
    assert brand["code"] == "anonymous_not_sample_project"
    assert "label: plain under components.kpi_tiles" in brand["suggestion"]
    assert brand["suggestion"].endswith("or remove access/anonymous.yml.")
    stack["brand"]["name"] = "Another product"
    path.write_text(yaml.safe_dump(stack))
    brand = next(f for f in check_root(sample_project) if f["field"] == "brand")
    assert "label: plain" not in brand["suggestion"]


def test_look_files_without_the_look_are_refused(sample_project: Path) -> None:
    put_on(sample_project, find_template("ecommerce"))
    path = sample_project / "stack.yml"
    stack = parse_yaml(path.name, path.read_text())
    del stack["brand"], stack["palette"]
    path.write_text(yaml.safe_dump(stack))
    refused = {f["field"] for f in check_root(sample_project)}
    assert {"brand/sign-in.jpg", "palettes/ecommerce.yml"} <= refused


@pytest.mark.parametrize(
    "relative", ["brand/fonts/figtree-500.woff2", "brand/fonts/figtree.LICENSE"]
)
@pytest.mark.parametrize("folder", [False, True], ids=["missing", "a_folder"])
def test_a_look_with_a_file_missing_is_refused(
    sample_project: Path, relative: str, folder: bool
) -> None:
    put_on(sample_project, find_template("ecommerce"))
    (sample_project / relative).unlink()
    if folder:
        (sample_project / relative).mkdir()
    assert [(f["field"], f["value"]) for f in check_root(sample_project)] == [
        (relative, "missing")
    ]


def test_a_link_cannot_supply_a_look_file(sample_project: Path) -> None:
    put_on(sample_project, find_template("ecommerce"))
    picture = sample_project / "brand/sign-in.jpg"
    outside = sample_project.parent / "same.jpg"
    picture.rename(outside)
    picture.symlink_to(outside)
    assert "brand/sign-in.jpg" in {f["field"] for f in check_root(sample_project)}


def test_every_file_the_page_catalog_reads_is_compared(sample_project: Path) -> None:
    changed = (
        "pages/management/overview.yml",
        "blocks/step_chart.js",
        "goals/2026.yml",
        "goals/2026/marketing.yml",
        "actions/set_budget.yml",
        "records/budget.yml",
        "alerts/net_sales_down.yml",
    )
    extra = (
        "pages/private.yml",
        "pages/products/private.yml",
        "layouts/private.yml",
        "styles.css",
        "blocks/private.js",
        "goals/2028.yml",
        "actions/private.yml",
        "records/private.yml",
        "connections/private.yml",
        "alerts/private.yml",
    )
    for relative in changed:
        path = sample_project / relative
        path.write_bytes(path.read_bytes() + b"\n")
    for relative in extra:
        path = sample_project / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("title: Private\n")
    found = {(f["field"], f["code"], f["value"]) for f in check_root(sample_project)}
    assert found == {
        (relative, "anonymous_not_sample_project", value)
        for value, files in (("changed", changed), ("extra", extra))
        for relative in files
    }


@pytest.mark.parametrize("folder", ["__pycache__", ".DS_Store"])
def test_an_area_the_check_skips_never_reaches_the_catalog(
    sample_project: Path, folder: str
) -> None:
    areas = sample_project / "semantic/areas"
    before = page_catalog_json(sample_project)
    area = next(areas.glob("*.yml")).read_text()
    (areas / folder).mkdir()
    (areas / folder / "private.yml").write_text(area)
    assert check_root(sample_project) == []
    assert page_catalog_json(sample_project) == before


def test_a_dataset_in_anfra_output_never_reaches_the_catalog(
    sample_project: Path,
) -> None:
    semantic = sample_project / "semantic"
    before = catalog_json(sample_project)
    dataset = next(semantic.glob("datasets/**/*.dataset.aml")).read_text()
    (semantic / ".anfra").mkdir(exist_ok=True)
    (semantic / ".anfra/private.dataset.aml").write_text(
        re.sub(r"^Dataset \w+", "Dataset private_sales", dataset, flags=re.MULTILINE)
    )
    assert check_root(sample_project) == []
    assert catalog_json(sample_project) == before


@pytest.mark.parametrize("folder", ["__pycache__", ".DS_Store"])
def test_a_metric_tree_or_policy_the_check_skips_never_reaches_the_catalog(
    sample_project: Path, folder: str
) -> None:
    before = catalog_json(sample_project)
    tree = sample_project / "semantic/metric_tree" / folder / "metric_tree.yml"
    tree.parent.mkdir()
    tree.write_text(
        "roots: [number_of_orders]\n"
        "edges:\n"
        "  - parent: number_of_orders\n"
        "    operator: sum\n"
        "    children: [{ metric: total_net_sales_excl_vat }]\n"
    )
    policy = sample_project / "access/policies" / folder / "own.yaml"
    policy.parent.mkdir()
    policy.write_text(
        (sample_project / "access/policies/dataset.yaml")
        .read_text()
        .replace("version: default", "version: own")
    )
    assert check_root(sample_project) == []
    assert catalog_json(sample_project) == before


def test_an_open_demo_shows_no_commit_subject(sample_project: Path) -> None:
    dataset = next((sample_project / "semantic/datasets").rglob("*.dataset.aml"))
    shipped = dataset.read_text()
    dataset.write_text(shipped + "\n")
    identity = ("-c", "user.name=t", "-c", "user.email=t@example.com")
    for arguments in (("add", "--all"), ("commit", "-qm", "Private subject")):
        subprocess.run(["git", *identity, *arguments], cwd=sample_project, check=True)
    dataset.write_text(shipped)
    assert "Private subject" in catalog_json(sample_project)
    commands = project_build_commands(
        locate(sample_project),
        "test",
        CoreImages("api", "jobs"),
        {"anfra": "anfra", "cerbos": "cerbos"},
    )
    assert commands
    (baked,) = (sample_project / ".metrics_book/state").rglob("datasets.json")
    assert "Private subject" not in baked.read_text()
    metrics = json.loads(baked.read_text())["metrics"]
    assert metrics and not any("changes" in metric for metric in metrics.values())


@pytest.mark.parametrize(
    "relative", ["labels.yml", "access/domains.yml", "access/policy_tags.yml"]
)
def test_a_file_the_template_shares_with_the_project_is_compared(
    sample_project: Path, repo_root: Path, relative: str
) -> None:
    path = sample_project / relative
    shipped = path.read_text()
    # The public demo is built from this example.
    assert shipped == (repo_root / "examples/ecommerce" / relative).read_text()
    entry = {
        "labels.yml": "  own:\n    description: Private\n",
        "access/domains.yml": "  own:\n    owner: private@example.com\n",
        "access/policy_tags.yml": "  own:\n    description: Private\n",
    }[relative]
    inside = shipped.replace("example.com", "example.org", 1).replace(
        "Orders, revenue", "Private, revenue", 1
    )
    assert inside != shipped
    for text in (shipped + entry, "# Private note\n" + shipped, inside):
        path.write_text(text)
        assert (relative, "anonymous_not_sample_project", "changed") in {
            (f["field"], f["code"], f["value"]) for f in check_root(sample_project)
        }


def test_a_definition_file_the_sample_lacks_is_refused(sample_project: Path) -> None:
    relatives = {
        "conventions.yml",
        "syncs.yml",
        "access/apps.yml",
        "apps/purchasing.yml",
        "handlers/publish_product.py",
        "shell/tabs.js",
    }
    for relative in relatives:
        (sample_project / relative).parent.mkdir(exist_ok=True)
        (sample_project / relative).write_text("{}\n")
    assert {(f["field"], f["value"]) for f in check_root(sample_project)} == {
        (relative, "extra") for relative in relatives
    }


def test_a_valid_page_edit_with_an_outside_link_is_refused(
    sample_project: Path,
) -> None:
    relative = "pages/guides/how-we-work-here.yml"
    path = sample_project / relative
    page = parse_yaml(path.name, path.read_text())
    page["page"] = "Sign in to your bank"
    page["sections"][0]["blocks"][0]["prose"]["text"] = (
        "[Sign in](https://bank.example.com)"
    )
    path.write_text(yaml.safe_dump(page, sort_keys=False))
    # The catalog takes the page, so only this check stands in its way.
    assert "https://bank.example.com" in page_catalog_json(sample_project)
    assert [(f["field"], f["value"]) for f in check_root(sample_project)] == [
        (relative, "changed")
    ]


def test_the_shell_may_choose_its_default_period_and_comparison(
    sample_project: Path, repo_root: Path
) -> None:
    path = sample_project / "shell.yml"
    shipped = path.read_text()
    chosen = shipped.replace("month_to_date", "year_to_date").replace(
        "prior_period", "prior_year"
    )
    assert chosen != shipped
    # The public demo is built from this example.
    assert chosen == (repo_root / "examples/ecommerce/shell.yml").read_text()
    path.write_text(chosen)
    assert check_root(sample_project) == []


@pytest.mark.parametrize(
    ("old", "new"),
    [
        ("default: month_to_date", "default: forever"),
        ("default: month_to_date", "default: month_to_date_private"),
        ("default: month_to_date", "default: month_to_date, label: Private"),
        ("kind: period, default: month_to_date", "kind: period, default: prior_year"),
        ('"name": "Finance"', '"name": "Your bank"'),
        ("groups: [", 'groups: [\n    {"name": "Own", "pages": []},'),
        ("filters:\n", "filters:\n  - { name: own, dimension: model.own }\n"),
        ("groups: [", "# Private note\ngroups: ["),
        (
            "groups: [",
            "ui: { sections: { off: [catalog] }, "
            'links: { metric: "https://example.com/{dataset}/{name}" } }\ngroups: [',
        ),
    ],
    ids=[
        "unknown_default",
        "longer_default",
        "added_key",
        "wrong_list",
        "template_group",
        "own_group",
        "own_filter",
        "comment",
        "outside_links",
    ],
)
def test_any_other_shell_edit_is_refused(
    sample_project: Path, old: str, new: str
) -> None:
    path = sample_project / "shell.yml"
    text = path.read_text()
    assert old in text
    path.write_text(text.replace(old, new, 1))
    (finding,) = check_root(sample_project)
    assert (finding["field"], finding["code"], finding["value"]) == (
        "shell.yml",
        "anonymous_not_sample_project",
        "changed",
    )
    assert "default period and comparison" in str(finding["rule"])


def test_a_link_cannot_supply_the_shell(sample_project: Path) -> None:
    path = sample_project / "shell.yml"
    copy = sample_project / "copy.yml"
    path.rename(copy)
    path.symlink_to(copy)
    assert "shell.yml" in {f["field"] for f in check_root(sample_project)}


@pytest.mark.parametrize(
    ("command", "relative", "bad_packages"),
    [
        ("check", "secrets/jobs.enc.yaml", False),
        ("check", "secrets/deep/names.yaml", True),
        ("build", "secrets/jobs.enc.yaml", True),
        ("build", "secrets/deep/names.yaml", False),
    ],
)
def test_check_reports_the_anonymous_secret_file_refusal(
    sample_project: Path,
    monkeypatch: pytest.MonkeyPatch,
    command: str,
    relative: str,
    bad_packages: bool,
) -> None:
    path = sample_project / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.touch()
    if bad_packages:
        (sample_project / "transform/packages.yml").write_text("invalid packages\n")
    monkeypatch.chdir(sample_project)
    arguments = [command, "--json", *(["--staged"] if command == "check" else [])]
    result = CliRunner().invoke(app, arguments)
    assert result.exit_code == 1, result.output
    assert any(
        f["code"] == "anonymous_paid_key" and f["field"] == relative
        for f in json.loads(result.output)["refusals"]
    )


def test_anonymous_refusals_are_advertised() -> None:
    description = json.loads(CliRunner().invoke(app, ["--help", "--json"]).stdout)
    command = next(
        command for command in description["commands"] if command["name"] == "check"
    )
    assert {
        "anonymous_role_not_viewer",
        "anonymous_needs_sample_data",
        "anonymous_paid_key",
        "anonymous_not_sample_project",
        "anonymous_schema",
    } <= set(command["refusal_codes"])
