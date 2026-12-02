import json
import signal
import sys
from pathlib import Path

import pytest
from host_metrics_support import ExecutorFake, Host
from typer.testing import CliRunner

from metrics_book import host_metrics_install as module
from metrics_book.assets import ASSETS
from metrics_book.cli import app
from metrics_book.dev import DevError
from metrics_book.dev.process import SubprocessExecutor
from metrics_book.host_metrics_install import (
    HostPaths,
    install,
    remove,
    render_service,
)
from metrics_book.output.refusal import RefusalError

USERADD = (
    "useradd",
    "--system",
    "--no-create-home",
    "--shell",
    "/usr/sbin/nologin",
    "metrics-book-monitor",
)


def removed(host: Host, *, dry_run: bool = False) -> module.RemoveOutcome:
    return remove(
        "acme",
        paths=host.paths,
        executor=host.executor,
        euid=lambda: 0,
        system=lambda: "Linux",
        dry_run=dry_run,
    )


def test_install_and_idempotent_remove(host: Host) -> None:
    service, timer = host.units
    host.install()
    assert service.is_file() and timer.is_file()
    assert USERADD in host.executor.commands
    assert host.executor.commands[-3:] == [
        ("systemctl", "daemon-reload"),
        ("systemctl", "enable", "--now", timer.name),
        ("systemctl", "start", service.name),
    ]
    for _ in range(2):
        outcome = removed(host)
        assert outcome.left and not service.exists() and not timer.exists()
    assert (host.paths.collector / "host_metrics.py").is_file()
    assert (
        host.textfiles.is_dir() and str(HostPaths().textfiles("acme")) in outcome.left
    )
    assert (
        host.executor.commands.count(("systemctl", "disable", "--now", timer.name)) == 2
    )


def test_remove_passes_a_failed_disable_only_when_the_unit_is_gone(host: Host) -> None:
    service, timer = host.units
    disable = ("systemctl", "disable", "--now", timer.name)
    host.executor.failure = disable
    assert removed(host).changed == ()
    assert host.executor.commands[-1] == ("systemctl", "daemon-reload")
    host.install()
    with pytest.raises(RefusalError) as failure:
        removed(host)
    assert failure.value.refusals[0].code == "host_metrics.systemd_failed"
    assert failure.value.refusals[0].value == timer.name
    assert service.exists() and timer.exists()


def test_remove_dry_run_changes_nothing_and_lists_the_removal(host: Host) -> None:
    host.install()
    before, commands = host.tree(), list(host.executor.commands)
    outcome = removed(host, dry_run=True)
    assert host.tree() == before and host.executor.commands == commands
    assert ("systemctl", "disable", "--now", host.units[1].name) in outcome.commands
    assert str(host.units[0].relative_to(host.root)) in outcome.changed
    assert "--- a/etc/systemd/system/" in outcome.diff


def test_remove_as_non_root_suggests_remove(monkeypatch: pytest.MonkeyPatch) -> None:
    def unreadable(paths: HostPaths, names: tuple[str, ...]) -> dict[str, bytes]:
        raise AssertionError("units were read before the root refusal")

    monkeypatch.setattr(module, "_installed", unreadable)
    with pytest.raises(RefusalError) as failure:
        remove(
            "acme",
            paths=HostPaths(),
            executor=ExecutorFake(),
            euid=lambda: 1000,
            system=lambda: "Linux",
        )
    refusal = failure.value.refusals[0]
    assert refusal.code == "host_metrics.not_root"
    suggestion = refusal.suggestion or ""
    assert "host-metrics remove --project-name acme" in suggestion
    assert "install" not in suggestion


@pytest.mark.parametrize(
    ("system", "uid", "code"),
    [("Darwin", 0, "host_metrics.not_linux"), ("Linux", 1000, "host_metrics.not_root")],
)
def test_platform_and_root_refuse_before_writing(
    host: Host, system: str, uid: int, code: str
) -> None:
    before = host.tree()
    with pytest.raises(RefusalError) as failure:
        install(
            "acme",
            host.textfiles,
            paths=host.paths,
            executor=host.executor,
            euid=lambda: uid,
            system=lambda: system,
        )
    assert failure.value.refusals[0].code == code
    assert host.tree() == before and not host.executor.commands


@pytest.mark.parametrize(
    "missing", ["/usr/bin/python3", "systemctl", "docker", "docker group"]
)
def test_missing_prerequisite(host: Host, missing: str) -> None:
    if missing == "docker group":
        host.executor.failure = ("getent", "group", "docker")
    else:
        binary = "python3" if missing == "/usr/bin/python3" else missing
        (host.root / "usr/bin" / binary).unlink()
    with pytest.raises(RefusalError) as failure:
        host.install()
    assert failure.value.refusals[0].field == missing
    assert not (host.root / "opt").exists()


@pytest.mark.parametrize(
    ("failing", "left"),
    [
        # The fake keeps failing, so the rollback's own reload is reported as left.
        (("systemctl", "daemon-reload"), ["daemon-reload: not available"]),
        (("systemctl", "enable", "--now", "metrics-book-host-metrics-acme.timer"), []),
        (("systemctl", "start", "metrics-book-host-metrics-acme.service"), []),
    ],
)
def test_a_failure_removes_exactly_what_this_run_added(
    host: Host, failing: tuple[str, ...], left: list[str]
) -> None:
    before = host.tree()
    host.executor.hooks[failing] = (host.textfiles / "inventory.prom").touch
    host.executor.failure = failing
    with pytest.raises(RefusalError) as failure:
        host.install()
    refusal = failure.value
    assert refusal.refusals[0].code == "host_metrics.systemd_failed"
    assert host.tree() == before
    assert not host.executor.account and not host.executor.enabled
    assert host.executor.commands[-1] == ("userdel", "metrics-book-monitor")
    details = refusal.details["details"]
    assert isinstance(details, dict)
    assert details["left"] == left


def test_failed_start_reports_status_and_rolls_back_in_order(host: Host) -> None:
    service, timer = host.units
    start = ("systemctl", "start", service.name)
    host.executor.failure = start
    with pytest.raises(RefusalError) as failure:
        host.install()
    assert failure.value.refusals[0].value == service.name
    details = failure.value.details["details"]
    assert isinstance(details, dict)
    assert details["status"] == "unit status"
    commands = host.executor.commands
    after = commands[commands.index(start) + 1 :]
    assert after == [
        ("systemctl", "status", "--no-pager", service.name),
        ("systemctl", "disable", "--now", timer.name),
        ("systemctl", "daemon-reload"),
        ("userdel", "metrics-book-monitor"),
    ]


def test_a_failed_rerun_restores_the_earlier_install_and_leaves_it_enabled(
    host: Host,
) -> None:
    service, timer = host.units
    host.install()
    timer.write_text("earlier timer\n")
    (host.paths.collector / "host_metrics.py").write_text("earlier collector\n")
    (host.textfiles / "inventory.prom").write_text("kept\n")
    before = host.tree()
    host.executor.failure = ("systemctl", "start", service.name)
    with pytest.raises(RefusalError):
        host.install()
    assert host.tree() == before
    assert timer.name in host.executor.enabled and host.executor.account
    assert ("systemctl", "disable", "--now", timer.name) not in host.executor.commands
    assert ("userdel", "metrics-book-monitor") not in host.executor.commands


def test_rerun_after_a_failure_converges(host: Host) -> None:
    host.executor.failure = ("systemctl", "start", host.units[0].name)
    with pytest.raises(RefusalError):
        host.install()
    host.executor.failure = ()
    host.install()
    host.install()
    assert host.units[1].name in host.executor.enabled
    assert all(path.is_file() for path in host.units)
    assert not list(host.root.rglob(".mb-install-*"))


def test_a_failed_rollback_step_is_reported_as_left(
    host: Host, monkeypatch: pytest.MonkeyPatch
) -> None:
    userdel = ("userdel", "metrics-book-monitor")
    start = ("systemctl", "start", host.units[0].name)
    capture = host.executor.capture

    def failing(argv: list[str], cwd: Path, env: dict[str, str] | None = None) -> str:
        if tuple([Path(argv[0]).name, *argv[1:]]) in (userdel, start):
            raise DevError("busy")
        return capture(argv, cwd, env)

    monkeypatch.setattr(host.executor, "capture", failing)
    with pytest.raises(RefusalError) as failure:
        host.install()
    details = failure.value.details["details"]
    assert isinstance(details, dict)
    left = details["left"]
    assert len(left) == 1 and "metrics-book-monitor" in left[0]


@pytest.mark.parametrize("signum", [signal.SIGINT, signal.SIGTERM])
def test_a_signal_rolls_back_and_says_so(host: Host, signum: int) -> None:
    before = host.tree()
    start = ("systemctl", "start", host.units[0].name)
    host.executor.hooks[start] = lambda: signal.raise_signal(signum)
    with pytest.raises(RefusalError) as failure:
        host.install()
    refusal = failure.value.refusals[0]
    assert refusal.field == "signal" and signal.Signals(signum).name in str(
        refusal.value
    )
    assert "removed" in refusal.rule
    assert host.tree() == before


def test_filesystem_failure_rolls_back(
    host: Host, monkeypatch: pytest.MonkeyPatch
) -> None:
    before = host.tree()
    replace, calls = module.os.replace, []

    def failing(source: str, target: str, **options: int) -> None:
        calls.append(target)
        if target.endswith(".timer"):
            raise OSError(28, "No space left on device", target)
        replace(source, target, **options)

    monkeypatch.setattr(module.os, "replace", failing)
    with pytest.raises(OSError, match="No space left"):
        host.install()
    monkeypatch.setattr(module.os, "replace", replace)
    assert host.tree() == before and calls


def test_prove_scripts_install_only_once_the_wheel_lists_them(
    host: Host,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    names = ("prove_host_unit.py", "prove_host_usage.py")
    host.install()
    assert all(
        (host.paths.collector / name).exists()
        == (ASSETS / "stack/monitoring" / name).is_file()
        for name in names
    )
    source = tmp_path_factory.mktemp("wheel")
    for path in (ASSETS / "stack/monitoring").iterdir():
        if path.is_file() and path.name not in names:
            (source / path.name).write_bytes(path.read_bytes())
    assets = "assets/stack/monitoring"
    listed = {assets: (*module.MONITORING_ASSETS[assets], *names)}
    monkeypatch.setattr(module, "MONITORING_ASSETS", listed)
    monkeypatch.setattr(module, "SOURCE", source)
    with pytest.raises(FileNotFoundError):
        host.install()
    for name in names:
        (source / name).write_text(f"# {name}\n")
    host.install()
    for name in names:
        installed = host.paths.collector / name
        assert installed.read_text() == f"# {name}\n"
        assert installed.lstat().st_mode & 0o7777 == 0o644
        assert host.owners.of(installed) == (0, 0)


def invoke_dry_run(*textfiles: str) -> dict[str, object]:
    result = CliRunner().invoke(
        app,
        [
            "host-metrics",
            "install",
            "--project-name",
            "acme",
            "--textfiles",
            *textfiles,
            "--dry-run",
            "--json",
        ],
    )
    assert result.exit_code == 0, result.stdout
    return json.loads(result.stdout)


def test_dry_run_lists_every_command_and_path_without_host_checks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    document = invoke_dry_run("/var/lib/metrics-book/textfiles/acme")
    details = document["details"]
    assert isinstance(details, dict)
    assert document["dry_run"] is True and document["diff"]
    assert "--project acme" in details["service"]
    assert "Unit=metrics-book-host-metrics-acme.service" in details["timer"]
    commands = {command[0] for command in details["commands"]}
    assert commands == {"systemctl", "docker", "getent", "id", "useradd"}
    assert details["path"] == "/usr/sbin:/usr/bin:/sbin:/bin"
    listed = {entry["path"]: entry for entry in details["paths"]}
    assert listed["/var/lib/metrics-book/textfiles/acme"] == {
        "path": "/var/lib/metrics-book/textfiles/acme",
        "owner": "metrics-book-monitor",
        "mode": "0755",
    }
    for path in (
        "/opt/metrics-book",
        "/opt/metrics-book/host-metrics",
        "/opt/metrics-book/host-metrics/host_metrics.py",
        "/opt/metrics-book/host-metrics/prepare_store.py",
        "/var/lib/metrics-book",
        "/var/lib/metrics-book/textfiles",
        "/etc/systemd/system/metrics-book-host-metrics-acme.service",
        "/etc/systemd/system/metrics-book-host-metrics-acme.timer",
    ):
        assert listed[path]["owner"] == "root"
    assert list(tmp_path.iterdir()) == []


def test_dry_run_diff_compares_against_what_is_installed(host: Host) -> None:
    first = install(
        "acme", host.textfiles, paths=host.paths, executor=ExecutorFake(), dry_run=True
    )
    expected = {
        "host_metrics.py",
        "prepare_store.py",
        *(path.name for path in host.units),
    }
    expected.update(
        name
        for name in ("prove_host_unit.py", "prove_host_usage.py")
        if (ASSETS / "stack/monitoring" / name).is_file()
    )
    assert "/dev/null" in first.diff
    assert {Path(name).name for name in first.changed} == expected
    host.install()
    before = host.tree()
    same = install(
        "acme", host.textfiles, paths=host.paths, executor=ExecutorFake(), dry_run=True
    )
    assert same.diff == "" and same.changed == ()
    host.units[0].write_text("old service\n")
    drifted = install(
        "acme", host.textfiles, paths=host.paths, executor=ExecutorFake(), dry_run=True
    )
    assert drifted.changed == (str(host.units[0].relative_to(host.root)),)
    assert "-old service" in drifted.diff and "/dev/null" not in drifted.diff
    host.units[0].unlink()
    assert before.keys() - host.tree().keys() == {
        str(host.units[0].relative_to(host.root))
    }


def test_render_refuses_a_unit_it_cannot_fully_substitute() -> None:
    with pytest.raises(ValueError):
        render_service("[Service]\n", "acme", Path("/textfiles"))


def test_help_names_the_root_owned_install() -> None:
    result = CliRunner().invoke(app, ["host-metrics", "install", "--help"])
    flat = " ".join(result.stdout.split())
    assert "/opt/metrics-book/bin/mb host-metrics install" in flat
    assert "UV_TOOL_DIR=/opt/metrics-book/mb-tool" in flat


def test_host_metrics_collector_runs_stdlib_only_under_dash_s(tmp_path: Path) -> None:
    executor = SubprocessExecutor()
    collector = ASSETS / "stack/monitoring/host_metrics.py"
    output = executor.capture(
        [sys.executable, "-I", "-S", str(collector), "--help"], tmp_path
    )
    assert "--project" in output


def test_failed_process_retains_status_stdout(tmp_path: Path) -> None:
    with pytest.raises(DevError) as failure:
        SubprocessExecutor().capture(
            [sys.executable, "-c", "print('failed unit status'); raise SystemExit(3)"],
            tmp_path,
        )
    assert failure.value.output == "failed unit status\n"


def test_failed_staging_leaves_no_temporary_file_on_a_rerun(
    host: Host, monkeypatch: pytest.MonkeyPatch
) -> None:
    host.install()
    before = host.tree()

    def fail(descriptor: int) -> None:
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(module.os, "fsync", fail)
    with pytest.raises(OSError, match="No space left"):
        host.install()
    assert host.tree() == before


@pytest.mark.parametrize(
    "name", ["host_metrics.py", "prepare_store.py", "service", "timer"]
)
def test_removing_the_inspected_file_makes_the_suggested_retry_pass(
    host: Host, name: str
) -> None:
    host.install()
    target = dict(zip(("service", "timer"), host.units, strict=True)).get(
        name, host.paths.collector / name
    )
    target.write_bytes(b"attacker bytes")
    host.owners.give(target)
    with pytest.raises(RefusalError) as failure:
        host.install()
    suggestion = failure.value.refusals[0].suggestion or ""
    assert "inspect" in suggestion.lower() and "remove" in suggestion.lower()
    assert target.name in suggestion
    assert target.read_bytes() == b"attacker bytes"
    target.unlink()
    host.install()
    assert target.read_bytes() != b"attacker bytes"
    assert host.owners.of(target) == (0, 0)


def test_staging_ownership_refusal_undoes_a_new_account(host: Host) -> None:
    host.paths.collector.mkdir(parents=True)
    host.owners.trust(host.root / "opt")
    target = host.paths.collector / "host_metrics.py"
    target.write_bytes(b"attacker bytes")
    host.owners.give(target)
    before = host.tree()
    with pytest.raises(RefusalError) as failure:
        host.install()
    assert failure.value.refusals[0].field == target.name
    assert [c[0] for c in host.executor.commands if c[0] in {"useradd", "userdel"}] == [
        "useradd",
        "userdel",
    ]
    assert host.tree() == before and not host.executor.account
    assert failure.value.details["details"]["left"] == []


def test_present_unlisted_proof_scripts_are_installed(
    host: Host,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path_factory: pytest.TempPathFactory,
) -> None:
    names = ("prove_host_unit.py", "prove_host_usage.py")
    source = tmp_path_factory.mktemp("unlisted-proofs")
    for path in (ASSETS / "stack/monitoring").iterdir():
        if path.is_file():
            (source / path.name).write_bytes(path.read_bytes())
    for name in names:
        (source / name).write_text(f"# unlisted {name}\n")
    assets = "assets/stack/monitoring"
    listed = tuple(
        name for name in module.MONITORING_ASSETS[assets] if name not in names
    )
    monkeypatch.setattr(module, "SOURCE", source)
    monkeypatch.setattr(module, "MONITORING_ASSETS", {assets: listed})
    host.install()
    for name in names:
        assert (host.paths.collector / name).read_bytes() == (
            source / name
        ).read_bytes()
