import json
import subprocess
import sys
import tempfile
from collections.abc import Mapping, Sequence
from pathlib import Path
from types import ModuleType

import pytest
import test_monitoring_profile as runtime
import testkit

from metrics_book.dev import stack
from metrics_book.dev.identity import derive_dev_identity
from metrics_book.dev.images import project_images
from metrics_book.dev.monitoring import MONITORING_ENV_FILE
from metrics_book.dev.process import Executor, SubprocessExecutor
from metrics_book.dev.stack import open_stack
from metrics_book.dev.workspace import Workspace, locate
from metrics_book.output.refusal import Refusal
from metrics_book.project import load_project

CREDENTIAL_NAMES = {
    "MONITORING_API_KEY",
    "GATUS_TOKEN",
    "ALERT_SMTP_PASSWORD",
    "ALERT_SLACK_WEBHOOK_URL",
    "ALERT_WEBHOOK_URL",
}
RECEIVER = Path(".metrics_book/state/dev/receiver.env")


@pytest.mark.parametrize("previews", [False, True])
def test_monitoring_start_checks_before_docker_and_pins_every_call(
    subprocess: ModuleType, monkeypatch: pytest.MonkeyPatch, previews: bool
) -> None:
    checking = False
    docker: dict[str, str] = {}
    checked: list[tuple[str, ...]] = []
    original_up = stack.up
    original_capture = runtime.RecordingExecutor.capture
    original_run = runtime.RecordingExecutor.run

    def record(argv: Sequence[str], env: Mapping[str, str] | None) -> None:
        if checking:
            assert docker, "Docker ran before the local engine guard"
            assert env is not None
            assert env["DOCKER_HOST"] == docker["DOCKER_HOST"]
            assert env["DOCKER_CONTEXT"] == ""
            checked.append(tuple(argv))

    def capture(
        self: runtime.RecordingExecutor,
        argv: Sequence[str],
        cwd: Path,
        env: Mapping[str, str] | None = None,
        *,
        timeout: float | None = None,
        stdin: str | None = None,
        refusals: Sequence[Refusal] = (),
    ) -> str:
        if checking and argv[:3] == ["docker", "context", "inspect"]:
            assert not docker, "The checked context must be reused by bootstrap"
            endpoint = original_capture(
                self, argv, cwd, env, timeout=timeout, stdin=stdin, refusals=refusals
            )
            docker.update(DOCKER_HOST=endpoint.strip(), DOCKER_CONTEXT="")
            monkeypatch.setenv("DOCKER_CONTEXT", "synthetic_switched_after_check")
            return endpoint
        record(argv, env)
        return original_capture(
            self, argv, cwd, env, timeout=timeout, stdin=stdin, refusals=refusals
        )

    def run(
        self: runtime.RecordingExecutor,
        argv: Sequence[str],
        cwd: Path,
        env: Mapping[str, str],
    ) -> None:
        record(argv, env)
        original_run(self, argv, cwd, env)

    def up(
        workspace: Workspace,
        executor: Executor,
        *,
        with_monitoring: bool = False,
        app_origins: tuple[tuple[str, str], ...] = (),
    ) -> stack.Stack:
        nonlocal checking
        checking = with_monitoring
        docker.clear()
        try:
            return original_up(
                workspace,
                executor,
                with_monitoring=with_monitoring,
                app_origins=app_origins,
            )
        finally:
            checking = False
            monkeypatch.delenv("DOCKER_CONTEXT", raising=False)

    monkeypatch.delenv("DOCKER_HOST", raising=False)
    monkeypatch.delenv("DOCKER_CONTEXT", raising=False)
    monkeypatch.setattr(stack, "up", up)
    monkeypatch.setattr(runtime.RecordingExecutor, "capture", capture)
    monkeypatch.setattr(runtime.RecordingExecutor, "run", run)
    state = runtime.ROOT / ".metrics_book/state"
    state.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="profile-test-", dir=state) as folder:
        runtime.test_explicit_flag_selects_profile_after_bootstrap(
            subprocess=subprocess,
            tmp_path=Path(folder),
            monkeypatch=monkeypatch,
            previews=previews,
        )
    assert any(argv[:2] == ("docker", "build") for argv in checked)
    assert all(
        any(command in argv for argv in checked)
        for command in ("create", "ps", "up", "port")
    )
    assert sum("prepare_store.py" in " ".join(argv) for argv in checked) == 2


def test_real_compose_overlay_confines_credentials_and_ports(
    subprocess: ModuleType, tmp_path: Path
) -> None:
    project = load_project(testkit.project(tmp_path / "project", "security_fixture"))
    monitoring = project.root / MONITORING_ENV_FILE
    monitoring.parent.mkdir(parents=True)
    monitoring.write_text(
        "MONITORING_API_KEY=synthetic-scrape\nGATUS_TOKEN=synthetic-heartbeat\n"
    )
    monitoring.chmod(0o600)
    receiver = project.root / RECEIVER
    receiver.write_text(
        "ALERT_SMTP_PASSWORD=synthetic-smtp\nALERT_SLACK_WEBHOOK_URL=https://example.invalid/synthetic-slack\nALERT_WEBHOOK_URL=https://example.invalid/synthetic-webhook\n"
    )
    receiver.chmod(0o600)
    opened = open_stack(
        locate(project.root),
        project_images(project.stack.name, "a" * 40),
        with_monitoring=True,
    )
    assert receiver in opened.env_files
    assert receiver not in open_stack(locate(project.root), opened.images).env_files
    completed = subprocess.run(
        opened.compose("config", "--format", "json"),
        cwd=project.root,
        env=SubprocessExecutor.environment(opened.environment()),
        capture_output=True,
        text=True,
        check=False,
    )
    assert completed.returncode == 0, "Compose must parse the real base and overlay"
    services = json.loads(completed.stdout)["services"]
    expected = {name: set() for name in services}
    expected.update(
        victoriametrics={"MONITORING_API_KEY"},
        jobs={"GATUS_TOKEN"},
        gatus={"GATUS_TOKEN"},
        alertmanager=CREDENTIAL_NAMES - {"MONITORING_API_KEY", "GATUS_TOKEN"},
    )
    for name, service in services.items():
        environment = service.get("environment", {})
        received = CREDENTIAL_NAMES & environment.keys()
        assert received == expected[name], name
        assert all(environment[key] for key in received), name
    assert {name for name, service in services.items() if service.get("ports")} == {
        "api"
    }
    assert all(port["host_ip"] == "127.0.0.1" for port in services["api"]["ports"])


def test_run_filters_inherited_monitoring_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for name in CREDENTIAL_NAMES:
        monkeypatch.setenv(name, "synthetic-ambient")
    target = tmp_path / "names.json"
    SubprocessExecutor().run(
        [
            sys.executable,
            "-c",
            "import json,os,sys; from pathlib import Path; "
            "Path(sys.argv[1]).write_text("
            "json.dumps(sorted(set(os.environ) & set(sys.argv[2:]))))",
            str(target),
            *sorted(CREDENTIAL_NAMES),
        ],
        tmp_path,
        {},
    )
    assert json.loads(target.read_text()) == []


def test_cli_monitoring_flag_refuses_declarations_before_any_baseline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = load_project(testkit.project(tmp_path / "project", "security_fixture"))
    monkeypatch.setenv("DOCKER_HOST", "unix:///synthetic_local.sock")
    monkeypatch.delenv("DOCKER_CONTEXT", raising=False)
    (project.root / "access/assignments.yml").write_text("[]")
    monkeypatch.setenv("PATH", str(tmp_path))
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "metrics_book",
            "dev",
            "up",
            "--with-monitoring",
            "--json",
        ],
        cwd=project.root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "project.assignments_retired"
    assert refusal["field"] == "access/assignments.yml"
    assert "Delete access/assignments.yml" in refusal["suggestion"]
    assert "mb access" in refusal["suggestion"]
    assert not (project.root / ".metrics_book/state/dev/passwords.env").exists()


def test_selected_stack_without_monitoring_file_can_still_stop_and_read_logs(
    tmp_path: Path,
) -> None:
    project = load_project(testkit.project(tmp_path / "project", "security_fixture"))
    opened = open_stack(
        locate(project.root),
        project_images("security_fixture", "a" * 40),
        with_monitoring=True,
    )
    assert project.root / MONITORING_ENV_FILE not in opened.env_files
    assert "--profile" in opened.compose("down") and "--profile" in opened.compose(
        "logs", "gatus"
    )
    assert derive_dev_identity(project.root) == opened.identity


def test_cli_refuses_unsafe_bind_as_one_result_before_baseline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = load_project(testkit.project(tmp_path / "project", "security_fixture"))
    monkeypatch.setenv("DOCKER_HOST", "unix:///synthetic_local.sock")
    monkeypatch.delenv("DOCKER_CONTEXT", raising=False)
    (project.root / ".metrics_book/stack/monitoring/textfiles/planted.prom").write_text(
        "forged_metric 1\n"
    )
    monkeypatch.setenv("PATH", str(tmp_path))
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "metrics_book",
            "dev",
            "up",
            "--with-monitoring",
            "--json",
        ],
        cwd=project.root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["field"] == ".metrics_book/stack/monitoring"
    assert ".gitkeep" in refusal["suggestion"]
    assert not (project.root / ".metrics_book/state/dev/passwords.env").exists()


def test_project_cannot_impersonate_the_installed_core(tmp_path: Path) -> None:
    from metrics_book.dev.workspace import SHIPPED

    project = load_project(testkit.project(tmp_path / "project", "security_fixture"))
    decoy = project.root / "stack/dev/compose.dev.yml"
    decoy.parent.mkdir(parents=True)
    decoy.write_text("services: {}\n")
    (project.root / "stack/compose.yml").write_text("services: {}\n")
    (project.root / "apps").mkdir()
    (project.root / "apps/x.txt").write_text("decoy\n")
    workspace = locate(project.root)
    assert workspace.core_root is None and workspace.stack_files == SHIPPED
    assert locate(project.root, project.root).core_root == project.root


@pytest.mark.parametrize(
    "attack", ["mode", "symlink", "parent_link", "override", "hardlink"]
)
def test_receiver_file_is_private_and_cannot_override_monitoring(
    tmp_path: Path, attack: str
) -> None:
    from metrics_book.dev import DevError

    project = load_project(testkit.project(tmp_path / "project", "security_fixture"))
    path = project.root / RECEIVER
    path.parent.mkdir(parents=True, mode=0o700)
    path.write_text("ALERT_SMTP_PASSWORD=synthetic\n")
    path.chmod(0o600)
    if attack == "mode":
        path.chmod(0o644)
    elif attack == "override":
        path.write_text("MONITORING_API_KEY=synthetic-override\n")
    elif attack == "parent_link":
        target = tmp_path / "outside"
        path.parent.rename(target)
        path.parent.symlink_to(target, target_is_directory=True)
    else:
        target = tmp_path / "outside"
        path.rename(target)
        if attack == "symlink":
            path.symlink_to(target)
        else:
            path.hardlink_to(target)
    with pytest.raises(DevError) as caught:
        open_stack(
            locate(project.root),
            project_images("security_fixture", "a" * 40),
            with_monitoring=True,
        )
    assert "receiver.env" in str(caught.value)
    assert "synthetic" not in str(caught.value)


@pytest.mark.parametrize("with_monitoring", [False, True])
def test_dev_up_refuses_receiver_names_in_developer_file_before_baseline(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, with_monitoring: bool
) -> None:
    project = load_project(testkit.project(tmp_path / "project", "security_fixture"))
    monkeypatch.setenv("DOCKER_HOST", "unix:///synthetic_local.sock")
    monkeypatch.delenv("DOCKER_CONTEXT", raising=False)
    (project.root / ".env.local").write_text("ALERT_SMTP_PASSWORD=synthetic\n")
    monkeypatch.setenv("PATH", str(tmp_path))
    result = subprocess.run(
        [
            sys.executable,
            "-I",
            "-m",
            "metrics_book",
            "dev",
            "up",
            "--json",
            *(["--with-monitoring"] if with_monitoring else []),
        ],
        cwd=project.root,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["field"] == ".env.local"
    assert "receiver.env" in refusal["suggestion"]
    assert "synthetic" not in result.stdout + result.stderr
    assert not (project.root / ".metrics_book/state/dev/passwords.env").exists()


def test_stop_and_logs_refuse_receiver_credentials_in_developer_file(
    tmp_path: Path,
) -> None:
    from metrics_book.dev import DevError
    from metrics_book.dev.stack import PROFILE_STATE, existing_stack

    project = load_project(testkit.project(tmp_path / "project", "security_fixture"))
    subprocess.run(["git", "init", "--quiet", str(project.root)], check=True)
    subprocess.run(["git", "add", "."], cwd=project.root, check=True)
    subprocess.run(
        ["git", "commit", "--quiet", "--allow-empty", "-m", "Start fixture"],
        cwd=project.root,
        check=True,
    )
    (project.root / ".env.local").write_text("ALERT_SMTP_PASSWORD=synthetic\n")
    state = project.root / PROFILE_STATE
    state.parent.mkdir(parents=True, mode=0o700)
    state.write_text("restarts_only\n")
    state.chmod(0o600)
    with pytest.raises(DevError) as caught:
        existing_stack(locate(project.root), SubprocessExecutor())
    assert caught.value.field == ".env.local"
    assert "receiver.env" in (caught.value.suggestion or "")
    assert "Remove this entry from .env.local" in (caught.value.suggestion or "")
    assert "synthetic" not in str(caught.value)
