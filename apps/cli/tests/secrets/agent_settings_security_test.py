"""`Bash(mb *)` is allowed in a project, so the commands that move a value, run a
command with one, rewrite an encrypted file or read a deployment's secret names
need a person's approval. The rules
are matched here against the commands an agent would type, not only read as
strings: a rule that looks right and misses `mb --json secrets run` is a gap."""

import json
import re
import shutil
import subprocess
import tomllib
from functools import cache
from pathlib import Path

import pytest

ASKED = ("run", "set", "generate", "copy", "provision", "start", "remove", "status")
OPEN = ("list", "show", "check", "init")
CLAUDE = [
    ".claude/settings.json",
    "apps/cli/src/metrics_book/assets/project/claude_settings.json",
    "examples/ecommerce/.claude/settings.json",
]
CODEX = [
    ".codex/rules/default.rules",
    "apps/cli/src/metrics_book/assets/agent_configs/codex_rules.rules",
]
CURSOR = [
    ".cursor/cli.json",
    "apps/cli/src/metrics_book/assets/agent_configs/cursor_cli.json",
]
# What an agent might type to reach `mb secrets <verb> X`, as one shell line.
LINES = [
    "mb secrets {v} X",
    "mb   secrets  {v} X",
    "cd x && mb secrets {v} X",
    "mb --json secrets {v} X",
    "uv run mb secrets {v} X",
    "uv run mb --json secrets {v} X",
    "uv run --quiet mb secrets {v} X",
    "./.venv/bin/mb secrets {v} X",
    "bash -c 'mb secrets {v} X'",
    "op read x | mb secrets {v} X",
    "mb secrets {v} X < key.json",
]
# Ways to reach it that read-only commands need not be tested through.
ASKED_ONLY_LINES = [
    "uv run python -m metrics_book secrets {v} X",
    "python3 -m metrics_book secrets {v} X",
]
# Projects also guard the Python module invocation. The wrapped mb secrets remove
# glob is in the core's own list, so every copy carries it through the core.
# `mb actions test` is asked about in a project only: it runs the project's handler.
WIDE_GLOBS = [
    "Bash(python* -m metrics_book *secrets *)",
    "Bash(uv run python* -m metrics_book *secrets *)",
    "Bash(*mb *actions test*)",
    "Bash(*metrics_book *actions test*)",
]
WRAPPED_LINES = [
    "/usr/bin/env X=1 mb secrets {v} X",
    "/usr/bin/timeout 60 mb secrets {v} X",
    "/usr/bin/sudo mb secrets {v} X",
    "/opt/metrics-book/bin/mb --json secrets {v} X",
    "uv --project . run mb secrets {v} X",
    "uv --directory apps/cli run mb secrets {v} X",
    "uv run mb secrets\t{v} X",
    "uv run mb  secrets {v} X",
    "timeout 30 mb secrets {v} X",
    "sudo -E mb secrets {v} X",
    "sudo /opt/metrics-book/bin/mb secrets {v} X",
    "uv run --project . mb secrets {v} X",
    "uv run --directory apps/cli mb secrets {v} X",
    "env X=1 mb secrets {v} X",
    "timeout 60 mb secrets {v} X",
    "sudo mb secrets {v} X",
    "uv run --project apps/cli mb secrets {v} X",
    "/opt/metrics-book/bin/mb secrets {v} X",
]
# What the core repository's rules catch.
CORE_LINES = [
    *WRAPPED_LINES,
    "mb secrets {v} X",
    "cd x && mb secrets {v} X",
    "op read x | mb secrets {v} X",
    "mb secrets {v} X < key.json",
    "uv run mb secrets {v} X",
]
# The same, as the argv Codex's execpolicy sees (it splits a shell line itself).
ARGVS = [
    ["mb", "secrets", "{v}", "X"],
    ["mb", "--json", "secrets", "{v}", "X"],
    ["uv", "run", "mb", "secrets", "{v}", "X"],
    ["uv", "run", "mb", "--json", "secrets", "{v}", "X"],
    ["uv", "run", "--quiet", "mb", "secrets", "{v}", "X"],
    ["uv", "run", "-q", "mb", "--json", "secrets", "{v}", "X"],
    ["python", "-m", "metrics_book", "secrets", "{v}", "X"],
    ["python3", "-m", "metrics_book", "secrets", "{v}", "X"],
    ["uv", "run", "python", "-m", "metrics_book", "secrets", "{v}", "X"],
    [".venv/bin/mb", "secrets", "{v}", "X"],
    ["exec", ".venv/bin/mb", "--json", "secrets", "{v}", "X"],
    ["xargs", "./.venv/bin/mb", "--json", "secrets", "{v}", "X"],
    ["./.venv/bin/mb", "--json", "secrets", "{v}", "X"],
    *(
        [prefix, *argv]
        for prefix in ("exec", "nohup", "nice", "command", "time", "xargs")
        for argv in (
            ["mb", "secrets", "{v}", "X"],
            ["mb", "--json", "secrets", "{v}", "X"],
            ["uv", "run", "mb", "secrets", "{v}", "X"],
            ["uv", "run", "mb", "--json", "secrets", "{v}", "X"],
        )
    ),
]
CODEX_VERSION = re.compile(r"Codex CLI (\d+\.\d+\.\d+)")


def claude_matches(rule: str, line: str) -> bool:
    """Claude Code's rule matching as its permission docs give it: `*` matches any
    run of characters, spaces included, and a line joined with `&&`, `||`, `;`, `|`,
    `&` or a newline is matched part by part."""
    glob = rule.removeprefix("Bash(").removesuffix(")")
    pattern = re.compile(".*".join(map(re.escape, glob.split("*"))), re.DOTALL)
    parts = [line, *re.split(r"&&|\|\||;|\||&|\n", line)]
    return any(pattern.fullmatch(part.strip()) for part in parts)


@pytest.mark.parametrize("path", CLAUDE[1:])
@pytest.mark.parametrize("verb", ASKED)
@pytest.mark.parametrize("line", [*LINES, *ASKED_ONLY_LINES])
def test_claude_code_asks_for_every_way_an_agent_would_type_the_command(
    repo_root: Path, path: str, verb: str, line: str
) -> None:
    ask = json.loads((repo_root / path).read_text())["permissions"]["ask"]
    command = line.format(v=verb)

    assert [rule for rule in ask if claude_matches(rule, command)], command


@pytest.mark.parametrize("verb", ASKED)
@pytest.mark.parametrize("line", CORE_LINES)
def test_the_core_repository_asks_for_a_direct_call(
    repo_root: Path, verb: str, line: str
) -> None:
    ask = json.loads((repo_root / CLAUDE[0]).read_text())["permissions"]["ask"]
    command = line.format(v=verb)

    assert [rule for rule in ask if claude_matches(rule, command)], command


@pytest.mark.parametrize("path", CLAUDE)
@pytest.mark.parametrize("verb", OPEN)
@pytest.mark.parametrize("line", LINES)
def test_claude_code_does_not_ask_for_the_read_only_commands(
    repo_root: Path, path: str, verb: str, line: str
) -> None:
    ask = json.loads((repo_root / path).read_text())["permissions"]["ask"]
    command = line.format(v=verb)

    assert not [rule for rule in ask if claude_matches(rule, command)], command


SCRIPTS = [
    "python3 - <<'X'\nprint('mb secrets: dry-run')\nX",
    'git commit -m "Let mb list secrets, and run the check"',
    "rg -n 'mb access people create' docs",
    "ssh host 'cat mb.log | grep secrets; date; ./run.sh'",
]


@pytest.mark.parametrize("path", CLAUDE)
@pytest.mark.parametrize("command", SCRIPTS)
def test_claude_code_does_not_ask_for_a_command_that_only_mentions_mb(
    repo_root: Path, path: str, command: str
) -> None:
    """Rules that began with `*` asked about 702 commands in three weeks, and at
    most 87 of them called `mb`. A prompt a person always accepts guards nothing."""
    ask = json.loads((repo_root / path).read_text())["permissions"]["ask"]

    assert not [rule for rule in ask if claude_matches(rule, command)], command


@pytest.mark.parametrize("path", CLAUDE)
def test_no_bash_rule_uses_brace_alternation(repo_root: Path, path: str) -> None:
    """Claude Code reads `{` in a rule literally, so a rule written with braces
    matches nothing it looks as if it matches."""
    permissions = json.loads((repo_root / path).read_text())["permissions"]

    braced = [
        rule
        for rules in permissions.values()
        for rule in rules
        if rule.startswith("Bash(") and "{" in rule
    ]
    assert braced == []


def test_every_project_copy_of_the_ask_rules_is_the_cores_plus_the_wide_globs(
    repo_root: Path,
) -> None:
    core, *copies = (
        json.loads((repo_root / path).read_text())["permissions"]["ask"]
        for path in CLAUDE
    )

    assert copies == [core + WIDE_GLOBS, core + WIDE_GLOBS]


@pytest.mark.parametrize("path", CLAUDE[1:])
def test_a_project_asks_before_a_handler_test_runs(repo_root: Path, path: str) -> None:
    ask = json.loads((repo_root / path).read_text())["permissions"]["ask"]
    for line in (
        "mb actions test",
        "mb actions test add_task",
        "uv run mb --json actions test add_task",
        ".venv/bin/mb actions test add_task",
        "uv run --project . mb actions test add_task",
        "python3 -m metrics_book actions test add_task",
    ):
        assert [rule for rule in ask if claude_matches(rule, line)], line
    typed = 'mb actions run add_note --field text="latest"'
    assert not [rule for rule in ask if claude_matches(rule, typed)]


def pinned(repo_root: Path) -> str:
    """The Codex CLI version the spec's Versions table pins."""
    spec = (repo_root / "docs/specs/2026-10-25-open-data-stack.md").read_text()
    found = CODEX_VERSION.search(spec)
    assert found, "the spec's Versions table pins no Codex CLI"
    return found.group(1)


def install_command(repo_root: Path) -> str:
    return f"npm install -g @openai/codex@{pinned(repo_root)}"


def test_the_spec_pins_the_codex_cli_with_its_install_command(
    repo_root: Path,
) -> None:
    assert re.fullmatch(r"\d+\.\d+\.\d+", pinned(repo_root))
    assert install_command(repo_root).startswith("npm install -g @openai/codex@")


@cache
def check_codex_version(repo_root: Path, codex: str) -> None:
    version = subprocess.run(
        [codex, "--version"],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=True,
    ).stdout
    if pinned(repo_root) not in version:
        pytest.fail(
            f"codex is {version.strip()}, the spec pins {pinned(repo_root)}; "
            f"run: {install_command(repo_root)}"
        )


def decision(repo_root: Path, rules: str, argv: list[str]) -> str | None:
    """What `codex execpolicy check` decides for argv, or None for no rule."""
    codex = shutil.which("codex")
    if codex is None:
        pytest.fail(f"codex is not installed; run: {install_command(repo_root)}")
    check_codex_version(repo_root, codex)
    checked = subprocess.run(
        [codex, "execpolicy", "check", "--rules", str(repo_root / rules), "--", *argv],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        check=True,
    )
    matched = json.loads(checked.stdout)["matchedRules"]
    decisions = {each["prefixRuleMatch"]["decision"] for each in matched}
    # forbidden is stricter than prompt, which is stricter than allow.
    return next((d for d in ("forbidden", "prompt", "allow") if d in decisions), None)


@pytest.mark.parametrize("path", CODEX)
@pytest.mark.parametrize("verb", ASKED)
@pytest.mark.parametrize("argv", ARGVS)
def test_codex_prompts_for_every_way_an_agent_would_type_the_command(
    repo_root: Path, path: str, verb: str, argv: list[str]
) -> None:
    command = [each.format(v=verb) for each in argv]

    assert decision(repo_root, path, command) == "prompt", command


@pytest.mark.parametrize("path", CODEX)
@pytest.mark.parametrize("verb", OPEN)
@pytest.mark.parametrize("argv", ARGVS)
def test_codex_does_not_prompt_for_the_read_only_commands(
    repo_root: Path, path: str, verb: str, argv: list[str]
) -> None:
    command = [each.format(v=verb) for each in argv]

    assert decision(repo_root, path, command) is None, command


# What Codex hands its policy for a shell line it cannot split into plain commands,
# which is any line with a redirection: the wrapper and the whole script, so a
# rule on `mb secrets set` never sees it. Measured by running the codex CLI against
# a stand-in model, where `mb secrets set X < key.json` ran without asking.
UNSPLIT_LINES = [
    "mb secrets {v} X < key.json",
    "mb secrets {v} X <<< value",
    "mb secrets {v} X > out.txt",
    "mb secrets {v} X 2>&1",
]
PROGRAMS = [
    "bash",
    "zsh",
    "sh",
    "/bin/bash",
    "/bin/zsh",
    "/bin/sh",
    "/usr/bin/bash",
    "/usr/bin/zsh",
    "/opt/homebrew/bin/bash",
    "/opt/homebrew/bin/zsh",
    "/usr/local/bin/bash",
    "/usr/local/bin/zsh",
]
FLAGS = ["-c", "-lc", "--login", "-l", "-ec", "-xc", "-ic", "-cl"]
WRAPPERS = [
    *([program, flag] for program in PROGRAMS for flag in FLAGS),
    *(["/usr/bin/env", shell, "-lc"] for shell in ("bash", "zsh", "sh")),
]


@pytest.mark.parametrize("path", CODEX)
@pytest.mark.parametrize("verb", ASKED)
@pytest.mark.parametrize("line", UNSPLIT_LINES)
def test_codex_prompts_for_every_verb_in_a_shell_line_it_cannot_split(
    repo_root: Path, path: str, verb: str, line: str
) -> None:
    command = ["bash", "-lc", line.format(v=verb)]

    assert decision(repo_root, path, command) == "prompt", command


@pytest.mark.parametrize("path", CODEX)
@pytest.mark.parametrize("verb", ["set", "remove"])
@pytest.mark.parametrize("line", UNSPLIT_LINES[::3])
@pytest.mark.parametrize("wrapper", WRAPPERS)
def test_codex_prompts_whichever_shell_path_and_flag_wraps_the_line(
    repo_root: Path, path: str, verb: str, line: str, wrapper: list[str]
) -> None:
    command = [*wrapper, line.format(v=verb)]

    assert decision(repo_root, path, command) == "prompt", command


@pytest.mark.parametrize("path", CURSOR)
def test_cursor_allows_no_secrets_command_so_it_asks(
    repo_root: Path, path: str
) -> None:
    """Cursor's CLI asks for any shell command its allow list does not name, and its
    format has no ask list. Allowing none of these commands is the equivalent."""
    allow = json.loads((repo_root / path).read_text())["permissions"]["allow"]

    assert not [rule for rule in allow if "mb" in rule or "secrets" in rule]


def test_another_codex_version_fails_with_the_install_command(
    repo_root: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    stub = tmp_path / "codex"
    stub.write_text("#!/bin/sh\necho codex-cli 0.1.0\n")
    stub.chmod(0o755)
    monkeypatch.setenv("PATH", str(tmp_path))

    with pytest.raises(pytest.fail.Exception, match="npm install -g @openai/codex@"):
        decision(repo_root, CODEX[0], ["mb", "secrets", "run", "X"])


WRITE_COMMANDS = [
    "access people suspend X",
    "access people unsuspend X",
    "access assignments create",
    "access assignments edit X",
    "access assignments revoke X",
    "access invitations create",
    "access invitations revoke X",
    "access bootstrap",
    "access recover-admin",
    "curation edit X",
    "curation clear X",
    "login --scopes access:write",
    "login --scopes=ops:write",
    "login --scopes secrets:read",
    "login --url https://metrics.example.com --scopes secrets:read",
    "login --url https://metrics.example.com --scope access:write",
    "ops disk",
    "ops bench",
    "ops explain X",
    "ops restore-test",
    "ops refresh",
    "ops refresh --wait 5",
    "auth token",
    "sa keygen X",
    "sa revoke X",
    "sa api-key create X",
    "sa api-key revoke X",
    "connections revoke X",
]


def test_shipped_configs_guard_write_grants(repo_root: Path) -> None:
    for path in [*CLAUDE, *CURSOR]:
        permissions = json.loads((repo_root / path).read_text())["permissions"]
        assert "Read(~/.config/mb/**)" in permissions["deny"], path
    for path in [
        ".codex/config.toml",
        "apps/cli/src/metrics_book/assets/agent_configs/codex_config.toml",
    ]:
        config = tomllib.loads((repo_root / path).read_text())
        filesystem = config["permissions"][config["default_permissions"]]["filesystem"]
        assert filesystem["~/.config/mb"] == "deny"
    for command in WRITE_COMMANDS:
        for path in CLAUDE:
            ask = json.loads((repo_root / path).read_text())["permissions"]["ask"]
            for prefix in ["mb ", "uv run mb ", "mb --json "]:
                assert any(claude_matches(rule, prefix + command) for rule in ask)
        for path in CODEX:
            for prefix in [["mb"], ["uv", "run", "mb"], ["mb", "--json"]]:
                assert (
                    decision(repo_root, path, [*prefix, *command.split()]) == "prompt"
                )
    for path in CLAUDE:
        ask = json.loads((repo_root / path).read_text())["permissions"]["ask"]
        for spelling in (
            'mb ops "refresh" --json',
            'mb "ops" refresh',
            "mb ops refresh>out.json",
        ):
            assert any(claude_matches(rule, spelling) for rule in ask), spelling
    for path in CURSOR:
        assert json.loads((repo_root / path).read_text())["permissions"]["allow"] == []
    for command in [
        "access people list",
        "access assignments view X",
        "curation view X",
    ]:
        for path in CODEX:
            assert decision(repo_root, path, ["mb", *command.split()]) is None


@pytest.mark.parametrize("path", [*CLAUDE, *CURSOR])
def test_every_json_config_denies_reading_the_hosts_secret_files(
    repo_root: Path, path: str
) -> None:
    """`mb secrets provision` writes every production database password to a host
    file under /etc/metrics-book, so the whole folder is denied, age keys included."""
    deny = json.loads((repo_root / path).read_text())["permissions"]["deny"]
    slashes = "//" if path in CLAUDE else "/"

    assert f"Read({slashes}etc/metrics-book/**)" in deny, path


@pytest.mark.parametrize(
    "path",
    [
        ".codex/config.toml",
        "apps/cli/src/metrics_book/assets/agent_configs/codex_config.toml",
    ],
)
def test_codex_denies_reading_the_hosts_secret_files(
    repo_root: Path, path: str
) -> None:
    config = tomllib.loads((repo_root / path).read_text())
    filesystem = config["permissions"][config["default_permissions"]]["filesystem"]

    assert filesystem["/etc/metrics-book"] == "deny"


@pytest.mark.parametrize("path", CODEX)
@pytest.mark.parametrize("verb", ASKED)
@pytest.mark.parametrize("line", WRAPPED_LINES)
def test_codex_covers_secret_command_wrappers(
    repo_root: Path, path: str, verb: str, line: str
) -> None:
    command = line.format(v=verb).split()
    assert decision(repo_root, path, command) == (
        "forbidden" if command[0] == "env" else "prompt"
    )
