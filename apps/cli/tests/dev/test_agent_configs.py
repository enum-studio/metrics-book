"""The core's agent tool configs and devcontainer, and the project's copies of them."""

import ast
import json
import re
import shlex
import subprocess
import tomllib
from pathlib import Path
from typing import Any

import pytest
import testkit

from metrics_book import __version__
from metrics_book.assets import ASSETS
from metrics_book.init import init_project
from metrics_book.init.agent_configs import (
    INSTALL_MB,
    TEMPLATES,
    UV_VERSION,
    agent_config_files,
)

CONNECTOR = "http://localhost:<port>/api/mcp"
DIGEST_PINNED = re.compile(r"@sha256:[0-9a-f]{64}$")
SECRET_FILES_DENIED = {
    "Read(**/.env*)",
    "Read(**/.metrics_book/state/dev/*.env)",
    "Read(**/.metrics_book/state/dev/monitoring/**)",
    "Read(**/*.key)",
    "Read(~/.config/metrics-book/age/**)",
    "Read(~/.infisical/**)",
}


def load_json(path: Path) -> Any:
    return json.loads(path.read_text())


def test_claude_may_run_only_what_a_local_dev_loop_needs(repo_root: Path) -> None:
    permissions = load_json(repo_root / ".claude/settings.json")["permissions"]

    # mb dev runs docker compose, so the agent never needs it, and pnpm dlx and
    # pnpm exec would run anything the registry or the PATH offers.
    assert permissions["allow"] == [
        "Bash(uv run mb *)",
        "Bash(uv run pytest *)",
        "Bash(pnpm install)",
        "Bash(pnpm install --frozen-lockfile)",
        "Bash(pnpm run *)",
        "Bash(pnpm test)",
        "Bash(pnpm test *)",
    ]


def test_claude_may_not_read_a_secret_file_or_run_what_prints_a_secret(
    repo_root: Path,
) -> None:
    deny = set(load_json(repo_root / ".claude/settings.json")["permissions"]["deny"])

    assert deny >= SECRET_FILES_DENIED
    assert deny >= {
        "Read(//proc/*/environ)",
        "Bash(env)",
        "Bash(env *)",
        "Bash(printenv)",
        "Bash(printenv *)",
        "Bash(cat /proc/*/environ*)",
        "Bash(sops -d *)",
        "Bash(sops --decrypt *)",
        "Bash(sops decrypt *)",
        # Each of these prints values, and ~/.infisical keeps an encrypted
        # backup of every folder a person's login listed.
        "Bash(infisical secrets*)",
        "Bash(infisical export*)",
        "Bash(infisical run*)",
        "Bash(docker inspect *)",
        # Compose takes flags before the subcommand, as mb dev spells it.
        "Bash(docker compose config*)",
        "Bash(docker compose * config*)",
        "Bash(docker compose exec *)",
        "Bash(docker compose * exec *)",
        # Every other way into a container, or into a new one on a compose
        # service, shows the same environment.
        "Bash(docker exec *)",
        "Bash(docker container exec *)",
        "Bash(docker compose run *)",
        "Bash(docker compose * run *)",
    }


def test_claude_may_not_roll_back_production_or_force_push(repo_root: Path) -> None:
    deny = set(load_json(repo_root / ".claude/settings.json")["permissions"]["deny"])

    assert deny >= {
        "Bash(mb ops rollback*)",
        "Bash(uv run mb ops rollback*)",
        "Bash(git push --force*)",
        "Bash(git push -f*)",
        "Bash(git push * --force*)",
        "Bash(git push * -f*)",
    }


def forbidden_by_codex(rules: str, command: str) -> bool:
    """Whether a forbidden prefix_rule matches the command, as Codex matches one.

    Codex compares the command's words with the pattern from the first word;
    a pattern word is a string or a list of alternatives.
    """
    words = command.split()
    for node in ast.walk(ast.parse(rules)):
        if (
            not isinstance(node, ast.Call)
            or getattr(node.func, "id", "") != "prefix_rule"
        ):
            continue
        rule = {key.arg: ast.literal_eval(key.value) for key in node.keywords}
        pattern = rule["pattern"]
        starts_with_pattern = len(pattern) <= len(words) and all(
            word == want if isinstance(want, str) else word in want
            for word, want in zip(words, pattern, strict=False)
        )
        if rule.get("decision") == "forbidden" and starts_with_pattern:
            return True
    return False


@pytest.mark.parametrize(
    "command",
    [
        "env",
        "env FOO=1 true",
        "printenv",
        "sops -d secrets/jobs.enc.yaml",
        "sops --decrypt secrets/jobs.enc.yaml",
        "sops decrypt secrets/jobs.enc.yaml",
        "sops exec-env secrets/jobs.enc.yaml true",
        "infisical secrets",
        "infisical secrets get SOURCES__SHOPIFY__ACCESS_TOKEN",
        "infisical export --path /jobs",
        "infisical run --path /jobs -- env",
        "docker inspect mb_1a2b3c4d-api-1",
        "docker container inspect mb_1a2b3c4d-api-1",
        "docker compose config",
        "docker compose exec api sh",
        "docker compose run api env",
        "docker exec mb_1a2b3c4d-api-1 env",
        "docker container exec mb_1a2b3c4d-api-1 env",
        "mb ops rollback",
        "uv run mb ops rollback",
        "git push --force",
        "git push -f origin main",
        "git push --force-with-lease",
    ],
)
def test_codex_forbids_what_the_security_rules_put_off_limits(
    repo_root: Path, command: str
) -> None:
    rules = (repo_root / ".codex/rules/default.rules").read_text()

    assert forbidden_by_codex(rules, command)


@pytest.mark.parametrize(
    "command",
    [
        "uv run mb dev up",
        "uv run pytest apps/cli/tests -q",
        "docker compose ps",
        "sops --version",
        "infisical --version",
        "git push origin main",
    ],
)
def test_codex_leaves_the_dev_loop_alone(repo_root: Path, command: str) -> None:
    rules = (repo_root / ".codex/rules/default.rules").read_text()

    assert not forbidden_by_codex(rules, command)


def test_codex_asks_before_leaving_its_sandbox_and_cannot_read_a_secret_file(
    repo_root: Path,
) -> None:
    codex = tomllib.loads((repo_root / ".codex/config.toml").read_text())
    profile = codex["permissions"][codex["default_permissions"]]

    assert codex["approval_policy"] == "on-request"
    # A sandbox_mode would take the place of the permission profile.
    assert "sandbox_mode" not in codex
    assert profile["extends"] == ":workspace"
    assert profile["filesystem"][":workspace_roots"] == {
        "**/.env*": "deny",
        "**/.metrics_book/state/dev/*.env": "deny",
        "**/.metrics_book/state/dev/monitoring/**": "deny",
        "**/*.key": "deny",
    }
    assert {
        path: access
        for path, access in profile["filesystem"].items()
        if path[0] in "~/"
    } == {
        "~/.config/mb": "deny",
        "~/.config/metrics-book/age": "deny",
        "~/.config/sops/age": "deny",
        "~/.infisical": "deny",
        "/etc/metrics-book": "deny",
    }


def test_cursor_denies_the_same_files_and_commands_in_its_project_permissions(
    repo_root: Path,
) -> None:
    cursor = load_json(repo_root / ".cursor/cli.json")

    # The CLI refuses any other key in a project's file, a comment among them.
    assert list(cursor) == ["permissions"]
    assert cursor["permissions"]["allow"] == []
    assert set(cursor["permissions"]["deny"]) >= {
        "Read(**/.env*)",
        "Read(**/*.key)",
        "Shell(env)",
        "Shell(printenv)",
        "Shell(echo:$*)",
        "Shell(cat:/proc/*/environ*)",
        "Shell(sops:-d*)",
        "Shell(sops:--decrypt*)",
        "Shell(sops:decrypt*)",
        "Shell(infisical:secrets*)",
        "Shell(infisical:export*)",
        "Shell(infisical:run*)",
        "Read(~/.infisical/**)",
        "Shell(docker:inspect*)",
        "Shell(docker:compose config*)",
        "Shell(docker:compose * config*)",
        "Shell(docker:compose exec*)",
        "Shell(docker:compose * exec*)",
        "Shell(docker:exec*)",
        "Shell(docker:container exec*)",
        "Shell(docker:compose run*)",
        "Shell(docker:compose * run*)",
        "Shell(mb:ops rollback*)",
        "Shell(uv:run mb ops rollback*)",
        "Shell(git:push --force*)",
        "Shell(git:push -f*)",
    }


def test_the_security_doc_says_what_each_tool_holds_and_cannot(repo_root: Path) -> None:
    doc = (repo_root / "docs/security/agents.md").read_text()
    section = doc.split("The settings behind the rules")[1]

    for tool, config in [
        ("Claude Code", ".claude/settings.json"),
        ("Codex", ".codex/config.toml"),
        ("Cursor", ".cursor/cli.json"),
    ]:
        assert f"- {tool} (`{config}`" in section
    assert ".codex/rules/default.rules" in section
    assert "docker compose -f x config" in section
    for denied in ("infisical secrets", "infisical export", "infisical run"):
        assert denied in section
    assert "`~/.infisical`" in section
    for command in ("cat", "cp", "python -c"):
        assert f"`{command}`" in section
    assert "Claude's sandbox" in section


def test_project_guidance_explains_codex_verify_approval() -> None:
    from metrics_book.init.agents import managed_block

    block = managed_block()
    assert "Codex filesystem deny" in block
    assert "read-only `mb verify` inside the sandbox needs approval" in block


def test_the_security_doc_says_the_cursor_config_governs_the_cli_and_not_the_editor(
    repo_root: Path,
) -> None:
    doc = (repo_root / "docs/security/agents.md").read_text()
    cursor = doc.split("- Cursor (`.cursor/cli.json`")[1]

    assert "Cursor CLI only" in cursor
    assert "not the editor's agent" in cursor
    # What a person sets in the editor instead, from Cursor's own documentation.
    assert "Settings > Agents > Approvals & Execution" in cursor
    assert "Allowlist" in cursor
    assert "Run Everything" in cursor
    assert "Read Access" in cursor
    assert ".cursorignore" in cursor


def test_every_shipped_copy_of_the_claude_settings_denies_what_the_core_denies(
    repo_root: Path, tmp_path: Path
) -> None:
    testkit.project(tmp_path / "acme", "acme")
    core = load_json(repo_root / ".claude/settings.json")["permissions"]["deny"]
    copies = [
        ASSETS / "project/claude_settings.json",
        tmp_path / "acme/.claude/settings.json",
        repo_root / "examples/ecommerce/.claude/settings.json",
    ]

    for copy in copies:
        assert load_json(copy)["permissions"]["deny"] == core, copy


def test_every_shipped_copy_of_the_cursor_permissions_denies_what_the_core_denies(
    repo_root: Path, tmp_path: Path
) -> None:
    testkit.project(tmp_path / "acme", "acme")
    core = load_json(repo_root / ".cursor/cli.json")["permissions"]["deny"]
    copies = [
        ASSETS / "agent_configs/cursor_cli.json",
        tmp_path / "acme/.cursor/cli.json",
    ]

    for copy in copies:
        assert load_json(copy)["permissions"]["deny"] == core, copy


def test_each_tool_names_the_local_connector_and_says_where_the_port_comes_from(
    repo_root: Path,
) -> None:
    claude = load_json(repo_root / ".mcp.json")
    cursor = load_json(repo_root / ".cursor/mcp.json")
    codex = tomllib.loads((repo_root / ".codex/config.toml").read_text())

    assert claude["mcpServers"]["metrics_book"] == {"type": "http", "url": CONNECTOR}
    assert cursor["mcpServers"]["metrics_book"] == {"url": CONNECTOR}
    assert codex["mcp_servers"]["metrics_book"] == {"url": CONNECTOR}
    assert "mb dev up prints the port" in claude["_comment"]
    assert "mb dev up prints the port" in cursor["_comment"]
    assert "mb dev up prints the port" in (repo_root / ".codex/config.toml").read_text()


def test_the_cloud_environments_run_the_setup_script(repo_root: Path) -> None:
    devcontainer = load_json(repo_root / ".devcontainer/devcontainer.json")

    assert load_json(repo_root / ".cursor/environment.json") == {
        "install": "bash stack/dev/setup.sh"
    }
    assert devcontainer["postCreateCommand"] == "bash stack/dev/setup.sh"


def test_the_test_image_is_the_devcontainer_with_setup_sh_versions(
    repo_root: Path,
) -> None:
    devcontainer = load_json(repo_root / ".devcontainer/devcontainer.json")
    dockerfile = (repo_root / "stack/dev/test.Dockerfile").read_text()
    stages = re.findall(r"^FROM (\S+)", dockerfile, re.MULTILINE)

    # The last stage is the image; it starts where the devcontainer starts.
    assert stages[-1] == devcontainer["image"]
    # Its Node is the one the API image ships, of the major in .node-version.
    api = (repo_root / "apps/api/Dockerfile").read_text()
    node = next(stage for stage in stages if stage.startswith("node:"))
    assert f"FROM {node} AS pnpm" in api
    assert node.startswith(f"node:{(repo_root / '.node-version').read_text().strip()}.")
    # uv, sops, age and pnpm come from setup.sh alone, never a second list.
    assert "setup.sh --tools-only" in dockerfile
    for name in ("uv", "sops", "age", "pnpm"):
        assert not re.search(rf"\b{name}[=@:-]v?\d", dockerfile), name


def test_the_test_image_pins_the_arm64_emulator(repo_root: Path) -> None:
    dockerfile = (repo_root / "stack/dev/test.Dockerfile").read_text()
    packages = dockerfile.split("apt-get install --yes --no-install-recommends", 1)[
        1
    ].split("&&", 1)[0]

    assert "qemu-user-static=1:7.2+dfsg-7+deb12u18+b3" in packages


INTERPRETER = "/usr/libexec/qemu-binfmt/aarch64-binfmt-P"
SAFE_ENTRY = f"enabled\ninterpreter {INTERPRETER}\nflags: POF\noffset 0\n"


def run_arm64_registration(
    repo_root: Path, tmp_path: Path, entry: str | None, flags: str = "OPF"
) -> subprocess.CompletedProcess[str]:
    """Run the entrypoint's arm64 block against a stand-in binfmt_misc folder."""
    entrypoint = (repo_root / "stack/dev/test-entrypoint.sh").read_text()
    start = entrypoint.index("register_binfmt() {\n")
    block = entrypoint[start : entrypoint.index("\n}\n", start) + 3]
    # The daemon path registers arm64 before dockerd starts; --binfmt runs it
    # alone, as test-vm.sh does before each run.
    daemon = entrypoint.index('if [ "${1:-}" != --start-daemon ]; then')
    assert (
        start
        < entrypoint.index("\nregister_binfmt\n", daemon)
        < entrypoint.index("setsid dockerd")
    )
    assert (
        'if [ "${1:-}" = --binfmt ]; then\n  register_binfmt\n  exit 0\nfi'
        in entrypoint
    )
    block += "register_binfmt\n"
    binfmt = tmp_path / "binfmt_misc"
    binfmt.mkdir()
    (binfmt / "register").write_text("")
    if entry is not None:
        (binfmt / "qemu-aarch64").write_text(entry)
    conf = tmp_path / "qemu-aarch64.conf"
    conf.write_text(f":qemu-aarch64:M::magic:mask:{INTERPRETER}:{flags}\n")
    for shipped, stand_in in (
        ("binfmt=/proc/sys/fs/binfmt_misc", f"binfmt={binfmt}"),
        ("conf=/usr/lib/binfmt.d/qemu-aarch64.conf", f"conf={conf}"),
    ):
        assert block.count(shipped) == 1
        block = block.replace(shipped, stand_in)
    assert "/proc/sys/fs/binfmt_misc" not in block
    stubs = "uname() { echo x86_64; }\nmountpoint() { return 0; }\n"
    return subprocess.run(
        ["bash", "-euo", "pipefail", "-c", stubs + block],
        capture_output=True,
        check=False,
        text=True,
    )


def test_the_test_image_trusts_only_a_safe_arm64_entry(
    repo_root: Path, tmp_path: Path
) -> None:
    result = run_arm64_registration(repo_root, tmp_path, SAFE_ENTRY)

    assert result.returncode == 0, result.stderr
    assert (tmp_path / "binfmt_misc/register").read_text() == ""


@pytest.mark.parametrize(
    ("found", "replacing"),
    [
        ("flags: POCF", "flags: POF"),
        ("disabled", "enabled"),
        ("interpreter /usr/bin/qemu-aarch64", f"interpreter {INTERPRETER}"),
        ("flags: PO\n", "flags: POF\n"),
    ],
    ids=["credentials", "disabled", "other interpreter", "no fixed binary"],
)
def test_the_test_image_refuses_an_unsafe_arm64_entry(
    repo_root: Path, tmp_path: Path, found: str, replacing: str
) -> None:
    entry = SAFE_ENTRY.replace(replacing, found)
    result = run_arm64_registration(repo_root, tmp_path, entry)

    assert result.returncode == 1
    assert "refusing the qemu-aarch64 binfmt entry" in result.stderr
    assert found.strip() in result.stderr.split("; it needs")[0]


def test_the_test_image_never_registers_credentials(
    repo_root: Path, tmp_path: Path
) -> None:
    result = run_arm64_registration(repo_root, tmp_path, None, flags="OCF")

    assert result.returncode == 1
    assert "must register qemu-aarch64 with flags OPF" in result.stderr
    assert (tmp_path / "binfmt_misc/register").read_text() == ""


def test_the_test_image_registers_arm64_from_the_package(
    repo_root: Path, tmp_path: Path
) -> None:
    result = run_arm64_registration(repo_root, tmp_path, None)

    written = (tmp_path / "binfmt_misc/register").read_text()
    assert written == f":qemu-aarch64:M::magic:mask:{INTERPRETER}:OPF"
    # A real kernel creates the entry; the stand-in folder does not.
    assert result.returncode == 1
    assert "refusing the qemu-aarch64 binfmt entry" in result.stderr


def run_cgroup_delegation(
    repo_root: Path,
    tmp_path: Path,
    busy_until_move: int | None,
    membership: str | None = "0::/\n",
) -> tuple[subprocess.CompletedProcess[str], int, list[str]]:
    """Run the entrypoint's cgroup block against a stand-in cgroup folder.

    The controller write fails while a stand-in docker exec sits in the root
    group, which is while cgroup.subtree_control is a folder. The move numbered
    busy_until_move takes it out of the root group; None keeps it there.
    Returns the result, how many moves ran and each wait between them.
    """
    entrypoint = (repo_root / "stack/dev/test-entrypoint.sh").read_text()
    start = entrypoint.index("cgroup=/sys/fs/cgroup\n")
    block = entrypoint[start : entrypoint.index("\nfi\n", start) + 4]
    assert entrypoint.index('exec "$@"') < start < entrypoint.index("setsid dockerd")
    cgroup = tmp_path / "cgroup"
    cgroup.mkdir()
    (cgroup / "cgroup.controllers").write_text("cpu memory pids\n")
    (cgroup / "cgroup.procs").write_text("1\n7\n")
    if busy_until_move is None or busy_until_move > 1:
        (cgroup / "cgroup.subtree_control").mkdir()
    assert block.count("cgroup=/sys/fs/cgroup\n") == 1
    block = block.replace("cgroup=/sys/fs/cgroup\n", f"cgroup={cgroup}\n")
    namespace = tmp_path / "membership"
    if membership is not None:
        namespace.write_text(membership)
    block = block.replace("/proc/self/cgroup", str(namespace))
    assert "/sys/fs" not in block
    moves, sleeps = tmp_path / "moves", tmp_path / "sleeps"
    stubs = (
        "xargs() {\n"
        f"  echo move >> {moves}\n"
        f"  if [ {busy_until_move or 0} -gt 0 ] && "
        f"[ $(wc -l < {moves}) -ge {busy_until_move or 0} ] && "
        f"[ -d {cgroup}/cgroup.subtree_control ]; then\n"
        f"    rmdir {cgroup}/cgroup.subtree_control\n"
        "  fi\n"
        '  command xargs "$@"\n'
        "}\n"
        f'sleep() {{ echo "$*" >> {sleeps}; }}\n'
    )
    result = subprocess.run(
        ["bash", "-euo", "pipefail", "-c", stubs + block],
        capture_output=True,
        check=False,
        text=True,
    )
    count = len(moves.read_text().splitlines()) if moves.exists() else 0
    waits = sleeps.read_text().splitlines() if sleeps.exists() else []
    return result, count, waits


def test_the_test_image_delegates_cgroup_controllers_from_a_leaf(
    repo_root: Path, tmp_path: Path
) -> None:
    result, moves, waits = run_cgroup_delegation(repo_root, tmp_path, 1)

    assert result.returncode == 0, result.stderr
    assert moves == 1
    assert waits == []
    cgroup = tmp_path / "cgroup"
    assert (cgroup / "cgroup.subtree_control").read_text() == "+cpu +memory +pids\n"
    assert (cgroup / "init/cgroup.procs").read_text() == "1\n7\n"


def test_the_test_image_survives_a_docker_exec_during_its_cgroup_move(
    repo_root: Path, tmp_path: Path
) -> None:
    # A docker exec that lands in the root group after the move makes the
    # first write fail; the entrypoint moves again and then delegates.
    result, moves, waits = run_cgroup_delegation(repo_root, tmp_path, 2)

    assert result.returncode == 0, result.stderr
    assert moves == 2
    # The wait lets an exec that is still starting settle before the next move.
    assert waits == ["0.1"]
    subtree = tmp_path / "cgroup/cgroup.subtree_control"
    assert subtree.read_text() == "+cpu +memory +pids\n"


def test_the_test_image_stops_when_its_root_cgroup_never_empties(
    repo_root: Path, tmp_path: Path
) -> None:
    result, moves, waits = run_cgroup_delegation(repo_root, tmp_path, None)

    assert result.returncode == 1
    assert moves == 50
    assert waits == ["0.1"] * 49
    # One line, naming the last failed write's own error.
    (line,) = result.stderr.splitlines()
    prefix = "mb-test-entrypoint: cannot enable cgroup controllers after 50 moves: "
    assert line.startswith(prefix)
    assert line.endswith("Is a directory")


@pytest.mark.parametrize(
    "membership",
    [
        "0::/system.slice/docker-example.scope\n",
        "0::/docker/example\n",
        "0::/../example\n",
        "0::/\n1:memory:/\n",
        "",
        None,
    ],
)
def test_the_test_image_refuses_unsafe_cgroup_membership_before_writing(
    repo_root: Path, tmp_path: Path, membership: str | None
) -> None:
    result, moves, waits = run_cgroup_delegation(
        repo_root, tmp_path, 1, membership=membership
    )

    assert result.returncode == 1
    assert "requires --cgroupns=private" in result.stderr
    assert moves == 0
    assert waits == []
    cgroup = tmp_path / "cgroup"
    assert not (cgroup / "init").exists()
    assert not (cgroup / "cgroup.subtree_control").exists()
    assert (cgroup / "cgroup.procs").read_text() == "1\n7\n"


def test_the_documented_test_image_uses_a_private_cgroup_namespace(
    repo_root: Path,
) -> None:
    readme = (repo_root / "stack/dev/README.md").read_text()
    launch = next(block for block in readme.split("```") if "docker run " in block)
    assert "--cgroupns=private" in launch


def test_the_test_image_pins_both_core_limits_to_one_byte(repo_root: Path) -> None:
    readme = (repo_root / "stack/dev/README.md").read_text()
    launch = next(block for block in readme.split("```") if "docker run " in block)
    assert "--ulimit core=1:1" in launch

    entrypoint = (repo_root / "stack/dev/test-entrypoint.sh").read_text()
    start = next(line for line in entrypoint.splitlines() if line.startswith("setsid "))
    command = shlex.split(start)
    assert command[:2] == ["setsid", "dockerd"]
    option = command.index("--default-ulimit")
    assert command[option + 1] == "core=1:1"


def test_the_test_image_caps_buildkit_cache_at_50_gb(repo_root: Path) -> None:
    """Without a cap, Docker 29 keeps build cache until the disk is 90% full.
    Logs rotate, and the label marks a daemon that serves only tests, where
    mb dev clean may remove anonymous volumes."""
    daemon = load_json(repo_root / "stack/dev/test-daemon.json")
    assert daemon == {
        "builder": {"gc": {"enabled": True, "defaultMaxUsedSpace": "50GB"}},
        "log-driver": "json-file",
        "log-opts": {"max-size": "10m", "max-file": "3"},
        "labels": ["org.metrics-book.test-host=true"],
    }
    setup = (repo_root / "stack/dev/setup.sh").read_text()
    assert 'node - stack/dev/test-daemon.json "$daemon_json"' in setup
    dockerfile = (repo_root / "stack/dev/test.Dockerfile").read_text()
    assert (
        "COPY --chmod=0644 stack/dev/test-daemon.json /etc/docker/daemon.json\n"
        in dockerfile
    )
    ignore = (repo_root / "stack/dev/test.Dockerfile.dockerignore").read_text()
    assert "!stack/dev/test-daemon.json" in ignore.splitlines()
    entrypoint = (repo_root / "stack/dev/test-entrypoint.sh").read_text()
    start = next(line for line in entrypoint.splitlines() if line.startswith("setsid "))
    command = shlex.split(start)
    option = command.index("--config-file")
    assert command[option + 1] == "/etc/docker/daemon.json"


def test_setup_adds_to_an_existing_daemon_json_without_dropping_settings(
    repo_root: Path, tmp_path: Path
) -> None:
    """A devcontainer's daemon.json may hold labels, builder or log settings
    of its own: setup.sh adds the test host's and keeps the rest."""
    setup = (repo_root / "stack/dev/setup.sh").read_text()
    script = re.search(r"<< 'EOF'\n(const \{ existsSync.*?)\nEOF\n", setup, re.S)
    assert script, "setup.sh no longer merges daemon.json with node"
    current = tmp_path / "daemon.json"
    current.write_text(
        json.dumps(
            {
                "labels": ["team=data"],
                "builder": {"gc": {"enabled": False, "policy": []}},
                "log-opts": {"max-size": "5m", "compress": "true"},
                "dns": ["192.0.2.1"],
            }
        )
    )
    merged = subprocess.run(
        ["node", "-", str(repo_root / "stack/dev/test-daemon.json"), str(current)],
        input=script.group(1),
        capture_output=True,
        text=True,
        check=True,
    )
    assert json.loads(merged.stdout) == {
        "labels": ["team=data", "org.metrics-book.test-host=true"],
        "builder": {
            "gc": {"enabled": True, "policy": [], "defaultMaxUsedSpace": "50GB"}
        },
        "log-driver": "json-file",
        "log-opts": {"max-size": "10m", "max-file": "3", "compress": "true"},
        "dns": ["192.0.2.1"],
    }


def test_the_devcontainer_has_docker_in_docker_node_24_and_python_3_13(
    repo_root: Path,
) -> None:
    devcontainer = load_json(repo_root / ".devcontainer/devcontainer.json")

    assert "python:3.13" in devcontainer["image"]
    node = [
        options
        for feature, options in devcontainer["features"].items()
        if "/features/node@" in feature
    ]
    assert [options["version"] for options in node] == ["24"]
    assert any("/docker-in-docker@" in feature for feature in devcontainer["features"])
    # Docker CE rather than moby, which can be older than the Engine 28 the stack needs.
    docker_in_docker = next(
        options
        for feature, options in devcontainer["features"].items()
        if "/docker-in-docker@" in feature
    )
    assert docker_in_docker == {"moby": False}


def test_everything_the_devcontainer_pulls_is_pinned_by_digest(repo_root: Path) -> None:
    devcontainer = load_json(repo_root / ".devcontainer/devcontainer.json")

    for reference in (devcontainer["image"], *devcontainer["features"]):
        assert DIGEST_PINNED.search(reference), reference


def test_init_writes_the_tool_configs_and_the_devcontainer_into_a_project(
    tmp_path: Path,
) -> None:
    init_project(tmp_path / "acme", "acme")
    acme = tmp_path / "acme"

    for target in TEMPLATES:
        assert (acme / target).is_file(), target
    expected = agent_config_files("acme", __version__)
    for target, text in expected.items():
        assert (acme / target).read_text() == text
        assert "$name" not in text, f"{target} has a placeholder left"
        assert "$install_mb" not in text, f"{target} has a placeholder left"
    for target in (".mcp.json", ".cursor/mcp.json"):
        assert (
            load_json(acme / target)["mcpServers"]["metrics_book"]["url"] == CONNECTOR
        )
    assert tomllib.loads((acme / ".codex/config.toml").read_text())["mcp_servers"][
        "metrics_book"
    ] == {"url": CONNECTOR}


def test_a_project_denies_the_same_files_and_commands_as_the_core(
    repo_root: Path, tmp_path: Path
) -> None:
    testkit.project(tmp_path / "acme", "acme")
    acme = tmp_path / "acme"

    for path in (
        ".cursor/cli.json",
        ".codex/config.toml",
        ".codex/rules/default.rules",
    ):
        assert (acme / path).read_text() == (repo_root / path).read_text(), path
    assert (
        "Shell(echo:$*)" in load_json(acme / ".cursor/cli.json")["permissions"]["deny"]
    )


def test_a_projects_devcontainer_and_cursor_install_its_pinned_mb(
    tmp_path: Path,
) -> None:
    testkit.project(tmp_path / "acme", "acme")
    acme = tmp_path / "acme"
    install = INSTALL_MB.substitute(uv=UV_VERSION, core=__version__)

    devcontainer = load_json(acme / ".devcontainer/devcontainer.json")

    assert f"uv tool install metrics-book=={__version__}" in install
    assert devcontainer["name"] == "acme"
    assert devcontainer["postCreateCommand"] == install
    assert load_json(acme / ".cursor/environment.json") == {"install": install}
    assert "docker-in-docker@sha256:" in next(iter(devcontainer["features"]))
    assert DIGEST_PINNED.search(devcontainer["image"])


def test_a_projects_claude_may_run_mb_and_is_denied_what_the_cores_is(
    repo_root: Path, tmp_path: Path
) -> None:
    testkit.project(tmp_path / "acme", "acme")
    core = load_json(repo_root / ".claude/settings.json")["permissions"]

    permissions = load_json(tmp_path / "acme/.claude/settings.json")["permissions"]

    # mb is a project's whole dev loop: it builds, runs the stack and checks.
    assert permissions["allow"] == ["Bash(mb *)"]
    assert permissions["deny"] == core["deny"]


def test_dev_secret_denials_leave_semantic_builds_available(repo_root: Path) -> None:
    from fnmatch import fnmatchcase

    cursor = set((repo_root / ".cursorignore").read_text().splitlines())
    assert cursor >= {
        ".env*",
        "*.key",
        "**/.metrics_book/state/dev/*.env",
        "**/.metrics_book/state/dev/monitoring/**",
    }
    codex = tomllib.loads((repo_root / ".codex/config.toml").read_text())
    filesystem = codex["permissions"][codex["default_permissions"]]["filesystem"][
        ":workspace_roots"
    ]
    rule_sets = [list(filesystem), list(cursor)]
    for path in (".claude/settings.json", ".cursor/cli.json"):
        deny = load_json(repo_root / path)["permissions"]["deny"]
        rule_sets.append([rule[5:-1] for rule in deny if rule.startswith("Read(")])
    for rules in rule_sets:
        for relative in (
            "passwords.env",
            "monitoring/monitoring.env",
            "monitoring/.lock",
            "monitoring/.write-crashed",
        ):
            assert any(
                fnmatchcase("project/.metrics_book/state/dev/" + relative, pattern)
                for pattern in rules
            )
        assert not any(
            fnmatchcase(
                "project/.metrics_book/state/dev/semantic/build/catalog.json", pattern
            )
            for pattern in rules
        )
    assert (ASSETS / "agent_configs/cursor_ignore").read_text() == (
        repo_root / ".cursorignore"
    ).read_text()


def test_test_vm_install_starts_the_container_the_readme_shows(
    repo_root: Path,
) -> None:
    """The README documents the launch; test-vm.sh install is what runs it."""
    readme = (repo_root / "stack/dev/README.md").read_text()
    documented = next(block for block in readme.split("```") if "docker run " in block)
    script = (repo_root / "stack/dev/test-vm.sh").read_text()
    launched = script[script.index("  docker run ") :].split(
        '"$container" > /dev/null'
    )[0]

    def options(command: str) -> list[str]:
        words = shlex.split(command.replace("\\\n", " "))
        return [word.split("=")[0] for word in words if word.startswith("--")]

    assert options(launched) == options(documented)
    assert "MB_TEST_TOOLS" in launched and "MB_TEST_CHECKOUTS" in launched


def test_the_test_container_cleans_every_hour_beside_dockerd(repo_root: Path) -> None:
    entrypoint = (repo_root / "stack/dev/test-entrypoint.sh").read_text()
    assert "setsid /usr/local/bin/mb-test-janitor " in entrypoint
    # sudo resets the environment, so the folders cross it as arguments.
    assert (
        'sudo --non-interactive "$0" --start-daemon "${MB_TEST_TOOLS:-}" '
        '"${MB_TEST_CHECKOUTS:-}"\n' in entrypoint
    )
    assert "export MB_TEST_TOOLS=${2:-} MB_TEST_CHECKOUTS=${3:-}\n" in entrypoint
    dockerfile = (repo_root / "stack/dev/test.Dockerfile").read_text()
    assert (
        "COPY --chmod=0755 stack/dev/test-janitor.sh /usr/local/bin/mb-test-janitor\n"
        in dockerfile
    )
    ignore = (repo_root / "stack/dev/test.Dockerfile.dockerignore").read_text()
    assert "!stack/dev/test-janitor.sh" in ignore.splitlines()
    janitor = (repo_root / "stack/dev/test-janitor.sh").read_text()
    assert 'dev clean \\\n        --checkouts "$MB_TEST_CHECKOUTS" --json' in janitor
