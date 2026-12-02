"""The semantic_rules check as `mb check` plans it for a project, and as it runs."""

import subprocess
from inspect import Parameter, signature
from pathlib import Path

import pytest
import testkit
from cli_support import FakeRunner
from typer.testing import CliRunner

from metrics_book.checks.findings import split_findings
from metrics_book.checks.registry import checks_for
from metrics_book.cli import app
from metrics_book.commands import check as check_command
from metrics_book.semantic_rules import __main__ as semantic_main
from metrics_book.semantic_rules.aml import AmlBlock

DATASET = Path("semantic/datasets/sales.dataset.aml")
STRAY = Path("notes/stray.aml")
DATASET_TEXT = "Dataset sales {\n  label: 'Sales'\n%s}\n"
MISSING = (
    "the description needs a line **Definition:** with text; "
    "start with Definition, When to use, Formula in that order"
)
TAGS = (
    "domain:sales",
    "unit:count",
    "tier:diagnostic",
    "direction:neutral",
    "rollup:sum",
    "importance:medium",
)
UNDESCRIBED = (
    "".join(f"  @tag('{tag}')\n" for tag in TAGS)
    + "  metric total_net_sales {\n    label: 'Total net sales'\n  }\n"
)


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)


@pytest.fixture
def project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_runner: FakeRunner
) -> Path:
    root = testkit.project(tmp_path / "acme", "acme", code_owner="@operator")
    monkeypatch.chdir(root)
    monkeypatch.setattr(check_command, "runner", fake_runner)
    write(DATASET, DATASET_TEXT % UNDESCRIBED)
    write(STRAY, "not in a semantic root")
    return root


def test_mb_check_runs_the_rules_once_on_the_files_in_a_root(
    project: Path, fake_runner: FakeRunner
) -> None:
    result = CliRunner().invoke(app, ["check", "--all", "--json"])
    assert fake_runner.calls, result.output

    (command,) = (c for c in fake_runner.calls if "metrics_book.semantic_rules" in c)
    ran = subprocess.run(command, capture_output=True, text=True, check=False)
    assert DATASET.as_posix() in command
    assert STRAY.as_posix() not in command
    assert (ran.returncode, ran.stderr) == (1, "")
    findings, rest = split_findings(ran.stdout)
    assert not rest
    assert findings[0]["rule"] != findings[0]["suggestion"]
    assert findings[0]["what"] == f"metric total_net_sales: {MISSING}"
    assert (findings[0]["field"], findings[0]["value"]) == ("description", None)
    assert all(findings[0][key] for key in ("code", "field", "rule", "suggestion"))


def test_a_file_outside_every_root_does_not_call_for_the_check(project: Path) -> None:
    assert "semantic_rules" not in {c.name for c in checks_for([STRAY], all=True)}
    assert "semantic_rules" in {c.name for c in checks_for([DATASET], all=False)}


def test_a_golden_query_file_alone_calls_for_the_check(project: Path) -> None:
    golden = Path("semantic/golden_queries/sales.yml")
    write(golden, "[]\n")
    assert "semantic_rules" in {c.name for c in checks_for([golden], all=False)}
    notes = Path("semantic/golden_queries/notes.txt")
    assert "semantic_rules" not in {c.name for c in checks_for([notes], all=False)}


def test_a_clean_root_prints_nothing_and_a_file_the_reader_cannot_read_fails(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    write(DATASET, DATASET_TEXT % "")
    assert (
        semantic_main.main([str(DATASET), str(STRAY)]),
        capsys.readouterr().out,
    ) == (0, "")

    write(DATASET, "Dataset sales {\n  label: 'Sales'\n")
    assert semantic_main.main([str(DATASET)]) == 1
    assert capsys.readouterr().out.startswith(f"{DATASET}:")


RETURNS = DATASET.with_name("returns.dataset.aml")


def test_two_changed_files_in_one_root_print_the_problems_of_one_run(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    returned = UNDESCRIBED.replace("net_sales", "returns").replace(
        "net sales", "returns"
    )
    write(RETURNS, DATASET_TEXT.replace("sales", "returns") % returned)

    assert semantic_main.main([str(DATASET), str(RETURNS)]) == 1
    findings, rest = split_findings(capsys.readouterr().out)
    assert rest == ""
    assert all(f["code"] and f["rule"] and f["suggestion"] for f in findings)
    assert [f"{f['file']}:{f['line']}: {f['what']}" for f in findings] == [
        f"{RETURNS}:3: metric total_returns: {MISSING}",
        f"{DATASET}:3: metric total_net_sales: {MISSING}",
    ]


def test_all_rule_sets_run_once_for_all_changed_files(
    project: Path, capsys: pytest.CaptureFixture[str], monkeypatch: pytest.MonkeyPatch
) -> None:
    reads = []
    original = semantic_main.read_repo

    def read(root: Path) -> list[AmlBlock]:
        reads.append(root)
        return original(root)

    monkeypatch.setattr(semantic_main, "read_repo", read)
    write(RETURNS, DATASET_TEXT.replace("sales", "returns") % "")
    write(Path("terms/cohort.md"), "No frontmatter.")
    write(Path("semantic/apps/report.html"), "<html></html>")

    assert semantic_main.main([str(DATASET), str(RETURNS)]) == 1
    findings, rest = split_findings(capsys.readouterr().out)
    assert rest == ""
    assert len(reads) == 1
    assert [finding["code"] for finding in findings] == [
        "semantic.section_form",
        "term_frontmatter",
        "report.no_description",
        "app_metadata",
    ]


def test_a_lock_the_reader_cannot_read_fails_the_check(
    project: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    write(Path("templates.lock.yml"), "templates: not a table\n")

    assert semantic_main.main([str(DATASET)]) == 1
    assert "templates.lock.yml is not what mb wrote" in capsys.readouterr().out


def test_rule_sets_share_one_keyword_signature() -> None:
    signatures = [signature(rules) for rules in semantic_main.RULE_SETS]
    assert all(
        s.parameters.keys() == signatures[0].parameters.keys() for s in signatures
    )
    assert all(
        s.parameters["conventions"].default is not Parameter.empty for s in signatures
    )
