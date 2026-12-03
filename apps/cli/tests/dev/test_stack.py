import os
import re
import stat
import subprocess
from pathlib import Path

import pytest
from dev_support import COMMIT, FakeExecutor

from metrics_book.dev import DevError, stack
from metrics_book.dev.identity import derive_dev_identity
from metrics_book.dev.images import project_images
from metrics_book.dev.workspace import SHIPPED, locate

# 24 bytes as hex for a role, 32 for AUTH_SECRET.
PASSWORD_LINE = re.compile(r"^([A-Z_]+)=([0-9a-f]{48}|[0-9a-f]{64})$")


def test_missing_age_keygen_has_an_actionable_refusal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PATH", str(tmp_path))
    with pytest.raises(DevError, match="age-keygen is required"):
        stack.write_restore_identity(tmp_path)


def read_passwords(path: Path) -> dict[str, str]:
    found = {}
    for line in path.read_text().splitlines():
        match = PASSWORD_LINE.fullmatch(line)
        assert match, "a password line is NAME=48 or 64 hex digits"
        found[match.group(1)] = match.group(2)
    return found


def test_the_compose_command_names_the_project_the_files_and_the_overlay(
    acme: Path,
) -> None:
    opened = stack.open_stack(locate(acme), project_images("acme", COMMIT))

    name = derive_dev_identity(acme).project_name
    assert list(opened.compose("up", "--detach", "--wait")) == [
        "docker",
        "compose",
        "--project-name",
        name,
        "--project-directory",
        str(acme.resolve()),
        "--env-file",
        str(acme.resolve() / ".metrics_book/state/dev/passwords.env"),
        "--env-file",
        str(acme.resolve() / ".metrics_book/state/dev/restore.env"),
        "--file",
        str(acme.resolve() / "compose.yml"),
        "--file",
        str(SHIPPED / "dev/compose.dev.yml"),
        "--file",
        str(
            acme
            / ".metrics_book/state"
            / f"test-ownership-{os.environ['MB_TEST_DOCKER_RUN_ID']}-{os.getpid()}.yml"
        ),
        "up",
        "--detach",
        "--wait",
    ]


def test_the_compose_environment_holds_the_four_images_and_the_apis_port(
    acme: Path,
) -> None:
    opened = stack.open_stack(locate(acme), project_images("acme", COMMIT))
    identity_bytes = bytes.fromhex(derive_dev_identity(acme).project_name[3:])

    assert opened.environment() == {
        "MB_API_IMAGE": f"acme-api:{COMMIT}",
        "MB_JOBS_IMAGE": f"acme-jobs:{COMMIT}",
        "MB_ANFRA_IMAGE": f"acme-anfra:{COMMIT}",
        "MB_CERBOS_IMAGE": f"acme-cerbos:{COMMIT}",
        "MB_API_PORT": str(derive_dev_identity(acme).port),
        "MB_DEV_SUBNET_PREFIX": f"10.{identity_bytes[-2]}.{identity_bytes[-1]}",
        "MB_DEV_PREVIEW_ENV_FILE": "/dev/null",
    }
    assert opened.url == f"http://localhost:{derive_dev_identity(acme).port}"
    assert opened.connector_url == f"{opened.url}/api/mcp"


def test_the_developers_keys_are_given_to_compose_only_when_the_file_exists(
    acme: Path,
) -> None:
    images = project_images("acme", COMMIT)
    without = stack.open_stack(locate(acme), images)
    (acme / ".env.local").write_text("SOURCES__SHOPIFY__ACCESS_TOKEN=test\n")
    with_keys = stack.open_stack(locate(acme), images)

    assert [path.name for path in without.env_files] == ["passwords.env", "restore.env"]
    assert [path.name for path in with_keys.env_files] == [
        "passwords.env",
        "restore.env",
        ".env.local",
    ]


def test_each_database_role_gets_a_password_in_a_file_only_its_owner_reads(
    acme: Path,
) -> None:
    path = stack.write_passwords(acme)

    passwords = read_passwords(path)
    assert set(passwords) == set(stack.PASSWORD_NAMES)
    assert len(set(passwords.values())) == len(stack.PASSWORD_NAMES)
    # 32 bytes as hex, the least the api takes.
    assert re.fullmatch(r"[0-9a-f]{64}", passwords["AUTH_SECRET"])
    assert stat.S_IMODE(path.stat().st_mode) == 0o600


def test_a_password_already_made_is_kept_and_a_missing_one_is_added(
    acme: Path,
) -> None:
    path = stack.write_passwords(acme)
    first = read_passwords(path)
    assert stack.write_passwords(acme) == path
    assert read_passwords(path) == first

    kept = [line for line in path.read_text().splitlines() if "JOBS_RW" not in line]
    path.write_text("\n".join(kept) + "\n")
    again = read_passwords(stack.write_passwords(acme))

    others = first.keys() - {"JOBS_RW_PASSWORD"}
    assert again.keys() == first.keys()
    assert {name: again[name] for name in others} == {
        name: first[name] for name in others
    }
    assert again["JOBS_RW_PASSWORD"] != first["JOBS_RW_PASSWORD"]


def test_a_project_ignores_the_password_file_in_its_repository(acme: Path) -> None:
    path = stack.write_passwords(acme)

    checked = subprocess.run(
        ["git", "check-ignore", "--quiet", str(path)], cwd=acme, check=False
    )
    assert checked.returncode == 0


@pytest.mark.parametrize("version", ["28.0.0", "28.3.1", "29.8.0", "30.1.2"])
def test_docker_engine_28_or_newer_is_accepted(
    acme: Path, executor: FakeExecutor, version: str
) -> None:
    executor.engine_version = version

    stack.require_engine(executor, acme)


@pytest.mark.parametrize("version", ["27.5.1", "20.10.24", "26.0.0"])
def test_an_older_engine_is_refused_with_its_version(
    acme: Path, executor: FakeExecutor, version: str
) -> None:
    executor.engine_version = version

    with pytest.raises(
        DevError,
        match=(
            rf"^mb dev up needs Docker Engine 28 or newer; "
            rf"this is Docker Engine {version}$"
        ),
    ):
        stack.require_engine(executor, acme)


def test_up_checks_the_engine_then_builds_then_starts_and_waits(
    acme: Path, executor: FakeExecutor, monkeypatch: pytest.MonkeyPatch
) -> None:
    (acme / "access/assignments.yml").unlink()
    monkeypatch.setenv("DOCKER_HOST", "unix:///unit-test-docker.sock")
    monkeypatch.delenv("DOCKER_CONTEXT", raising=False)
    started = stack.up(locate(acme), executor)

    kinds = [(call.kind, call.argv[:2]) for call in executor.calls]
    assert kinds[0] == ("capture", ("docker", "version"))
    assert [argv for kind, argv in kinds if kind == "run"] == [
        ("docker", "build"),
    ] * 4 + [("docker", "compose")] * 3
    assert executor.runs()[5].argv[-9:] == (
        "jobs",
        "access",
        "bootstrap",
        "--email",
        "dev@metrics-book.test",
        "--provider",
        "dev",
        "--if-needed",
        "--json",
    )
    last = executor.runs()[-1]
    assert last.argv[-3:] == ("up", "--detach", "--wait")
    assert last.env["MB_API_PORT"] == str(started.identity.port)
    assert last.env["MB_API_IMAGE"] == f"acme-api:{COMMIT}"
    assert last.cwd == acme.resolve()


CONFIG_BIND = {"Type": "bind", "Destination": "/config/config.yaml"}


@pytest.mark.parametrize(
    "mount",
    [
        {"Type": "image", "Destination": "/policies"},
        {"Type": "volume", "Name": "a1b2", "Destination": "/policies"},
    ],
)
def test_up_removes_a_cerbos_that_still_mounts_policies_before_starting(
    acme: Path, executor: FakeExecutor, mount: dict[str, str]
) -> None:
    (acme / "access/assignments.yml").unlink()
    executor.cerbos_mounts = {"c0ffee": [CONFIG_BIND, mount]}

    started = stack.up(locate(acme), executor)

    listed = next(
        c for c in executor.calls if c.argv[:3] == ("docker", "container", "ls")
    )
    assert (
        f"label=com.docker.compose.project={started.identity.project_name}"
        in listed.argv
    )
    assert "label=com.docker.compose.service=cerbos" in listed.argv
    composed = [c.argv for c in executor.runs() if c.argv[:2] == ("docker", "compose")]
    assert composed[0][-5:] == ("rm", "--stop", "--force", "--volumes", "cerbos")
    assert composed[1][-4:] == ("up", "--detach", "--wait", "api")
    assert started.changed == ("containers/cerbos",)


@pytest.mark.parametrize("containers", [{}, {"c0ffee": [CONFIG_BIND]}])
def test_up_leaves_a_cerbos_without_a_policies_mount_to_compose(
    acme: Path, executor: FakeExecutor, containers: dict[str, list[dict[str, str]]]
) -> None:
    (acme / "access/assignments.yml").unlink()
    executor.cerbos_mounts = containers

    started = stack.up(locate(acme), executor)

    assert not [c for c in executor.runs() if "rm" in c.argv]
    assert started.changed == ()


def test_a_failed_start_after_removing_the_old_cerbos_still_reports_it(
    acme: Path, executor: FakeExecutor
) -> None:
    (acme / "access/assignments.yml").unlink()
    executor.cerbos_mounts = {"c0ffee": [{"Type": "image", "Destination": "/policies"}]}
    executor.failing = {"--wait"}

    with pytest.raises(DevError) as raised:
        stack.up(locate(acme), executor)

    assert raised.value.changed == ("containers/cerbos",)


def test_an_old_engine_stops_up_before_anything_is_built(
    acme: Path, executor: FakeExecutor
) -> None:
    executor.engine_version = "27.5.1"

    with pytest.raises(DevError, match=r"needs Docker Engine 28"):
        stack.up(locate(acme), executor)

    assert executor.runs() == []


def test_a_stack_that_does_not_come_up_points_to_the_logs(
    acme: Path, executor: FakeExecutor
) -> None:
    executor.failing = {"--wait"}

    with pytest.raises(DevError, match=r"mb dev logs <service> shows why"):
        stack.up(locate(acme), executor)


def test_down_keeps_the_volumes_and_reset_removes_them(
    acme: Path, executor: FakeExecutor
) -> None:
    stack.down(locate(acme), executor, volumes=False)
    stack.down(locate(acme), executor, volumes=True)

    kept, removed = (call.argv for call in executor.runs())
    assert kept[-2:] == ("down", "--remove-orphans")
    assert removed[-3:] == ("down", "--remove-orphans", "--volumes")


def test_down_builds_nothing(acme: Path, executor: FakeExecutor) -> None:
    stack.down(locate(acme), executor, volumes=False)

    assert [call.argv[:2] for call in executor.runs()] == [("docker", "compose")]


def test_logs_asks_compose_for_the_last_lines_of_one_service(
    acme: Path, executor: FakeExecutor
) -> None:
    text = stack.logs(locate(acme), executor, "jobs", 50)

    assert text == executor.log
    asked = next(call for call in executor.calls if "logs" in call.argv)
    assert asked.argv[-5:] == ("logs", "--no-color", "--tail", "50", "jobs")
    assert asked.env["MB_JOBS_IMAGE"] == f"acme-jobs:{COMMIT}"


def test_logs_of_a_service_the_project_lacks_lists_the_ones_it_has(
    acme: Path, executor: FakeExecutor
) -> None:
    with pytest.raises(
        DevError,
        match=r"nosuch is not a service of compose\.yml; they are api, postgres, "
        r"anfra, cerbos, serve_init, jobs",
    ):
        stack.logs(locate(acme), executor, "nosuch", 10)

    assert not [call for call in executor.calls if "logs" in call.argv]


def test_open_stack_leaves_backup_ownership_to_the_dev_volume(
    acme: Path, tmp_path: Path
) -> None:
    clone = tmp_path / "clone"
    subprocess.run(["git", "clone", "--quiet", str(acme), str(clone)], check=True)
    assert not (clone / "backups").exists()
    stack.open_stack(locate(clone), project_images("acme", COMMIT))
    assert not (clone / "backups").exists()
    (clone / "backups").mkdir(mode=0o750)
    (clone / "backups").chmod(0o750)
    stack.open_stack(locate(clone), project_images("acme", COMMIT))
    assert stat.S_IMODE((clone / "backups").stat().st_mode) == 0o750


def test_existing_password_file_permissions_are_tightened(acme: Path) -> None:
    path = stack.write_passwords(acme)
    first = read_passwords(path)
    path.chmod(0o644)
    stack.write_passwords(acme)
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert read_passwords(path) == first


def test_password_writer_refuses_symlinks(acme: Path) -> None:
    target = acme / "synthetic-target"
    target.write_text("synthetic-do-not-change\n")
    target.chmod(0o644)
    path = acme / stack.PASSWORDS_FILE
    path.parent.mkdir(parents=True, exist_ok=True)
    path.symlink_to(target)
    with pytest.raises(OSError):
        stack.write_passwords(acme)
    assert target.read_text() == "synthetic-do-not-change\n"
    assert stat.S_IMODE(target.stat().st_mode) == 0o644
