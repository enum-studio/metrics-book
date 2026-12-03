import json
import sys
from pathlib import Path
from uuid import uuid4

import pytest
import testkit
import yaml
from check_support import Scanner
from cli_support import Repository

import metrics_book
from metrics_book.assets import ASSETS
from metrics_book.checks.builtin import SEMGREP
from metrics_book.checks.registry import Invocation, checks_for
from metrics_book.checks.runner import (
    Outcome,
    format_result,
    run_checks,
    subprocess_runner,
)
from metrics_book.checks.semgrep import _taint_rules, process_report
from metrics_book.checks.semgrep_rules import PIN
from metrics_book.dev.workspace import SOURCE_ROOTS, is_trusted_core
from metrics_book.output.refusal import RefusalError


def semgrep_arguments(config: str) -> list[str]:
    return [
        "semgrep",
        "scan",
        "--error",
        "--metrics=off",
        "--config",
        config,
        "--json",
        ".",
    ]


@pytest.mark.parametrize(
    "scanner",
    [
        "gitleaks_tree",
        "gitleaks_history",
        "osv_scanner",
        "trivy_config",
        "zizmor",
        "semgrep",
        "semgrep_core_rules",
        # Not a scanner, but the build gate of a restricted domain is as
        # required (docs/specs/2026-11-29-access-by-domain.md).
        "domains",
    ],
)
def test_projects_cannot_disable_scanners(repository: Repository, scanner: str) -> None:
    testkit.project(repository.root / "project", "project")
    stack = repository.root / "project/stack.yml"
    repository.write(
        "stack.yml", stack.read_text().replace("off: []", f"off: [{scanner}]")
    )
    with pytest.raises(RefusalError) as refused:
        checks_for([Path("README.md")], all=True)
    refusal = refused.value.refusals[0]
    assert (refusal.code, refusal.field, refusal.value) == (
        "check_required",
        "stack.yml:checks.off",
        scanner,
    )


def test_gitleaks_tree_ignores_only_untracked_gitignored_paths(
    scan: Scanner,
    repository: Repository,
) -> None:
    secret = "ghp_" + uuid4().hex + "Ab3z\n"
    repository.write(".gitignore", "cache/\n")
    repository.write("cache/ignored.txt", secret)
    arguments = [
        "gitleaks",
        "dir",
        "--config",
        str(ASSETS / "config/gitleaks_config.toml"),
        "--redact",
        "--report-format",
        "json",
        "--report-path",
        "-",
        ".",
    ]
    result = scan(repository, arguments)
    assert result.returncode == 0
    repository.git("add", "--force", "cache/ignored.txt")
    result = scan(repository, arguments)
    assert result.returncode == 1
    assert [(hit["File"], hit["RuleID"]) for hit in json.loads(result.stdout)] == [
        ("cache/ignored.txt", "github-pat")
    ]


def test_gitleaks_history_skips_only_go_checksum_lines(
    scan: Scanner,
    repository: Repository,
) -> None:
    # A real public checksum line that generic-api-key reads as a key.
    checksum = (
        "cloud.google.com/go/auth v0.22.0 "
        "h1:Xp9wAKkLoeaYb5pYZZoQGz4E9sdPxIbzS3gywZE3ciQ=\n"
    )
    repository.write("tools/go.sum", checksum + f"auth_token = Zq{uuid4().hex}\n")
    repository.commit()
    result = scan(
        repository,
        [
            "gitleaks",
            "git",
            "--config",
            str(ASSETS / "config/gitleaks_history.toml"),
            "--redact",
            "--report-format",
            "json",
            "--report-path",
            "-",
            ".",
        ],
    )
    assert result.returncode == 1, result.stderr
    assert [(hit["File"], hit["StartLine"]) for hit in json.loads(result.stdout)] == [
        ("tools/go.sum", 2)
    ]


@pytest.mark.parametrize(
    "core,stale",
    [
        (False, False),
        (True, True),
        (True, False),
        ("windows", False),
        ("symlink", False),
    ],
)
def test_semgrep_exceptions_are_core_only_and_exact(
    scan: Scanner,
    repository: Repository,
    core: bool | str,
    stale: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    if core:
        layout = ".venv/Lib/site-packages" if isinstance(core, str) else "apps/cli/src"
        if core == "symlink":
            installed = repository.root / layout / "metrics_book"
            installed.mkdir(parents=True)
            source = repository.root / "apps/cli/src/metrics_book"
            source.parent.mkdir(parents=True)
            source.symlink_to(installed, target_is_directory=True)
        monkeypatch.setattr(
            metrics_book,
            "__file__",
            str(repository.root / layout / "metrics_book/__init__.py"),
        )
    assert is_trusted_core(repository.root) is (core is True)
    repository.write("stack/compose.yml", "services: {}\n")
    repository.write(
        "apps/unsafe.ts",
        'fetch("https://example.com/one");\r\nfetch("https://example.com/two");\r\n',
    )
    repository.write(
        ".semgrep-exceptions.yml",
        "- rule: no-fetch-outside-guarded-fetcher\n  file: apps/unsafe.ts\n"
        f"  line: 'fetch(\"https://example.com/{'missing' if stale else 'one'}\");'\n"
        "  reason: Approved test case\n",
    )
    argv = semgrep_arguments(str(ASSETS / "semgrep"))
    argv[-1] = "apps/unsafe.ts"
    result = scan(repository, argv)
    outcome = process_report(
        result.stdout, result.stderr, result.returncode, repository.root
    )
    status, output = outcome.exit_code, outcome.output
    assert status == 1
    if stale:
        assert "stale" in output.lower() and "apps/unsafe.ts" in output
    else:
        assert [json.loads(line)["line"] for line in output.splitlines()] == (
            [2] if core is True else [1, 2]
        )


@pytest.mark.parametrize("separator", ["\f", "\u2028", "\r"])
def test_semgrep_exception_lines_use_lf(
    scan: Scanner,
    repository: Repository,
    monkeypatch: pytest.MonkeyPatch,
    separator: str,
) -> None:
    package = repository.root / "apps/cli/src/metrics_book/__init__.py"
    monkeypatch.setattr(metrics_book, "__file__", str(package))
    repository.write(
        "apps/unsafe.ts",
        f"/*{separator}suffix\nfetch(request);\n*/ fetch(attackerUrl);\n",
    )
    entry = dict(
        rule="no-fetch-outside-guarded-fetcher",
        file="apps/unsafe.ts",
        line="fetch(request);",
        reason="Reviewed",
    )
    repository.write(".semgrep-exceptions.yml", yaml.safe_dump([entry]))
    result = scan(
        repository, [*SEMGREP, "--config", str(ASSETS / "semgrep"), "apps/unsafe.ts"]
    )
    assert [hit["start"]["line"] for hit in json.loads(result.stdout)["results"]] == [3]
    outcome = process_report(
        result.stdout, result.stderr, result.returncode, repository.root
    )
    assert outcome.exit_code == 1 and "matched 0 findings" in outcome.output


@pytest.mark.parametrize("case", [(0, False, 1), (0, True, 1), (2, True, 1)])
def test_semgrep_exception_requires_complete_analysis(
    repository: Repository,
    monkeypatch: pytest.MonkeyPatch,
    case: tuple[int, bool, int],
) -> None:
    matches, partial, code = case
    package = repository.root / "apps/cli/src/metrics_book/__init__.py"
    monkeypatch.setattr(metrics_book, "__file__", str(package))
    repository.write("unsafe.py", "unsafe()\n")
    exception = "- {rule: unsafe, file: unsafe.py, line: unsafe(), reason: Reviewed}\n"
    repository.write(".semgrep-exceptions.yml", exception)
    hit = dict(check_id="mb.semgrep.unsafe", path="unsafe.py", start={"line": 1})
    report = {"results": [hit] * matches, "errors": [], "time": {}}
    partial_file = "unsafe.py" if partial else "other.py"
    report["time"] = {"fixpoint_timeouts": [{"location": {"path": partial_file}}]}
    command = (sys.executable, "-c", f"print({json.dumps(report)!r})")
    invocation = Invocation("semgrep", "scanners", command, process_report)
    (result,) = run_checks([invocation], subprocess_runner, repository.root)
    output = format_result(result)
    assert result.passed is (code == 0)
    assert "unsafe" in output and "unsafe.py" in output
    assert "could not prove" not in output


def partial_parse(path: str) -> dict[str, object]:
    location = {"path": path, "start": {"line": 3}, "end": {"line": 3}}
    return {
        "type": ["PartialParsing", [location]],
        "level": "warn",
        "path": path,
        "rule_id": None,
        "message": f"Syntax error at line {path}:3:\n `>()` was unexpected",
    }


def excepted_report(
    repository: Repository,
    monkeypatch: pytest.MonkeyPatch,
    matches: int,
    errors: list[dict[str, object]],
) -> list[dict[str, object]]:
    """process_report's findings for one excepted line of unsafe.py."""
    package = repository.root / "apps/cli/src/metrics_book/__init__.py"
    monkeypatch.setattr(metrics_book, "__file__", str(package))
    repository.write("unsafe.py", "unsafe()\n")
    exception = "- {rule: unsafe, file: unsafe.py, line: unsafe(), reason: Reviewed}\n"
    repository.write(".semgrep-exceptions.yml", exception)
    hit = dict(
        check_id="mb.semgrep.unsafe",
        path="unsafe.py",
        start={"line": 1},
        extra={"message": "Unsafe call"},
    )
    report = {"results": [hit] * matches, "errors": errors}
    outcome = process_report(json.dumps(report), "", 1, repository.root)
    assert outcome.exit_code == 1
    return [json.loads(line) for line in outcome.output.splitlines()]


def test_semgrep_exceptions_apply_beside_parse_errors_in_other_files(
    repository: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    findings = excepted_report(
        repository, monkeypatch, 1, [partial_parse("apps/web/other.test.tsx")]
    )
    # The reviewed line is excepted; the file semgrep could not parse fails.
    assert [(each["code"], each["file"], each["line"]) for each in findings] == [
        ("semgrep_partial_parse", "apps/web/other.test.tsx", 3)
    ]
    assert "PartialParsing" in findings[0]["what"]
    assert findings[0]["suggestion"]


def test_semgrep_parse_error_in_an_excepted_file_fails_as_itself(
    repository: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    findings = excepted_report(repository, monkeypatch, 0, [partial_parse("unsafe.py")])
    assert [(each["code"], each["file"]) for each in findings] == [
        ("semgrep_partial_parse", "unsafe.py")
    ]


@pytest.mark.parametrize("matches", [0, 2])
def test_semgrep_parse_errors_elsewhere_keep_stale_exceptions_failing(
    repository: Repository, monkeypatch: pytest.MonkeyPatch, matches: int
) -> None:
    package = repository.root / "apps/cli/src/metrics_book/__init__.py"
    monkeypatch.setattr(metrics_book, "__file__", str(package))
    repository.write("unsafe.py", "unsafe()\nunsafe()\n")
    exception = "- {rule: unsafe, file: unsafe.py, line: unsafe(), reason: Reviewed}\n"
    repository.write(".semgrep-exceptions.yml", exception)
    hits = [
        dict(
            check_id="mb.semgrep.unsafe",
            path="unsafe.py",
            start={"line": line},
            extra={"message": "Unsafe call"},
        )
        for line in (1, 2)
    ][:matches]
    report = {"results": hits, "errors": [partial_parse("other.ts")]}
    outcome = process_report(json.dumps(report), "", 1, repository.root)
    assert outcome.exit_code == 1
    assert f"matched {matches} findings" in outcome.output


def test_semgrep_taint_rules_cannot_have_exceptions(
    repository: Repository,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    package = repository.root / "apps/cli/src/metrics_book/__init__.py"
    monkeypatch.setattr(metrics_book, "__file__", str(package))
    rule = next(
        rule
        for rule in json.loads(PIN.read_text())["packs"]["p/python"]
        if "dangerous-os-exec-tainted-env-args" in rule
    )
    metadata = repository.root / "taint.yml"
    metadata.write_text(json.dumps({"rules": [{"id": rule, "taint": {}}]}))
    assert rule in _taint_rules(metadata)
    repository.write("unsafe.py", "unsafe()\n")
    entry = dict(rule=rule, file="unsafe.py", line="unsafe()", reason="Reviewed")
    repository.write(".semgrep-exceptions.yml", yaml.safe_dump([entry]))
    report = dict(
        results=[dict(check_id=rule, path="unsafe.py", start={"line": 1})], errors=[]
    )
    outcome = process_report(json.dumps(report), "", 1, repository.root)
    assert (
        outcome.exit_code == 1 and rule in outcome.output and "taint" in outcome.output
    )


def test_semgrep_timeouts_fail_with_the_affected_file(
    scan: Scanner, repository: Repository, local_semgrep_cache: None
) -> None:
    source = "stack/runner/tests/jobs/prune_security_test.py"
    # Exceed the one-second rule limit even when the Docker VM is idle.
    source_text = (SOURCE_ROOTS[0] / source).read_text()
    source_text += "\nconnection.execute(f'select {value}')\n"
    repository.write(source, source_text * 12)
    invocation = Invocation(
        "semgrep",
        "scanners",
        (*semgrep_arguments(str(PIN)), "--timeout", "1"),
        process_report,
    )
    (result,) = run_checks([invocation], subprocess_runner, repository.root)
    assert not result.passed
    assert "Timeout" in result.output_tail and source in result.output_tail
    assert "no-sql-built-by-string-formatting-python" in result.output_tail
    assert SEMGREP[SEMGREP.index("--timeout") + 1] == "600"
    assert SEMGREP[SEMGREP.index("--timeout-threshold") + 1] == "1"
    complete = scan(repository, [*SEMGREP, "--config", str(PIN), source])
    report = json.loads(complete.stdout)
    assert report["errors"] == []
    assert any(hit["path"] == source for hit in report["results"])


def test_semgrep_partial_dataflow_is_reported_without_failing(tmp_path: Path) -> None:
    report = {
        "results": [],
        "errors": [],
        "time": {
            "fixpoint_timeouts": [
                {"location": {"path": "src/first.py"}},
                {"location": {"path": "src/first.py"}},
                {"location": {"path": "src/second.py"}},
            ]
        },
    }
    outcome = process_report(json.dumps(report), "", 0, tmp_path)
    assert outcome.exit_code == 0
    (result,) = run_checks(
        [Invocation("semgrep", "scanners", ("semgrep", "scan"), process_report)],
        lambda _argv, _cwd: Outcome(0, json.dumps(report)),
        tmp_path,
    )
    assert result.passed
    assert result.partial_dataflow == {
        "count": 3,
        "files": ["src/first.py", "src/second.py"],
    }
    assert "partial dataflow: 3" in format_result(result)
    assert "src/first.py" in format_result(result) and "src/second.py" in format_result(
        result
    )


def test_monitoring_factory_helpers_are_excluded_only_in_api_tests(
    scan: Scanner,
    repository: Repository,
) -> None:
    for source in ("apps/api/test/helper.ts", "apps/api/src/helper.ts"):
        repository.write(source, "createMonitoringClient({});\n")
    result = scan(
        repository,
        semgrep_arguments(str(ASSETS / "semgrep/monitoring_factories_startup.yml")),
    )
    report = json.loads(result.stdout)
    assert report["errors"] == []
    assert [hit["path"] for hit in report["results"]] == ["apps/api/src/helper.ts"]
    rules = yaml.safe_load(
        (ASSETS / "semgrep/monitoring_factories_startup.yml").read_text()
    )
    del rules["rules"][1]["paths"]["exclude"]
    repository.write("unexcluded.yml", yaml.safe_dump(rules))
    control = scan(repository, semgrep_arguments("unexcluded.yml"))
    assert {hit["path"] for hit in json.loads(control.stdout)["results"]} == {
        "apps/api/test/helper.ts",
        "apps/api/src/helper.ts",
    }
