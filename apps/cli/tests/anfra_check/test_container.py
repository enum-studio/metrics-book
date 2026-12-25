"""No container outlives serving(), whichever way the check ends, in real Docker."""

import json
import os
import signal
import subprocess
import sys
import time
import uuid
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest
import testkit
from anfra_check_support import (
    CORE_COMPOSE,
    DATASET_FILE,
    REPORT,
    REPORT_FILE,
    VALID,
    write,
    write_root,
)
from cli_support import resource_prefix

from metrics_book.anfra_check import check as check_module
from metrics_book.anfra_check import container as container_module
from metrics_book.anfra_check.check import (
    CORE_ANFRA_SETTINGS,
    Finding,
    check_root,
    stage,
)
from metrics_book.anfra_check.container import AnfraCheckError, serving
from metrics_book.dev.images import base_images

real_run = subprocess.run


# The installed anfra as the grader image's 0.22.0 behaves, probed 23 Nov 2026,
# and 0.24.0 changes neither serve nor the repo id:
# `serve` refuses an address another server holds, records itself in
# ~/.anfra/repos/<id>/runtime/serve.json where id comes from the repo's path, and a
# CLI call in a repo uses the server that file names, else runs cold. A call
# prints the repo_dir of the server that answered it.
FAKE_ANFRA = """\
import hashlib, json, os, signal, subprocess, sys, time
from pathlib import Path
words, mode = sys.argv[1:], os.environ.get('FAKE_ANFRA', '')
home = Path(os.environ['HOME'])
repo = Path.cwd()
runtime = (home / '.anfra/repos'
    / f"{repo.name}-{hashlib.sha256(str(repo).encode()).hexdigest()[:8]}"
    / 'runtime/serve.json')

def alive(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True

def server():
    try:
        serve = json.loads(runtime.read_text())
    except OSError:
        return None
    return serve if alive(serve['pid']) else None

if words[0] == 'serve':
    assert words[1] == '--addr' and len(words) == 3
    assert os.environ['ANFRA_QUERY_CACHE_ENABLED'] == '0'
    assert os.environ['ANFRA_NODE_ENV_ANFRA_WORKERS'] == '1'
    if mode == 'foreign':
        time.sleep(60)
    port = home / 'ports' / words[2]
    port.parent.mkdir(parents=True, exist_ok=True)
    try:
        port.touch(exist_ok=False)
    except FileExistsError:
        print(f"Can't listen on {words[2]}, because anfra serve is already using it.")
        sys.exit(1)
    child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])
    def stop(*args):
        port.unlink()
        runtime.unlink()
        child.wait()
        sys.exit(0)
    signal.signal(signal.SIGTERM, signal.SIG_IGN if mode == 'stubborn' else stop)
    with (repo / 'servers').open('a') as log:
        log.write(f'{os.getpid()} {child.pid}\\n')
    runtime.parent.mkdir(parents=True, exist_ok=True)
    runtime.write_text(json.dumps(
        {'pid': os.getpid(), 'url': f'http://{words[2]}', 'repo_dir': str(repo)}
    ))
    time.sleep(60)
elif words[0] == 'status':
    if mode == 'foreign':
        runtime.parent.mkdir(parents=True, exist_ok=True)
        runtime.write_text(json.dumps(
            {'pid': 1, 'url': 'http://127.0.0.1:7878', 'repo_dir': '/elsewhere'}
        ))
        serve = {'url': 'http://127.0.0.1:7878'}
    elif (serve := server()) is None:
        print(json.dumps({'server': {'state': 'not_running'}}))
        sys.exit(1)
    print(json.dumps(
        {'repo': {'id': runtime.parents[1].name}, 'server': {'url': serve['url']}}
    ))
else:
    serve = server()
    with (repo / 'calls').open('a') as log:
        log.write(('warm ' if serve else 'cold ') + ' '.join(words[:2]) + '\\n')
    if mode == 'block' and words[0] == 'validate':
        time.sleep(60)
    print(serve['repo_dir'] if serve else repo)
"""


@pytest.fixture
def installed_anfra(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """FAKE_ANFRA as the installed validator, with a HOME of its own."""
    binary = tmp_path / "bin/anfra"
    write(binary, f"#!{sys.executable}\n{FAKE_ANFRA}")
    binary.chmod(0o755)
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    monkeypatch.setattr(container_module, "installed_binary", lambda tool: str(binary))
    if sys.platform != "linux":
        # prctl is Linux's; the grader image runs the real one.
        monkeypatch.setattr(container_module, "_parent_death_signal", lambda: None)
    return binary


def staged(tmp_path: Path, name: str) -> Path:
    repo = tmp_path / name / "repo"
    stage(write_root(tmp_path / f"{name}-project"), repo)
    return repo


def servers(repo: Path) -> list[int]:
    return [
        int(pid)
        for line in (repo / "servers").read_text().split("\n")
        for pid in line.split()
    ]


def gone(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    return False


@pytest.mark.parametrize("interrupted", [False, True])
def test_installed_validator_uses_one_warm_server_and_stops_its_group(
    tmp_path: Path, installed_anfra: Path, interrupted: bool
) -> None:
    repo = staged(tmp_path, "one")
    try:
        with serving("unused", repo) as container:
            assert container_module.run_anfra(container, "validate").returncode == 0
            for _ in range(12):
                assert (
                    container_module.run_anfra(
                        container, "query", "validate", "--dataset", "sales", "query"
                    ).returncode
                    == 0
                )
            calls = (repo / "calls").read_text().splitlines()
            assert calls == ["warm validate"] + ["warm query validate"] * 12
            if interrupted:
                raise KeyboardInterrupt
    except KeyboardInterrupt:
        assert interrupted
    assert all(map(gone, servers(repo)))


def test_overlapping_blocks_each_answer_from_their_own_repo(
    tmp_path: Path, installed_anfra: Path
) -> None:
    first, second = staged(tmp_path, "first"), staged(tmp_path, "second")
    with serving("unused", first) as one, serving("unused", second) as two:
        for container, repo in ((one, first), (two, second), (one, first)):
            answer = container_module.run_anfra(container, "validate")
            assert answer.stdout.strip() == str(repo)
    assert (first / "calls").read_text() == "warm validate\nwarm validate\n"
    assert all(map(gone, servers(first) + servers(second)))


def test_a_status_from_another_server_is_refused(
    tmp_path: Path, installed_anfra: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("FAKE_ANFRA", "foreign")
    repo = staged(tmp_path, "one")
    with (
        pytest.raises(AnfraCheckError, match="not its own server"),
        serving("unused", repo),
    ):
        pytest.fail("served from another repo's server")


def test_a_server_that_ignores_sigterm_is_killed(
    tmp_path: Path, installed_anfra: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("FAKE_ANFRA", "stubborn")
    monkeypatch.setattr(container_module, "STOP_SECONDS", 0.5)
    repo = staged(tmp_path, "one")
    with serving("unused", repo) as container:
        assert container_module.run_anfra(container, "validate").returncode == 0
    assert all(map(gone, servers(repo)))


# Each module the check runner starts that enters serving(), and the function
# its main() runs on a root.
ENTRYPOINTS = [
    ("metrics_book.anfra_check.__main__", "check_root"),
    ("metrics_book.checks.metric_values", "check_root"),
    ("metrics_book.checks.page_reach", "check_root"),
    ("metrics_book.template_semantics.__main__", "check_semantic"),
]

HOLD_A_SERVER = """\
import importlib, sys
from metrics_book.anfra_check import container
binary, repo, entry, name, root = sys.argv[1:]
container.installed_binary = lambda tool: binary
if sys.platform != 'linux':
    container._parent_death_signal = lambda: None
module = importlib.import_module(entry)

def hold(*args):
    with container.serving('unused', container.Path(repo)) as served:
        container.run_anfra(served, 'validate')
    return []

setattr(module, name, hold)
sys.argv = [entry, root]
sys.exit(module.main())
"""


@pytest.mark.parametrize(("entry", "name"), ENTRYPOINTS)
def test_a_check_stopped_with_sigterm_leaves_no_server(
    tmp_path: Path,
    installed_anfra: Path,
    monkeypatch: pytest.MonkeyPatch,
    entry: str,
    name: str,
) -> None:
    monkeypatch.setenv("FAKE_ANFRA", "block")
    repo = staged(tmp_path, "one")
    root = tmp_path / "one-project/semantic"
    check = subprocess.Popen(
        [
            sys.executable,
            "-c",
            HOLD_A_SERVER,
            str(installed_anfra),
            str(repo),
            entry,
            name,
            str(root / DATASET_FILE),
        ],
        start_new_session=True,
    )
    try:
        deadline = time.monotonic() + 30
        while not (repo / "calls").exists():
            assert check.poll() is None and time.monotonic() < deadline
            time.sleep(0.05)
        os.killpg(check.pid, signal.SIGTERM)
        assert check.wait(timeout=15) != 0
        assert all(map(gone, servers(repo)))
    finally:
        with suppress(ProcessLookupError):
            os.killpg(check.pid, signal.SIGKILL)
        for pid in servers(repo):
            with suppress(ProcessLookupError):
                os.killpg(pid, signal.SIGKILL)
            with suppress(ProcessLookupError):
                os.kill(pid, signal.SIGKILL)


def test_check_root_makes_a_pinned_number_of_anfra_calls(
    tmp_path: Path, installed_anfra: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = write_root(tmp_path / "project")
    calls: list[str] = []
    real_run_anfra = container_module.run_anfra

    def counted(container: str, *words: str) -> subprocess.CompletedProcess[str]:
        calls.append(" ".join(words[:2]))
        return real_run_anfra(container, *words)

    monkeypatch.setattr(check_module, "run_anfra", counted)
    assert check_root(root) == []
    # anfra validate, the sales dataset, and the report's query and filter.
    assert calls == ["validate", "query validate", "query validate", "query validate"]


def test_every_broken_report_declaration_is_found(
    tmp_path: Path, check_root: Callable[..., list[Finding]]
) -> None:
    # A broken dataset stops the check at `anfra validate`, so the report
    # declarations are checked on a valid layer: one failing query must not stop
    # the filter after it from being checked on the same server.
    report = REPORT.replace("measures { total_net_sales }", "measures { nope }")
    report = report.replace("fct_orders.country_code',", "fct_orders.missing_field',")
    root = write_root(tmp_path, {**VALID, REPORT_FILE: report})
    findings = check_root(root)
    assert any(
        f.file == root / REPORT_FILE and f.line == 9 and "nope" in f.message
        for f in findings
    )
    assert any(
        f.file == root / REPORT_FILE and f.line == 15 and "missing_field" in f.message
        for f in findings
    )


def test_staging_discards_project_configuration(tmp_path: Path) -> None:
    root = write_root(tmp_path)
    (root / ".anfra").mkdir(exist_ok=True)
    (root / ".anfra/config.yml").write_text("untrusted: true\n")
    repo = tmp_path / "staged"
    repo.mkdir()
    stage(root, repo)
    assert (repo / ".anfra/config.yml").read_text() == CORE_ANFRA_SETTINGS


@pytest.fixture
def asked_for(docker_engine: None, monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """The name of each container docker was asked to run, as the test goes on."""
    names: list[str] = []

    def spy(command: list[str], **options: Any) -> Any:
        if command[:2] == ["docker", "run"]:
            names.append(command[command.index("--name") + 1])
        return real_run(command, **options)

    monkeypatch.setattr(subprocess, "run", spy)
    return names


def left_behind(names: list[str]) -> list[str]:
    assert len(names) == 1, "docker should have been asked for one container"
    listed = real_run(
        ["docker", "ps", "--all", "--filter", f"name=^{names[0]}$", "--quiet"],
        capture_output=True,
        text=True,
        check=True,
    )
    return listed.stdout.split()


def test_a_passing_check_leaves_no_container(
    tmp_path: Path,
    asked_for: list[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    marts = tmp_path / "marts"
    marts.mkdir()

    @contextmanager
    def inspected_serving(image: str, repo: Path) -> Iterator[str]:
        with serving(image, repo, [marts]) as container:
            inspected = real_run(
                ["docker", "inspect", "--format", "{{json .Mounts}}", container],
                capture_output=True,
                text=True,
                check=True,
            )

            identity = real_run(
                [
                    "docker",
                    "inspect",
                    "--format",
                    "{{.Name}} {{json .Config.Labels}}",
                    container,
                ],
                capture_output=True,
                text=True,
                check=True,
            ).stdout
            assert identity.startswith(f"/{resource_prefix()}-anfra-check-")
            assert "metrics-book.agent-eval" not in identity

            mounts = {
                (m["Source"], m["Destination"], m["RW"])
                for m in json.loads(inspected.stdout)
            }
            assert (str(marts), str(marts), False) in mounts
            yield container

    monkeypatch.setattr(check_module, "serving", inspected_serving)
    assert check_root(write_root(tmp_path)) == []
    assert left_behind(asked_for) == []


def test_a_start_docker_refuses_after_creating_the_container_leaves_none(
    subprocess: ModuleType,
    tmp_path: Path,
    asked_for: list[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    spy = subprocess.run

    def with_an_entrypoint_that_is_missing(command: list[str], **options: Any) -> Any:
        if command[:2] == ["docker", "run"]:
            command = [*command[:3], "--entrypoint", "/nonexistent", *command[3:]]
        return spy(command, **options)

    monkeypatch.setattr(subprocess, "run", with_an_entrypoint_that_is_missing)

    with (
        pytest.raises(AnfraCheckError, match="could not start"),
        serving(base_images(CORE_COMPOSE)["anfra"], tmp_path),
    ):
        pass

    assert left_behind(asked_for) == []


def test_an_interrupt_right_after_docker_run_leaves_no_container(
    subprocess: ModuleType,
    tmp_path: Path,
    asked_for: list[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    spy = subprocess.run

    def interrupted_once_it_has_run(command: list[str], **options: Any) -> Any:
        answer = spy(command, **options)
        if command[:2] == ["docker", "run"]:
            raise KeyboardInterrupt
        return answer

    monkeypatch.setattr(subprocess, "run", interrupted_once_it_has_run)

    with (
        pytest.raises(KeyboardInterrupt),
        serving(base_images(CORE_COMPOSE)["anfra"], tmp_path),
    ):
        pass

    assert left_behind(asked_for) == []


@pytest.mark.parametrize("installed", ["pinned", "different", "missing"])
def test_local_validator_selection(
    tmp_path: Path, eval_image: str, installed: str
) -> None:
    from metrics_book.agent_evals.docker import HARDENED

    project = tmp_path / "project"
    project.mkdir()
    testkit.project(project, "validator_probe")
    for name, source in VALID.items():
        write(project / "semantic" / name, source)
    wrappers = tmp_path / "wrong-bin"
    wrappers.mkdir()
    for tool in ("anfra", "cerbos"):
        wrapper = wrappers / tool
        wrapper.write_text(
            '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "version 0.0.0"; '
            "else touch /tmp/wrong-used; fi\n"
        )
        wrapper.chmod(0o755)
    script = """import os, sys
from pathlib import Path
from metrics_book.anfra_check.check import check_root
from metrics_book.anfra_check.container import AnfraCheckError
from metrics_book.checks.cerbos import compile_access
root = Path('/project')
installed = sys.argv[1]
home = Path.home() / '.anfra'
home.mkdir()
(home / 'sidecars').symlink_to('/opt/anfra-runtime/sidecars')
if installed != 'pinned':
    os.environ['PATH'] = '/opt/core/.venv/bin:/usr/bin:/bin'
    if installed == 'different':
        os.environ['PATH'] = '/opt/wrong-bin:' + os.environ['PATH']
for tool in ("anfra", "cerbos"):
    try:
        error = (compile_access(root) if tool == 'cerbos'
                 else check_root(root / 'semantic'))
    except AnfraCheckError as failure:
        error = str(failure)
    assert not Path('/tmp/wrong-used').exists()
    if installed == 'pinned':
        assert not error, error
    else:
        assert 'no installed ' + tool in str(error).lower(), error
        assert 'docker' in str(error).lower(), error

"""
    manifest = tmp_path / "validators.sha256"
    manifest.write_text(
        "".join("0" * 64 + f"  /usr/local/bin/{tool}\n" for tool in ("anfra", "cerbos"))
        if installed == "different"
        else ""
    )
    destination = "/opt/eval-cache/validators.sha256"
    mounts = []
    if installed != "pinned":
        mounts = ["--mount", f"type=bind,src={manifest},dst={destination},readonly"]
    name = resource_prefix() + "-validators-" + uuid.uuid4().hex
    try:
        result = real_run(
            [
                "docker",
                "run",
                "--name",
                name,
                "--label",
                "metrics-book.agent-eval=" + name,
                "--network",
                "none",
                *HARDENED,
                "--mount",
                f"type=bind,src={project},dst=/project,readonly",
                "--mount",
                f"type=bind,src={wrappers},dst=/opt/wrong-bin,readonly",
                *mounts,
                eval_image,
                "python",
                "-I",
                "-c",
                script,
                installed,
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        assert result.returncode == 0, result.stdout + result.stderr
    finally:
        real_run(["docker", "rm", "-f", name], check=True, capture_output=True)
