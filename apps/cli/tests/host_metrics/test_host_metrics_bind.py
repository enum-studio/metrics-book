import pwd

import pytest
import testkit
from host_metrics_support import MONITOR, Host
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.host_metrics_install import install
from metrics_book.monitoring_paths import MONITORING, check_bind_directories
from metrics_book.project import ProjectError, load_project


def test_production_textfiles_allow_collector_output(
    host: Host, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = load_project(testkit.project(host.root / "project", "acme"))
    host.install()
    (host.textfiles / "inventory.prom").write_text(
        "metrics_book_host_inventory_failed 0\n"
    )
    monkeypatch.setenv("MB_TEXTFILES_PATH", str(host.textfiles))
    monkeypatch.setattr(
        pwd,
        "getpwnam",
        lambda name: pwd.struct_passwd((name, "x", *MONITOR, "", "/", "/bin/false")),
    )
    check_bind_directories(project.root, host_root=host.root)
    assert (project.root / MONITORING / "textfiles/.gitkeep").is_file()


@pytest.mark.parametrize("attack", ["outside", "parent", "symlink", "owner", "mode"])
def test_production_bind_refuses_an_unsafe_destination(
    host: Host, monkeypatch: pytest.MonkeyPatch, attack: str
) -> None:
    project = load_project(testkit.project(host.root / "project", "acme"))
    host.install()
    target = host.textfiles
    if attack == "outside":
        target = host.root / "tmp"
        target.mkdir()
    elif attack == "parent":
        host.owners.give(target.parent)
    elif attack == "symlink":
        target.rmdir()
        target.symlink_to(host.root / "usr")
    elif attack == "owner":
        host.owners.give(target, 999, 999)
    else:
        target.chmod(0o777)
    monkeypatch.setenv("MB_TEXTFILES_PATH", str(target))
    monkeypatch.setattr(
        pwd,
        "getpwnam",
        lambda name: pwd.struct_passwd((name, "x", *MONITOR, "", "/", "/bin/false")),
    )
    with pytest.raises(ProjectError):
        check_bind_directories(project.root, host_root=host.root)


def test_default_development_bind_still_refuses_output(host: Host) -> None:
    project = load_project(testkit.project(host.root / "project", "acme"))
    (project.root / MONITORING / "textfiles/planted.prom").touch()
    with pytest.raises(ProjectError, match=r"only \.gitkeep"):
        check_bind_directories(project.root)


def test_dokploy_name_matches_install_bind_and_compose(
    host: Host, monkeypatch: pytest.MonkeyPatch
) -> None:
    name = "metrics-book-demo-a1b2c3"
    result = CliRunner().invoke(
        app,
        [
            "host-metrics",
            "install",
            "--project-name",
            name,
            "--textfiles",
            f"/var/lib/metrics-book/textfiles/{name}",
            "--dry-run",
            "--json",
        ],
    )
    assert result.exit_code == 0, result.stdout
    project = load_project(testkit.project(host.root / "project", "acme"))
    target = host.paths.textfiles(name)
    install(
        name,
        target,
        paths=host.paths,
        executor=host.executor,
        euid=lambda: 0,
        system=lambda: "Linux",
    )
    monkeypatch.setenv("MB_TEXTFILES_PATH", str(target))
    monkeypatch.setattr(
        pwd, "getpwnam", lambda _: type("Monitor", (), {"pw_uid": MONITOR[0]})()
    )
    check_bind_directories(project.root, host_root=host.root)
    assert f"--project {name}" in host.paths.service(name).read_text()
    assert (
        "${MB_TEXTFILES_PATH:-./.metrics_book/stack/monitoring/textfiles}"
        in (project.root / "compose.yml").read_text()
    )


def test_monitor_owned_directory_elsewhere_is_not_the_fixed_bind(
    host: Host, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = load_project(testkit.project(host.root / "project", "acme"))
    host.install()
    target = host.root / "elsewhere"
    target.mkdir(mode=0o755)
    host.owners.give(target, *MONITOR)
    monkeypatch.setenv("MB_TEXTFILES_PATH", str(target))
    monkeypatch.setattr(
        pwd, "getpwnam", lambda _: type("Monitor", (), {"pw_uid": MONITOR[0]})()
    )
    with pytest.raises(ProjectError, match="MB_TEXTFILES_PATH must be"):
        check_bind_directories(project.root, host_root=host.root)


def test_fixed_bind_inside_a_project_is_refused(
    host: Host, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = load_project(testkit.project(host.root / "var/lib/metrics-book", "acme"))
    target = project.root / "textfiles/acme"
    target.mkdir(parents=True)
    monkeypatch.setenv("MB_TEXTFILES_PATH", str(target))
    with pytest.raises(ProjectError, match="outside the project"):
        check_bind_directories(project.root, host_root=host.root)
