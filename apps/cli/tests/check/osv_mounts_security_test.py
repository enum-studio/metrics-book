"""osv-scanner keeps network access, so it sees only the lockfiles it is named."""

import csv

import pytest
from cli_support import Repository, argv

from metrics_book.checks.tools import MOUNT, ToolUnavailableError, resolve


def mounts(command: list[str]) -> list[str]:
    return [
        command[index + 1]
        for index, part in enumerate(command)
        if part in {"--volume", "--mount"}
    ]


def test_osv_mounts_each_named_lockfile_read_only_and_nothing_else(
    repository: Repository,
) -> None:
    repository.write("uv.lock", "version = 1\n")
    repository.write("apps/web/pnpm-lock.yaml", "lockfileVersion: '9.0'\n")
    repository.write("pipelines/requirements.lock", "dlt==1.0.0\n")
    repository.write(".metrics_book/state/dev/receiver.env", "private\n")
    root = repository.root.resolve()

    scan = resolve(
        argv("osv-scanner scan source -- uv.lock apps/web/pnpm-lock.yaml"), root
    )
    python = resolve(
        [
            "osv-scanner",
            "scan",
            "source",
            "--lockfile=requirements.txt:pipelines/requirements.lock",
        ],
        root,
    )

    assert mounts(scan) == [
        f'type=bind,"source={root}/uv.lock","target={MOUNT}/uv.lock",readonly',
        f'type=bind,"source={root}/apps/web/pnpm-lock.yaml",'
        f'"target={MOUNT}/apps/web/pnpm-lock.yaml",readonly',
    ]
    assert mounts(python) == [
        f'type=bind,"source={root}/pipelines/requirements.lock",'
        f'"target={MOUNT}/pipelines/requirements.lock",readonly',
    ]
    assert "--network" not in scan


@pytest.mark.parametrize("outside", [True, False], ids=["outside", "inside"])
def test_osv_refuses_a_lockfile_that_is_a_symlink(
    repository: Repository, tmp_path_factory: pytest.TempPathFactory, outside: bool
) -> None:
    folder = tmp_path_factory.mktemp("home") if outside else repository.root
    target = folder / ("id_ed25519" if outside else "real.lock")
    target.write_text("private\n")
    (repository.root / "uv.lock").symlink_to(target)

    with pytest.raises(
        ToolUnavailableError, match=r"'uv\.lock' with the lockfile itself"
    ):
        resolve(argv("osv-scanner scan source -- uv.lock"), repository.root)


def test_osv_refuses_a_lockfile_under_a_linked_folder_that_leaves_the_checkout(
    repository: Repository, tmp_path_factory: pytest.TempPathFactory
) -> None:
    elsewhere = tmp_path_factory.mktemp("elsewhere")
    (elsewhere / "uv.lock").write_text("version = 1\n")
    (repository.root / "linked").symlink_to(elsewhere)

    with pytest.raises(ToolUnavailableError, match=r"'linked/uv\.lock'"):
        resolve(argv("osv-scanner scan source -- linked/uv.lock"), repository.root)


def test_osv_refuses_a_lockfile_name_with_a_control_character(
    repository: Repository,
) -> None:
    # docker reads --mount as CSV, which turns a quoted CR LF into LF: the
    # mount would name another path than the one osv-scanner is given.
    name = "a\r\nb/uv.lock"
    repository.write(name, "version = 1\n")

    with pytest.raises(ToolUnavailableError, match="without control characters"):
        resolve(["osv-scanner", "scan", "source", "--", name], repository.root)


@pytest.mark.parametrize(
    "name", ["a,b/uv.lock", 'a"b/uv.lock', "a=b/uv.lock", "type=volume/uv.lock"]
)
def test_osv_quotes_a_lockfile_path_into_one_read_only_bind_mount(
    repository: Repository, name: str
) -> None:
    repository.write(name, "version = 1\n")
    root = repository.root.resolve()

    command = resolve(["osv-scanner", "scan", "source", "--", name], root)

    (mount,) = mounts(command)
    assert next(csv.reader([mount])) == [
        "type=bind",
        f"source={root}/{name}",
        f"target={MOUNT}/{name}",
        "readonly",
    ]


def test_osv_reads_a_lockfile_option_only_before_the_end_of_options(
    repository: Repository,
) -> None:
    name = "--lockfile=x:secret/uv.lock"
    repository.write(name, "version = 1\n")
    repository.write("secret/uv.lock", "version = 1\n")
    root = repository.root.resolve()

    command = resolve(["osv-scanner", "scan", "source", "--", name], root)

    (mount,) = mounts(command)
    assert next(csv.reader([mount]))[1] == f"source={root}/{name}"


def test_osv_refuses_a_lockfile_option_without_a_format(
    repository: Repository,
) -> None:
    with pytest.raises(ToolUnavailableError, match="--lockfile=<format>:<path>"):
        resolve(
            ["osv-scanner", "scan", "source", "--lockfile=uv.lock"], repository.root
        )
