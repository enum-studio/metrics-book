import fcntl
import json
import os
import subprocess
import sys
from collections.abc import Sequence
from pathlib import Path
from typing import Any

import pytest
import testkit
import yaml
from cli_support import use_local_hub_packages
from typer.testing import CliRunner

from metrics_book.checks import registry
from metrics_book.checks.registry import Check, Outcome
from metrics_book.cli import app
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.model import FIXED_RULES, RULES
from metrics_book.conventions.render import render


@pytest.fixture
def project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    for name in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"):
        monkeypatch.delenv(name, raising=False)
    root = testkit.project(tmp_path / "project", "conventions_command")
    monkeypatch.chdir(root)
    return root


def git(root: Path, *args: str) -> None:
    subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True)


def run(*args: str) -> tuple[int, dict[str, Any]]:
    result = CliRunner().invoke(app, ["conventions", *args, "--json"])
    return result.exit_code, json.loads(result.stdout)


def write(root: Path, text: str) -> None:
    (root / "conventions.yml").write_text("format: 1\n" + text)


def test_show_defaults_and_project_sources(project: Path) -> None:
    code, body = run("show")
    assert code == 0
    rows = {row["id"]: row for row in body["rules"]}
    assert set(rows) == {rule.id for rule in RULES}
    assert all(row["source"] == "default" for row in rows.values())
    assert all("allowed_values" in row for row in rows.values())
    assert {row["id"]: row["reason"] for row in body["fixed_rules"]} == {
        rule.id: rule.reason for rule in FIXED_RULES
    }
    write(
        project,
        "sql: {line_length: 100}\noff: [semantic.look_alike_links]\n"
        "exceptions:\n- {rule: models.prefixes, name: fct_shop__orders, "
        "reason: Legacy}\n",
    )
    code, body = run("show")
    rows = {row["id"]: row for row in body["rules"]}
    assert code == 0 and rows["sql.line_length"]["value"] == 100
    assert rows["sql.line_length"]["source"] == "project"
    assert rows["semantic.look_alike_links"]["off"] is True
    assert rows["semantic.look_alike_links"]["source"] == "project"
    assert rows["models.prefixes"]["exceptions"] == 1


@pytest.mark.parametrize("dry", [True, False])
def test_apply_counts_findings_and_compares_head(
    project: Path, monkeypatch: pytest.MonkeyPatch, isolated_registry: None, dry: bool
) -> None:
    from metrics_book.conventions import apply

    write(project, "metrics: {count_prefix: count_}\n")
    git(project, "add", "conventions.yml")
    git(project, "commit", "-qm", "Set count prefix")
    write(
        project,
        "metrics: {count_prefix: count_, rate_suffix: _percent}\n"
        "sql: {line_length: 100}\n",
    )
    for name in ("semantic_rules", "sqlfmt"):
        registry.register(
            Check(
                name, "conventions", (name, "{files}"), lambda p: p.name == "stack.yml"
            )
        )
    called = []

    def tool(argv: Sequence[str], cwd: Path) -> Outcome:
        called.append(argv[0])
        if argv[0] == "sqlfmt":
            return Outcome(
                1, "", "2 files failed formatting check.\n" + "details\n" * 50
            )
        return Outcome(
            1,
            json.dumps(
                dict(
                    file="semantic/shop.aml",
                    line=1,
                    what="Rename rate",
                    code="name",
                    field="rate",
                    value="rate",
                    rule="Use suffix",
                    suggestion="Rename",
                    rule_id="metrics.rate_suffix",
                )
            ),
        )

    monkeypatch.setattr(apply, "subprocess_runner", tool)
    before = (project / "conventions.yml").read_bytes()
    code, body = run("apply", *(["--dry-run"] if dry else []))
    assert code == 0 and sorted(called) == ["semantic_rules", "sqlfmt"]
    assert body["changed_rules"] == ["metrics.rate_suffix", "sql.line_length"]
    assert body["now_failing"] == {"metrics.rate_suffix": 1, "sql.line_length": 0}
    assert body["reformat_needed"] == 2 and body["diff"]
    generated = project / ".metrics_book/conventions.md"
    assert generated.exists() is not dry
    assert (project / "conventions.yml").read_bytes() == before
    if not dry:
        loaded = load_conventions(project)
        assert loaded is not None
        assert generated.read_text() == render(loaded)


@pytest.mark.parametrize("state", ["missing", "invalid", "unavailable", "symlink"])
def test_apply_refuses_without_writes(
    project: Path, monkeypatch: pytest.MonkeyPatch, isolated_registry: None, state: str
) -> None:
    from metrics_book.conventions import apply

    generated = project / ".metrics_book/conventions.md"
    generated.parent.mkdir(exist_ok=True)
    generated.write_text("Previous guidance\n")
    if state != "missing":
        write(
            project,
            "sql: {line_length: " + ("10" if state == "invalid" else "100") + "}\n",
        )
    if state == "unavailable":
        registry.register(Check("sqlfmt", "sql", ("sqlfmt", "{files}"), lambda p: True))
        monkeypatch.setattr(
            apply,
            "subprocess_runner",
            lambda argv, cwd: Outcome(1, "missing", started=False),
        )
    if state == "symlink":
        generated.unlink()
        generated.symlink_to(project / "stack.yml")
    before = generated.read_bytes()
    code, body = run("apply")
    assert code == 1 and body["refusals"] and body["changed"] == []
    assert generated.read_bytes() == before


@pytest.mark.parametrize("dry", [True, False])
def test_reset_one_then_all_and_noop(project: Path, dry: bool) -> None:
    write(
        project,
        "sql: {line_length: 100}\noff: [metrics.period_words]\n"
        "exceptions:\n- {rule: models.prefixes, name: fct_shop__orders, "
        "reason: Legacy}\n",
    )
    before = (project / "conventions.yml").read_bytes()
    code, body = run("reset", "models.prefixes", *(["--dry-run"] if dry else []))
    assert code == 0 and body["diff"]
    if dry:
        assert (project / "conventions.yml").read_bytes() == before
        return
    document = yaml.safe_load((project / "conventions.yml").read_text())
    assert "exceptions" not in document
    assert document["sql"]["line_length"] == 100
    assert run("reset", "metrics.period_words")[0] == 0
    assert "off" not in yaml.safe_load((project / "conventions.yml").read_text())
    assert run("reset")[0] == 0
    assert not (project / "conventions.yml").exists()
    assert not (project / ".metrics_book/conventions.md").exists()
    assert run("reset")[1]["changed"] == []


def test_reset_rolls_back_first_write_when_second_fails(
    project: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write(project, "sql: {line_length: 100}\noff: [metrics.period_words]\n")
    generated = project / ".metrics_book/conventions.md"
    generated.parent.mkdir(exist_ok=True)
    generated.write_text("Old guidance\n")
    real = os.replace
    landed: list[Path] = []

    def replace(source: Any, target: Any, *args: Any, **kwargs: Any) -> None:
        if Path(target) in (project / "conventions.yml", generated):
            landed.append(Path(target))
            if len(landed) == 2:
                raise PermissionError(13, "Injected write failure", str(target))
        real(source, target, *args, **kwargs)

    monkeypatch.setattr(os, "replace", replace)
    before = (project / "conventions.yml").read_bytes()
    assert run("reset", "sql.line_length")[0] == 1
    monkeypatch.setattr(os, "replace", real)
    assert len(landed) >= 2
    assert (project / "conventions.yml").read_bytes() == before
    assert generated.read_text() == "Old guidance\n"


def test_apply_and_reset_dry_run_write_nothing_and_show_the_diff(
    project: Path, isolated_registry: None
) -> None:
    write(project, "sql: {line_length: 100}\n")
    before = (project / "conventions.yml").read_bytes()
    for command in (("apply",), ("reset", "sql.line_length")):
        code, body = run(*command, "--dry-run")
        assert code == 0 and body["dry_run"] is True and body["diff"]
        assert (project / "conventions.yml").read_bytes() == before
        assert not (project / ".metrics_book/conventions.md").exists()


@pytest.mark.parametrize("command", [("apply",), ("reset", "sql.line_length")])
def test_a_second_command_cannot_write_while_the_project_lock_is_held(
    project: Path, isolated_registry: None, command: tuple[str, ...]
) -> None:
    write(project, "sql: {line_length: 100}\n")
    before = (project / "conventions.yml").read_bytes()
    descriptor = os.open(project, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        code, body = run(*command)
    finally:
        os.close(descriptor)
    assert code == 1
    assert body["refusals"][0]["code"] == "transaction.busy"
    assert (project / "conventions.yml").read_bytes() == before
    assert not (project / ".metrics_book/conventions.md").exists()


def test_reset_keeps_standards_and_unchanged_yaml(project: Path) -> None:
    (project / "standards").mkdir(exist_ok=True)
    (project / "standards/house.md").write_text("House style.\n")
    write(project, "# Keep this comment\nstandards: {sql: standards/house.md}\n")
    before = (project / "conventions.yml").read_bytes()
    assert run("reset", "sql.line_length")[0] == 0
    assert (project / "conventions.yml").read_bytes() == before
    assert run("reset")[0] == 0
    generated = project / ".metrics_book/conventions.md"
    assert "standards/house.md" in generated.read_text()


@pytest.mark.parametrize(
    "failure",
    [
        '{"could_not_run": "Cannot parse project"}',
        '{"rule_id": null}\nCannot read project',
        "Cannot compile project",
    ],
)
def test_apply_refuses_a_later_check_error(
    project: Path,
    monkeypatch: pytest.MonkeyPatch,
    isolated_registry: None,
    failure: str,
) -> None:
    from metrics_book.conventions import apply

    write(project, "columns: {date_suffix: _day}\n")
    for name in ("semantic_rules", "dbt_rules"):
        registry.register(Check(name, "conventions", (name,), lambda p: True))

    def tool(argv: Sequence[str], cwd: Path) -> Outcome:
        if argv[0] == "semantic_rules":
            return Outcome(1, json.dumps({"rule_id": "columns.date_suffix"}))
        return Outcome(1, failure)

    monkeypatch.setattr(apply, "subprocess_runner", tool)
    code, body = run("apply")
    assert code == 1 and body["refusals"][0]["field"] == "dbt_rules"
    assert not (project / ".metrics_book/conventions.md").exists()


def test_apply_compares_new_file_to_defaults_and_old_rules_without_old_standards(
    project: Path, isolated_registry: None
) -> None:
    write(project, "metrics: {count_prefix: count_}\n")
    code, body = run("apply", "--dry-run")
    assert code == 0 and body["changed_rules"] == ["metrics.count_prefix"]
    standards = project / "standards/old.md"
    standards.parent.mkdir(exist_ok=True)
    standards.write_text("Old standard.\n")
    write(project, "standards: {sql: standards/old.md}\n")
    git(project, "add", "conventions.yml", "standards/old.md")
    git(project, "commit", "-qm", "Add old standard")
    standards.unlink()
    write(project, "metrics: {count_prefix: count_}\n")
    code, body = run("apply", "--dry-run")
    assert code == 0 and body["changed_rules"] == ["metrics.count_prefix"]


@pytest.mark.parametrize("off", [None, "semantic_rules", "semantic_group"])
def test_apply_respects_checks_off_and_reports_skipped(
    project: Path,
    monkeypatch: pytest.MonkeyPatch,
    isolated_registry: None,
    off: str | None,
) -> None:
    from metrics_book.conventions import apply

    write(project, "metrics: {rate_suffix: _percent}\n")
    registry.register(
        Check(
            "semantic_rules",
            "semantic",
            ("semantic_rules",),
            lambda p: True,
            group="semantic_group",
        )
    )
    stack = project / "stack.yml"
    if off:
        stack.write_text(stack.read_text().replace("off: []", f"off: [{off}]"))
    called = []

    def tool(argv: Sequence[str], cwd: Path) -> Outcome:
        called.append(argv[0])
        return Outcome(1, '{"rule_id": "metrics.rate_suffix"}')

    monkeypatch.setattr(apply, "subprocess_runner", tool)
    code, body = run("apply")
    assert code == 0
    assert body["skipped"] == (["semantic_rules"] if off else [])
    assert called == ([] if off else ["semantic_rules"])
    assert body["now_failing"] == {"metrics.rate_suffix": 0 if off else 1}


@pytest.mark.parametrize(
    ("output", "exit_code", "expected"),
    [
        ('{"rule_id": null}\n{"exception_matched": 0}', 1, 0),
        ('\n{"rule_id": null}\n \t\n{"exception_matched": 0}\n', 1, 0),
        (" \n\t\n", 0, 0),
        ('{"could_not_run": "Cannot parse project"}', 1, 1),
        ('{"could_not_run": "Cannot read project"}', 0, 1),
        ('{"rule_id": "metrics.rate_suffix"}\nlog line', 1, 1),
        ("log line", 0, 1),
        ('{"rule_id": null}', 2, 1),
    ],
)
def test_apply_uses_rule_tool_status_contract(
    project: Path,
    monkeypatch: pytest.MonkeyPatch,
    isolated_registry: None,
    output: str,
    exit_code: int,
    expected: int,
) -> None:
    from metrics_book.conventions import apply

    write(project, "metrics: {rate_suffix: _percent}\n")
    registry.register(
        Check("semantic_rules", "semantic", ("semantic_rules",), lambda p: True)
    )
    monkeypatch.setattr(
        apply, "subprocess_runner", lambda argv, cwd: Outcome(exit_code, output)
    )
    code, body = run("apply")
    assert code == expected
    assert (project / ".metrics_book/conventions.md").exists() == (expected == 0)
    if expected == 0:
        assert body["now_failing"] == {"metrics.rate_suffix": 0}
    else:
        assert body["refusals"][0]["code"] == "check.run"


def test_apply_counts_reformats_only_from_sqlfmt(
    project: Path, monkeypatch: pytest.MonkeyPatch, isolated_registry: None
) -> None:
    from metrics_book.conventions import apply

    write(project, "sql: {line_length: 100}\nmetrics: {rate_suffix: _percent}\n")
    for name in ("sqlfmt", "semantic_rules"):
        registry.register(Check(name, "conventions", (name,), lambda p: True))

    def tool(argv: Sequence[str], cwd: Path) -> Outcome:
        if argv[0] == "sqlfmt":
            return Outcome(1, "", "2 files failed formatting check.\n")
        return Outcome(
            1,
            "\n".join(
                json.dumps({"rule_id": "sql.line_length", "file": f"model{i}.sql"})
                for i in range(5)
            ),
        )

    monkeypatch.setattr(apply, "subprocess_runner", tool)
    code, body = run("apply")
    assert code == 0 and body["reformat_needed"] == 2
    assert body["now_failing"]["sql.line_length"] == 5


def test_apply_reads_head_relative_to_nested_project(
    project: Path, monkeypatch: pytest.MonkeyPatch, isolated_registry: None
) -> None:
    nested = testkit.project(project / "nested", "nested_conventions")
    write(project, "metrics: {count_prefix: number_}\n")
    write(nested, "metrics: {count_prefix: count_}\n")
    git(project, "add", "conventions.yml", "nested/conventions.yml")
    git(project, "commit", "-qm", "Set separate project styles")
    write(nested, "metrics: {count_prefix: count_, rate_suffix: _percent}\n")
    monkeypatch.chdir(nested)
    code, body = run("apply", "--dry-run")
    assert code == 0 and body["changed_rules"] == ["metrics.rate_suffix"]


def test_apply_refuses_an_unknown_check_without_a_traceback(project: Path) -> None:
    write(project, "metrics: {rate_suffix: _percent}\n")
    stack = project / "stack.yml"
    stack.write_text(stack.read_text().replace("off: []", "off: [unknown_check]"))
    result = CliRunner().invoke(app, ["conventions", "apply", "--json"])
    assert result.exit_code == 2
    assert result.stdout, repr(result.exception)
    body = json.loads(result.stdout)
    assert body["ok"] is False and body["changed"] == []
    assert len(body["refusals"]) == 1
    refusal = body["refusals"][0]
    assert refusal["code"] == "project.unusable"
    assert refusal["field"] == "project" and refusal["suggestion"]
    assert "unknown_check" in refusal["rule"]
    assert isinstance(result.exception, SystemExit)
    assert "Traceback" not in result.output
    assert not (project / ".metrics_book/conventions.md").exists()


@pytest.mark.parametrize("reason,expected", [(None, 2), ("**Legacy**", 1), ("", 1)])
def test_baseline_requires_a_plain_reason_before_writes(
    project: Path, reason: str | None, expected: int
) -> None:
    write(project, "models: {prefixes: {staging: [src_]}}\n")
    before = (project / "conventions.yml").read_bytes()
    code, body = run(
        "apply", "--baseline", *(["--reason", reason] if reason is not None else [])
    )
    assert code == expected
    assert body["refusals"] and body["changed"] == []
    assert (project / "conventions.yml").read_bytes() == before
    assert not (project / ".metrics_book/conventions.md").exists()


# A dry run with a real tool is test_baseline_dry_run_counts_locked_template_findings.
def test_baseline_three_real_models_then_check(
    project: Path, monkeypatch: pytest.MonkeyPatch, hub_packages: Path
) -> None:
    use_local_hub_packages(project.parent, hub_packages, monkeypatch)
    names = [f"stg_orders__{name}" for name in ("orders", "returns", "customers")]
    folder = project / "transform/models/orders/staging"
    folder.mkdir(parents=True)
    for name in names:
        (folder / f"{name}.sql").write_text("select 1 as order_id\n")
    write(project, "models: {prefixes: {staging: [src_]}}\n")
    before = (project / "conventions.yml").read_bytes()
    # models.prefixes is dbt_rules' finding alone; the other baseline tools
    # (dbt_catalog, sqlfluff_lint) would only add their own dbt runs.
    check = next(
        c
        for c in registry.checks_for([folder / f"{names[0]}.sql"], all=False)
        if c.name == "dbt_rules"
    )
    monkeypatch.setattr(registry, "_checks", [check])
    code, body = run(
        "apply",
        "--baseline",
        "--reason",
        "Published names",
    )
    assert code == 0, body
    assert body["now_failing"] == {"models.prefixes": 0}
    assert "exceptions:" in body["diff"]
    assert (project / "conventions.yml").read_bytes() != before
    loaded = load_conventions(project)
    assert loaded is not None
    assert {(e.rule, e.name, e.reason) for e in loaded.exceptions} == {
        ("models.prefixes", name, "Published names") for name in names
    }
    (project / ".github/CODEOWNERS").write_text("* @reviewer\n")
    preview = CliRunner().invoke(app, ["check", "--dry-run", "--json", "--jobs", "1"])
    assert {row["name"] for row in json.loads(preview.stdout)["planned"]} == {
        "dbt_rules"
    }
    result = CliRunner().invoke(app, ["check", "--json", "--jobs", "1"])
    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["checks"][0]["passed"] is True


@pytest.mark.parametrize("fail_after_write", [False, True])
def test_baseline_ignores_exceptions_deduplicates_and_rolls_back(
    project: Path, isolated_registry: None, fail_after_write: bool
) -> None:
    write(
        project,
        "sql: {not_equal: ansi, line_length: 100}\nmetrics: {count_prefix: count_}\n",
    )
    generated = project / ".metrics_book/conventions.md"
    generated.write_text("Previous guidance\n")
    before = (project / "conventions.yml").read_bytes()
    script = """
import json, sys
from pathlib import Path
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.exceptions import Exceptions
name, fail = sys.argv[1:3]
no_exceptions = '--no-exceptions' in sys.argv
with Path('.metrics_book/state/calls.jsonl').open('a') as stream:
    stream.write(json.dumps([name, no_exceptions]) + '\\n')
records = {
    'sqlfluff_lint': [{'rule_id': 'sql.not_equal', 'path': 'models/orders.sql'}] * 2,
    'semantic_rules': [
        {'rule_id': 'metrics.count_prefix', 'name': 'sales.number_of_orders'}],
    'dbt_rules': [
        {'rule_id': 'models.prefixes', 'name': 'orders'},
        {'rule_id': 'sql.line_length', 'path': 'models/orders.sql'}],
    'dbt_catalog': [],
    'sqlfmt': [],
}[name]
if fail == 'True' and not no_exceptions:
    print(json.dumps({'could_not_run': 'Later check failed'}))
    raise SystemExit(1)
exceptions = Exceptions(load_conventions(Path.cwd()).exceptions)
for finding in records:
    path = 'path' in finding
    if no_exceptions or not exceptions.waives(
        finding['rule_id'], finding['path' if path else 'name'], path=path
    ):
        print(json.dumps(finding))
"""
    (project / ".metrics_book/state").mkdir(exist_ok=True)
    for name in (
        "dbt_rules",
        "dbt_catalog",
        "sqlfluff_lint",
        "semantic_rules",
        "sqlfmt",
    ):
        registry.register(
            Check(
                name,
                "conventions",
                (sys.executable, "-c", script, name, str(fail_after_write)),
                lambda path: True,
            )
        )
    code, body = run("apply", "--baseline", "--reason", "Published names")
    assert code == int(fail_after_write), body
    calls = [
        json.loads(line)
        for line in (project / ".metrics_book/state/calls.jsonl")
        .read_text()
        .splitlines()
    ]
    assert calls[:4] == [
        [name, True]
        for name in ("dbt_rules", "dbt_catalog", "sqlfluff_lint", "semantic_rules")
    ]
    assert all(not flag for _, flag in calls[4:])
    if fail_after_write:
        assert (project / "conventions.yml").read_bytes() == before
        assert generated.read_text() == "Previous guidance\n"
        assert body["changed"] == []
    else:
        loaded = load_conventions(project)
        assert loaded is not None
        assert {(e.rule, e.name or e.path) for e in loaded.exceptions} == {
            ("sql.not_equal", "models/orders.sql"),
            ("metrics.count_prefix", "sales.number_of_orders"),
        }
        assert body["now_failing"] == {
            "sql.not_equal": 0,
            "sql.line_length": 0,
            "metrics.count_prefix": 0,
        }


def test_baseline_without_new_exceptions_preserves_yaml(
    project: Path, isolated_registry: None
) -> None:
    write(project, "# Keep this comment\nmetrics: {count_prefix: count_}\n")
    before = (project / "conventions.yml").read_bytes()
    code, body = run("apply", "--baseline", "--reason", "Published names")
    assert code == 0
    assert body["changed"] == [".metrics_book/conventions.md"]
    assert (project / "conventions.yml").read_bytes() == before


def test_reason_without_baseline_is_usage_error(project: Path) -> None:
    write(project, "")
    code, body = run("apply", "--reason", "Legacy")
    assert code == 2 and body["refusals"][0]["field"] == "--reason"
    assert not (project / ".metrics_book/conventions.md").exists()


@pytest.mark.parametrize("command", ["apply", "reset"])
def test_yaml_rewrite_help_discloses_comment_loss(command: str) -> None:
    result = CliRunner().invoke(app, ["conventions", command, "--help"])
    assert result.exit_code == 0
    assert "comments and layout" in result.stdout


def test_unchanged_baseline_runs_no_tools(
    project: Path, isolated_registry: None
) -> None:
    write(project, "")
    for name in ("dbt_rules", "dbt_catalog", "sqlfluff_lint", "semantic_rules"):
        registry.register(
            Check(
                name,
                "conventions",
                (sys.executable, "-c", "raise SystemExit(2)"),
                lambda path: True,
            )
        )
    code, body = run("apply", "--baseline", "--reason", "Legacy")
    assert code == 0, body
    assert body["changed_rules"] == [] and body["checks"] == []


@pytest.mark.parametrize("previous", ["[]\n", "legacy\n", "null\n"])
def test_apply_refuses_non_mapping_at_head(project: Path, previous: str) -> None:
    (project / "conventions.yml").write_text(previous)
    git(project, "add", "conventions.yml")
    git(project, "commit", "-qm", "Record invalid conventions")
    write(project, "")
    code, body = run("apply")
    assert code == 1
    assert body["refusals"][0]["code"] == "conventions.invalid"
    assert not (project / ".metrics_book/conventions.md").exists()


def test_baseline_dry_run_counts_locked_template_findings(
    project: Path, isolated_registry: None
) -> None:
    from metrics_book.checks.tools import CONFIG
    from metrics_book.templates.library import installed_templates
    from metrics_book.templates.lock import Installed, write_lock

    template = next(t for t in installed_templates() if t.id == "ecommerce")
    locked = next(
        p
        for p in template.files()
        if p.startswith("transform/models/") and p.endswith(".sql")
    )
    for name in (locked, "transform/models/own.sql"):
        path = project / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(
            "select 1 <> 2 as value\n" if name == locked else "select 1 != 2 as value\n"
        )
    for name in ("packages.yml", "package-lock.yml"):
        (project / "transform" / name).unlink(missing_ok=True)
    write_lock(project, {template.id: Installed(template.version, {locked: "a" * 64})})
    write(project, "sql: {not_equal: ansi}\n")
    registry.register(
        Check(
            "sqlfluff_lint",
            "conventions",
            (
                sys.executable,
                "-m",
                "metrics_book.dbt_rules.lint",
                "--config",
                str(CONFIG / "sqlfluff.cfg"),
                "--dialect",
                "duckdb",
                "{files}",
            ),
            lambda p: p.suffix == ".sql" and p.is_relative_to(project / "transform"),
        )
    )
    arguments = ("apply", "--baseline", "--reason", "Published syntax")
    before = (project / "conventions.yml").read_bytes()
    dry_code, dry = run(*arguments, "--dry-run")
    assert (project / "conventions.yml").read_bytes() == before
    assert not (project / ".metrics_book/conventions.md").exists()
    real_code, real = run(*arguments)
    assert dry_code == real_code == 0, json.dumps({"dry": dry, "real": real}, indent=2)
    assert dry["now_failing"] == real["now_failing"] == {"sql.not_equal": 1}
    assert yaml.safe_load((project / "conventions.yml").read_text())["exceptions"] == [
        {
            "rule": "sql.not_equal",
            "path": "transform/models/own.sql",
            "reason": "Published syntax",
        }
    ]
