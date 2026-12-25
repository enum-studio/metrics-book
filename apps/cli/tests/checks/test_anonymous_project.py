from pathlib import Path

import pytest
import yaml

from metrics_book.checks.access import check_root
from metrics_book.checks.apps import app_file_findings
from metrics_book.checks.registry import checks_for, invocations
from metrics_book.demo_app import APP, SECRETS, SIGNING_SECRET, WHOLE, add_demo_app
from metrics_book.dev.images import CoreImages, project_build_commands
from metrics_book.dev.workspace import locate
from metrics_book.init import MODEL_READMES
from metrics_book.output.refusal import RefusalError
from metrics_book.project import parse_yaml

CHANGED_FILES = (
    "pipelines/sample_ecommerce/__init__.py",
    "pipelines/shopify.py",
    "transform/seeds/customers.csv",
    "transform/models/external.sql",
    "semantic/models/private.model.aml",
    "access/policies/dataset.yaml",
    "access/policies/extra.yaml",
    "jobs/shopify.py",
    "transform/package-lock.yml",
    "transform/dbt_project.yml",
    "transform/packages.yml",
    "transform/macros/profiling.sql",
)


def test_every_data_and_policy_file_is_compared(sample_project: Path) -> None:
    for relative in CHANGED_FILES:
        path = sample_project / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("changed data or policy\n")
    findings = check_root(sample_project)
    refused = {
        f["field"]
        for f in findings
        if f["code"] in {"anonymous_needs_sample_data", "anonymous_not_sample_project"}
    }
    assert set(CHANGED_FILES) <= refused
    assert all(
        {"code", "field", "value", "rule", "suggestion"} <= f.keys() for f in findings
    )


@pytest.mark.parametrize("setting", ["warehouse", "search"])
def test_nondefault_warehouse_and_search_are_refused(
    sample_project: Path, setting: str
) -> None:
    path = sample_project / "stack.yml"
    stack = parse_yaml("stack.yml", path.read_text())
    stack[setting] = (
        {
            "type": "bigquery",
            "settings": {
                "project": "external",
                "location": "EU",
                "max_bytes_billed_per_query": 1,
                "max_chain_runs_per_day": 1440,
            },
        }
        if setting == "warehouse"
        else {"provider": "openai", "model": "text-embedding-3-large"}
    )
    path.write_text(yaml.safe_dump(stack))
    assert any(
        f["field"] == setting and f["code"] == "anonymous_not_sample_project"
        for f in check_root(sample_project)
    )


def test_rule_is_registered_required_and_applies_to_any_change(
    sample_project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(sample_project)
    rule = next(
        c
        for c in checks_for([Path("README.md")], all=False)
        if c.name == "anonymous_access"
    )
    assert rule.required
    for path in [
        "access/anonymous.yml",
        "transform/seeds/customers.csv",
        "access/policies/dataset.yaml",
        "README.md",
    ]:
        assert rule.applies_to(Path(path))
    assert invocations(rule, [])
    assert rule in checks_for([], all=False)
    path = sample_project / "stack.yml"
    stack = parse_yaml("stack.yml", path.read_text())
    stack["checks"] = {"off": ["anonymous_access"]}
    path.write_text(yaml.safe_dump(stack))
    with pytest.raises(RefusalError) as caught:
        checks_for([], all=False)
    (refusal,) = caught.value.refusals
    assert refusal.code == "check_required"
    assert refusal.field == "stack.yml:checks.off"
    assert refusal.value == "anonymous_access"
    assert refusal.suggestion == "Remove anonymous_access from checks.off in stack.yml"


def test_build_refuses_changes_before_returning_any_command(
    sample_project: Path,
) -> None:
    workspace = locate(sample_project)
    (sample_project / "transform/seeds").mkdir(exist_ok=True)
    (sample_project / "transform/seeds/private.csv").write_text("private\n")
    with pytest.raises(RefusalError) as caught:
        project_build_commands(
            workspace,
            "test",
            CoreImages("api", "jobs"),
            {"anfra": "anfra", "cerbos": "cerbos"},
        )
    assert caught.value.refusals[0].code == "anonymous_not_sample_project"


def test_build_carries_only_checked_anonymous_configuration(
    sample_project: Path,
) -> None:
    commands = project_build_commands(
        locate(sample_project),
        "test",
        CoreImages("api", "jobs"),
        {"anfra": "anfra", "cerbos": "cerbos"},
    )
    assert all(
        "ANONYMOUS_ACCESS=version: 1\nroles: [viewer]\n" in command
        for command in commands[:2]
    )


def test_report_palette_block_cannot_hide_changed_code(sample_project: Path) -> None:
    relative = "semantic/apps/fixtures/ecommerce/executive/flash.html"
    path = sample_project / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    fixture = (
        Path(__file__).resolve().parents[4]
        / "stack/testkit/fixtures/reports/ecommerce/executive/flash.html"
    )
    path.write_text(
        fixture.read_text().replace(
            "/* palette end */",
            "body { background: url(https://external.invalid); }\n/* palette end */",
        )
    )
    assert any(f["field"] == relative for f in check_root(sample_project))


def test_a_link_cannot_supply_data_code(sample_project: Path) -> None:
    source = sample_project / "external"
    source.mkdir()
    (source / "source.py").write_text("real source\n")
    (sample_project / "pipelines/external").symlink_to(source, target_is_directory=True)
    assert any(f["field"] == "pipelines/external" for f in check_root(sample_project))


def test_a_groups_file_that_differs_from_the_declared_domains_is_refused(
    sample_project: Path,
) -> None:
    relative = "transform/models/_groups.yml"
    groups = sample_project / relative
    accepted = groups.read_text() if groups.is_file() else None
    assert not [f for f in check_root(sample_project) if f["field"] == relative]

    groups.parent.mkdir(parents=True, exist_ok=True)
    groups.write_text((accepted or "groups: []\n") + "# changed\n")

    refused = [f for f in check_root(sample_project) if f["field"] == relative]
    assert [f["code"] for f in refused] == ["anonymous_not_sample_project"]


def test_the_public_demo_recipe_passes_and_keeps_init_readmes_exact(
    sample_project: Path,
) -> None:
    # docs/operations/public-demo.md: mb init, mb templates install ecommerce, no
    # search, env secrets, access/anonymous.yml. The fixture holds all but env.
    path = sample_project / "stack.yml"
    stack = parse_yaml("stack.yml", path.read_text())
    stack["secrets"] = {**stack.get("secrets", {}), "provider": "env"}
    path.write_text(yaml.safe_dump(stack))
    assert all((sample_project / relative).is_file() for relative in MODEL_READMES)
    assert check_root(sample_project) == []

    for relative in MODEL_READMES:
        readme = sample_project / relative
        readme.write_text(readme.read_text() + "Changed.\n")
    refused = {
        f["field"]: f["value"]
        for f in check_root(sample_project)
        if f["code"] == "anonymous_not_sample_project"
    }
    assert refused == {relative: "changed" for relative in MODEL_READMES}


def refused_files(root: Path) -> set[object]:
    return {
        f["field"]
        for f in check_root(root)
        if f["code"] in {"anonymous_needs_sample_data", "anonymous_not_sample_project"}
    }


def test_the_demo_may_hold_its_one_app_byte_for_byte(sample_project: Path) -> None:
    before = (sample_project / "shell.yml").read_text()
    add_demo_app(sample_project)

    assert check_root(sample_project) == []
    assert [
        f["code"] for f in app_file_findings(sample_project) if "severity" not in f
    ] == []
    # The entry goes with the app: neither stands alone.
    shell = (sample_project / "shell.yml").read_text()
    (sample_project / "shell.yml").write_text(before)
    assert "shell.yml" in refused_files(sample_project)
    (sample_project / "shell.yml").write_text(shell)
    app = sample_project / f"apps/{APP}.yml"
    kept = app.read_text()
    app.unlink()
    assert "shell.yml" in refused_files(sample_project)
    app.write_text(kept)
    assert check_root(sample_project) == []

    # The policies' own tests reach no Cerbos, so they are not compared.
    for relative in WHOLE:
        path = sample_project / relative
        text = path.read_text()
        path.write_text(text + "# Changed.\n")
        assert relative in refused_files(sample_project)
        path.write_text(text)


def test_the_demo_names_the_key_of_its_app_and_no_other_secret(
    sample_project: Path,
) -> None:
    def refused() -> list[object]:
        return [
            f["value"]
            for f in check_root(sample_project)
            if f["code"] == "anonymous_paid_key"
        ]

    add_demo_app(sample_project)
    secrets = sample_project / SECRETS
    [entry] = yaml.safe_load(secrets.read_text())
    assert entry["name"] == SIGNING_SECRET
    assert refused() == []
    other = {**entry, "name": "OPENAI_API_KEY"}
    secrets.write_text(yaml.safe_dump([entry, other]))
    assert refused() == [["OPENAI_API_KEY"]]
    # Without the app it signs nothing, and is a key as any other.
    secrets.write_text(yaml.safe_dump([entry]))
    (sample_project / f"apps/{APP}.yml").unlink()
    assert refused() == [[SIGNING_SECRET]]


def test_the_demo_has_one_action_and_no_text_a_guest_types(
    sample_project: Path,
) -> None:
    add_demo_app(sample_project)
    app = yaml.safe_load((sample_project / f"apps/{APP}.yml").read_text())
    assert list(app["operations"]) == ["send_order"]
    assert app["actions"] == ["app_starter_send_order"]
    action = yaml.safe_load(
        (sample_project / "actions/app_starter_send_order.yml").read_text()
    )
    assert [field["name"] for field in action["fields"]] == [
        "supplier",
        "products",
        "wanted_by",
        "amount",
    ]


@pytest.mark.parametrize("kept", range(1, 2 ** len(WHOLE) - 1))
def test_the_demo_holds_its_app_whole_or_not_at_all(
    sample_project: Path, kept: int
) -> None:
    own = {name: (sample_project / name).read_text() for name in ("shell.yml", SECRETS)}
    add_demo_app(sample_project)
    gone = [each for at, each in enumerate(WHOLE) if not kept >> at & 1]
    for relative in gone:
        (sample_project / relative).unlink()
    # Its sidebar entry and its key go with its file: each is a finding of its own.
    if f"apps/{APP}.yml" in gone:
        for name, text in own.items():
            (sample_project / name).write_text(text)

    assert {(f["field"], f["value"]) for f in check_root(sample_project)} == {
        (relative, "missing") for relative in gone
    }


@pytest.mark.parametrize(
    "relative",
    [
        "apps/payroll.yml",
        "actions/app_starter_send_order.yml",
        "access/policies/action_guest.yaml",
        "access/policies/dataset_guest.yaml",
    ],
)
def test_the_demo_holds_no_other_app_action_or_guest_policy(
    sample_project: Path, relative: str
) -> None:
    add_demo_app(sample_project)
    path = sample_project / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text((sample_project / f"apps/{APP}.yml").read_text())

    assert relative in refused_files(sample_project)
