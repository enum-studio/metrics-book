import json
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

import defusedxml.ElementTree
import pytest

from metrics_book.checks.builtin import TEST_REPORTER
from metrics_book.checks.registry import Invocation
from metrics_book.checks.report import result_check, result_entry, run_planned
from metrics_book.checks.runner import Outcome, run_checks, subprocess_runner
from metrics_book.dev.test_resources import owned_arguments


@pytest.mark.parametrize("framework", ["pytest", "vitest"])
@pytest.mark.parametrize(
    "interrupted", [False, True], ids=["parse-error", "interrupted"]
)
def test_raw_junit_is_private_and_removed(
    tmp_path: Path,
    repo_root: Path,
    monkeypatch: pytest.MonkeyPatch,
    interrupted: bool,
    framework: str,
) -> None:
    synthetic = "synthetic-unpublished-junit-credential"
    monkeypatch.setenv("SOURCES__X", synthetic)
    folder = tmp_path / "progress"
    folder.mkdir()
    source = tmp_path / "test_probe.py"
    source.write_text(
        "import os\ndef test_probe():\n"
        "    assert os.environ['SOURCES__X'].startswith('synthetic-')\n"
    )
    metadata = tmp_path / "raw-path.json"
    (tmp_path / "conftest.py").write_text(
        "import json,os,pytest\nfrom pathlib import Path\n"
        "@pytest.hookimpl(trylast=True)\n"
        "def pytest_sessionfinish(session):\n"
        "    raw=Path(session.config.getoption('xmlpath'))\n"
        f"    Path({str(metadata)!r}).write_text(json.dumps(\n"
        "        [str(raw), raw.parent.stat().st_mode & 0o777]))\n"
        "    raw.write_text('<testsuite>'+os.environ['SOURCES__X']"
        + ("+'</testsuite>')\n" if interrupted else ")\n")
    )

    def interrupt_after_exit(output: str, stderr: str, code: int, cwd: Path) -> Outcome:
        raise KeyboardInterrupt

    argv: tuple[str, ...] = (sys.executable, "-m", "pytest", "-q", str(source))
    if framework == "vitest":
        (tmp_path / "probe.test.js").write_text(
            "test('probe', () => expect(process.env.SOURCES__X)"
            ".toMatch(/^synthetic-/));"
        )
        config = tmp_path / "vitest.config.mjs"
        config.write_text(
            "import {writeFileSync,statSync} from 'node:fs';\n"
            "import {dirname} from 'node:path';\n"
            "const raw=process.argv.find(a=>a.startsWith('--outputFile.junit='))"
            ".split('=')[1];\nprocess.on('exit', () => {\n"
            f"writeFileSync({str(metadata)!r}, JSON.stringify("
            "[raw, statSync(dirname(raw)).mode & 0o777]));\n"
            "writeFileSync(raw, '<testsuite>'+process.env.SOURCES__X"
            + ("+'</testsuite>');\n" if interrupted else ");\n")
            + "});\nexport default {test: {globals: true}};\n"
        )
        argv = (
            "node",
            str(repo_root / "apps/api/node_modules/vitest/vitest.mjs"),
            "run",
            "--root",
            str(tmp_path),
            "--config",
            str(config),
        )
    invocation = Invocation(
        framework,
        "test",
        argv,
        postprocess=interrupt_after_exit if interrupted else None,
    )
    try:
        (result,) = run_planned(
            [invocation],
            subprocess_runner,
            tmp_path,
            json_output=True,
            progress=folder / "progress.jsonl",
            run_id="run",
        )
    except KeyboardInterrupt:
        assert interrupted
        assert not list(folder.glob("*.xml"))
    else:
        assert not interrupted and result.passed
        report = Path(str(result.junit_xml))
        assert defusedxml.ElementTree.parse(report).findall(".//testcase")
        assert not defusedxml.ElementTree.parse(report).findall(".//failure")
        assert report.stat().st_mode & 0o777 == 0o600
    raw_path, mode = json.loads(metadata.read_text())
    raw = Path(raw_path)
    assert mode == 0o700 and folder not in raw.parents
    assert not raw.exists() and not raw.parent.exists()
    assert all(
        synthetic.encode() not in path.read_bytes()
        for path in folder.rglob("*")
        if path.is_file()
    )


def test_entity_declarations_in_a_raw_report_are_never_expanded(
    tmp_path: Path,
) -> None:
    source = tmp_path / "test_probe.py"
    source.write_text("def test_probe():\n    pass\n")
    (tmp_path / "conftest.py").write_text(
        "import pytest\nfrom pathlib import Path\n"
        "@pytest.hookimpl(trylast=True)\n"
        "def pytest_sessionfinish(session):\n"
        "    Path(session.config.getoption('xmlpath')).write_text(\n"
        "        '<!DOCTYPE t [<!ENTITY x \"expanded-entity\">]>'\n"
        "        '<testsuite name=\"&x;\"/>')\n"
    )
    invocation = Invocation(
        "pytest", "test", (sys.executable, "-m", "pytest", "-q", str(source))
    )
    (result,) = run_planned(
        [invocation],
        subprocess_runner,
        tmp_path,
        json_output=True,
        progress=tmp_path / "progress.jsonl",
        run_id="run",
    )
    assert result.passed
    report = Path(str(result.junit_xml))
    assert "expanded-entity" not in report.read_text()
    root = defusedxml.ElementTree.parse(report).getroot()
    assert root is not None and root.get("name") == "pytest"


@pytest.mark.parametrize("framework", ["pytest", "vitest"])
def test_failed_checks_preserve_tracebacks(
    tmp_path: Path, repo_root: Path, framework: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    synthetic = "synthetic-artifact-credential<&"
    monkeypatch.setenv("SOURCES__X", synthetic)
    progress = tmp_path / "progress-run.jsonl"
    progress.touch()
    if framework == "pytest":
        source = tmp_path / "test_probe.py"
        source.write_text(
            "import os\ndef test_probe():\n"
            "    assert False, 'traceback sentinel ' + os.environ['SOURCES__X']\n"
        )
        argv: tuple[str, ...] = (sys.executable, "-m", "pytest", "-q", str(source))
    else:
        source = tmp_path / "probe.test.js"
        source.write_text(
            "test('probe', () => { throw Error('traceback sentinel ' "
            "+ process.env.SOURCES__X); });"
            "test('console', () => console.log(process.env.SOURCES__X));"
        )
        config = tmp_path / "vitest.config.mjs"
        config.write_text("export default {test: {globals: true}};")
        argv = (
            "node",
            str(repo_root / "apps/api/node_modules/vitest/vitest.mjs"),
            "run",
            "--root",
            str(tmp_path),
            "--config",
            str(config),
            "--reporter=default",
            f"--reporter={TEST_REPORTER}",
        )
    (result,) = run_planned(
        [Invocation(framework, "test", argv)],
        subprocess_runner,
        tmp_path,
        json_output=True,
        progress=progress,
        run_id="run",
    )
    assert not result.passed and result.exit_code == 1
    entry = result_entry(result, result_check(result, "check.run"))
    report = Path(str(entry["junit_xml"]))
    assert report.parent == progress.parent
    published = report.read_text()
    assert synthetic not in published and "[redacted]" in published
    assert report.stat().st_mode & 0o777 == 0o600
    assert defusedxml.ElementTree.parse(report).findall(".//system-out") == []
    (failure,) = defusedxml.ElementTree.parse(report).findall(".//failure")
    assert "traceback sentinel" in (failure.text or "")
    assert source.name in (failure.text or "")
    started, finished = map(json.loads, progress.read_text().splitlines())
    assert (started["status"], finished["status"]) == ("started", "failed")
    assert finished["junit_xml"] == str(report)
    if framework == "vitest":
        assert result.findings[0]["code"] == "test_failed"
        assert "traceback sentinel" in str(result.findings[0]["traceback"])


@pytest.mark.parametrize("framework", ["pytest", "vitest"])
def test_deadline_keeps_an_earlier_traceback(
    repo_root: Path, framework: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    state = repo_root / ".metrics_book/state"
    state.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=state) as directory:
        root = Path(directory)
        source = root / "test_failure_then_wait.py"
        source.write_text(
            "import time\ndef test_a():\n    assert False, 'early traceback'\n"
            "def test_b():\n    time.sleep(300)\n"
        )
        # The probe needs no Docker; deselecting it skips the session's Docker sweep.
        argv: tuple[str, ...] = (
            sys.executable,
            "-m",
            "pytest",
            "-q",
            "-m",
            "not docker",
            str(source),
        )
        if framework == "vitest":
            source.unlink()
            source = root / "probe.test.js"
            source.write_text("test('a', () => {throw Error('early traceback')});\n")
            (root / "hold.test.js").write_text(
                "test('b', () => new Promise(() => {}), 300000);\n"
            )
            config = root / "vitest.config.mjs"
            config.write_text("export default {test: {globals: true}};")
            argv = (
                "node",
                str(repo_root / "apps/api/node_modules/vitest/vitest.mjs"),
                "run",
                "--root",
                str(root),
                "--config",
                str(config),
                "--reporter=default",
                f"--reporter={TEST_REPORTER}",
            )
        original = subprocess.Popen.communicate
        prefix = ""

        def after_failure(
            process: subprocess.Popen[str],
            input: str | None = None,
            timeout: float | None = None,
        ) -> tuple[str, str]:
            nonlocal prefix
            if not prefix:
                assert process.stdout is not None
                for line in iter(process.stdout.readline, ""):
                    prefix += line
                    if '"code"' in line and '"test_failed"' in line:
                        break
                timeout = 0
            output, errors = original(process, input=input, timeout=timeout)
            return prefix + output, errors

        monkeypatch.setattr(subprocess.Popen, "communicate", after_failure)
        progress = root / "progress.jsonl"
        (result,) = run_planned(
            [
                Invocation(
                    framework,
                    "test",
                    argv,
                )
            ],
            subprocess_runner,
            repo_root,
            json_output=True,
            progress=progress,
            run_id="run",
        )
        assert any(f["code"] == "check.deadline" for f in result.findings)
        (failure,) = defusedxml.ElementTree.parse(str(result.junit_xml)).findall(
            ".//failure"
        )
        assert "early traceback" in (failure.text or "")
        assert source.name in (failure.text or "")


def test_cleanup_refusal_is_reported_and_keeps_its_marker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert owned_arguments(()) == ()
    docker = tmp_path / "docker"
    docker.write_text(
        f"#!{sys.executable}\nimport json,sys\nfrom pathlib import Path\n"
        f"root=Path({str(tmp_path)!r})\na=sys.argv[1:]\n"
        "if a[1]=='ls': print('owned' if a[0]=='container' else '')\n"
        "elif a[1]=='inspect':\n"
        " if a[0]=='image': print('{}')\n"
        " elif a[-2]=='--format={{.Image}}': print('image')\n"
        " else:\n"
        "  run=next((root/'.metrics_book/state/check-docker').iterdir()).name\n"
        "  print(json.dumps({'org.metrics-book.test-checkout':str(root),"
        "'org.metrics-book.test-run':'test','org.metrics-book.test-owner':'1',"
        "'org.metrics-book.check-run':run}))\n"
        "elif a[1]=='rm': (root/'refused').touch(); sys.exit(1)\n"
    )
    docker.chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path))
    invocation = Invocation(
        "cleanup",
        "test",
        (
            sys.executable,
            "-c",
            "from metrics_book.dev.test_resources import resource_labels; "
            "resource_labels()",
        ),
        environment={
            "MB_TEST_DOCKER_CHECKOUT": str(tmp_path),
            "MB_TEST_DOCKER_RUN_ID": "test",
            "MB_TEST_DOCKER_OWNER": "1",
        },
    )
    monkeypatch.setattr(
        "metrics_book.checks.runner.time",
        SimpleNamespace(
            perf_counter=lambda: 1801 if (tmp_path / "refused").exists() else 0
        ),
    )
    (result,) = run_checks([invocation], subprocess_runner, tmp_path)
    entry = result_entry(result, result_check(result, "check.run"))
    assert not result.passed and result.exit_code == 0
    assert result.findings[0]["code"] == "check.docker_cleanup"
    assert result.findings[0]["value"] == ("container owned",)
    assert not any(f["code"] == "check.deadline" for f in result.findings)
    assert "owned" in json.dumps(entry)
    assert len(list((tmp_path / ".metrics_book/state/check-docker").iterdir())) == 1
