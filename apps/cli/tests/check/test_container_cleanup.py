import json
import subprocess
import sys
import time
from collections.abc import Callable
from contextvars import ContextVar
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from typer import Exit

from metrics_book.checks import runner
from metrics_book.checks.registry import Invocation
from metrics_book.checks.report import report
from metrics_book.checks.tools import TOOLS


@pytest.mark.parametrize(
    "route",
    [
        "0",
        "1",
        "2",
        "125",
        "126",
        "127",
        "130",
        "137",
        "143",
        "no_rm",
        "deadline",
        "exception",
        "killed",
        "cancelled",
        "cancelled_exit",
        "false",
        "detached",
        "progress",
        "hang",
        "late",
        "orphans",
        "orphans_error",
        "orphans_start",
        "orphans_parse",
        "orphans_date",
        "no_reap",
    ],
)
def test_container_cleanup_routes(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    route: str,
    capsys: pytest.CaptureFixture[str],
) -> None:
    docker = tmp_path / "docker"
    log = tmp_path / "calls"
    prefix = runner._container_prefix(tmp_path)
    if route.startswith("orphans"):
        assert prefix != runner._container_prefix(
            tmp_path.parent / "sibling" / tmp_path.name
        )
    legacy = prefix.rsplit("-", 2)[0] + "-"
    inventory = "\n".join(
        f"{name}\t{state}\t{created} 00:00:00 +0000 UTC"
        for name, state, created in (
            (prefix + "a" * 32, "created", "2000-01-01"),
            (prefix + "b" * 32, "created", "2999-01-01"),
            (prefix + "c" * 32, "running", "2000-01-01"),
            ("mb-other-check-" + "d" * 32, "created", "2000-01-01"),
            (legacy + "e" * 32, "created", "2000-01-01"),
        )
    )
    if route == "orphans_parse":
        inventory = "malformed\n" + inventory
    if route == "orphans_date":
        inventory = inventory.replace("2000-01-01", "invalid-date", 1)
    docker.write_text(f"""#!{sys.executable}
import os, signal, sys, time
from contextvars import ContextVar
from pathlib import Path
log = Path({str(log)!r})
args = sys.argv[1:]
with log.open("a") as output: output.write(" ".join(args) + "\\n")
if args[0] == "ps": print({inventory!r}); sys.exit(0)
if args[0] == "container" and {route!r}.startswith("orphans"):
    status = "running" if {route!r} == "orphans_start" else "created"
    if "{{{{.State.Status}}}}" in args: print(status); sys.exit(0)
if args[0] == "rm" and {route!r} in ("orphans_error", "orphans_start"):
    message = "removal refused for an active container"
    if {route!r} == "orphans_error": message = "daemon refused"
    print(message, file=sys.stderr)
    sys.exit(1)
if args[0] == "run":
    if {route!r} == "exception": os.write(1, b"\\xff")
    if {route!r} == "killed": os.kill(os.getpid(), signal.SIGKILL)
    if {route!r} in ("deadline", "late"): print("started", flush=True); time.sleep(300)
    sys.exit(int({route!r}) if {route!r}.isdigit() else 0)
if {route!r} == "late" and args[0] == "container":
    if log.read_text().count("container inspect") == 1:
        print("Error: No such container: owned", file=sys.stderr); sys.exit(1)
    sys.exit(0)
if {route!r} in ("progress", "hang"):
    if args[0] == "rm":
        print("removal of container owned is already in progress", file=sys.stderr)
        sys.exit(1)
    if {route!r} == "hang" or log.read_text().count("container inspect") == 1:
        sys.exit(0)
    print("Error: No such container: owned", file=sys.stderr); sys.exit(1)
""")
    docker.chmod(0o700)
    monkeypatch.setenv("PATH", str(tmp_path))
    if route == "no_reap":
        assert list(runner.run_checks([], runner.subprocess_runner, tmp_path)) == []
        assert not log.exists()
        return
    if route.startswith("orphans"):
        if route in ("orphans_error", "orphans_parse", "orphans_date"):
            results = list(
                runner.run_checks(
                    [Invocation("peer", "checks", (sys.executable, "-c", "pass"))],
                    runner.subprocess_runner,
                    tmp_path,
                    reap_created=True,
                )
            )
            cleanup = next(each for each in results if each.name == "scanner_cleanup")
            assert cleanup.exit_code is None
            with pytest.raises(Exit):
                report(
                    "check",
                    results,
                    json_output=True,
                    results_key="checks",
                    code="check_failed",
                    nothing_to_do="",
                )
            captured = capsys.readouterr()
            checks = {
                entry["name"]: entry for entry in json.loads(captured.out)["checks"]
            }
            assert checks["peer"]["passed"] and not checks["scanner_cleanup"]["passed"]
            assert prefix in captured.err
            assert legacy + "e" * 32 not in log.read_text()
            return
        assert (
            list(
                runner.run_checks(
                    [], runner.subprocess_runner, tmp_path, reap_created=True
                )
            )
            == []
        )
        assert [
            line for line in log.read_text().splitlines() if line.startswith("rm ")
        ] == ["rm --volumes " + prefix + "a" * 32]
        return
    flags = {
        "no_rm": [],
        "progress": [],
        "hang": [],
        "false": ["--rm=False"],
        "detached": ["--rm", "-dit"],
    }
    groups = runner._ProcessGroups()
    monkeypatch.setattr(runner, "_process_groups", ContextVar("groups", default=groups))
    timeouts: list[float | None] = []
    arguments = [
        "docker",
        "run",
        *flags.get(route, ["--rm"]),
        "image",
    ]
    if route in ("deadline", "late"):
        from test_failure_findings import deadline_after_findings

        deadline_after_findings(monkeypatch, True, b"started")
    monkeypatch.setattr(
        runner,
        "time",
        SimpleNamespace(
            perf_counter=time.perf_counter,
            monotonic=lambda: 300 * max(0, len(timeouts) - 1) if route == "hang" else 0,
            sleep=lambda _: None,
        ),
    )
    communicate = subprocess.Popen.communicate

    def observed(
        process: subprocess.Popen[str],
        input: str | None = None,
        timeout: float | None = None,
    ) -> tuple[str, str]:
        if process.args[1] in ("rm", "container"):
            assert timeout == (
                [600, 600, 300, 0][len(timeouts)] if route == "hang" else 600
            )
            timeouts.append(timeout)
        if route == "cancelled" and process.args[1] == "run":
            raise KeyboardInterrupt
        output = communicate(process, input, timeout)
        if route == "cancelled_exit":
            groups.cancelled = True
        return output

    monkeypatch.setattr(subprocess.Popen, "communicate", observed)
    if route in ("exception", "cancelled"):
        with pytest.raises(
            KeyboardInterrupt if route == "cancelled" else UnicodeDecodeError
        ):
            runner.subprocess_runner(arguments, tmp_path)
    elif route == "hang":
        with pytest.raises(
            runner.ToolUnavailableError, match="scanner_cleanup_failed: mb-"
        ):
            runner.subprocess_runner(arguments, tmp_path)
        assert timeouts == [600, 600, 300, 0]
    else:
        outcome = runner.subprocess_runner(arguments, tmp_path)
        assert outcome.deadline_exceeded == (route in ("deadline", "late"))
        if route.isdigit():
            assert outcome.exit_code == int(route)
    calls = log.read_text().splitlines()
    assert any(line.startswith("rm --force --volumes mb-") for line in calls) == (
        not (route.isdigit() and int(route) not in (125, 126, 127))
    )
    if route == "progress":
        assert sum(line.startswith("container inspect") for line in calls) == 2
    if route == "cancelled":
        # A stop removes at once, with no wait for a late creation.
        removal = next(i for i, line in enumerate(calls) if line.startswith("rm "))
        assert not any(line.startswith("container inspect") for line in calls[:removal])

    if route == "late":
        assert sum(line.startswith("container inspect") for line in calls) == 2
        assert sum(line.startswith("rm --force") for line in calls) == 1


@pytest.mark.parametrize("legacy", [False, True])
def test_reaper_leaves_legacy_containers(
    docker_output: Callable[..., str],
    repo_root: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    legacy: bool,
) -> None:
    checkout = tmp_path / repo_root.name
    checkout.mkdir()
    prefix = runner._container_prefix(checkout)
    name = (prefix.rsplit("-", 2)[0] + "-" if legacy else prefix) + uuid4().hex
    try:
        docker_output(
            "create",
            f"--name={name}",
            "--network=none",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--memory=64m",
            "--cpus=1",
            f"--mount=type=bind,src={checkout},dst=/src,readonly",
            TOOLS["semgrep"].image,
            "--help",
        )
        monkeypatch.setattr(runner.time, "time", lambda: 4_000_000_000)
        runner._reap_created_containers(checkout)
        remaining = docker_output(
            "ps", "-a", f"--filter=name={name}", "--format={{.Names}}"
        )
        assert (name in remaining.splitlines()) == legacy
    finally:
        runner.remove_container(name)
