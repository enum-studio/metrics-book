import json
import shutil
import sys
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path

import pytest
import testkit
from cli_support import Repository, use_local_hub_packages
from typer.testing import CliRunner

from metrics_book.checks import registry
from metrics_book.checks.conventions import applies_to
from metrics_book.checks.registry import Check, Outcome, register
from metrics_book.cli import app


def run(*flags: str) -> tuple[int, dict]:
    result = CliRunner().invoke(app, ["check", "--jobs", "1", "--json", *flags])
    assert result.stdout, repr(result.exception)
    return result.exit_code, json.loads(result.stdout)


def tool(name: str, output: str = "", status: int = 0) -> None:
    register(
        Check(
            name,
            "conventions",
            (
                sys.executable,
                "-c",
                f"print({output!r}); raise SystemExit({status})",
                "{files}",
            ),
            lambda path: path.suffix in {".sql", ".aml"},
            needs_all=name == "dbt_catalog",
        )
    )


@pytest.mark.parametrize(
    "source", ["conventions.yml", ".metrics_book/conventions.md", "templates.lock.yml"]
)
def test_style_change_widens_only_rule_checks(
    repository: Repository, isolated_registry: None, source: str
) -> None:
    repository.write("models/orders.sql", "select 1\n")
    repository.write("semantic/orders.aml", "Model orders {}\n")
    repository.write("untouched.py", "x = 1\n")
    repository.commit("Add project files")
    repository.write(source, "format: 1\n")
    for name in (
        "sqlfmt",
        "sqlfluff_lint",
        "dbt_rules",
        "semantic_rules",
        "staging_contracts",
        "unrelated",
    ):
        tool(name)
    code, body = run("--dry-run")
    assert code == 0
    planned = {row["name"]: row["argv"] for row in body["planned"]}
    assert set(planned) == {
        "sqlfmt",
        "sqlfluff_lint",
        "dbt_rules",
        "semantic_rules",
        "staging_contracts",
    }
    assert all("models/orders.sql" in argv for argv in planned.values())
    assert all("semantic/orders.aml" in argv for argv in planned.values())


@pytest.mark.parametrize(
    "owners",
    [
        "",
        "/conventions.yml\n/standards/\n",
        "* @reviewer\n/standards/\n",
        "* @reviewer\n",
    ],
)
def test_json_counts_effective_changes_and_warns_without_owners(
    repository: Repository,
    isolated_registry: None,
    owners: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = testkit.project(repository.root / "project", "owner_warning")
    repository = Repository(root)
    repository.commit()
    monkeypatch.chdir(root)
    repository.write(
        "conventions.yml",
        "format: 1\nsql: {line_length: 88}\nmodels: {prefixes: {staging: [src_]}}\n"
        "off: [metrics.period_words]\nexceptions:\n"
        "- {rule: models.prefixes, name: orders, reason: Legacy}\n",
    )
    repository.write(
        ".github/CODEOWNERS",
        owners + "/secrets/ @reviewer\n/secrets.yml @reviewer\n"
        "/.github/CODEOWNERS @reviewer\n",
    )
    code, body = run()
    assert code == 0
    assert body["conventions"] == {"rules_changed": 1, "rules_off": 1, "exceptions": 1}
    warnings = [f for c in body["checks"] for f in c.get("findings", [])]
    expected = (
        []
        if owners == "* @reviewer\n"
        else ["/standards/"]
        if owners.startswith("*")
        else ["/conventions.yml", "/standards/"]
    )
    assert [warning["value"] for warning in warnings] == expected
    assert all(warning["severity"] == "warning" for warning in warnings)


@pytest.mark.parametrize("mode", [[], ["--all"], ["--all", "--jobs", "4"]])
@pytest.mark.parametrize(
    "state", ["matched", "unused", "missing", "unavailable", "malformed", "off"]
)
def test_unused_exceptions_need_complete_rule_evidence(
    repository: Repository, isolated_registry: None, mode: list[str], state: str
) -> None:
    repository.write("model.sql", "select 1\n")
    repository.write(
        "conventions.yml",
        "format: 1\nexceptions:\n"
        "- {rule: columns.date_suffix, name: orders.created, reason: Legacy}\n",
    )
    if state == "off":
        repository.write(
            "stack.yml",
            "format: 1\nname: conventions_project\ncore: 0.1.0\n"
            "warehouse: {type: duckdb, settings: {}}\nsecrets: {provider: env}\n"
            "schedules: []\nsearch: {provider: openai, model: text-embedding-3-large}\n"
            "checks: {off: [dbt_catalog]}\n",
        )
        repository.write("secrets.yml", "secrets: []\n")
        repository.write(".github/CODEOWNERS", "* @reviewer\n")
    for name in ("dbt_rules", "dbt_catalog", "semantic_rules"):
        if state == "missing" and name == "dbt_catalog":
            continue
        output, status = "", 0
        if state == "matched" and name == "dbt_rules":
            output = (
                json.dumps(
                    {
                        "exception_matched": {
                            "rule": "columns.date_suffix",
                            "name": "orders.created",
                        }
                    }
                )
                + '\n{"rule_id": null}' * 60
            )
        if name == "semantic_rules":
            output = (
                '{"could_not_run": "Unavailable"}'
                if state == "unavailable"
                else "bad output"
                if state == "malformed"
                else output
            )
            status = int(state == "unavailable")
        tool(name, output, status)
    code, body = run(*mode)
    unused = [
        r for r in body["refusals"] if r["code"] == "conventions.exception_unused"
    ]
    assert bool(unused) == (bool(mode) and state == "unused")
    if state in {"unavailable", "malformed"}:
        assert code == int(state == "unavailable")
    if unused:
        assert code == 1
        assert unused[0]["field"] == "conventions.yml:exceptions[0]"
        assert unused[0]["value"] == "orders.created"
        assert "Remove" in unused[0]["suggestion"]


@pytest.mark.parametrize("dry", [False, True])
def test_broken_style_is_reported_by_its_check(
    repository: Repository, isolated_registry: None, dry: bool
) -> None:
    root = testkit.project(repository.root / "project", "broken_style")
    repository.write("conventions.yml", "format: [")
    register(
        Check(
            "conventions",
            "conventions",
            (sys.executable, "-m", "metrics_book.conventions", str(root)),
            lambda path: True,
        )
    )
    (root / "conventions.yml").write_text("format: [")
    tool("unrelated")
    repository.write("model.sql", "select 1")
    code, body = run(*(["--dry-run"] if dry else []))
    assert code == (0 if dry else 1)
    assert {row["name"] for row in body["planned" if dry else "checks"]} == {
        "conventions",
        "unrelated",
    }


def test_existing_project_warns_before_style_is_added(
    repository: Repository, isolated_registry: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = testkit.project(repository.root / "project", "owner_warning")
    (root / ".github/CODEOWNERS").write_text(
        "/secrets/ @reviewer\n/secrets.yml @reviewer\n/.github/CODEOWNERS @reviewer\n"
    )
    Repository(root).commit()
    monkeypatch.chdir(root)
    code, body = run()
    assert code == 0, body
    assert {f["value"] for c in body["checks"] for f in c.get("findings", [])} == {
        "/conventions.yml",
        "/standards/",
    }


def test_ecommerce_all_rule_tools_emit_only_json(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, hub_packages: Path
) -> None:
    use_local_hub_packages(tmp_path, hub_packages, monkeypatch)
    source = Path(__file__).resolve().parents[4] / "examples/ecommerce"
    root = tmp_path / "project"
    shutil.copytree(
        source,
        root,
        ignore=shutil.ignore_patterns(
            ".env*", "*.key", ".git", "target", "dbt_packages", "logs", ".metrics_book"
        ),
    )
    Repository(root).commit()
    (root / "conventions.yml").write_text("format: 1\n")
    monkeypatch.chdir(root)
    names = {"dbt_rules", "dbt_catalog", "sqlfluff_lint", "semantic_rules"}

    def evidence(output: str, stderr: str, status: int, cwd: Path) -> Outcome:
        assert not stderr
        for line in output.splitlines():
            record = json.loads(line)
            assert isinstance(record, dict) and "could_not_run" not in record
        return Outcome(status, output, stderr)

    # The tools judge the whole project (sqlfluff lints every model node whatever
    # files it gets, dbt_rules runs per project, semantic_rules takes no file
    # arguments), so five files of each kind still exercise every rule.
    sample = {
        path.name
        for suffix in (".sql", ".aml")
        for path in sorted(root.rglob(f"*{suffix}"))[:5]
    }

    def sampled(applies_to: Callable[[Path], bool]) -> Callable[[Path], bool]:
        return lambda path: (
            applies_to(path)
            and (path.suffix not in {".sql", ".aml"} or path.name in sample)
        )

    selected = [
        replace(c, postprocess=evidence, applies_to=sampled(c.applies_to))
        if not c.needs_all
        else replace(c, postprocess=evidence)
        for c in registry.checks_for(
            [Path("stack.yml"), *root.rglob("*.sql"), *root.rglob("*.aml")], all=True
        )
        if c.name in names
    ]
    monkeypatch.setattr(registry, "_checks", selected)
    _, body = run("--all", "--jobs", "4")
    assert {c["name"] for c in body["checks"]} == names | {"conventions_review"}


@pytest.mark.parametrize("jobs", ["1", "4"])
def test_malformed_evidence_leaves_only_its_tools_exceptions_unjudged(
    repository: Repository, isolated_registry: None, jobs: str
) -> None:
    repository.write("model.sql", "select 1")
    repository.write(
        "conventions.yml",
        "format: 1\nexceptions:\n"
        "- {rule: models.prefixes, name: orders, reason: Legacy}\n"
        "- {rule: metrics.count_prefix, name: sales.orders, reason: Legacy}\n",
    )
    tool("dbt_rules", "stray line")
    tool("semantic_rules", '{"rule_id": null}')
    code, body = run("--all", "--jobs", jobs)
    assert code == 1
    assert [
        r["value"]
        for r in body["refusals"]
        if r["code"] == "conventions.exception_unused"
    ] == ["sales.orders"]
    assert all(c["passed"] for c in body["checks"] if c["name"] != "conventions_review")


def test_a_second_check_in_one_process_sees_a_nested_conventions_file(
    repository: Repository, isolated_registry: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = testkit.project(
        repository.root / "project", "nested_rerun", code_owner="@operator"
    )
    Repository(root).commit()
    monkeypatch.chdir(root)
    register(
        Check(
            "conventions",
            "conventions",
            (sys.executable, "-c", "pass", "{files}"),
            applies_to,
            required=True,
        )
    )

    def planned() -> set[str]:
        code, body = run("--dry-run")
        assert code == 0, body
        return {row["name"] for row in body["planned"]}

    assert "conventions" not in planned()
    (root / "transform/conventions.yml").write_text("format: 1\n")
    assert "conventions" in planned()
