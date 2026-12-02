import errno
import json
import os
import pwd
import stat
import sys
from pathlib import Path

import pytest
import testkit
from host_metrics_support import COMMANDS, MONITOR, Host
from typer.testing import CliRunner

from metrics_book import host_metrics_install as module
from metrics_book.assets import ASSETS
from metrics_book.cli import app
from metrics_book.monitoring_paths import check_bind_directories
from metrics_book.output.refusal import RefusalError
from metrics_book.project import ProjectError, load_project


def refused(host: Host, textfiles: Path | None = None) -> RefusalError:
    with pytest.raises(RefusalError) as failure:
        host.install(textfiles)
    return failure.value


def assert_untouched(host: Host, before: dict[str, tuple[int, bytes | None]]) -> None:
    assert host.tree() == before
    assert not host.owners.chowned
    assert not host.owners.chmodded
    assert not {"useradd", "userdel"} & {
        command[0] for command in host.executor.commands
    }


def test_links_and_newlines_in_textfiles_write_nothing(host: Host) -> None:
    (host.root / "elsewhere").mkdir()
    link = host.root / "var/lib/metrics-book"
    link.parent.mkdir(parents=True)
    link.symlink_to(host.root / "elsewhere", target_is_directory=True)
    host.owners.trust(host.root / "var")
    host.owners.trust(host.root / "elsewhere")
    before = host.tree()
    assert refused(host).refusals[0].code == "host_metrics.path_invalid"
    assert refused(host).refusals[0].field == str(link)
    assert_untouched(host, before)
    newline = Path(f"{host.textfiles}\nExecStart=/tmp/evil")
    assert refused(host, newline).refusals[0].field == "--textfiles"
    assert_untouched(host, before)


@pytest.mark.parametrize("attack", ["file", "folder"])
def test_a_link_at_an_install_target_writes_nothing(host: Host, attack: str) -> None:
    outside = host.root / "outside"
    outside.mkdir()
    target = (
        host.paths.collector / "host_metrics.py"
        if attack == "file"
        else host.paths.collector
    )
    target.parent.mkdir(parents=True)
    host.owners.trust(host.root / "opt")
    target.symlink_to(outside)
    before = host.tree()
    assert refused(host).refusals[0].code == "host_metrics.path_invalid"
    assert_untouched(host, before)


@pytest.mark.parametrize(
    "dangerous", ["/tmp", "/usr/local/bin", "/root/.ssh", "/etc/sudoers.d", "/var/lib"]
)
def test_a_system_directory_is_never_taken_over(host: Host, dangerous: str) -> None:
    target = host.root / dangerous.lstrip("/")
    target.mkdir(parents=True, exist_ok=True)
    target.chmod(0o1777 if dangerous == "/tmp" else 0o700)
    before = host.tree()
    for textfiles in (target, Path(dangerous)):
        assert refused(host, textfiles).refusals[0].field == "--textfiles"
    assert_untouched(host, before)
    assert stat.S_IMODE(target.lstat().st_mode) == (
        0o1777 if dangerous == "/tmp" else 0o700
    )


@pytest.mark.parametrize(
    ("folder", "mode", "owner"),
    [
        ("opt", 0o700, 0),
        ("var/lib", 0o700, 0),
        ("etc/systemd/system", 0o700, 0),
        ("opt/metrics-book/host-metrics", 0o775, 0),
        ("opt/metrics-book/host-metrics", 0o700, 0),
        ("opt/metrics-book", 0o755, 1000),
        ("var/lib/metrics-book/textfiles", 0o755, 1000),
        ("var/lib/metrics-book/textfiles/acme", 0o755, 0),
        ("var/lib/metrics-book/textfiles/acme", 0o700, MONITOR[0]),
        ("etc/systemd/system", 0o775, 0),
        ("etc", 0o755, 1000),
    ],
)
def test_an_existing_directory_is_refused_never_changed(
    host: Host, folder: str, mode: int, owner: int
) -> None:
    host.executor.account = True
    target = host.root / folder
    target.mkdir(parents=True, exist_ok=True)
    for ancestor in reversed((target, *target.parents)):
        if ancestor.is_relative_to(host.root):
            host.owners.give(ancestor, 0, 0)
    target.chmod(mode)
    host.owners.give(target, owner, owner)
    before = host.tree()
    assert refused(host).refusals[0].code == "host_metrics.path_invalid"
    assert_untouched(host, before)
    assert stat.S_IMODE(target.lstat().st_mode) == mode
    assert host.owners.of(target)[0] == owner


def test_a_directory_above_textfiles_owned_by_a_user_is_refused(host: Host) -> None:
    parent = host.root / "var/lib"
    parent.mkdir(parents=True)
    host.owners.give(parent.parent, 0, 0)
    host.owners.give(parent)
    assert refused(host).refusals[0].field.endswith("var/lib")


@pytest.mark.parametrize("marker", ["stack.yml", ".metrics_book", ".git"])
def test_textfiles_inside_a_project_is_refused(host: Host, marker: str) -> None:
    parent = host.root / "var/lib/metrics-book"
    parent.mkdir(parents=True)
    (parent / marker).touch()
    before = host.tree()
    assert "inside a project" in refused(host).refusals[0].rule
    assert_untouched(host, before)


@pytest.mark.parametrize("stage", ["docker", "useradd"])
@pytest.mark.parametrize("private_mode", [0o700, 0o755])
def test_a_swap_after_the_checks_changes_nothing_through_the_link(
    host: Host, stage: str, private_mode: int
) -> None:
    private = host.root / "private"
    private.mkdir(mode=private_mode)
    host.owners.give(private, 0, 0)
    (host.root / "opt/metrics-book").mkdir(parents=True)
    host.owners.trust(host.root / "opt")

    def swap() -> None:
        host.paths.collector.symlink_to(private, target_is_directory=True)

    command = (
        ("docker", "--version")
        if stage == "docker"
        else (
            "useradd",
            "--system",
            "--no-create-home",
            "--shell",
            "/usr/sbin/nologin",
            "metrics-book-monitor",
        )
    )
    host.executor.hooks[command] = swap
    assert refused(host).refusals[0].code == "host_metrics.path_invalid"
    assert refused(host).refusals[0].field == str(host.paths.collector)
    assert refused(host).refusals[0].value == "a link or a file"
    assert stat.S_IMODE(private.lstat().st_mode) == private_mode
    assert not host.owners.changed(private)
    assert list(private.iterdir()) == []
    assert not host.units[0].exists()


def test_ownership_is_set_on_descriptors_and_only_the_leaf_is_the_monitors(
    host: Host,
) -> None:
    host.install()
    root_owned = [
        host.root / "opt",
        host.root / "opt/metrics-book",
        host.paths.collector,
        host.root / "var/lib/metrics-book",
        host.root / "var/lib/metrics-book/textfiles",
        *host.paths.collector.iterdir(),
        *host.units,
    ]
    for path in root_owned:
        assert host.owners.of(path) == (0, 0), path
        assert host.owners.changed(path), path
    assert host.owners.of(host.textfiles) == MONITOR
    assert stat.S_IMODE(host.textfiles.lstat().st_mode) == 0o755
    monitors = [entry for entry in host.owners.chowned if entry[1:] == MONITOR]
    assert [entry[0] for entry in monitors] == [host.owners.identity(host.textfiles)]
    assert not host.owners.changed(host.root / "etc/systemd/system")


def test_a_rerun_changes_no_existing_directory(host: Host) -> None:
    host.install()
    folders = (host.root / "opt/metrics-book", host.paths.collector, host.textfiles)
    host.owners.chowned.clear()
    host.owners.chmodded.clear()
    host.install()
    assert not any(host.owners.changed(folder) for folder in folders)


def test_only_wheel_code_runs_with_locked_modes(
    host: Host, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(host.root)
    (host.root / "host_metrics.py").write_text("raise RuntimeError('planted')")
    host.install()
    for name in ("host_metrics.py", "prepare_store.py"):
        assert (host.paths.collector / name).read_bytes() == (
            ASSETS / "stack/monitoring" / name
        ).read_bytes()
    service = host.units[0].read_text()
    assert [line for line in service.splitlines() if line.startswith("ExecStart=")] == [
        "ExecStart=/usr/bin/python3 -I -S "
        "/opt/metrics-book/host-metrics/host_metrics.py --project acme"
    ]
    for directive in (
        "SystemCallFilter=@system-service",
        "RestrictNamespaces=yes",
        "MemoryDenyWriteExecute=yes",
        "ProtectClock=yes",
        "ProtectKernelLogs=yes",
        "ProtectHostname=yes",
        "LockPersonality=yes",
        "SystemCallArchitectures=native",
        "RestrictSUIDSGID=yes",
        "RestrictRealtime=yes",
        "ProtectProc=invisible",
        "ProcSubset=pid",
        "LoadCredential=fs.suid_dumpable:/proc/sys/fs/suid_dumpable",
        "LoadCredential=kernel.core_pattern:/proc/sys/kernel/core_pattern",
        "Environment=PATH=/usr/sbin:/usr/bin:/sbin:/bin",
    ):
        assert directive in service.splitlines()
    for path in (*host.paths.collector.iterdir(), *host.units):
        assert stat.S_IMODE(path.lstat().st_mode) == 0o644
    for folder in (host.paths.collector, host.root / "opt/metrics-book"):
        assert stat.S_IMODE(folder.lstat().st_mode) == 0o755


@pytest.mark.parametrize("place", ["prefix", "parent", "module", "package", "python"])
def test_a_user_owned_source_is_refused_with_the_root_owned_command(
    host: Host, monkeypatch: pytest.MonkeyPatch, place: str
) -> None:
    prefix = host.root / "home/user/tool"
    package = prefix / "lib/metrics_book"
    package.mkdir(parents=True)
    (package / "cli.py").touch()
    python = prefix / "bin/python"
    python.parent.mkdir()
    python.symlink_to(host.root / "home/user/managed/python3")
    python.resolve().parent.mkdir(parents=True)
    python.resolve().touch(mode=0o755)
    monkeypatch.setattr(sys, "prefix", str(prefix))
    monkeypatch.setattr(sys, "base_prefix", str(prefix))
    monkeypatch.setattr(sys, "executable", str(python))
    monkeypatch.setattr(module, "PACKAGE", package)
    host.owners.trust(host.root / "home")
    host.owners.give(
        {
            "prefix": prefix,
            "parent": host.root / "home/user",
            "module": package / "cli.py",
            "package": package,
            "python": python.resolve(),
        }[place]
    )
    before = host.tree()
    failure = refused(host).refusals[0]
    assert (failure.code, failure.field) == ("host_metrics.path_invalid", "mb")
    assert (
        "sudo env UV_TOOL_DIR=/opt/metrics-book/mb-tool "
        "UV_TOOL_BIN_DIR=/opt/metrics-book/bin uv tool install metrics-book=="
    ) in (failure.suggestion or "")
    assert "sudo /opt/metrics-book/bin/mb host-metrics install" in (
        failure.suggestion or ""
    )
    assert_untouched(host, before)


def test_group_write_on_the_source_is_refused(
    host: Host, monkeypatch: pytest.MonkeyPatch
) -> None:
    package = host.root / "tool/metrics_book"
    package.mkdir(parents=True)
    host.owners.trust(host.root / "tool")
    monkeypatch.setattr(module, "PACKAGE", package)
    package.chmod(0o775)
    assert refused(host).refusals[0].field == "mb"


@pytest.mark.parametrize("name", COMMANDS)
@pytest.mark.parametrize(
    "attack", ["missing", "owner", "group_write", "parent", "directory"]
)
def test_a_command_is_found_only_as_roots_in_system_directories(
    host: Host, monkeypatch: pytest.MonkeyPatch, name: str, attack: str
) -> None:
    planted = host.root / "planted"
    planted.mkdir()
    (planted / name).touch(mode=0o755)
    monkeypatch.setenv("PATH", str(planted))
    folder = "usr/sbin" if name in {"useradd", "userdel"} else "usr/bin"
    binary = host.root / folder / name
    match attack:
        case "missing":
            binary.unlink()
        case "directory":
            binary.unlink()
            binary.mkdir()
            host.owners.give(binary, 0, 0)
        case "owner":
            host.owners.give(binary)
        case "group_write":
            binary.chmod(0o775)
        case "parent":
            host.owners.give(host.root / folder)
    before = host.tree()
    failure = refused(host).refusals[0]
    assert failure.code == "host_metrics.systemd_failed"
    first_in_folder = "useradd" if folder == "usr/sbin" else "/usr/bin/python3"
    assert failure.field == (first_in_folder if attack == "parent" else name)
    if attack == "directory":
        assert module._unsafe(host.paths, binary) is None
        assert os.access(binary, os.X_OK)
        assert failure.value == str(binary)
    assert not host.executor.commands
    assert_untouched(host, before)


def test_commands_never_come_from_the_inherited_path(
    host: Host, monkeypatch: pytest.MonkeyPatch
) -> None:
    planted = host.root / "planted"
    planted.mkdir()
    (planted / "systemctl").touch(mode=0o755)
    monkeypatch.setenv("PATH", str(planted))
    host.install()
    assert ("systemctl", "daemon-reload") in host.executor.commands


def test_a_link_to_a_users_file_is_not_a_root_owned_command(host: Host) -> None:
    home = host.root / "home/user"
    home.mkdir(parents=True)
    (home / "docker").touch(mode=0o755)
    host.owners.trust(host.root / "home")
    host.owners.give(home / "docker")
    binary = host.root / "usr/bin/docker"
    binary.unlink()
    binary.symlink_to(home / "docker")
    host.owners.give(binary, 0, 0)
    assert refused(host).refusals[0].field == "docker"
    assert refused(host).refusals[0].value == str(home / "docker")


@pytest.mark.parametrize(
    "attack", ["owner", "parent", "link", "group_write", "directory"]
)
def test_a_user_owned_interpreter_is_refused(host: Host, attack: str) -> None:
    python = host.root / "usr/bin/python3"
    match attack:
        case "directory":
            python.unlink()
            python.mkdir()
            host.owners.give(python, 0, 0)
        case "owner":
            host.owners.give(python)
        case "parent":
            host.owners.give(host.root / "usr")
        case "group_write":
            python.chmod(0o775)
        case "link":
            real = host.root / "home/python3"
            real.parent.mkdir()
            real.touch(mode=0o755)
            host.owners.give(real.parent)
            python.unlink()
            python.symlink_to(real)
            host.owners.give(python, 0, 0)
    before = host.tree()
    assert refused(host).refusals[0].field == "/usr/bin/python3"
    if attack == "directory":
        assert module._unsafe(host.paths, python) is None
        assert os.access(python, os.X_OK)
        assert refused(host).refusals[0].value == str(python)
    if attack == "link":
        assert refused(host).refusals[0].value == str(real.parent)
    assert_untouched(host, before)


def test_an_existing_monitor_with_uid_zero_is_refused(
    host: Host, monkeypatch: pytest.MonkeyPatch
) -> None:
    host.executor.account = True
    monkeypatch.setattr(host.executor, "capture", lambda argv, cwd, env=None: "0\n")
    assert refused(host).refusals[0].field == "metrics-book-monitor"


def test_source_is_checked_before_assets_are_read(
    host: Host, monkeypatch: pytest.MonkeyPatch
) -> None:
    package = host.root / "untrusted/metrics_book"
    package.mkdir(parents=True)
    host.owners.give(package)
    monkeypatch.setattr(module, "PACKAGE", package)
    monkeypatch.setattr(module, "SOURCE", host.root / "unreadable-assets")
    assert refused(host).refusals[0].field == "mb"


def test_real_chown_calls_only_touch_the_temporary_install(host: Host) -> None:
    host.install()
    assert host.owners.lchowned
    expected = {*host.paths.collector.iterdir(), *host.units, host.textfiles}
    identities = {host.owners.identity(path) for path in expected}
    assert identities <= set(host.owners.lchown_inodes)
    assert all(path.is_relative_to(host.root) for path in host.owners.lchowned)


@pytest.mark.parametrize(
    "attack", ["symlink", "newline", "target", "parent", "overlap"]
)
def test_unsafe_path_writes_nothing(host: Host, attack: str) -> None:
    textfiles = host.textfiles
    if attack == "newline":
        textfiles = Path(str(textfiles) + "\nExecStart=/tmp/evil")
    elif attack == "overlap":
        textfiles = host.root
    else:
        target = {
            "symlink": textfiles,
            "target": host.paths.collector / "host_metrics.py",
            "parent": host.paths.collector,
        }[attack]
        target.parent.mkdir(parents=True, exist_ok=True)
        target.symlink_to(host.root / "usr")
        host.owners.trust(host.root / ("var" if attack == "symlink" else "opt"))
    before = host.tree()
    assert refused(host, textfiles).refusals[0].code == "host_metrics.path_invalid"
    if attack in {"symlink", "parent", "target"}:
        assert refused(host, textfiles).refusals[0].field == str(target)
    if attack in {"symlink", "parent"}:
        assert refused(host, textfiles).refusals[0].value == "a link or a file"
    assert_untouched(host, before)


@pytest.mark.parametrize("attack", ["pth", "executable", "remove"])
def test_source_guards_are_independent(
    host: Host, monkeypatch: pytest.MonkeyPatch, attack: str
) -> None:
    prefix = host.root / "tool"
    package = prefix / "lib/metrics_book"
    package.mkdir(parents=True)
    python = host.root / "python"
    python.touch(mode=0o755)
    pth = prefix / "lib/outside-package.pth"
    pth.write_text("import planted\n")
    host.owners.trust(prefix)
    host.owners.give(python, 0, 0)
    monkeypatch.setattr(sys, "prefix", str(prefix))
    monkeypatch.setattr(sys, "base_prefix", str(host.root / "usr"))
    monkeypatch.setattr(sys, "executable", str(python))
    monkeypatch.setattr(module, "PACKAGE", package)
    host.owners.give(python if attack == "executable" else pth)
    before = host.tree()
    with pytest.raises(RefusalError) as failure:
        if attack == "remove":
            module.remove(
                "acme",
                paths=host.paths,
                executor=host.executor,
                euid=lambda: 0,
                system=lambda: "Linux",
            )
        else:
            host.install()
    assert failure.value.refusals[0].value == str(
        python if attack == "executable" else pth
    )
    assert_untouched(host, before)


@pytest.mark.parametrize("mode", [0o4755, 0o2755, 0o1755, 0o7755])
def test_restore_strips_all_special_permission_bits(host: Host, mode: int) -> None:
    host.install()
    target = host.paths.collector / "host_metrics.py"
    target.chmod(mode)
    contents = target.read_bytes()
    host.executor.failure = ("systemctl", "start", host.units[0].name)
    with pytest.raises(RefusalError):
        host.install()
    assert stat.S_IMODE(target.lstat().st_mode) == mode & 0o777
    assert host.owners.of(target) == (0, 0)
    assert target.read_bytes() == contents


@pytest.mark.parametrize("mode", [0o644, 0o4755])
@pytest.mark.parametrize(
    "name", ["host_metrics.py", "prepare_store.py", "service", "timer"]
)
def test_user_owned_existing_file_is_refused_before_replacement(
    host: Host, name: str, mode: int
) -> None:
    host.install()
    target = dict(zip(("service", "timer"), host.units, strict=True)).get(
        name, host.paths.collector / name
    )
    target.write_bytes(b"attacker bytes")
    target.chmod(mode)
    host.owners.give(target)
    before = host.tree()
    host.executor.failure = ("systemctl", "start", host.units[0].name)
    with pytest.raises(RefusalError) as failure:
        host.install()
    assert failure.value.refusals[0].code == "host_metrics.path_invalid"
    assert failure.value.refusals[0].field == target.name
    assert host.tree() == before
    assert host.owners.of(target) == (1000, 1000)
    assert failure.value.details["details"]["left"] == []


@pytest.mark.parametrize(
    "name",
    [
        "..",
        ".",
        "a/b",
        "../x",
        "a/../b",
        "-x",
        "--x",
        "_x",
        "1x",
        "A",
        "aB",
        "a b",
        "a.b",
        "a\nb",
        "a\n",
        "a" * 41,
        "",
        "a%b",
        "a@b",
        "a;b",
        "a$b",
    ],
)
def test_bad_compose_names_are_refused_by_both_commands(name: str) -> None:
    for command in ("install", "remove"):
        args = [
            "host-metrics",
            command,
            f"--project-name={name}",
            "--dry-run",
            "--json",
        ]
        if command == "install":
            args.extend(("--textfiles", f"/var/lib/metrics-book/textfiles/{name}"))
        result = CliRunner().invoke(app, args)
        assert result.exit_code == 1, result.stdout
        refusal = json.loads(result.stdout)["refusals"][0]
        assert refusal["code"] == "host_metrics.project_invalid"
        assert refusal["field"] == "--project-name"
        assert refusal["value"] == name


def test_hyphenated_compose_name_renders_as_one_argument() -> None:
    name = "metrics-book-demo-a1b2c3"
    result = CliRunner().invoke(
        app,
        [
            "host-metrics",
            "install",
            f"--project-name={name}",
            "--textfiles",
            f"/var/lib/metrics-book/textfiles/{name}",
            "--dry-run",
            "--json",
        ],
    )
    assert result.exit_code == 0, result.stdout
    details = json.loads(result.stdout)["details"]
    assert f"--project {name}\n" in details["service"]
    assert f"Unit=metrics-book-host-metrics-{name}.service\n" in details["timer"]


def test_textfile_leaf_cannot_hold_a_symlink(
    host: Host, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = load_project(testkit.project(host.root / "project", "acme"))
    host.install()
    (host.textfiles / "planted.prom").symlink_to(host.root / "usr/bin/python3")
    monkeypatch.setenv("MB_TEXTFILES_PATH", str(host.textfiles))
    monkeypatch.setattr(
        pwd,
        "getpwnam",
        lambda _: pwd.struct_passwd(
            (module.ACCOUNT, "x", *MONITOR, "", "/", "/bin/false")
        ),
    )
    with pytest.raises(ProjectError, match="cannot contain symlinks"):
        check_bind_directories(project.root, host_root=host.root)


def test_created_directories_get_0755_under_a_private_umask(host: Host) -> None:
    previous = os.umask(0o077)
    try:
        host.install()
    finally:
        os.umask(previous)
    for path in (host.paths.collector, host.textfiles):
        assert stat.S_IMODE(path.lstat().st_mode) == 0o755


@pytest.mark.parametrize("attack", ["base", "package_tree", "link_tree", "link_owner"])
def test_each_source_guard_has_an_independent_destination(
    host: Host, monkeypatch: pytest.MonkeyPatch, attack: str
) -> None:
    prefix, package, base = (host.root / name for name in ("tool", "package", "base"))
    for path in (prefix, package, base):
        path.mkdir()
    python, real = host.root / "python", host.root / "python-real"
    real.touch(mode=0o755)
    python.symlink_to(real)
    child, shared = package / "cli.py", host.root / "shared.py"
    shared.touch()
    if attack == "link_tree":
        child.symlink_to(shared)
    else:
        child.touch()
    host.owners.trust(host.root)
    bad = {
        "base": base,
        "package_tree": child,
        "link_tree": shared,
        "link_owner": python,
    }[attack]
    host.owners.give(bad)
    monkeypatch.setattr(sys, "prefix", str(prefix))
    monkeypatch.setattr(sys, "base_prefix", str(base))
    monkeypatch.setattr(sys, "executable", str(python))
    monkeypatch.setattr(module, "PACKAGE", package)
    before = host.tree()
    failure = refused(host).refusals[0]
    assert (failure.field, failure.value) == ("mb", str(bad))
    assert_untouched(host, before)


def test_a_target_swapped_to_a_link_after_preflight_is_not_opened(host: Host) -> None:
    host.install()
    target = host.paths.collector / "host_metrics.py"
    victim = host.root / "victim.py"
    victim.write_bytes(b"kept")
    host.owners.give(victim, 0, 0)

    def swap() -> None:
        target.unlink()
        target.symlink_to(victim)
        host.owners.give(target, 0, 0)

    host.executor.hooks[module._is_enabled(host.units[1])] = swap
    with pytest.raises(OSError) as failure:
        host.install()
    assert failure.value.errno == errno.ELOOP
    assert target.is_symlink() and victim.read_bytes() == b"kept"
    assert not host.owners.changed(victim)


def test_bind_leaf_must_have_a_valid_compose_name(
    host: Host, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = load_project(testkit.project(host.root / "project", "acme"))
    host.install()
    target = host.paths.textfiles("-x")
    target.mkdir(mode=0o755)
    host.owners.give(target, *MONITOR)
    monkeypatch.setenv("MB_TEXTFILES_PATH", str(target))
    monkeypatch.setattr(
        pwd,
        "getpwnam",
        lambda _: pwd.struct_passwd(
            (module.ACCOUNT, "x", *MONITOR, "", "/", "/bin/false")
        ),
    )
    with pytest.raises(ProjectError, match="must end in the compose project name"):
        check_bind_directories(project.root, host_root=host.root)
