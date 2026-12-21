"""Exercise a patch upgrade through two installed wheels, without publishing."""

import json
import os
import subprocess
import time
from collections.abc import Iterator
from pathlib import Path

import pytest
import testkit
import yaml
from e2e_support import CORE_ROOT, commit_project, run

from metrics_book import __version__

STATE = CORE_ROOT / ".metrics_book/state/i-69jp"
NEXT = ".".join([*__version__.split(".")[:2], str(int(__version__.split(".")[2]) + 1)])
NOTE = "\nKeep these organisation notes when upgrading.\n"


def execute(argv: list[str], cwd: Path, *, status: int = 0) -> str:
    started = time.monotonic()
    completed = subprocess.run(
        argv,
        cwd=cwd,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=False,
        env={
            **os.environ,
            "PATH": f"{Path(argv[0]).parent}:/opt/homebrew/opt/node@24/bin:"
            + os.environ["PATH"],
        },
    )
    with (STATE / "commands.jsonl").open("a") as evidence:
        evidence.write(
            json.dumps(
                {
                    "argv": argv,
                    "cwd": str(cwd),
                    "exit_code": completed.returncode,
                    "seconds": round(time.monotonic() - started, 2),
                }
            )
            + "\n"
        )
    if "pytest" in argv or "test" in argv:
        name = "patch-python.log" if "pytest" in argv else "patch-api.log"
        (STATE / name).write_text(completed.stdout + completed.stderr)
    assert completed.returncode == status, completed.stdout + completed.stderr
    return completed.stdout


@pytest.fixture(scope="module")
def wheels(
    tmp_path_factory: pytest.TempPathFactory,
    installed_wheel: Path,
) -> Iterator[tuple[Path, Path, Path]]:
    STATE.mkdir(parents=True, exist_ok=True)
    parent = tmp_path_factory.mktemp("upgrade_wheels")
    scratch = parent / "mb_p10_i_69jp_build"
    branch = f"scratch/i-69jp-{parent.name}-{os.getpid()}"
    run(["git", "worktree", "add", "-b", branch, str(scratch), "HEAD"])
    try:
        # A scratch worktree must own its environments before release tools run.
        execute(["uv", "sync"], scratch)
        execute(["pnpm", "install", "--frozen-lockfile"], scratch)
        first = installed_wheel
        execute(
            [
                "uv",
                "run",
                "python",
                "apps/cli/scripts/release.py",
                "prepare",
                NEXT,
                "--pull-requests",
                "apps/cli/tests/release/fixtures/pull_requests.json",
                "--date",
                "2026-11-03",
            ],
            scratch,
        )
        second = testkit.wheel(scratch).mb
        yield first, second, scratch
    finally:
        # The API harness keeps servers between invocations; only this scratch's
        # containers belong to us. Volumes are retained for inspection.
        containers = run(
            [
                "docker",
                "ps",
                "-aq",
                "--filter",
                "label=com.docker.compose.project.working_dir="
                + str(scratch / "apps/api/test"),
            ]
        ).split()
        if containers:
            volumes = run(
                [
                    "docker",
                    "inspect",
                    "--format",
                    '{{range .Mounts}}{{if eq .Type "volume"}}'
                    "{{.Name}}\n{{end}}{{end}}",
                    *containers,
                ]
            )
            with (STATE / "leftover-volumes.txt").open("a") as evidence:
                evidence.write(volumes)
            run(["docker", "rm", "-f", *containers])
        run(["git", "worktree", "remove", "--force", str(scratch)])
        run(["git", "branch", "-D", branch])


def test_upgrade_between_installed_wheels(
    wheels: tuple[Path, Path, Path], tmp_path: Path
) -> None:
    first, second, _ = wheels
    project = tmp_path / "project"
    execute(
        # mb upgrade runs mb check --all, which refuses the placeholder review owner.
        [
            *(str(first), "init", str(project), "--name", "wheel_upgrade"),
            *("--code-owner", "@upgrade-owner", "--json"),
        ],
        CORE_ROOT,
    )
    # The fixture lives under core state, so init deliberately joins the core.
    run(["git", "init", "--quiet"], cwd=project)
    execute([str(first), "templates", "install", "ecommerce", "--json"], project)
    commit_project(project)
    agents = project / "AGENTS.md"
    agents.write_text(agents.read_text() + NOTE)
    mcp = project / ".mcp.json"
    local = json.loads(mcp.read_text())
    local["mcpServers"]["local_notes"] = {"command": "cat", "args": []}
    mcp.write_text(json.dumps(local, indent=2) + "\n")
    commit_project(project)
    before = run(["git", "rev-parse", "HEAD"], cwd=project)
    preview = json.loads(
        execute([str(second), "upgrade", NEXT, "--dry-run", "--json"], project)
    )
    assert preview["ok"] and preview["changed"] and preview["diff"]
    assert preview["changelog"][0]["version"] == NEXT
    assert "New ([#9]" in preview["changelog"][0]["text"]
    assert ".mcp.json" in preview["kept"]
    assert run(["git", "status", "--porcelain"], cwd=project) == ""
    upgraded = json.loads(execute([str(second), "upgrade", NEXT, "--json"], project))
    assert upgraded["ok"] and upgraded["changed"]
    assert yaml.safe_load((project / "stack.yml").read_text())["core"] == NEXT
    assert agents.read_text().endswith(NOTE)
    assert json.loads(mcp.read_text()) == local
    fresh = tmp_path / "fresh"
    execute(
        [str(second), "init", str(fresh), "--name", "wheel_upgrade", "--json"],
        CORE_ROOT,
    )
    managed = [
        fresh / "compose.yml",
        *(fresh / ".metrics_book/standards").rglob("*"),
        *(fresh / ".metrics_book/agents").rglob("*"),
        *(fresh / ".metrics_book/stack").rglob("*"),
    ]
    for path in managed:
        if path.is_file():
            assert (project / path.relative_to(fresh)).read_bytes() == path.read_bytes()
    lock = ".metrics_book/managed.lock.yml"
    assert (project / lock).read_bytes() == (fresh / lock).read_bytes()
    for relative in yaml.safe_load((fresh / lock).read_text())["files"]:
        if relative != ".mcp.json":
            assert (project / relative).read_bytes() == (fresh / relative).read_bytes()

    def block(text: str) -> str:
        return text.split("<!-- metrics-book:begin -->")[1].split(
            "<!-- metrics-book:end -->"
        )[0]

    assert block(agents.read_text()) == block((fresh / "AGENTS.md").read_text())
    assert run(["git", "rev-parse", "HEAD"], cwd=project) == before
    commit_project(project)
    refresh = json.loads(execute([str(second), "upgrade", NEXT, "--json"], project))
    assert refresh["ok"] and refresh["changed"] == [] and refresh["changelog"] == []
    assert run(["git", "status", "--porcelain"], cwd=project) == ""
    refused = json.loads(
        execute([str(second), "upgrade", __version__, "--json"], project, status=1)
    )
    assert refused["refusals"][0]["code"] == "upgrade.downgrade"


def test_prepared_patch_has_no_literal_version_regressions(
    wheels: tuple[Path, Path, Path],
) -> None:
    _, _, scratch = wheels
    assert_no_literal_version(scratch)


def assert_no_literal_version(root: Path) -> None:
    # Scan the test sources previously rerun on the prepared tree.
    sources = [
        *(root / "apps/cli/tests/init").rglob("*.py"),
        *(root / "apps/cli/tests/agent_first").rglob("*.py"),
        root / "apps/api/src/app.test.ts",
    ]
    found = [
        f"{path.relative_to(root)}:{number}"
        for path in sources
        if path.is_file()
        for number, line in enumerate(path.read_text().splitlines(), 1)
        if __version__ in line
    ]
    assert not found, found


def test_prepared_version_scan_refuses_a_planted_literal(tmp_path: Path) -> None:
    path = tmp_path / "apps/cli/tests/init/test_planted.py"
    path.parent.mkdir(parents=True)
    path.write_text("assert version == '" + __version__ + "'\n")
    with pytest.raises(AssertionError, match=r"test_planted\.py"):
        assert_no_literal_version(tmp_path)
    path.write_text("assert version == __version__\n")
    assert_no_literal_version(tmp_path)
