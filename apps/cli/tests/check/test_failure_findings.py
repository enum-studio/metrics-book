import json
import subprocess
import sys
import time
import zipfile
from pathlib import Path

import pytest
from cli_support import Repository, Shipped, installed_wheel, link_node_packages

from metrics_book.checks.registry import Invocation
from metrics_book.checks.runner import STOP_GRACE_SECONDS, run_checks, subprocess_runner
from metrics_book.checks.semgrep import process_report


def findings_reported(output: bytes) -> bool:
    # A deadline must not cut off the last record between its code and closing brace.
    output = output.rpartition(b"\n")[0]
    return output.count(b'"test_failed"') >= 2 or output.count(b'"check_id"') == 60


@pytest.mark.parametrize(
    ("record", "count"),
    [(b'{"code":"test_failed"}', 2), (b'{"check_id":"rule"}', 60)],
)
def test_deadline_waits_for_complete_records(record: bytes, count: int) -> None:
    output = b"\n".join([record] * (count - 1)) + b"\n" + record[:-1]
    assert not findings_reported(output)
    assert findings_reported(output + b"}\n")


def deadline_after_findings(
    monkeypatch: pytest.MonkeyPatch,
    killed: bool,
    marker: bytes = b"",
    *,
    chatter: bool = False,
) -> None:
    if not killed:
        return
    communicate = subprocess.Popen.communicate

    def observed(
        process: subprocess.Popen[str],
        input: str | None = None,
        timeout: float | None = None,
    ) -> tuple[str, str]:
        assert isinstance(process.args, list)
        assert isinstance(process.args[-1], str)
        if (
            marker
            and process.args[:2] == ["docker", "rm"]
            and process.args[-1].startswith("mb-")
        ):
            assert process.args[2:-1] == ["--force", "--volumes"]
        # After a deadline the runner reads for the TERM grace, then 0.5 s after KILL.
        stopping = timeout in (STOP_GRACE_SECONDS, 0.5)
        if stopping or (marker and process.args[:2] != ["docker", "run"]):
            return communicate(process, input, timeout=timeout)
        if marker and process.args[:2] == ["docker", "run"]:
            assert timeout is not None and timeout > 120
            assert "--rm" in process.args
        bound = time.monotonic() + 300
        while time.monotonic() < bound:
            try:
                return communicate(process, input, timeout=0.1)
            except subprocess.TimeoutExpired as error:
                output = error.output or b""
                ready = (marker and marker in output) or findings_reported(output)
                if ready and (not chatter or b"chatter\n" in output):
                    return communicate(process, input, timeout=0)
        raise AssertionError("Child did not report its failures within 300 seconds")

    monkeypatch.setattr(subprocess.Popen, "communicate", observed)


@pytest.mark.parametrize("killed", [False, True])
def test_semgrep_keeps_every_finding_and_redacts(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    killed: bool,
) -> None:
    deadline_after_findings(monkeypatch, killed)
    hits = [
        dict(
            path=f"source_{i}_synthetic-check-secret.py",
            start={"line": i + 1},
            check_id="unsafe-synthetic-check-secret",
            extra={
                "message": "synthetic-check-secret",
                "fix": "synthetic-check-secret",
            },
        )
        for i in range(60)
    ]
    child = tmp_path / "scanner.py"
    child.write_text(
        "import sys, time\n"
        f"print({json.dumps(json.dumps(dict(results=hits, errors=[])))}, flush=True)\n"
        "print('scanner warning\\n' * 100, file=sys.stderr, flush=True)\n"
        f"while {killed}: time.sleep(1)\n"
    )
    (result,) = run_checks(
        [
            Invocation(
                "semgrep",
                "scanners",
                (sys.executable, str(child)),
                process_report,
                environment={"AUTH_SECRET": "synthetic-check-secret"},
            )
        ],
        subprocess_runner,
        tmp_path,
    )
    findings = [hit for hit in result.findings if hit["code"] == "semgrep_finding"]
    assert not result.passed and len(findings) == 60
    assert findings[0] == dict(
        file="source_0_[redacted].py",
        line=1,
        rule="unsafe-[redacted]",
        what="[redacted]",
        code="semgrep_finding",
        suggestion="[redacted]",
    )
    assert "synthetic-check-secret" not in json.dumps(result.__dict__)


@pytest.mark.parametrize(
    ("tool", "killed"),
    [
        ("pytest", False),
        ("pytest", True),
        ("vitest", False),
        ("vitest", True),
        ("collection", False),
        ("unhandled", False),
    ],
)
def test_failed_tests_survive_chatter_and_deadlines(
    tmp_path: Path,
    repo_root: Path,
    monkeypatch: pytest.MonkeyPatch,
    tool: str,
    killed: bool,
) -> None:
    deadline_after_findings(monkeypatch, killed, chatter=tool == "vitest")
    monkeypatch.setenv("SOURCES__CHECK_TEST", "synthetic-test-secret")
    argv: tuple[str, ...]
    if tool in {"pytest", "collection"}:
        (tmp_path / "conftest.py").write_text((repo_root / "conftest.py").read_text())
        (tmp_path / "test_child.py").write_text(
            "import time, pytest\n"
            "@pytest.mark.parametrize('case', [1, 'synthetic-test-secret'])\n"
            "def test_failure(case): assert False\n"
            "def test_after():\n print('chatter\\n' * 100)\n"
            f" while {killed}: time.sleep(1)\n"
        )
        if tool == "collection":
            (tmp_path / "test_child.py").write_text(
                "raise RuntimeError('synthetic-test-secret')"
            )
        argv = (sys.executable, "-m", "pytest", "-q", "-n", "2", str(tmp_path))
    else:
        (tmp_path / "vitest.config.mjs").write_text(
            "export default {test: {testTimeout: 0, includeTaskLocation: true, "
            # Vitest runs larger files first; two workers let the failing file
            # finish while the hanging one runs, even on a 2-CPU machine.
            "maxWorkers: 2}}"
        )
        failing_tests = (
            "import { test, expect } from 'vitest';\n"
            "test.each([1, 'synthetic-test-secret'])('test_failure %s', "
            "() => expect(1).toBe(2));\n"
        )
        after = (
            "test('after', async () => { console.log('chatter\\n'.repeat(100)); "
            # An unresolved promise alone does not keep Node's event loop alive.
            "await new Promise(r => { "
            f"if ({str(killed).lower()}) setInterval(() => {{}}, 1000); else r(); "
            "}); "
            "});"
        )
        (tmp_path / "child.test.ts").write_text(
            failing_tests + ("" if killed else after)
        )
        if killed:
            # Finishing the failure file flushes Vitest's throttled task updates.
            (tmp_path / "after.test.ts").write_text(
                "import { test } from 'vitest';\n" + after
            )
        if tool == "unhandled":
            (tmp_path / "child.test.ts").write_text(
                "import {test} from 'vitest';\n"
                "test('passes', async () => { "
                "Promise.reject(new Error('synthetic-test-secret')); "
                "await new Promise(r => setImmediate(r)); });"
            )
        from metrics_book.checks.builtin import TEST_REPORTER

        argv = (
            "pnpm",
            "--dir",
            str(repo_root / "apps/api"),
            "exec",
            "vitest",
            "run",
            "--root",
            str(tmp_path),
            "--config",
            str(tmp_path / "vitest.config.mjs"),
            "--reporter=default",
            "--reporter",
            str(TEST_REPORTER),
        )
    (result,) = run_checks(
        [Invocation(tool, "tests", argv)],
        subprocess_runner,
        repo_root,
    )
    failures = [
        hit
        for hit in result.findings
        if hit["code"] in {"test_failed", "unhandled_error"}
    ]
    assert not result.passed and len(failures) == (1 if tool == "unhandled" else 2), (
        result.output_tail
    )
    assert (
        all("test_failure" in str(hit["what"]) for hit in failures)
        if tool in {"pytest", "vitest"}
        else "[redacted]" in str(failures[0]["what"])
    )
    if tool in {"vitest", "unhandled"}:
        assert str(failures[0]["file"]).endswith("child.test.ts")
        line = failures[0]["line"]
        assert isinstance(line, int) and line > 0
    if tool == "vitest" and killed:
        assert "chatter" in result.output_tail
    if tool == "collection":
        assert all(str(hit["file"]).endswith("test_child.py") for hit in failures)
    assert "synthetic-test-secret" not in json.dumps(result.__dict__)
    assert any(hit["code"] == "check.deadline" for hit in result.findings) == killed


def test_installed_wheel_loads_the_vitest_reporter(
    shipped: Shipped,
    repository: Repository,
    repo_root: Path,
    tmp_path: Path,
) -> None:
    with zipfile.ZipFile(shipped.path) as archive:
        assert "metrics_book/checks/failure-reporter.mjs" in archive.namelist()
    repository.write(".gitignore", "node_modules\n")
    repository.write("package.json", '{"private":true}')
    repository.write("pnpm-workspace.yaml", "packages: ['apps/*']\n")
    repository.write("apps/probe/package.json", '{"name":"probe","type":"module"}')
    repository.write(
        "apps/probe/probe.test.js",
        "import {test,expect} from 'vitest';\n"
        "test('wheel reporter',()=>expect(1).toBe(2));\n",
    )
    link_node_packages(repository.root, repo_root, [], repo_root / "node_modules")
    link_node_packages(
        repository.root / "apps/probe",
        repo_root,
        ["vitest"],
        repo_root / "apps/api/node_modules",
    )
    repository.git("add", ".")
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "from metrics_book.cli import app; app(prog_name='mb')",
            "check",
            "--area",
            "--staged",
            "--json",
            "--jobs",
            "1",
        ],
        cwd=repository.root,
        env=installed_wheel(shipped.path, tmp_path / "wheel"),
        capture_output=True,
        text=True,
        check=False,
        timeout=300,
    )
    report = json.loads(result.stdout)
    vitest = next(
        check for check in report["checks"] if check["name"] == "vitest apps/probe"
    )
    assert any(hit["what"] == "wheel reporter" for hit in vitest.get("findings", [])), (
        vitest
    )
