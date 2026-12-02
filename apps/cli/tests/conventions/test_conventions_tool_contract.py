import json
import subprocess
import sys
from importlib import import_module
from pathlib import Path

import pytest
import testkit

from metrics_book.checks.tools import CONFIG
from metrics_book.conventions.apply import apply
from metrics_book.templates.library import installed_templates
from metrics_book.templates.lock import Installed, write_lock


def test_mb_fmt_refuses_corrupt_template_lock(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "format_contract")
    subprocess.run(["git", "-C", str(root), "init", "-q"], check=True)
    write_model(root, "transform/models/orders/staging/stg_orders__orders.sql")
    (root / "conventions.yml").write_text("format: 1\n")
    (root / "templates.lock.yml").write_text("templates: not a table\n")
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "metrics_book",
            "fmt",
            "--check",
            "--json",
            "transform/models/orders/staging/stg_orders__orders.sql",
        ],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1, result.stderr
    assert json.loads(result.stdout)["refusals"][0]["code"] == "template.refused"


def tool(root: Path, name: str) -> subprocess.CompletedProcess[str]:
    args = (
        [
            "--config",
            str(CONFIG / "sqlfluff.cfg"),
            "--dialect",
            "duckdb",
        ]
        if name == "dbt_rules.lint"
        else []
    )
    return subprocess.run(
        [
            sys.executable,
            "-m",
            f"metrics_book.{name}",
            *args,
            str(root / ("semantic" if name == "semantic_rules" else "transform")),
        ],
        capture_output=True,
        text=True,
        check=False,
        timeout=120,
    )


def write_model(root: Path, relative: str, name: str = "stg_orders__orders") -> None:
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("select true as is_paid\n")
    path.with_suffix(".yml").write_text(
        f"models:\n- name: {name}\n  columns:\n"
        "  - {name: is_paid, data_type: boolean}\n"
    )


# The dbt tools are proven through apply by test_conventions_command:
# test_baseline_three_real_models_then_check runs dbt_rules and
# test_baseline_dry_run_counts_locked_template_findings runs dbt_rules.lint.
def test_apply_uses_real_rule_tool(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "rule_contract")
    path = root / "semantic/datasets/sales.aml"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("Dataset sales { metric count_orders { label: 'Count orders' } }\n")
    subprocess.run(
        ["git", "-C", str(root), "init", "-q"], check=True, capture_output=True
    )
    (root / "conventions.yml").write_text(
        "format: 1\nmetrics: {count_prefix: count_}\n"
    )
    result = apply(root, dry_run=True)
    assert result.details["now_failing"] == {"metrics.count_prefix": 1}
    assert result.checks


@pytest.mark.parametrize("name", ["dbt_rules", "semantic_rules", "dbt_rules.lint"])
@pytest.mark.parametrize(
    "lock",
    ["templates: not a table\n", "templates: {ecommerce: {version: 1, files: ab}}\n"],
)
def test_corrupt_lock_refuses_as_one_json_line(
    tmp_path: Path, name: str, lock: str
) -> None:
    root = testkit.project(tmp_path / "project", "lock_contract")
    (root / "conventions.yml").write_text("format: 1\n")
    (root / "templates.lock.yml").write_text(lock)
    result = tool(root, name)
    assert result.returncode == 1 and result.stderr == ""
    assert set(json.loads(result.stdout)) == {"could_not_run"}
    assert "not what mb wrote" in json.loads(result.stdout)["could_not_run"]


# dbt_rules runs only from a symlinked root, the harder path: one dbt run.
@pytest.mark.parametrize(
    ("name", "linked"),
    [("dbt_rules", True), ("semantic_rules", False), ("semantic_rules", True)],
)
def test_entry_loads_locked_defaults_outside_cwd(
    tmp_path: Path, name: str, linked: bool
) -> None:
    root = testkit.project(tmp_path / "project", "locked_contract")
    template = next(t for t in installed_templates() if t.id == "ecommerce")
    relative = (
        next(
            p
            for p in template.files()
            if p.startswith("transform/models/") and p.endswith(".sql")
        )
        if name == "dbt_rules"
        else "semantic/datasets/templates/ecommerce/sales.aml"
    )
    if name == "dbt_rules":
        model = Path(relative).stem
        write_model(root, relative, model)
        write_model(
            root,
            "transform/models/orders/staging/src_orders__own.sql",
            "src_orders__own",
        )
        setting = (
            "models: {prefixes: {staging: [src_], "
            "intermediate: [prep_], marts: [fact_]}}\n"
            "columns: {boolean_prefixes: [er_]}"
        )
    else:
        relative = next(
            p
            for p in template.files()
            if p.startswith("semantic/") and p.endswith(".aml")
        )
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            "Dataset sales { @tag('template:ecommerce@"
            + str(template.version)
            + "') @tag('domain:sales') @tag('unit:quantity') "
            "@tag('tier:diagnostic') @tag('direction:neutral') "
            "@tag('rollup:sum') metric number_of_orders { "
            "label: 'Number of orders' description: '**Definition:** Orders.\\n"
            "**When to use:** For orders.\\n**Formula:** Count rows.' } }"
        )
        setting = "metrics: {count_prefix: count_, required_tags: [owner]}"
        external = tmp_path / "outside.md"
        external.write_text(
            "---\nname: Cohort\naliases: []\nrelated: []\n"
            "owner: data@example.com\n---\nA group.\n"
        )
        (root / "terms").mkdir(exist_ok=True)
        (root / "terms/cohort.md").symlink_to(external)
    (root / "conventions.yml").write_text("format: 1\n" + setting + "\n")
    write_lock(root, {template.id: Installed(template.version, {relative: "a" * 64})})
    if linked:
        alias = tmp_path / "alias"
        alias.symlink_to(tmp_path / "project", target_is_directory=True)
        root = alias
    result = tool(root, name)
    assert result.stderr == ""
    records = [json.loads(line) for line in result.stdout.splitlines()]
    style_findings = [
        r
        for r in records
        if r.get("rule_id")
        in {
            "models.prefixes",
            "columns.boolean_prefixes",
            "metrics.count_prefix",
            "metrics.required_tags",
        }
    ]
    assert [(Path(r["file"]).resolve(), r["rule_id"]) for r in style_findings] == [
        (
            (
                root
                / (
                    "transform/models/orders/staging/src_orders__own.yml"
                    if name == "dbt_rules"
                    else relative
                )
            ).resolve(),
            "columns.boolean_prefixes"
            if name == "dbt_rules"
            else "metrics.count_prefix",
        )
    ]
    assert not any("could_not_run" in r for r in records), result.stdout


def test_dbt_entry_reports_only_exact_model_and_column_matches(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "exception_contract")
    for name in ("customer_orders", "customer_returns"):
        write_model(root, f"transform/models/orders/staging/{name}.sql", name)
    (root / "conventions.yml").write_text(
        "format: 1\ncolumns: {boolean_prefixes: [er_]}\nexceptions:\n"
        "- {rule: models.prefixes, name: customer_orders, reason: Legacy}\n"
        "- {rule: columns.boolean_prefixes, "
        "name: customer_orders.is_paid, reason: Legacy}\n"
    )
    result = tool(root, "dbt_rules")
    assert result.returncode == 1 and result.stderr == ""
    records = [json.loads(line) for line in result.stdout.splitlines()]
    assert [r["exception_matched"] for r in records if "exception_matched" in r] == [
        {"rule": "models.prefixes", "name": "customer_orders"},
        {"rule": "columns.boolean_prefixes", "name": "customer_orders.is_paid"},
    ]
    assert {r["subject"] for r in records if "subject" in r} == {
        "customer_returns",
        "customer_returns.is_paid",
    }


def test_dbt_harness_failure_discards_findings(tmp_path: Path) -> None:
    root = testkit.project(tmp_path / "project", "failure_contract")
    write_model(root, "transform/models/orders/staging/stg_orders__orders.sql")
    path = root / "transform/models/broken.sql"
    path.write_text("{{")
    (root / "conventions.yml").write_text("format: 1\n")
    result = tool(root, "dbt_rules")
    assert result.returncode == 1 and result.stderr == ""
    assert set(json.loads(result.stdout)) == {"could_not_run"}


@pytest.mark.parametrize("name", ["dbt_rules", "semantic_rules", "dbt_rules.lint"])
def test_unexpected_value_error_propagates(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str
) -> None:
    root = testkit.project(tmp_path / "project", "bug_contract")
    (root / "conventions.yml").write_text("format: 1\n")
    module = import_module(
        "metrics_book." + (name if name.endswith(".lint") else name + ".__main__")
    )

    def broken_reader(root: Path) -> frozenset[str]:
        raise ValueError("unexpected implementation bug")

    monkeypatch.setattr(module, "default_style_paths", broken_reader)
    args = (
        ["--config", str(CONFIG / "sqlfluff.cfg"), "--dialect", "duckdb"]
        if name.endswith(".lint")
        else []
    )
    with pytest.raises(ValueError, match="unexpected implementation bug"):
        module.main(
            [
                *args,
                str(root / ("semantic" if name == "semantic_rules" else "transform")),
            ]
        )
