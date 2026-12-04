import json
import shutil
import subprocess
import sys
from contextlib import chdir
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest
import testkit
from test_conventions_golden import CHECKOUT, GOLDEN, capture

from metrics_book.checks.access import check_root
from metrics_book.checks.changes import all_files
from metrics_book.checks.registry import checks_for, invocations
from metrics_book.conventions.apply import apply
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.model import RULES
from metrics_book.conventions.render import render
from metrics_book.dataset_catalog import dataset_catalog
from metrics_book.semantic_rules.__main__ import run_rules

FIXTURE = CHECKOUT / "stack/e2e/fixtures/house_style"
# A rule tool runs as mb check runs it, and dbt_catalog does the most: it
# installs the packages, loads the template's sample rows and builds every
# model. That took 40 s on a developer Mac at load 11 and over 120 s on a test
# VM under a release gate's parallel load. The bound catches a hang, not a slow
# machine; mb check itself gives each check 1800 s.
RULE_TOOL_SECONDS = 600


def cli(root: Path, *args: str) -> dict[str, Any]:
    arguments = (
        [*args, "--project", str(root)] if args[0] == "templates" else list(args)
    )
    result = subprocess.run(
        [str(Path(sys.executable).with_name("mb")), *arguments, "--json"],
        cwd=CHECKOUT if args[0] == "templates" else root,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    document: dict[str, Any] = json.loads(result.stdout)
    return document


def rule_tools(root: Path) -> None:
    names = {
        "conventions",
        "dbt_rules",
        "dbt_catalog",
        "dbt_project_evaluator",
        "sqlfluff_lint",
        "sqlfmt",
        "semantic_rules",
    }
    with chdir(root):
        paths = all_files(root)
        selected = [
            check for check in checks_for(paths, all=True) if check.name in names
        ]
        assert {check.name for check in selected} == names
        for check in selected:
            if check.name == "sqlfluff_lint":
                settings = root / "stack.yml"
                original = settings.read_text()
                try:
                    for warehouse in ("duckdb", "postgres"):
                        settings.write_text(
                            original.replace("type: duckdb", "type: " + warehouse)
                        )
                        for invocation in invocations(check, paths):
                            assert warehouse in invocation.argv
                            result = subprocess.run(
                                invocation.argv,
                                cwd=root,
                                capture_output=True,
                                text=True,
                                timeout=RULE_TOOL_SECONDS,
                                check=False,
                            )
                            assert result.returncode == 0, result.stdout + result.stderr
                finally:
                    settings.write_text(original)
                continue
            for invocation in invocations(check, paths):
                result = subprocess.run(
                    invocation.argv,
                    cwd=root,
                    capture_output=True,
                    text=True,
                    timeout=RULE_TOOL_SECONDS,
                    check=False,
                )
                assert result.returncode == 0, result.stdout + result.stderr


def test_house_style_survives_formatting_and_template_removal(
    tmp_path: Path, subprocess: ModuleType
) -> None:
    root = testkit.project(tmp_path / "project", "house_style")
    shutil.copytree(FIXTURE, root, dirs_exist_ok=True)
    loaded = load_conventions(root)
    assert loaded is not None
    assert all(
        rule.id in loaded.off
        or (
            rule.kind != "off_only"
            and getattr(loaded.conventions, rule.attribute) != rule.default
        )
        for rule in RULES
    )
    (root / ".metrics_book/conventions.md").write_text(render(loaded))
    cli(root, "templates", "install", "ecommerce")
    rule_tools(root)
    paths = [
        str(path.relative_to(root))
        for path in root.glob("transform/models/salg/**/*.sql")
    ]
    before = {path: (root / path).read_bytes() for path in paths}
    assert cli(root, "fmt")["changed"] == []
    assert before == {path: (root / path).read_bytes() for path in paths}
    cli(root, "templates", "remove", "ecommerce")
    rule_tools(root)
    (root / "conventions.yml").unlink()
    (root / ".metrics_book/conventions.md").unlink()
    assert all(
        row["source"] == "default" for row in cli(root, "conventions", "show")["rules"]
    )
    assert {
        "columns.boolean_prefixes",
        "columns.date_suffix",
        "columns.timestamp_suffix",
    } <= {p.rule_id for p in run_rules(root / "semantic")}


@pytest.mark.parametrize("warehouse", ("duckdb", "postgres"))
def test_house_style_dataset_is_project_owned(tmp_path: Path, warehouse: str) -> None:
    root = testkit.project(tmp_path / "project", "house_catalog")
    shutil.copytree(FIXTURE, root, dirs_exist_ok=True)
    settings = root / "stack.yml"
    settings.write_text(
        settings.read_text().replace("type: duckdb", "type: " + warehouse)
    )
    assert not (root / "access/anonymous.yml").exists()
    assert check_root(root) == []
    # Access by domain bakes each dataset's declared domain and its restriction
    # into the catalog the api decides on (docs/specs/2026-11-29-access-by-domain.md,
    # decision 5): the two keys are the feature, and the exact match still pins
    # every key, so nothing else may appear.
    assert dataset_catalog(root) == [
        {
            "name": "salg",
            "tags": ["domain:sales"],
            "template": None,
            "domain": "sales",
            "restricted": False,
        }
    ]


def test_applied_format_only_preserves_golden_findings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    capture(tmp_path, monkeypatch)
    valid = testkit.project(tmp_path / "valid", "golden_defaults")
    for stack in list(tmp_path.rglob("stack.yml")):
        root = stack.parent
        stack.write_bytes((valid / "stack.yml").read_bytes())
        subprocess.run(
            ["git", "init", "-q", str(root)], check=True, capture_output=True
        )
        (root / "conventions.yml").write_text("format: 1\n")
        assert apply(root, dry_run=False).changed
    found = capture(tmp_path, monkeypatch)
    for value in found.values():
        if isinstance(value, dict) and "json" in value:
            value["json"] = "".join(
                json.dumps(
                    {
                        key: item
                        for key, item in json.loads(line).items()
                        if key not in {"rule_id", "name"}
                    }
                )
                + "\n"
                for line in value["json"].splitlines()
            )
    assert found == json.loads(GOLDEN.read_text())
