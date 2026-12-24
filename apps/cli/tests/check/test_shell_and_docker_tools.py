import json
import os
import re
import subprocess
from pathlib import Path

import pytest
from check_support import ContainerRunner
from cli_support import Repository, argv
from typer.testing import CliRunner

from metrics_book.checks.registry import checks_for, invocations
from metrics_book.checks.tools import CONFIG, SHFMT, TOOLS, resolve, words
from metrics_book.cli import app
from metrics_book.commands import fmt as fmt_command

OFFICIAL_IMAGES = {
    "hadolint": "hadolint/hadolint:v2.15.1@sha256:"
    "32dac94127fd60b7b7e3fbfc65e1383b9b5e25c9bfd7b8536de7a539fe68a12d",
    "shellcheck": "koalaman/shellcheck:v0.11.0@sha256:"
    "61862eba1fcf09a484ebcc6feea46f1782532571a34ed51fedf90dd25f925a8d",
    "shfmt": "mvdan/shfmt:v3.14.1@sha256:"
    "8c06884a35683d8763fba6c0d9484d11a61a96da65f8d497d6f625825a6043f2",
}
SCRIPT = "stack/dev/setup.sh"
DOCKERFILE = "apps/api/Dockerfile"
DOCKER = {"docker": "/usr/bin/docker"}.get


def names(paths: list[str]) -> set[str]:
    return {
        check.name for check in checks_for([Path(path) for path in paths], all=False)
    }


@pytest.mark.parametrize("binary", OFFICIAL_IMAGES)
def test_the_tool_runs_from_its_official_image_pinned_by_tag_and_digest(
    binary: str,
) -> None:
    image = TOOLS[binary].image
    assert image == OFFICIAL_IMAGES[binary]
    assert re.fullmatch(r"[^:@]+:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}", image)


def test_a_shell_script_calls_for_the_shell_checks_and_no_dockerfile_check() -> None:
    assert {"shellcheck", "shfmt_check"} <= names([SCRIPT])
    assert "hadolint" not in names([SCRIPT])


@pytest.mark.parametrize(
    "path",
    [
        DOCKERFILE,
        "stack/project/api.Dockerfile",
        "Dockerfile",
        "Containerfile",
        "stack/Containerfile.release",
        "stack/Dockerfile.release",
    ],
)
def test_a_dockerfile_calls_for_hadolint_alone(path: str) -> None:
    selected = names([path])
    assert "hadolint" in selected
    assert not {"shellcheck", "shfmt_check"} & selected


@pytest.mark.parametrize(
    "path",
    [
        "README.md",
        "apps/cli/src/a.py",
        "Dockerfile.md",
        "Containerfile.md",
        ".dockerignore",
        "Dockerfile.release.dockerignore",
        "Containerfile.release.dockerignore",
    ],
)
def test_other_files_call_for_none_of_them(path: str) -> None:
    assert not {"hadolint", "shellcheck", "shfmt_check"} & names([path])


def test_each_check_reads_only_the_changed_files_it_owns() -> None:
    changed = [Path(SCRIPT), Path(DOCKERFILE)]
    reading = {
        check.name: invocations(check, changed)
        for check in checks_for(changed, all=False)
        if check.name in {"hadolint", "shellcheck", "shfmt_check"}
    }
    assert set(reading) == {"hadolint", "shellcheck", "shfmt_check"}
    assert reading["shellcheck"][0].argv[-1] == SCRIPT
    assert reading["shfmt_check"][0].argv[-1] == SCRIPT
    assert reading["hadolint"][0].argv[-1] == DOCKERFILE
    assert all(len(found) == 1 for found in reading.values())


def test_no_tool_is_given_a_file_that_was_deleted(repository: Repository) -> None:
    repository.write(DOCKERFILE, "FROM scratch\n")
    kept, gone = Path(DOCKERFILE), Path("examples/Dockerfile")
    [hadolint] = [
        check
        for check in checks_for([kept, gone], all=False)
        if check.name == "hadolint"
    ]
    [found] = invocations(hadolint, [kept, gone])
    assert found.argv[-1] == DOCKERFILE
    assert str(gone) not in found.argv
    assert invocations(hadolint, [gone]) == []


@pytest.fixture
def format_cli(docker_engine: None) -> CliRunner:
    return CliRunner()


def test_mb_fmt_formats_shell_with_shfmt(
    format_cli: CliRunner, repository: Repository
) -> None:
    original = "#!/bin/bash\nif true; then\necho hi\nfi\n"
    formatted = "#!/bin/bash\nif true; then\n  echo hi\nfi\n"
    repository.write(SCRIPT, original)
    repository.write(DOCKERFILE, "FROM scratch\n")
    repository.commit("a script and a Dockerfile")

    check = format_cli.invoke(app, ["fmt", "--check"])
    assert check.exit_code == 1, check.output
    assert (repository.root / SCRIPT).read_text() == original
    write = format_cli.invoke(app, ["fmt"])
    assert write.exit_code == 0, write.output
    assert (repository.root / SCRIPT).read_text() == formatted
    clean = format_cli.invoke(app, ["fmt", "--check"])
    assert clean.exit_code == 0, clean.output
    assert (repository.root / DOCKERFILE).read_text() == "FROM scratch\n"


def test_mb_check_and_mb_fmt_give_shfmt_the_same_style() -> None:
    check = next(
        c for c in checks_for([Path(SCRIPT)], all=False) if c.name == "shfmt_check"
    )
    formatter = next(f for f in fmt_command.FORMATTERS if f.name == "shfmt")
    assert words(SHFMT) == ("shfmt", "-i", "2", "-ci", "-sr")
    assert formatter.argv == words(SHFMT)
    assert check.argv == (*formatter.argv, "-d", "{files}")


def test_shfmt_writes_only_when_asked_to_write(repository: Repository) -> None:
    check = resolve(argv("shfmt -i 2 -ci -sr -d a.sh"), repository.root, which=DOCKER)
    write = resolve(argv("shfmt -i 2 -ci -sr -w a.sh"), repository.root, which=DOCKER)
    assert f"{repository.root}:/src:ro" in check
    assert f"{repository.root}:/src:rw" in write
    caller = f"{os.getuid()}:{os.getgid()}"
    assert write[write.index("--user") + 1] == caller
    assert check[check.index("--user") + 1] == caller


@pytest.mark.parametrize("binary", OFFICIAL_IMAGES)
def test_the_tools_run_without_a_network(binary: str, repository: Repository) -> None:
    command = resolve([binary, "a"], repository.root, which=DOCKER)
    assert command[command.index("--network") + 1] == "none"
    assert "--init" in command


# The fixtures are written by the test, so the repository's own check never reads them.
BAD = {
    "shellcheck": (
        "shellcheck bad.sh",
        "bad.sh",
        "#!/bin/bash\necho $1\n",
        "SC2086",
    ),
    "shfmt": (
        "shfmt -i 2 -ci -sr -d bad.sh",
        "bad.sh",
        "#!/bin/bash\nif true; then\necho hi\nfi\n",
        "+  echo hi",
    ),
    "hadolint": (
        "hadolint Dockerfile",
        "Dockerfile",
        "FROM ubuntu\nRUN apt-get install curl\n",
        "DL3006",
    ),
}


@pytest.mark.parametrize("binary", BAD)
def test_a_known_bad_file_is_a_finding(
    run_container: ContainerRunner, binary: str, repository: Repository
) -> None:
    command, name, content, finding = BAD[binary]
    repository.write(name, content)
    repository.commit("a bad file")
    result = run_container(repository, resolve(argv(command), repository.root))
    assert result.returncode != 0, result.stdout + result.stderr
    assert finding in result.stdout + result.stderr


def test_client_library_stage_stops_on_a_failed_pipeline() -> None:
    dockerfile = Path(__file__).parents[4] / "stack/runner/Dockerfile"
    stage = (
        dockerfile.read_text().split(" AS postgres_tools\n", 1)[1].split("\nFROM", 1)[0]
    )
    shell = next(
        (
            json.loads(line[6:])
            for line in stage.splitlines()
            if line.startswith("SHELL ")
        ),
        ["/bin/sh", "-c"],
    )
    result = subprocess.run(
        [*shell, "false | cat; printf continued"],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        check=False,
    )
    assert result.returncode != 0
    assert result.stdout == b""


@pytest.mark.parametrize("linked", [False, True])
def test_shfmt_cannot_write_git_metadata(repository: Repository, linked: bool) -> None:
    root = repository.root
    if linked:
        root = root.parent / "linked"
        repository.git("worktree", "add", "--quiet", "--detach", str(root))
    command = resolve(argv("shfmt -i 2 -ci -sr -w a.sh"), root, which=DOCKER)
    git_mount = f"{root}/.git:/src/.git:ro"
    assert git_mount in command
    assert command.index(f"{root}:/src:rw") < command.index(git_mount)
    if linked:
        assert (root / ".git").is_file()
        assert f"{repository.root}/.git:{repository.root}/.git:ro" in command


@pytest.mark.parametrize(
    "binary,path", [("shellcheck", SCRIPT), ("hadolint", DOCKERFILE)]
)
def test_project_config_cannot_disable_shell_lint(binary: str, path: str) -> None:
    check = next(c for c in checks_for([Path(path)], all=False) if c.name == binary)
    if binary == "shellcheck":
        assert check.argv[1] == "--norc"
    else:
        assert check.argv[1:3] == ("--config", str(CONFIG / "hadolint.yml"))
        assert (CONFIG / "hadolint.yml").is_file()


def test_hadolint_configuration_survives_asset_sync() -> None:
    from apps.cli.scripts.sync_assets import differences, expected_assets

    assert CONFIG / "hadolint.yml" not in differences(expected_assets(), [CONFIG])
