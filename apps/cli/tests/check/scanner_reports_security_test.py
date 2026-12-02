import json
import re
from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import ModuleType
from uuid import uuid4

import pytest
from check_support import Scanner, remove_container
from cli_support import Repository, resource_prefix
from test_failure_findings import deadline_after_findings
from typer import Exit

from metrics_book.assets import ASSETS
from metrics_book.checks.builtin import SEMGREP
from metrics_book.checks.changes import all_files
from metrics_book.checks.registry import Invocation, checks_for, invocations
from metrics_book.checks.report import report as emit_report
from metrics_book.checks.runner import CheckResult, run_checks, subprocess_runner
from metrics_book.checks.semgrep import process_report
from metrics_book.checks.tools import TOOLS


@pytest.mark.parametrize("parity", [True, False], ids=["collection", "insecure-url"])
def test_zizmor_inputs_match_native_collection(
    scan: Scanner, repository: Repository, parity: bool
) -> None:
    documents = {
        ".github/workflows/unsafe.yml": "on: push\njobs: {}\n",
        "action.yml": "name: Test\ndescription: Test\n"
        "runs: {using: composite, steps: []}\n",
        ".github/dependabot.yml": "version: 2\nupdates: []\n",
        ".pre-commit-config.yaml": "repos: [{repo: http://github.com/psf/black, "
        "rev: main, hooks: [{id: black}]}]\n",
        ".pre-commit-hooks.yaml": "- {id: test, name: Test, "
        "entry: 'true', language: system}\n",
    }
    for path, content in list(documents.items()):
        if path.endswith(".yaml"):
            documents["nested/" + path.replace(".yaml", ".yml")] = content
    for path, content in documents.items():
        repository.write(path, content)
    repository.commit("Track every Zizmor input kind")
    native = scan(repository, ["zizmor", "--collect", "all", "-v", "."])
    registered = set(
        re.findall(r"registering [^\n]* key file://\./([^\n]+)", native.stderr)
    )
    assert registered, native.stderr
    paths = all_files(repository.root)
    check = next(c for c in checks_for(paths, all=True) if c.name == "zizmor")
    (invocation,) = invocations(check, paths)
    if parity:
        assert registered == set(invocation.argv[invocation.argv.index("--") + 1 :])
        return
    result = scan(repository, ["zizmor", "--format", "json", *invocation.argv[1:]])
    assert result.returncode == 14, result.stderr
    assert any(
        hit["ident"] == "insecure-url-scheme" for hit in json.loads(result.stdout)
    )


def test_semgrep_startup_failure_keeps_its_reason(
    repository: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PATH", str(repository.root))
    invocation = Invocation("semgrep", "scanners", SEMGREP, process_report)
    (result,) = run_checks([invocation], subprocess_runner, repository.root)
    assert not result.passed
    assert "requires docker" in result.output_tail


def test_zizmor_audits_tracked_gitignored_workflows(
    scan: Scanner, repository: Repository
) -> None:
    source = ".github/workflows/unsafe.yml"
    repository.write(
        source,
        "on: push\njobs:\n  unsafe:\n    runs-on: ubuntu-latest\n"
        "    steps:\n      - uses: actions/checkout@v4\n",
    )
    repository.write(".gitignore", source + "\nnode_modules/\n")
    repository.write("node_modules/action.yml", "not an action\n")
    repository.git("add", "--force", source)
    paths = all_files(repository.root)
    check = next(c for c in checks_for(paths, all=True) if c.name == "zizmor")
    (invocation,) = invocations(check, paths)
    result = scan(repository, ["zizmor", "--format", "json", *invocation.argv[1:]])
    assert result.returncode == 14, result.stderr
    assert any(
        hit["ident"] == "unpinned-uses" and not hit["ignored"]
        for hit in json.loads(result.stdout)
    )


def test_semgrep_audits_tracked_files_over_one_megabyte(
    run_checks: Callable[..., Iterator[CheckResult]],
    repository: Repository,
    capsys: pytest.CaptureFixture[str],
) -> None:
    source = "apps/unsafe.ts"
    repository.write(
        source, 'fetch("https://example.com");\n' + "// padding\n" * 100_000
    )
    repository.commit("Track a large unsafe source file")
    invocation = Invocation(
        "semgrep",
        "scanners",
        (*SEMGREP, "--config", str(ASSETS / "semgrep")),
        process_report,
    )
    (result,) = run_checks([invocation], subprocess_runner, repository.root)
    assert not result.passed
    assert any(hit["file"] == source and hit["line"] == 1 for hit in result.findings)
    assert source in result.output_tail
    with pytest.raises(Exit):
        emit_report(
            "check",
            [result],
            json_output=True,
            results_key="checks",
            code="check_failed",
            nothing_to_do="",
        )
    assert (
        json.loads(capsys.readouterr().out)["checks"][0]["findings"][0]["file"]
        == source
    )


@pytest.mark.parametrize(
    "error_type", ["Timeout", "ParseError", "OutOfMemory", "UnknownError"]
)
def test_semgrep_errors_cannot_pass(error_type: str, repo_root: Path) -> None:
    report = {
        "results": [
            dict(
                check_id="unsafe-rule",
                path="unsafe.py",
                start={"line": 1},
                extra={"message": "Unsafe call"},
            )
        ],
        "time": {"fixpoint_timeouts": [{"location": {"path": "partial.py"}}]},
        "errors": [{"type": error_type, "path": "unsafe.py", "rule_id": "rule.one"}],
    }
    outcome = process_report(json.dumps(report), "", 0, repo_root)
    code, output = outcome.exit_code, outcome.output
    assert code == 1
    assert error_type in output and "unsafe.py" in output and "rule.one" in output

    assert "semgrep_finding" in output
    assert outcome.partial_dataflow == {"count": 1, "files": ["partial.py"]}


@pytest.mark.parametrize(
    "report",
    [
        {},
        {"results": None, "errors": []},
        {"results": [{"path": "unsafe.py"}], "errors": []},
        {"results": [], "errors": [{"type": []}]},
    ],
)
def test_malformed_semgrep_reports_fail_clearly(report: object) -> None:
    outcome = process_report(json.dumps(report), "", 0, Path.cwd())
    code, output = outcome.exit_code, outcome.output
    assert code == 1
    assert "semgrep_report_failed" in output


def test_semgrep_findings_survive_a_long_scanned_path_list(tmp_path: Path) -> None:
    report = {
        "results": [
            {
                "check_id": "unsafe-rule",
                "path": "unsafe.py",
                "start": {"line": 7},
                "extra": {"message": "Unsafe call"},
            }
        ],
        "errors": [],
        "paths": {"scanned": [f"safe{i}.py" for i in range(100)]},
    }
    outcome = process_report(json.dumps(report), "", 1, tmp_path)
    code, output = outcome.exit_code, outcome.output
    assert code == 1
    finding = json.loads(output.splitlines()[0])
    assert (finding["file"], finding["line"], finding["what"]) == (
        "unsafe.py",
        7,
        "Unsafe call",
    )
    assert {"code", "rule", "suggestion"} <= finding.keys()
    assert "scanned" not in output and "safe99.py" not in output


@pytest.mark.parametrize("kind", ["PartialParsing", ["PartialParsing", []]])
def test_partial_parse_warnings_fail(
    run_checks: Callable[..., Iterator[CheckResult]],
    kind: object,
    capsys: pytest.CaptureFixture[str],
    tmp_path: Path,
) -> None:
    error = {"type": kind, "level": "warn", "path": "partial.py"}
    report = {"results": [], "errors": [error]}
    outcome = process_report(json.dumps(report), "", 0, tmp_path)
    assert outcome.exit_code == 1
    assert "PartialParsing" in outcome.output and "partial.py" in outcome.output
    (result,) = run_checks(
        [Invocation("semgrep", "scanners", ("semgrep",))],
        lambda argv, root: outcome,
        Path.cwd(),
    )
    with pytest.raises(Exit) as emitted:
        emit_report(
            "check",
            [result],
            json_output=True,
            results_key="checks",
            code="check_failed",
            nothing_to_do="",
        )
    assert emitted.value.exit_code == 1
    check = json.loads(capsys.readouterr().out)["checks"][0]
    assert not check["passed"] and check["partial_parsing"] == 1
    error["level"] = "error"
    assert process_report(json.dumps(report), "", 0, tmp_path).exit_code == 1


def test_semgrep_exception_symlinks_are_refused(
    repository: Repository, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Exercise the trusted boundary without editing the real core exception file.
    import metrics_book

    monkeypatch.setattr(
        metrics_book,
        "__file__",
        str(repository.root / "apps/cli/src/metrics_book/__init__.py"),
    )
    (repository.root / ".semgrep-exceptions.yml").symlink_to("README.md")
    outcome = process_report('{"results": [], "errors": []}', "", 0, repository.root)
    code, output = outcome.exit_code, outcome.output
    assert code == 1 and "symlink" in output


@pytest.mark.parametrize(
    "flags,file",
    [
        ((), "plain"),
        ((), "--name=requirements.txt"),
        (("--label", "--name=value"), "plain"),
        (("-m256m",), "--name=requirements.txt"),
    ],
)
def test_semgrep_deadline_removes_its_container(
    subprocess: ModuleType,
    repo_root: Path,
    monkeypatch: pytest.MonkeyPatch,
    flags: tuple[str, ...],
    file: str,
) -> None:
    deadline_after_findings(monkeypatch, True, b"started")
    label = f"{resource_prefix()}-{uuid4().hex}"

    def containers() -> list[str]:
        return subprocess.check_output(
            ["docker", "ps", "-aq", "--filter", f"label=mb.check-test={label}"],
            text=True,
        ).splitlines()

    try:
        invocation = Invocation(
            "semgrep",
            "scanners",
            (
                "docker",
                "run",
                "--rm",
                "--label",
                f"mb.check-test={label}",
                "--network=none",
                "--read-only",
                "--cap-drop=ALL",
                "--security-opt=no-new-privileges",
                "--memory=256m",
                "--cpus=1",
                "--entrypoint=sh",
                *flags,
                TOOLS["semgrep"].image,
                "-c",
                "echo started; sleep 300",
                file,
            ),
            deadline_seconds=300,
        )
        (result,) = run_checks([invocation], subprocess_runner, repo_root)
        assert not result.passed and "check.deadline" in result.output_tail
        assert "started" in result.output_tail
        assert containers() == []
    finally:
        for container in containers():
            remove_container(container)


def test_unread_worker_failures_name_every_owned_container(
    repo_root: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setenv("DOCKER_HOST", f"unix://{tmp_path}/missing.sock")
    with ThreadPoolExecutor(max_workers=2) as pool:
        for _ in range(2):
            pool.submit(
                subprocess_runner,
                ("docker", "run", TOOLS["semgrep"].image, "--help"),
                repo_root,
            )
    failures = [
        line
        for line in capsys.readouterr().err.splitlines()
        if line.startswith("scanner_cleanup_failed:")
    ]
    assert len(failures) == 2
    assert len({line.split(":")[1] for line in failures}) == 2
    assert all(f"mb-{repo_root.name}-check-" in line for line in failures)

    failed = Invocation(
        "cleanup", "scanners", ("docker", "run", TOOLS["semgrep"].image)
    )
    planned = [failed, Invocation("peer", "checks", ("true",))]
    results = list(run_checks(planned, subprocess_runner, repo_root, jobs=2))
    with pytest.raises(Exit):
        emit_report(
            "check",
            results,
            json_output=True,
            results_key="checks",
            code="check_failed",
            nothing_to_do="",
        )
    captured = capsys.readouterr()
    checks = {entry["name"]: entry for entry in json.loads(captured.out)["checks"]}
    assert set(checks) == {"cleanup", "peer"} and checks["peer"]["passed"]
    assert not checks["cleanup"]["passed"]
    assert "scanner_cleanup_failed: mb-" in checks["cleanup"]["output_tail"]
    assert "scanner_cleanup_failed: mb-" in captured.err


def test_deadline_during_container_creation_leaves_no_owned_container(
    subprocess: ModuleType,
    repo_root: Path,
) -> None:
    label = "mb-creation-test=" + uuid4().hex

    def containers() -> list[str]:
        return subprocess.check_output(
            ["docker", "ps", "-aq", "--filter", "label=" + label], text=True
        ).splitlines()

    invocation = Invocation(
        "creation",
        "scanners",
        (
            "docker",
            "run",
            "--rm",
            "--label",
            label,
            "--entrypoint",
            "sh",
            TOOLS["semgrep"].image,
            "-c",
            "sleep 300",
        ),
        deadline_seconds=0.1,
    )
    try:
        (result,) = run_checks([invocation], subprocess_runner, repo_root)
        assert not result.passed and "check.deadline" in result.output_tail
        assert containers() == []
    finally:
        for container in containers():
            remove_container(container)
