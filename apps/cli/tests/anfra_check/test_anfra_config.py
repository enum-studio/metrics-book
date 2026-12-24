from pathlib import Path

import pytest
from anfra_check_support import write_root

from metrics_book.anfra_check.__main__ import main
from metrics_book.anfra_check.check import check_root, config_findings
from metrics_book.checks.registry import checks_for, invocations


@pytest.mark.parametrize(
    "config",
    [
        "query: {default: {input: {weekStartDay: sunday}}}",
        "query: {default: {cache: {duration: 1h}}}",
        "query: {cache: {enabled: true}}",
        "query: {locked_defaults: [input.weekStartDay]}",
        "aql: {compiler: {version: v2}}",
    ],
)
def test_mb_check_refuses_repo_week_cache_and_compiler_settings(
    tmp_path: Path, config: str
) -> None:
    root = write_root(tmp_path)
    path = root / ".anfra/config.yml"
    path.parent.mkdir()
    path.write_text(config)
    assert "anfra_config" in {check.name for check in checks_for([path], all=False)}
    findings = check_root(root)
    assert len(findings) == 1
    assert findings[0].file == path
    assert "core controls" in findings[0].message


def test_config_only_reports_the_setting_without_a_container(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = write_root(tmp_path)
    path = root / ".anfra/config.yml"
    path.parent.mkdir()
    path.write_text("query: {cache: {enabled: true}}")
    assert main(["--config-only", str(path)]) == 1
    assert "core controls query.cache" in capsys.readouterr().out


@pytest.mark.parametrize("config", ["[", "? [query, cache]\n: true"])
def test_invalid_repo_config_is_a_finding(tmp_path: Path, config: str) -> None:
    root = write_root(tmp_path)
    path = root / ".anfra/config.yml"
    path.parent.mkdir()
    path.write_text(config)
    assert len(config_findings(root)) == 1


def test_a_golden_query_calls_for_the_anfra_check(
    tmp_path: Path, repo_root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # DuckDB serves every project, so the check is told no dialect.
    path = write_root(tmp_path) / "golden_queries/sales.yml"
    path.parent.mkdir(exist_ok=True)
    path.write_text("[]\n")
    # Which checks apply is read from a whole project file.
    stack = (repo_root / "examples/ecommerce/stack.yml").read_text()
    (tmp_path / "stack.yml").write_text(stack)
    monkeypatch.chdir(tmp_path)

    (planned,) = [
        invocation
        for check in checks_for([path], all=False)
        for invocation in invocations(check, [path])
        if invocation.name == "anfra_validate"
    ]

    assert planned.argv[-2:] == ("--", str(path))
    assert "--dialect" not in planned.argv
