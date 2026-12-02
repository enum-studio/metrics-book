"""mb secrets provision writes every password to one owner-only file outside the
project, and no value reaches its output or the compose override."""

import errno
import json
import os
import signal
import stat
import subprocess
import sys
from pathlib import Path
from typing import NoReturn

import pytest
from secrets_support import Mb, stack_yml
from typer.testing import Result

from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.output.result import REFUSAL_CODES
from metrics_book.project import load_project
from metrics_book.secrets import provision
from metrics_book.secrets.keys import generate_backup_identity


@pytest.fixture
def made(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Every value provision makes, fixed and distinct, so a test can search for it."""
    values: list[str] = []

    def fake(size: int) -> str:
        values.append(f"provisionfake{len(values):03d}x{size}")
        return values[-1]

    monkeypatch.setattr(provision, "make_value", fake)
    return values


@pytest.fixture
def env_project(project: Path) -> Path:
    (project / "stack.yml").write_text(stack_yml("env", warehouse="postgres"))
    return project


def paths(tree: Path) -> dict[str, Path]:
    return {
        "--host-env": tree / "host.env",
        "--compose-override": tree / "override.yml",
    }


def mb_run(mb: Mb, given: dict[str, Path], *extra: str) -> Result:
    flags = (str(each) for pair in given.items() for each in pair)
    return mb("provision", *flags, *extra)


def test_backup_identity_is_private_paired_and_never_replaced(
    env_project: Path, tree: Path, mb: Mb
) -> None:
    given = paths(tree)
    first = mb_run(mb, given)
    assert first.exit_code == 0
    values = provision.host_values(given["--host-env"], given["--host-env"].read_text())
    assert {"BACKUP_AGE_IDENTITY", "JOBS_BACKUP_AGE_RECIPIENT"} <= set(values)
    identity = values["BACKUP_AGE_IDENTITY"]
    recipient = subprocess.run(
        ["age-keygen", "-y"], input=identity, text=True, capture_output=True, check=True
    ).stdout.strip()
    paired = recipient == values["JOBS_BACKUP_AGE_RECIPIENT"]
    assert paired, "backup recipient does not match the restore identity"
    next_step = (
        f"Copy BACKUP_AGE_IDENTITY from {given['--host-env']} to your offline "
        "recovery store"
    )
    assert next_step in first.stdout
    before = given["--host-env"].read_bytes()
    for extra in ((), ("--json",), ("--dry-run", "--json")):
        result = mb_run(mb, given, *extra)
        assert result.exit_code == 0
        leaked = identity in result.stdout or identity in result.stderr
        assert not leaked, "backup identity reached command output"
    unchanged = before == given["--host-env"].read_bytes()
    assert unchanged, "provision replaced an existing backup identity"
    leaked = identity in first.stdout or identity in first.stderr
    assert not leaked, "backup identity reached the first command output"
    override = given["--compose-override"].read_text()
    leaked = identity in override
    assert not leaked, "backup identity reached the override"
    assert "BACKUP_AGE_IDENTITY" not in override
    assert "BACKUP_AGE_RECIPIENT: ${JOBS_BACKUP_AGE_RECIPIENT:" in override

    json_paths = {
        "--host-env": tree / "json-host.env",
        "--compose-override": tree / "json-override.yml",
    }
    json_result = mb_run(mb, json_paths, "--json")
    json_payload = json.loads(json_result.stdout)
    assert json_result.exit_code == 0
    assert (
        next_step.replace(str(given["--host-env"]), str(json_paths["--host-env"]))
        in json_payload["next_step"]
    )
    json_identity = provision.host_values(
        json_paths["--host-env"], json_paths["--host-env"].read_text()
    )["BACKUP_AGE_IDENTITY"]
    leaked = json_identity in json_result.stdout or json_identity in json_result.stderr
    assert not leaked, "backup identity reached JSON output"


@pytest.mark.parametrize("held", ["BACKUP_AGE_IDENTITY", "JOBS_BACKUP_AGE_RECIPIENT"])
def test_incomplete_backup_pair_is_refused_without_writing(
    held: str, env_project: Path, tree: Path, mb: Mb
) -> None:
    given = paths(tree)
    before = f"{held}=incomplete_backup_pair\n"
    given["--host-env"].write_text(before)
    result = mb_run(mb, given, "--json")
    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == codes.SECRETS_BACKUP_PAIR_INCOMPLETE
    assert (refusal["field"], refusal["value"]) == (
        "--host-env",
        "JOBS_BACKUP_AGE_RECIPIENT"
        if held == "BACKUP_AGE_IDENTITY"
        else "BACKUP_AGE_IDENTITY",
    )
    assert refusal["suggestion"]
    assert given["--host-env"].read_text() == before
    assert not given["--compose-override"].exists()


def test_missing_backup_keygen_refuses_before_writing(
    env_project: Path, tree: Path, mb: Mb, monkeypatch: pytest.MonkeyPatch
) -> None:
    given = paths(tree)
    monkeypatch.setenv("PATH", str(tree))
    preview = mb_run(mb, given, "--dry-run", "--json")
    assert preview.exit_code == 1
    refusal = json.loads(preview.stdout)["refusals"][0]
    assert refusal["code"] == codes.SECRETS_BACKUP_KEYGEN_REQUIRED
    assert (refusal["field"], refusal["value"]) == ("--host-env", "BACKUP_AGE_IDENTITY")
    assert refusal["suggestion"]
    result = mb_run(mb, given, "--json")
    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == codes.SECRETS_BACKUP_KEYGEN_REQUIRED
    assert (refusal["field"], refusal["value"]) == (
        "--host-env",
        "BACKUP_AGE_IDENTITY",
    )
    assert refusal["suggestion"]
    assert not any(path.exists() for path in given.values())


def test_missing_backup_keygen_with_existing_pair_is_not_a_mismatch(
    env_project: Path, tree: Path, mb: Mb, monkeypatch: pytest.MonkeyPatch
) -> None:
    pair = generate_backup_identity()
    given = paths(tree)
    given["--host-env"].write_text(
        f"BACKUP_AGE_IDENTITY={pair.identity}\n"
        f"JOBS_BACKUP_AGE_RECIPIENT={pair.recipient}\n"
    )
    before = given["--host-env"].read_bytes()
    monkeypatch.setenv("PATH", str(tree))

    result = mb_run(mb, given, "--json")

    refusal = json.loads(result.stdout)["refusals"][0]
    assert result.exit_code == 1
    assert refusal["code"] == codes.SECRETS_BACKUP_KEYGEN_REQUIRED
    assert (refusal["field"], refusal["value"]) == (
        "--host-env",
        "BACKUP_AGE_IDENTITY",
    )
    assert refusal["suggestion"]
    unchanged = given["--host-env"].read_bytes() == before
    assert unchanged, "refusal changed the existing backup identity pair"
    leaked = pair.identity in result.stdout or pair.identity in result.stderr
    assert not leaked, "backup identity reached refusal output"


def test_host_env_inside_an_unrelated_git_work_tree_is_refused(
    env_project: Path, tree: Path, mb: Mb
) -> None:
    repository = tree / "unrelated"
    repository.mkdir()
    subprocess.run(["git", "init", "--quiet", str(repository)], check=True)
    given = paths(tree)
    given["--host-env"] = repository / "deploy.env"

    result = mb_run(mb, given, "--json")

    refusal = json.loads(result.stdout)["refusals"][0]
    assert result.exit_code == 1
    assert refusal["code"] == codes.SECRETS_PROVISION_PATH_IN_GIT
    assert (refusal["field"], refusal["value"]) == (
        "--host-env",
        str(given["--host-env"]),
    )
    assert str(Path.home() / "metrics-book") in refusal["suggestion"]
    assert (
        not Path(refusal["suggestion"]).resolve().is_relative_to(repository.resolve())
    )
    assert not given["--host-env"].exists()


def test_mismatched_existing_backup_pair_is_refused_without_replacing_it(
    env_project: Path, tree: Path, mb: Mb
) -> None:
    first = generate_backup_identity()
    second = generate_backup_identity()
    given = paths(tree)
    before = (
        f"BACKUP_AGE_IDENTITY={first.identity}\n"
        f"JOBS_BACKUP_AGE_RECIPIENT={second.recipient}\n"
    )
    given["--host-env"].write_text(before)

    result = mb_run(mb, given, "--json")

    refusal = json.loads(result.stdout)["refusals"][0]
    assert result.exit_code == 1
    assert refusal["code"] == codes.SECRETS_BACKUP_PAIR_MISMATCH
    assert refusal["field"] == "BACKUP_AGE_IDENTITY"
    assert first.identity not in result.stdout and first.identity not in result.stderr
    assert given["--host-env"].read_text() == before


def test_no_value_reaches_stdout_stderr_or_the_override(
    env_project: Path, tree: Path, mb: Mb, made: list[str]
) -> None:
    given = paths(tree)
    runs = [mb_run(mb, given, "--json")]
    written = given["--host-env"].read_text()
    assert made, "provision made no value through make_value"
    assert all(value in written for value in made), "a made value is not in the file"
    runs += [mb_run(mb, given, *extra) for extra in (("--dry-run", "--json"), ())]

    assert [each.exit_code for each in runs] == [0, 0, 0]
    streams = {
        f"run {number} {stream}": getattr(each, stream)
        for number, each in enumerate(runs)
        for stream in ("stdout", "stderr")
    }
    streams["override"] = given["--compose-override"].read_text()
    leaked = [name for name, text in streams.items() if any(v in text for v in made)]
    assert leaked == []


@pytest.mark.parametrize("existing", [True, False])
def test_the_host_file_is_readable_by_its_owner_alone(
    existing: bool, env_project: Path, tree: Path, mb: Mb, made: list[str]
) -> None:
    given = paths(tree)
    if existing:
        given["--host-env"].write_text("")
        given["--host-env"].chmod(0o644)
    # A new file takes no mode from the umask: 0 would leave it open to all.
    umask = os.umask(0)
    try:
        assert mb_run(mb, given, "--json").exit_code == 0
    finally:
        os.umask(umask)
    assert stat.S_IMODE(given["--host-env"].stat().st_mode) == 0o600


def test_no_value_reaches_stdout_stderr_or_the_sops_files(
    project: Path, keys_dir: Path, tree: Path, mb: Mb, made: list[str]
) -> None:
    (project / "stack.yml").write_text(stack_yml("sops", warehouse="postgres"))
    host = tree / "host.env"
    runs = [mb("provision", "--host-env", str(host), "--json")]
    written = host.read_text()
    in_host = sum(value in written for value in made)
    assert in_host == len(provision.HOST_NAMES), "a password is not in the host file"
    assert len(made) > in_host, "sops was given no value made by make_value"
    runs += [
        mb("provision", "--host-env", str(host), *extra)
        for extra in (["--dry-run", "--json"], [])
    ]

    assert [each.exit_code for each in runs] == [0, 0, 0]
    streams = {
        f"run {number} {stream}": getattr(each, stream)
        for number, each in enumerate(runs)
        for stream in ("stdout", "stderr")
    }
    streams |= {path.name: path.read_text() for path in project.glob("secrets/*")}
    leaked = [name for name, text in streams.items() if any(v in text for v in made)]
    assert leaked == []


@pytest.mark.parametrize("flag", ["--host-env", "--compose-override"])
def test_a_symlinked_path_is_refused_and_nothing_is_written(
    flag: str, env_project: Path, tree: Path, mb: Mb, made: list[str]
) -> None:
    target = tree / "target"
    target.write_text("")
    given = paths(tree)
    given[flag] = tree / "link"
    given[flag].symlink_to(target)

    result = mb_run(mb, given, "--json")

    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == codes.SECRETS_PROVISION_PATH_INSIDE
    assert (refusal["field"], refusal["value"]) == (flag, str(given[flag]))
    assert "symbolic link" in refusal["rule"]
    assert target.read_text() == ""
    assert not any(path.exists() for name, path in given.items() if name != flag)


@pytest.mark.parametrize("flag", ["--host-env", "--compose-override"])
@pytest.mark.parametrize("spelling", ["plain", "link", "case"])
def test_a_path_inside_the_project_is_refused_and_nothing_is_written(
    flag: str, spelling: str, env_project: Path, tree: Path, mb: Mb
) -> None:
    folder = env_project / "deploy"
    folder.mkdir()
    if spelling == "case" and sys.platform == "darwin":
        # macOS folds case, so this is the same folder under text no prefix test sees.
        folder = Path(str(folder).swapcase())
    elif spelling != "plain":
        (tree / "elsewhere").symlink_to(folder)
        folder = tree / "elsewhere"
    given = paths(tree)
    given[flag] = folder / "file"

    result = mb_run(mb, given, "--json")

    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == codes.SECRETS_PROVISION_PATH_INSIDE
    assert (refusal["field"], refusal["value"]) == (flag, str(given[flag]))
    assert refusal["suggestion"].startswith("/etc/metrics-book/")
    assert not any(path.exists() for path in given.values())


def test_a_rerun_keeps_the_first_runs_values_and_adds_only_what_is_missing(
    env_project: Path, tree: Path, mb: Mb, made: list[str]
) -> None:
    given = paths(tree)
    assert mb_run(mb, given, "--json").exit_code == 0
    first = given["--host-env"].read_text().splitlines()
    removed = next(line for line in first if line.startswith("API_AUTH_SECRET="))
    kept = [line for line in first if line != removed]
    given["--host-env"].write_text("".join(f"{line}\n" for line in kept))
    made_before = len(made)

    result = mb_run(mb, given, "--json")

    assert result.exit_code == 0
    again = given["--host-env"].read_text().splitlines()
    assert again[:-1] == kept
    assert again[-1].startswith("API_AUTH_SECRET=") and again[-1] != removed
    document = json.loads(result.stdout)
    assert document["generated"] == ["API_AUTH_SECRET"]
    assert len(document["kept"]) == len(first) - 1
    assert len(made) == made_before + 1, "a re-run made a value it did not write"


@pytest.mark.parametrize(
    "line",
    [
        "export POSTGRES_PASSWORD=linefake",
        'POSTGRES_PASSWORD="linefake"',
        "POSTGRES_PASSWORD=line$fake",
        "POSTGRES_PASSWORD = linefake",
        "postgres_password=linefake",
        "POSTGRES_PASSWORD=line\rfake",
    ],
)
def test_a_host_file_line_mb_cannot_read_is_refused_by_its_number_alone(
    line: str, env_project: Path, tree: Path, mb: Mb
) -> None:
    given = paths(tree)
    given["--host-env"].write_text(f"# written by hand\n\n{line}\n")

    result = mb_run(mb, given, "--dry-run", "--json")

    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert (refusal["code"], refusal["field"], refusal["value"]) == (
        codes.SECRETS_FORMAT,
        "--host-env",
        3,
    )
    assert codes.SECRETS_FORMAT in REFUSAL_CODES["secrets provision"]
    assert "linefake" not in result.stdout + result.stderr


@pytest.mark.parametrize(
    "host",
    [
        "db\nPOSTGRES_PASSWORD=x",
        "db host",
        "-db",
        "a@b",
        "::1%\nPOSTGRES_PASSWORD=x",
        "fe80::1%eth0",
    ],
)
def test_a_postgres_host_that_is_no_host_name_is_refused(
    host: str, env_project: Path, tree: Path, mb: Mb
) -> None:
    given = paths(tree)

    result = mb_run(mb, given, "--postgres-host", host, "--json")

    assert result.exit_code == 2
    refusal = json.loads(result.stdout)["refusals"][0]
    assert (refusal["code"], refusal["field"]) == (codes.USAGE, "--postgres-host")
    assert codes.USAGE in REFUSAL_CODES["secrets provision"]
    assert not given["--host-env"].exists()


@pytest.mark.parametrize("alias", ["same path", "hard link"])
def test_one_file_for_both_flags_is_refused_and_its_passwords_stay(
    alias: str, env_project: Path, tree: Path, mb: Mb, made: list[str]
) -> None:
    given = paths(tree)
    given["--host-env"].write_text("POSTGRES_PASSWORD=firstrun\n")
    if alias == "same path":
        given["--compose-override"] = given["--host-env"]
    else:
        os.link(given["--host-env"], given["--compose-override"])

    result = mb_run(mb, given, "--json")

    assert result.exit_code == 2
    refusal = json.loads(result.stdout)["refusals"][0]
    assert (refusal["code"], refusal["field"], refusal["value"]) == (
        codes.USAGE_CONFLICT,
        "--compose-override",
        str(given["--compose-override"]),
    )
    assert given["--host-env"].read_text() == "POSTGRES_PASSWORD=firstrun\n"


def blocked(*_: object) -> NoReturn:
    pytest.fail("mb secrets provision blocked opening --host-env")


@pytest.mark.parametrize("kind", ["fifo", "folder", "hard link", "other owner"])
def test_a_host_file_not_yours_alone_and_regular_is_refused_in_a_dry_run(
    kind: str, env_project: Path, tree: Path, mb: Mb, monkeypatch: pytest.MonkeyPatch
) -> None:
    given = paths(tree)
    host = given["--host-env"]
    if kind == "fifo":
        os.mkfifo(host, 0o600)
    elif kind == "folder":
        host.mkdir()
    else:
        host.write_text("")
    if kind == "hard link":
        os.link(host, tree / "second_name")
    if kind == "other owner":
        # A test cannot chown to another user, so mb is made another user instead.
        monkeypatch.setattr(os, "geteuid", lambda: os.getuid() + 1)
    previous = signal.signal(signal.SIGALRM, blocked)
    signal.alarm(20)
    try:
        result = mb_run(mb, given, "--dry-run", "--json")
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)

    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert (refusal["code"], refusal["field"], refusal["value"]) == (
        codes.SECRETS_PROVISION_PATH_INSIDE,
        "--host-env",
        str(host),
    )
    assert refusal["rule"] == "--host-env must be a regular file you own with one link"


def test_the_host_file_is_never_read_through_a_link(
    env_project: Path, tree: Path
) -> None:
    """The open refuses a link itself, so one made after the path checks is refused."""
    target = tree / "target"
    target.write_text("")
    (tree / "link").symlink_to(target)

    with pytest.raises(RefusalError) as caught:
        provision.read_host_file(load_project(env_project), tree / "link")

    refusal = caught.value.refusals[0]
    assert (refusal.code, refusal.field) == (
        codes.SECRETS_PROVISION_PATH_INSIDE,
        "--host-env",
    )
    assert "symbolic link" in refusal.rule


def test_a_target_mb_cannot_write_is_refused_before_any_write(
    env_project: Path, tree: Path, mb: Mb, made: list[str]
) -> None:
    given = paths(tree)
    given["--compose-override"] = tree / "missing" / "override.yml"

    result = mb_run(mb, given, "--json")

    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert (refusal["code"], refusal["field"]) == (
        codes.FILESYSTEM,
        "--compose-override",
    )
    assert codes.FILESYSTEM in REFUSAL_CODES["secrets provision"]
    assert not given["--host-env"].exists()


def test_a_failed_write_leaves_the_host_file_as_it_was(
    env_project: Path,
    tree: Path,
    mb: Mb,
    made: list[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    given = paths(tree)
    given["--host-env"].write_text("POSTGRES_PASSWORD=firstrun")
    replace = os.replace

    def full_disk(source: str, target: str, **folders: int) -> None:
        if target == given["--host-env"].name:
            raise OSError(errno.ENOSPC, os.strerror(errno.ENOSPC), target)
        replace(source, target, **folders)

    monkeypatch.setattr(os, "replace", full_disk)

    result = mb_run(mb, given, "--json")

    assert result.exit_code == 1
    assert json.loads(result.stdout)["refusals"][0]["code"] == codes.FILESYSTEM
    assert given["--host-env"].read_text() == "POSTGRES_PASSWORD=firstrun"
    left = sorted(path.name for path in tree.iterdir())
    assert left == ["home", "host.env", "override.yml", "shop"]


@pytest.mark.parametrize("mode", [0o664, 0o620, 0o666])
@pytest.mark.parametrize("extra", [(), ("--dry-run",)])
def test_a_host_file_others_could_have_written_is_refused_before_its_values_are_read(
    mode: int,
    extra: tuple[str, ...],
    env_project: Path,
    tree: Path,
    mb: Mb,
    made: list[str],
) -> None:
    given = paths(tree)
    # A line compose would refuse: a read of the values would name line 1 instead.
    given["--host-env"].write_text("not a line\n")
    given["--host-env"].chmod(mode)

    result = mb_run(mb, given, "--json", *extra)

    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert (refusal["code"], refusal["field"], refusal["value"]) == (
        codes.SECRETS_PROVISION_PATH_INSIDE,
        "--host-env",
        str(given["--host-env"]),
    )
    assert "must not be writable by group or others" in refusal["rule"]
    assert given["--host-env"].read_text() == "not a line\n"
    assert not given["--compose-override"].exists()


def test_a_host_file_others_can_only_read_is_rewritten_at_0600(
    env_project: Path, tree: Path, mb: Mb, made: list[str]
) -> None:
    given = paths(tree)
    given["--host-env"].write_text("POSTGRES_PASSWORD=firstrun\n")
    given["--host-env"].chmod(0o644)

    result = mb_run(mb, given, "--json")

    assert result.exit_code == 0
    assert stat.S_IMODE(given["--host-env"].stat().st_mode) == 0o600
    assert "POSTGRES_PASSWORD=firstrun\n" in given["--host-env"].read_text()


def test_an_empty_value_is_made_again_and_comes_last(
    env_project: Path, tree: Path, mb: Mb, made: list[str]
) -> None:
    given = paths(tree)
    given["--host-env"].write_text("API_RW_PASSWORD=\n")

    result = mb_run(mb, given, "--json")

    assert result.exit_code == 0
    assert "API_RW_PASSWORD" not in json.loads(result.stdout)["kept"]
    last = [
        line
        for line in given["--host-env"].read_text().splitlines()
        if line.startswith("API_RW_PASSWORD=")
    ][-1]
    assert last.removeprefix("API_RW_PASSWORD=") != ""


def test_the_host_file_is_renamed_through_its_folder_and_the_folder_synced(
    env_project: Path,
    tree: Path,
    mb: Mb,
    made: list[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    given = paths(tree)
    synced: list[bool] = []
    fsync = os.fsync

    def spy(descriptor: int) -> None:
        synced.append(stat.S_ISDIR(os.fstat(descriptor).st_mode))
        fsync(descriptor)

    monkeypatch.setattr(os, "fsync", spy)

    result = mb_run(mb, given, "--json")

    assert result.exit_code == 0
    assert True in synced, "no folder was synced after the rename"
    assert synced.index(True) > synced.index(False), "the folder came before the file"


def test_a_host_file_write_that_fails_reports_the_override_it_wrote(
    env_project: Path,
    tree: Path,
    mb: Mb,
    made: list[str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    given = paths(tree)
    replace = os.replace

    def full_disk(source: str, target: str, **folders: int) -> None:
        if target == given["--host-env"].name:
            raise OSError(errno.ENOSPC, os.strerror(errno.ENOSPC), target)
        replace(source, target, **folders)

    monkeypatch.setattr(os, "replace", full_disk)

    result = mb_run(mb, given, "--json")

    assert result.exit_code == 1
    document = json.loads(result.stdout)
    assert document["refusals"][0]["code"] == codes.FILESYSTEM
    assert document["changed"] == [str(given["--compose-override"])]
