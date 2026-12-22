"""mb host-metrics install --sized-file hands the stack's sized file to the
collector as a systemd credential, and only a file root alone can change."""

import os
from pathlib import Path

import pytest
from host_metrics_support import ExecutorFake, Host

from metrics_book import sizing
from metrics_book.assets import ASSETS
from metrics_book.host_metrics_install import (
    _sized_file,
    _untrusted_folder,
    install,
    render_service,
)
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError

SHIPPED = (ASSETS / "stack/monitoring/host_metrics.service").read_text()
SIZED = Path("/etc/metrics-book/acme.sizing.env")


def test_the_sized_file_becomes_a_credential_beside_the_kernel_settings() -> None:
    plain = render_service(SHIPPED, "acme", Path("/textfiles"))
    sized = render_service(SHIPPED, "acme", Path("/textfiles"), SIZED)
    assert "sizing.env" not in plain
    added = set(sized.splitlines()) - set(plain.splitlines())
    assert added == {f"LoadCredential=sizing.env:{SIZED}"}


def test_a_dry_run_shows_the_credential_without_reading_the_file(
    host: Host,
) -> None:
    outcome = install(
        "acme",
        host.textfiles,
        paths=host.paths,
        executor=ExecutorFake(),
        dry_run=True,
        sized_file=SIZED,
    )
    service = outcome.files[str(host.units[0].relative_to(host.root))].decode()
    assert f"LoadCredential=sizing.env:{SIZED}" in service


@pytest.mark.parametrize(
    "path",
    [
        "acme.sizing.env",
        "/etc/metrics-book/acme.env",
        "/etc/metrics-book/../shadow.sizing.env",
        "/etc/metrics-book/acme sizing.sizing.env",
        "/etc/metrics-book/acme.sizing.env\nExecStartPre=/bin/sh",
    ],
)
def test_a_path_that_is_not_plain_refuses(host: Host, path: str) -> None:
    with pytest.raises(RefusalError) as refused:
        install(
            "acme",
            host.textfiles,
            paths=host.paths,
            executor=ExecutorFake(),
            dry_run=True,
            sized_file=Path(path),
        )
    assert refused.value.refusals[0].code == codes.HOST_METRICS_PATH_INVALID
    assert refused.value.refusals[0].field == "--sized-file"


@pytest.mark.parametrize("content", ["own", "foreign", "missing"])
def test_a_file_another_user_could_change_or_apply_did_not_write_refuses(
    host: Host, tmp_path: Path, content: str
) -> None:
    path = tmp_path / "acme.sizing.env"
    if content != "missing":
        path.write_text(
            sizing.HEADER + "\n" if content == "own" else "POSTGRES_PASSWORD=x\n"
        )
    with pytest.raises(RefusalError) as refused:
        install(
            "acme",
            host.textfiles,
            paths=host.paths,
            executor=host.executor,
            euid=lambda: 0,
            system=lambda: "Linux",
            sized_file=path,
        )
    # The test runs as an ordinary user, so even apply's own file is not root's.
    assert refused.value.refusals[0].field == "--sized-file"
    assert not host.units[0].exists()


DOCKER_SIZED = sizing.size(
    sizing.Host(memory_mib=8192, cpus=2, source="docker info")
).env_file()


def mine(directory: Path, name: str = "acme.sizing.env", text: str = "") -> Path:
    path = directory / name
    path.write_text(text or DOCKER_SIZED)
    return path


def check(path: Path, through: Path) -> None:
    _sized_file(path, dry_run=False, owner=os.getuid(), through=through)


def test_a_file_sized_with_host_memory_refuses(tmp_path: Path) -> None:
    tmp_path.chmod(0o755)
    check(mine(tmp_path), tmp_path)
    by_hand = mine(
        tmp_path, "hand.sizing.env", DOCKER_SIZED.replace("docker info", "flags")
    )
    with pytest.raises(RefusalError) as refused:
        check(by_hand, tmp_path)
    assert refused.value.refusals[0].field == "--sized-file"


def test_a_folder_others_can_write_or_a_symlink_refuses(tmp_path: Path) -> None:
    tmp_path.chmod(0o755)
    real = tmp_path / "real"
    real.mkdir(mode=0o755)
    real.chmod(0o755)
    check(mine(real), tmp_path)

    real.chmod(0o775)
    with pytest.raises(RefusalError):
        check(real / "acme.sizing.env", tmp_path)
    real.chmod(0o755)

    (tmp_path / "link").symlink_to(real)
    with pytest.raises(RefusalError):
        check(tmp_path / "link" / "acme.sizing.env", tmp_path)


def test_the_untrusted_folder_helper_names_a_symlink_or_a_foreign_owner(
    tmp_path: Path,
) -> None:
    tmp_path.chmod(0o755)
    real = tmp_path / "real"
    real.mkdir(mode=0o755)
    real.chmod(0o755)
    file = real / "acme.sizing.env"
    assert _untrusted_folder(file, os.getuid(), tmp_path) is None

    # lstat reports a symlink as 0777 on Linux, so only the symlink clause is
    # asked here: the link's own target is a trusted folder.
    link = tmp_path / "link"
    link.symlink_to(real)
    assert _untrusted_folder(link / "acme.sizing.env", os.getuid(), tmp_path) == link

    # A folder owned by someone other than `owner` is refused on its own.
    assert _untrusted_folder(file, os.getuid() + 1, tmp_path) == real
