import os
import re
import tomllib
from collections.abc import Callable
from hashlib import sha256
from pathlib import Path

import pytest
from cli_support import Repository, argv

from metrics_book.checks.changes import git_common_directory
from metrics_book.checks.tools import (
    CONFIG,
    GITLEAKS_HISTORY_RULES,
    TOOLS,
    Tool,
    ToolUnavailableError,
    resolve,
)

ROOT = Path("/work/project")


def installed(*binaries: str) -> Callable[[str], str | None]:
    return lambda name: f"/usr/bin/{name}" if name in binaries else None


def directory_inside(root: Path) -> Path:
    return root / ".git"


@pytest.mark.parametrize("tool", TOOLS.values(), ids=TOOLS.keys())
def test_scanner_images_pin_a_tag_and_digest(tool: Tool) -> None:
    assert re.fullmatch(r".+:[^/@]+@sha256:[0-9a-f]{64}", tool.image)


def test_history_rules_match_the_pinned_gitleaks_image() -> None:
    content = GITLEAKS_HISTORY_RULES.read_bytes()
    assert sha256(content).hexdigest() == (
        "7786bf899603e1f644f0bd9358514b711cc9eb16d09c028330e3cfd5c534b327"
    )
    version = TOOLS["gitleaks"].image.split("@")[0].rsplit(":", 1)[1]
    assert content.startswith(f"# Gitleaks {version} rules".encode())
    assert "paths" not in tomllib.loads(content.decode())["allowlist"]


def test_gitleaks_directory_help_skips_tree_policy(repository: Repository) -> None:
    repository.write(".gitignore", "cache/\n")
    repository.write("cache/file.txt")
    command = resolve(["gitleaks", "dir", "--help"], repository.root)
    assert command[-3:] == [TOOLS["gitleaks"].image, "dir", "--help"]
    assert not any(word.startswith("GITLEAKS_CONFIG_TOML=") for word in command)


def test_trivy_uses_its_image_even_when_a_binary_is_installed(
    repository: Repository,
) -> None:
    command = resolve(
        argv("trivy config ."),
        repository.root,
        which=installed("trivy", "docker"),
    )
    assert command[:2] == ["docker", "run"]
    assert TOOLS["trivy"].image in command


def test_trivy_requires_docker_even_when_a_binary_is_installed(
    repository: Repository,
) -> None:
    with pytest.raises(ToolUnavailableError, match="trivy requires docker"):
        resolve(argv("trivy config ."), repository.root, which=installed("trivy"))


@pytest.mark.parametrize("binary", TOOLS)
def test_a_scanner_with_a_local_binary_runs_in_its_image(binary: str) -> None:
    command = resolve(
        [binary, "--help"],
        ROOT,
        which=installed(binary, "docker"),
        common_dir=directory_inside,
    )
    assert command[:2] == ["docker", "run"]
    assert TOOLS[binary].image in command
    assert command[command.index("--memory") + 1] == "3g"
    assert command[command.index("--pids-limit") + 1] == "512"
    assert command[command.index("--memory-swap") + 1] == "3g"
    assert command[command.index("--cap-drop") + 1] == "ALL"
    assert command[command.index("--security-opt") + 1] == "no-new-privileges"
    if binary in {"gitleaks", "zizmor"}:
        assert command[command.index("--network") + 1] == "none"


def test_a_scanner_without_a_binary_runs_from_its_pinned_image_read_only(
    repository: Repository,
) -> None:
    command = resolve(
        argv("gitleaks dir ."),
        repository.root,
        which=installed("docker"),
        common_dir=directory_inside,
    )

    assert command == argv(
        "docker run --rm --memory 3g --memory-swap 3g --pids-limit 512 "
        "--cap-drop ALL "
        "--security-opt no-new-privileges --network none "
        "--env GIT_CONFIG_COUNT=8 --env GIT_CONFIG_KEY_0=safe.directory "
        "--env GIT_CONFIG_VALUE_0=* "
        "--env GIT_CONFIG_KEY_1=log.showSignature --env GIT_CONFIG_VALUE_1=false "
        "--env GIT_CONFIG_KEY_2=color.ui --env GIT_CONFIG_VALUE_2=never "
        "--env GIT_CONFIG_KEY_3=diff.noprefix --env GIT_CONFIG_VALUE_3=false "
        "--env GIT_CONFIG_KEY_4=diff.mnemonicPrefix --env GIT_CONFIG_VALUE_4=false "
        "--env GIT_CONFIG_KEY_5=diff.srcPrefix --env GIT_CONFIG_VALUE_5=a/ "
        "--env GIT_CONFIG_KEY_6=diff.dstPrefix --env GIT_CONFIG_VALUE_6=b/ "
        "--env GIT_CONFIG_KEY_7=protocol.allow --env GIT_CONFIG_VALUE_7=never "
        "--env GIT_NO_REPLACE_OBJECTS=1 --env GIT_NO_LAZY_FETCH=1 "
        f"--user {os.getuid()}:{os.getgid()} "
        "--tmpfs "
        f"/home/mb:rw,nosuid,nodev,size=64m,mode=0700,uid={os.getuid()} "
        f"--env HOME=/home/mb --volume {repository.root}:/src:ro "
        f"--volume {CONFIG}/scanner_ignore:/mb/config/scanner_ignore:ro --workdir /src "
        "ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:"
        "c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f "
        "--gitleaks-ignore-path /mb/config/scanner_ignore --ignore-gitleaks-allow dir ."
    )


def test_an_image_without_an_entrypoint_gets_the_tool_name_first() -> None:
    command = resolve(
        argv("semgrep scan --error"),
        ROOT,
        which=installed("docker"),
        common_dir=directory_inside,
    )

    assert command[-6:] == argv(
        "semgrep/semgrep:1.182.0@sha256:"
        "4a34048c04fef049f71665047f074cffb00cc3d89482f965a5cd151d589237af"
        " semgrep scan --error --disable-nosem "
        "--x-ignore-semgrepignore-files"
    )


def test_a_scanner_with_neither_binary_nor_docker_fails_naming_the_tool() -> None:
    with pytest.raises(
        ToolUnavailableError,
        match="zizmor requires docker",
    ):
        resolve(argv("zizmor ."), ROOT, which=installed())


def test_a_command_that_is_not_a_scanner_runs_as_given() -> None:
    command = argv("uv run ruff check a.py")

    assert resolve(command, ROOT, which=installed()) == command


def test_a_worktree_mounts_the_common_directory_read_only_at_its_own_path(
    repository: Repository, tmp_path_factory: pytest.TempPathFactory
) -> None:
    worktree = tmp_path_factory.mktemp("elsewhere") / "worktree"
    repository.git("worktree", "add", "--quiet", str(worktree))

    command = resolve(
        argv("gitleaks git ."),
        worktree,
        which=installed("docker"),
        common_dir=git_common_directory,
    )

    # The worktree's `.git` file points at a path under the common directory, so the
    # container only finds the history if that directory is mounted at the same path.
    common = (repository.root / ".git").resolve()
    assert f"{common}:{common}:ro" in command


def test_an_ordinary_checkout_needs_no_second_mount(repository: Repository) -> None:
    command = resolve(
        argv("gitleaks git ."),
        repository.root,
        which=installed("docker"),
        common_dir=git_common_directory,
    )

    assert command.count("--volume") == 2
    assert f"{CONFIG}/scanner_ignore:/mb/config/scanner_ignore:ro" in command


def test_trivy_skips_ignored_build_paths_but_keeps_tracked_source(
    repository: Repository,
) -> None:
    repository.write("dist/tracked/Dockerfile", "FROM scratch\n")
    repository.write("dist/cache-source/Dockerfile", "FROM scratch\n")
    repository.commit()
    repository.write(".gitignore", "dist/\n.metrics_book/state/\nnotes/\n")
    repository.write(".metrics_book/state/evidence/Dockerfile", "FROM scratch\n")
    repository.write("dist/ignored/Dockerfile", "FROM scratch\n")
    repository.write("dist/cache*/Dockerfile", "FROM scratch\n")
    repository.write("dist/comma,dist/tracked/Dockerfile", "FROM scratch\n")
    repository.write("dist/{tracked,ignored}/Dockerfile", "FROM scratch\n")
    repository.write("dist/tracked/ignored.Dockerfile", "FROM scratch\n")
    repository.write("notes/Dockerfile", "FROM scratch\n")

    command = resolve(
        argv("trivy config --exit-code 1 ."),
        repository.root,
        which=installed("docker"),
    )

    options = command[command.index("config") + 1 :]
    assert options == argv(
        "--exit-code 1 . --skip-check-update --skip-version-check --disable-telemetry "
        r'--ignorefile /dev/null --skip-dirs "\.metrics_book/state/" '
        r'--skip-dirs "dist/cache\*/" --skip-dirs "dist/comma,dist/" '
        '--skip-dirs "dist/ignored/" '
        r'--skip-files "dist/tracked/ignored\.Dockerfile" '
        r'--skip-dirs "dist/\{tracked,ignored\}/"'
    )


@pytest.mark.parametrize("check", [False, True])
def test_sqlfmt_ignores_a_cache_being_written(tmp_path: Path, check: bool) -> None:
    import subprocess
    import sys

    from metrics_book.checks.tools import SQLFMT, words

    path = tmp_path / "probe.sql"
    path.write_text("select 1 as value\n")
    cache = tmp_path / "cache.pickle"
    command = words(SQLFMT)
    writer_script = """import sys
from pathlib import Path
import sqlfmt.cache as cache
from sqlfmt.mode import Mode
path = Path(sys.argv[1])
cache.get_cache_file = lambda: path
original_dump = cache.pickle.dump

def paused_dump(data, stream):
    print('truncated', flush=True)
    assert sys.stdin.readline() == 'resume\\n'
    original_dump(data, stream)

cache.pickle.dump = paused_dump
cache.write_cache({}, [], Mode())
"""
    reader_script = """import runpy, sys
from pathlib import Path
import sqlfmt.cache as cache
path = Path(sys.argv.pop(1))
cache.get_cache_file = lambda: path
runpy.run_module('sqlfmt', run_name='__main__')
"""
    with subprocess.Popen(
        [sys.executable, "-c", writer_script, str(cache)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    ) as writer:
        try:
            assert writer.stdout is not None
            assert writer.stdout.readline() == "truncated\n"
            result = subprocess.run(
                [
                    *command[: command.index("-m")],
                    "-c",
                    reader_script,
                    str(cache),
                    *command[command.index("-m") + 2 :],
                    *(["--check"] if check else []),
                    str(path),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            assert result.returncode == 0, result.stdout + result.stderr
        finally:
            _, error = writer.communicate("resume\n", timeout=300)
        assert writer.returncode == 0, error
