"""What keeps a secret value out of argv, transcripts, logs and files in the clear."""

import io
import json
import os
import re
import socket
import stat
import subprocess
import sys
import traceback
from pathlib import Path
from typing import Any
from unittest import mock

import pytest
import typer
import yaml
from cli_support import Repository
from secrets_support import (
    PROJECT_NAME,
    FakeClipboard,
    Mb,
    Start,
    Terminal,
    names_held,
    new_age_key,
)
from typer.testing import CliRunner, Result

from metrics_book.cli import app
from metrics_book.commands import secrets as secrets_command
from metrics_book.secrets import SecretsError, load_manifest
from metrics_book.secrets.hint import hint

NAME = "SOURCES__SHOPIFY__ACCESS_TOKEN"


@pytest.mark.parametrize(
    "name",
    [
        "BACKUP_AGE_IDENTITY",
        "RESTORE_DATABASE_URL",
        "RESTORE_ADMIN_DATABASE_URL",
        "RESTORE_REQUEST_DATABASE_URL",
    ],
)
def test_project_cannot_redeclare_restore_credentials(project: Path, name: str) -> None:
    from metrics_book.checks.project_files import main

    result = manifest_cli(project, name, "check")
    assert result.returncode == 1 and "the core declares " + name in result.stdout
    with pytest.raises(SecretsError, match="the core declares " + name):
        load_manifest(project)
    assert main([str(project / "secrets.yml")]) == 1


def test_project_cannot_shadow_the_restore_job(project: Path) -> None:
    from metrics_book.checks.project_files import main

    jobs = project / "jobs"
    jobs.mkdir()
    shadow = jobs / "restore_test.py"
    shadow.write_text("raise RuntimeError('project restore executed')\n")
    assert main([str(shadow)]) == 1


def test_mb_check_refuses_project_restore_job(project: Path) -> None:
    repository = Repository(project)
    repository.commit()
    jobs = project / "jobs"
    jobs.mkdir()
    (jobs / "restore_test.py").write_text(
        "raise RuntimeError('project restore executed')\n"
    )
    repository.git("add", "jobs/restore_test.py")
    result = CliRunner().invoke(app, ["check", "--staged", "--json"])
    assert result.exit_code == 1, result.output
    assert "restore_job_reserved" in result.stdout


def test_old_project_passes_with_unconfigured_restore(project: Path, mb: Mb) -> None:
    from metrics_book.checks.project_files import main

    assert main([str(project / "stack.yml")]) == 0
    result = mb("check", "--json")
    assert result.exit_code == 1  # The fixture has other required secrets unset.
    missing = json.loads(result.stdout)["restore_missing"]
    assert {entry["name"] for entry in missing} == {
        "BACKUP_AGE_IDENTITY",
        "RESTORE_DATABASE_URL",
        "RESTORE_ADMIN_DATABASE_URL",
        "RESTORE_REQUEST_DATABASE_URL",
    }
    assert "restore test needs" in json.dumps(missing)


@pytest.mark.parametrize("provider", ["env", "sops", "infisical"])
def test_restore_entrypoint_receives_its_own_secrets(
    provider: str, project: Path, keys_dir: Path, entrypoint: Start
) -> None:
    values = {
        name: "synthetic-restore-" + name.lower()
        for name in (
            "BACKUP_AGE_IDENTITY",
            "RESTORE_DATABASE_URL",
            "RESTORE_ADMIN_DATABASE_URL",
            "RESTORE_REQUEST_DATABASE_URL",
        )
    }
    started = entrypoint(
        "restore",
        "--",
        sys.executable,
        "-c",
        "import os; assert all(os.environ.get(n)=='synthetic-restore-'+n.lower() "
        "for n in " + repr(tuple(values)) + "); print('restore-secrets-received')",
        MB_SECRETS_PROVIDER=provider,
        PROJECT_ROOT=str(project),
        SOPS_AGE_KEY_FILE=str(project / "missing-provider-key"),
        **values,
    )
    assert started.returncode == 0, started.stderr
    assert started.stdout == "restore-secrets-received\n"


def test_restore_folder_is_encrypted_only_to_the_host_operator(
    project: Path, keys_dir: Path, mb: Mb, terminal: Terminal
) -> None:
    rules = yaml.safe_load((project / "secrets/.sops.yaml").read_text())[
        "creation_rules"
    ]
    document = json.loads(mb("init", "--json").stdout)
    assert "restore" not in {key["owner"] for key in document["keys"]}
    operator = next(key for key in document["keys"] if key["owner"] == "operator")
    restore_rule = next(rule for rule in rules if "restore" in rule["path_regex"])
    assert restore_rule["age"] == operator["public_key"]
    assert not (keys_dir / "restore.key").exists()
    result = mb("set", "BACKUP_AGE_IDENTITY", "--container", "restore", "--json")
    assert result.exit_code == 0, result.output
    assert names_held(project, "restore") == {"BACKUP_AGE_IDENTITY"}


TRANSPORT_NAMES = (
    "SSLKEYLOGFILE",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "sslkeylogfile",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
)


def manifest_cli(
    project: Path, name: str, command: str
) -> subprocess.CompletedProcess[str]:
    repository = None
    if command == "check":
        repository = Repository(project)
        repository.commit()
    (project / "secrets.yml").write_text(
        yaml.safe_dump(
            [
                {
                    "name": name,
                    "used_by": ["jobs"],
                    "description": "Synthetic test input",
                    "required": False,
                    "rotate_days": 90,
                }
            ]
        )
    )
    arguments = ["secrets", "list", "--json"]
    if repository is not None:
        repository.git("add", "secrets.yml")
        stack = project / "stack.yml"
        stack.write_text(stack.read_text().replace("off: []", "off: [yamllint]"))
        arguments = ["check", "--staged", "--json"]
    return subprocess.run(
        [str(Path(sys.executable).with_name("mb")), *arguments],
        cwd=project,
        capture_output=True,
        text=True,
        check=False,
    )


@pytest.mark.parametrize("name", TRANSPORT_NAMES)
@pytest.mark.parametrize("command", ["secrets", "check"])
def test_transport_names_have_actionable_cli_refusals(
    project: Path, name: str, command: str
) -> None:
    result = manifest_cli(project, name, command)
    assert result.returncode == 1
    assert result.stderr == ""
    document = json.loads(result.stdout)
    (refusal,) = document["refusals"]
    assert refusal["code"] == "secrets.refused"
    assert refusal["field"] == "secrets.yml[0].name"
    assert refusal["value"] is None
    assert name in refusal["rule"]
    assert "Remove this entry" in refusal["suggestion"]


@pytest.mark.parametrize("suffix", ["PRIVATE_KEY", "CREDENTIALS_JSON"])
@pytest.mark.parametrize("command", ["secrets", "check"])
def test_reader_shaped_names_are_core_owned(
    project: Path, suffix: str, command: str
) -> None:
    from metrics_book.secrets.manifest import read_entries

    result = manifest_cli(project, f"WAREHOUSE_ACME_READER_{suffix}", command)
    assert result.returncode == 1
    (refusal,) = json.loads(result.stdout)["refusals"]
    assert refusal["code"] == "secrets.refused"
    assert refusal["field"] == "secrets.yml[0].name"
    assert refusal["value"] is None
    assert "core.yml" in refusal["rule"]
    assert "Remove this entry" in refusal["suggestion"]
    path = project / "secrets.yml"
    path.write_text(path.read_text().replace("jobs", "anfra"))
    with pytest.raises(
        SecretsError, match=re.escape("reader credential names belong to core.yml")
    ):
        read_entries(path)
    assert read_entries(project / "secrets.yml", core=True)[0].core


@pytest.mark.parametrize("prefix", ["LD_PRELOAD", "PYTHONPATH"])
@pytest.mark.parametrize("command", ["secrets", "check"])
def test_a_value_pasted_into_a_reserved_name_is_never_echoed(
    project: Path, prefix: str, command: str
) -> None:
    pasted = "synthetic-pasted-value-8d21"
    result = manifest_cli(project, f"{prefix}={pasted}", command)
    assert result.returncode == 1
    document = json.loads(result.stdout)
    assert pasted not in result.stdout + result.stderr
    assert pasted not in json.dumps(document)
    assert "field name" in result.stdout
    (refusal,) = document["refusals"]
    assert refusal["field"] == "secrets.yml[0].name"
    assert refusal["value"] is None
    assert refusal["suggestion"]


@pytest.mark.parametrize(
    "name,pattern", [("LD_PRELOAD", "LD_*"), ("PYTHONPATH", "PYTHON*")]
)
@pytest.mark.parametrize("command", ["secrets", "check"])
def test_a_reserved_pattern_refusal_never_quotes_the_submitted_name(
    project: Path, name: str, pattern: str, command: str
) -> None:
    result = manifest_cli(project, name, command)
    assert result.returncode == 1
    assert name not in result.stdout + result.stderr
    refusal = json.loads(result.stdout)["refusals"][0]
    assert pattern in refusal["rule"]
    assert refusal["field"] == "secrets.yml[0].name"


@pytest.mark.parametrize("provider", ["env", "sops"])
def test_entrypoint_removes_inherited_transport_variables(
    provider: str, entrypoint: Start, keys_dir: Path, project: Path
) -> None:
    script = (
        "import os; print(any(name in os.environ for name in "
        + repr(TRANSPORT_NAMES)
        + "))"
    )
    result = entrypoint(
        "jobs",
        "--",
        sys.executable,
        "-c",
        script,
        MB_SECRETS_PROVIDER=provider,
        PROJECT_ROOT=str(project),
        SOPS_AGE_KEY_FILE=str(keys_dir / "jobs.key"),
        **dict.fromkeys(TRANSPORT_NAMES, "synthetic-transport-setting"),
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout == "False\n"


def test_sops_cannot_restore_transport_variables_from_an_old_encrypted_file(
    entrypoint: Start, keys_dir: Path, project: Path
) -> None:
    from metrics_book.secrets.providers import SopsProvider

    provider = SopsProvider(project, keys_dir / "jobs.key")
    for name in TRANSPORT_NAMES:
        provider.set("jobs", name, "synthetic-transport-setting")
    result = entrypoint(
        "jobs",
        "--",
        sys.executable,
        "-c",
        "import os; print(any(name in os.environ for name in "
        + repr(TRANSPORT_NAMES)
        + "))",
        MB_SECRETS_PROVIDER="sops",
        PROJECT_ROOT=str(project),
        SOPS_AGE_KEY_FILE=str(keys_dir / "jobs.key"),
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout == "False\n"


def files_holding(root: Path, value: str) -> list[Path]:
    return [
        path
        for path in root.rglob("*")
        if path.is_file() and value.encode() in path.read_bytes()
    ]


def mode(path: Path) -> int:
    return stat.S_IMODE(path.stat().st_mode)


def test_init_leaves_every_key_readable_by_its_owner_alone(
    project: Path, mb: Mb
) -> None:
    document = json.loads(mb("init", "--json").stdout)

    assert mode(Path(document["keys_dir"])) == 0o700
    assert {key["owner"] for key in document["keys"]} == {
        "api",
        "jobs",
        "serve_init",
        "anfra",
        "operator",
    }
    assert [mode(Path(key["file"])) for key in document["keys"]] == [0o400] * 5


def test_init_refuses_a_keys_dir_inside_the_project(project: Path, mb: Mb) -> None:
    result = mb("init", "--keys-dir", "./keys")

    assert result.exit_code == 1
    assert "inside the project" in result.output
    assert f"~/.config/metrics-book/age/{PROJECT_NAME}" in result.output
    assert not (project / "keys").exists()
    assert not (project / "secrets" / ".sops.yaml").exists()


@pytest.mark.parametrize("git", ["directory", "file"])
def test_init_refuses_a_keys_dir_inside_any_git_work_tree(
    tree: Path, project: Path, mb: Mb, git: str
) -> None:
    # A worktree or a submodule has a .git file where a clone has a directory.
    dotfiles = tree / "dotfiles"
    dotfiles.mkdir()
    if git == "directory":
        (dotfiles / ".git").mkdir()
    else:
        (dotfiles / ".git").write_text("gitdir: /elsewhere\n")

    result = mb("init", "--keys-dir", str(dotfiles / "age" / "shop"))

    assert result.exit_code == 1
    assert f"inside the git work tree {dotfiles}" in result.output
    assert not (dotfiles / "age").exists()


def test_a_value_set_for_jobs_is_listed_as_set_and_no_file_holds_it_in_the_clear(
    tree: Path,
    keys_dir: Path,
    mb: Mb,
    terminal: Terminal,
) -> None:
    result = mb("set", NAME)

    assert result.exit_code == 0, result.output
    listed = json.loads(mb("list", "--json").stdout)
    [entry] = [each for each in listed["containers"]["jobs"] if each["name"] == NAME]
    assert isinstance(entry.pop("position"), int)
    assert entry == {"name": NAME, "set": True, "required": True}
    assert (tree / "shop" / "secrets" / "jobs.enc.yaml").is_file()
    assert files_holding(tree, terminal.value) == []


@pytest.mark.parametrize(
    "arguments",
    [
        [NAME, "{value}"],
        [NAME, "--value={value}"],
        [NAME, "--value", "{value}"],
        ["{value}"],
        [f"{NAME}={{value}}"],
        [NAME, "--container", "{value}"],
    ],
)
def test_set_refuses_a_value_on_the_command_line_without_repeating_it(
    keys_dir: Path, project: Path, mb: Mb, terminal: Terminal, arguments: list[str]
) -> None:
    result = mb(
        "set", *(argument.format(value=terminal.value) for argument in arguments)
    )

    assert result.exit_code == 2
    assert terminal.value not in result.output
    assert terminal.prompts == []
    assert names_held(project, "jobs") == set()


class NeverRead(io.BytesIO):
    """A stdin that fails the test if anything reads it."""

    def read(self, size: int | None = -1) -> bytes:
        raise AssertionError("set read stdin")

    read1 = readline = readinto = peek = read  # type: ignore[assignment]


class StreamRunner(CliRunner):
    """typer's runner takes bytes for stdin; this one takes the stream itself."""

    def invoke(  # type: ignore[override]
        self, app: typer.Typer, args: list[str], input: io.BytesIO, **named: Any
    ) -> Result:
        with mock.patch("typer.testing.make_input_stream", lambda *_: input):
            return super().invoke(app, args, input=b"", **named)


PIPED_VALUE = "shpat_" + "cd34" * 8
LIMIT = 64 * 1024


class Reads(io.BytesIO):
    """A stdin that records how much each read asked for."""

    def __init__(self, body: bytes) -> None:
        super().__init__(body)
        self.asked: list[int | None] = []

    def read(self, size: int | None = -1) -> bytes:
        self.asked.append(size)
        return super().read(size)


def set_from(stdin: io.BytesIO, *options: str) -> Result:
    return StreamRunner().invoke(
        app, ["secrets", "set", NAME, "--json", *options], input=stdin
    )


@pytest.fixture
def no_prompt(monkeypatch: pytest.MonkeyPatch) -> None:
    def prompt(_: str) -> str:
        raise AssertionError("set prompted")

    monkeypatch.setattr(secrets_command, "read_secret", prompt)


def test_piped_stdin_sets_the_value_and_drops_the_trailing_newline(
    keys_dir: Path, project: Path, no_prompt: None, tree: Path
) -> None:
    """Replaces test_set_without_a_terminal_opens_the_entry_page_and_never_reads_stdin:
    with no terminal, set reads stdin to its end, as gh secret set does."""
    result = set_from(io.BytesIO(PIPED_VALUE.encode() + b"\r\n\n"))

    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["hint"] == hint(PIPED_VALUE)
    assert names_held(project, "jobs") == {NAME}
    assert PIPED_VALUE not in result.output
    assert files_holding(tree, PIPED_VALUE) == []


def test_a_value_with_an_inner_newline_is_kept_whole(
    keys_dir: Path, project: Path, no_prompt: None
) -> None:
    body = "line one\nline two" * 3

    result = set_from(io.BytesIO(body.encode() + b"\n"))

    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["hint"] == hint(body)


@pytest.mark.parametrize("route", ["stdin", "terminal", "clipboard"])
def test_set_never_opens_a_listening_socket_on_any_route(
    keys_dir: Path,
    project: Path,
    clipboard: FakeClipboard,
    terminal: Terminal,
    monkeypatch: pytest.MonkeyPatch,
    route: str,
) -> None:
    def forbidden(*_: object, **__: object) -> None:
        raise AssertionError("set opened a socket to listen on")

    monkeypatch.setattr(socket.socket, "bind", forbidden)
    monkeypatch.setattr(socket.socket, "listen", forbidden)
    clipboard.text = PIPED_VALUE
    if route == "stdin":
        monkeypatch.setattr(secrets_command, "stdin_is_terminal", lambda: False)

    result = set_from(
        io.BytesIO(PIPED_VALUE.encode()),
        *(["--from-clipboard"] if route == "clipboard" else []),
    )

    assert result.exit_code == 0, result.output
    assert names_held(project, "jobs") == {NAME}


@pytest.mark.parametrize("body", [b"", b"\n", b"\r\n\r\n"])
def test_empty_stdin_is_refused_with_a_suggestion_and_nothing_written(
    keys_dir: Path, project: Path, no_prompt: None, body: bytes
) -> None:
    result = set_from(io.BytesIO(body))

    refusal = json.loads(result.stdout)["refusals"][0]
    assert result.exit_code == 2
    assert refusal["code"] == "secrets.empty_value"
    assert "--from-clipboard" in refusal["suggestion"]
    assert names_held(project, "jobs") == set()


def test_a_stream_that_runs_on_is_refused_after_one_more_byte_is_read(
    keys_dir: Path, project: Path, no_prompt: None
) -> None:
    body = PIPED_VALUE.encode() * (2 * LIMIT // len(PIPED_VALUE))
    stdin = Reads(body)

    result = set_from(stdin)

    refusal = json.loads(result.stdout)["refusals"][0]
    assert result.exit_code == 1
    assert refusal["code"] == "secrets.value_too_large"
    assert refusal["value"] == LIMIT + 4
    assert refusal["rule"] == (
        f"The value on stdin may be at most {LIMIT:,} bytes; reading stopped at "
        f"{LIMIT + 4}, so nothing was written."
    )
    assert refusal["suggestion"]
    assert stdin.asked == [LIMIT + 3, 1]
    assert PIPED_VALUE not in result.output
    assert names_held(project, "jobs") == set()


def test_a_value_over_the_limit_after_the_trailing_newline_is_refused(
    keys_dir: Path, project: Path, no_prompt: None
) -> None:
    body = (PIPED_VALUE.encode() * (LIMIT // len(PIPED_VALUE) + 1))[: LIMIT + 1]
    result = set_from(io.BytesIO(body + b"\n"))

    refusal = json.loads(result.stdout)["refusals"][0]
    assert result.exit_code == 1
    assert refusal["code"] == "secrets.value_too_large"
    assert refusal["value"] == LIMIT + 1
    assert refusal["rule"] == (
        f"The value on stdin is {LIMIT + 1} bytes; at most {LIMIT:,}, so nothing "
        "was written."
    )
    assert PIPED_VALUE not in result.output
    assert names_held(project, "jobs") == set()


def test_input_that_continues_past_a_full_read_is_never_cut_short(
    keys_dir: Path, project: Path, no_prompt: None
) -> None:
    """64 KiB and a line break fit the first read; more after them must refuse,
    not be dropped."""
    result = set_from(io.BytesIO(b"a" * LIMIT + b"\r\nmore"))

    assert result.exit_code == 1
    assert json.loads(result.stdout)["refusals"][0]["code"] == "secrets.value_too_large"
    assert names_held(project, "jobs") == set()


def test_stdin_that_is_not_utf8_is_refused_and_no_byte_of_it_is_repeated(
    keys_dir: Path, project: Path, no_prompt: None
) -> None:
    result = set_from(io.BytesIO(b"\xff" + PIPED_VALUE.encode()))

    refusal = json.loads(result.stdout)["refusals"][0]
    assert result.exit_code == 1
    assert refusal["code"] == "secrets.format_mismatch"
    assert PIPED_VALUE not in result.output
    assert names_held(project, "jobs") == set()


@pytest.mark.parametrize("source", ["terminal", "stdin", "clipboard"])
def test_a_format_mismatch_is_refused_on_every_route_without_being_repeated(
    keys_dir: Path,
    project: Path,
    terminal: Terminal,
    clipboard: FakeClipboard,
    monkeypatch: pytest.MonkeyPatch,
    source: str,
) -> None:
    """Rule 13 keeps this check: the format rule holds whichever way a value comes."""
    (project / "secrets.yml").write_text(
        f"- name: {NAME}\n  used_by: [jobs]\n  description: x\n  required: true\n"
        "  rotate_days: 180\n  format: ^shpat_[0-9a-f]{32}$\n"
    )
    wrong = "shpat_not_hex_but_long_enough_0000"
    options = []
    monkeypatch.setattr(
        secrets_command, "stdin_is_terminal", lambda: source == "terminal"
    )
    terminal.value = wrong
    clipboard.text = wrong
    if source == "clipboard":
        options.append("--from-clipboard")

    result = set_from(io.BytesIO(wrong.encode() + b"\n"), *options)

    refusal = json.loads(result.stdout)["refusals"][0]
    assert result.exit_code == 1
    assert refusal["code"] == "secrets.format_mismatch"
    assert wrong not in result.output
    assert names_held(project, "jobs") == set()
    assert (terminal.prompts != []) == (source == "terminal")


def test_a_value_that_fits_but_is_followed_by_more_input_says_so(
    keys_dir: Path, project: Path, no_prompt: None
) -> None:
    result = set_from(io.BytesIO(b"a" * LIMIT + b"\r\n\r\n" + b"more"))

    refusal = json.loads(result.stdout)["refusals"][0]
    assert result.exit_code == 1
    assert refusal["code"] == "secrets.value_too_large"
    assert refusal["value"] == LIMIT
    assert refusal["rule"] == (
        f"The value on stdin is {LIMIT} bytes, within the {LIMIT:,} limit, and "
        "more input followed, so nothing was written."
    )
    assert names_held(project, "jobs") == set()


@pytest.mark.parametrize("ending", [b"", b"\n", b"\r\n"])
def test_a_value_of_exactly_64_kib_is_taken_with_or_without_a_line_break(
    keys_dir: Path, project: Path, no_prompt: None, ending: bytes
) -> None:
    body = b"a" * LIMIT

    result = set_from(io.BytesIO(body + ending))

    assert result.exit_code == 0, result.output
    assert json.loads(result.stdout)["hint"] == hint(body.decode())
    assert names_held(project, "jobs") == {NAME}


def test_with_a_terminal_attached_the_prompt_is_used_and_stdin_is_not_read(
    keys_dir: Path, project: Path, terminal: Terminal
) -> None:
    result = set_from(NeverRead(b"on stdin"))

    assert result.exit_code == 0, result.output
    assert terminal.prompts == [f"Value for {NAME} (not shown): "]
    assert json.loads(result.stdout)["hint"] == hint(terminal.value)
    assert names_held(project, "jobs") == {NAME}


def decrypt(file: Path, key: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["sops", "decrypt", str(file)],
        capture_output=True,
        text=True,
        env={**os.environ, "SOPS_AGE_KEY_FILE": str(key)},
        check=False,
    )


def test_each_container_key_decrypts_its_own_file_and_no_other(
    keys_dir: Path, project: Path, mb: Mb, terminal: Terminal
) -> None:
    assert mb("set", "AUTH_SECRET").exit_code == 0
    api_file = project / "secrets" / "api.enc.yaml"

    assert decrypt(api_file, keys_dir / "jobs.key").returncode != 0
    assert decrypt(api_file, keys_dir / "serve_init.key").returncode != 0
    assert decrypt(api_file, keys_dir / "anfra.key").returncode != 0
    for owner in ("api", "operator"):
        opened = decrypt(api_file, keys_dir / f"{owner}.key")
        assert opened.returncode == 0, opened.stderr
        assert terminal.value in opened.stdout


def test_list_and_check_never_print_a_value(
    keys_dir: Path, mb: Mb, terminal: Terminal
) -> None:
    assert mb("set", "SOURCES__EXAMPLE__API_KEY").exit_code == 0

    for arguments in (["list"], ["list", "--json"], ["check"], ["check", "--json"]):
        assert terminal.value not in mb(*arguments).output


@pytest.mark.parametrize(
    ("field", "refusal"),
    [
        ("value", "item 1"),
        ("required", "line 6: a key is written once in a mapping"),
    ],
)
def test_a_value_pasted_into_secrets_yml_is_refused_without_being_quoted(
    project: Path, mb: Mb, field: str, refusal: str
) -> None:
    pasted = "sk-test-pasted-into-the-manifest-0b1d"
    (project / "secrets.yml").write_text(
        f"- name: SOURCES__EXAMPLE__API_KEY\n  used_by: [jobs]\n  description: x\n"
        f"  rotate_days: 90\n  required: true\n  {field}: {pasted}\n"
    )

    result = mb("list")

    assert result.exit_code == 1
    assert refusal in result.output
    assert pasted not in result.output


def test_a_manifest_that_is_only_a_pasted_value_is_refused_without_quoting_it(
    project: Path, mb: Mb
) -> None:
    pasted = "sk-test-pasted-into-the-manifest-0b1d"
    (project / "secrets.yml").write_text(f"{pasted}\n")

    result = mb("list")

    assert result.exit_code == 1
    assert "must be a list" in result.output
    assert pasted not in result.output


def test_a_manifest_yaml_cannot_parse_names_the_line_and_never_quotes_it(
    project: Path,
) -> None:
    pasted = "sk-test-pasted-into-the-manifest-0b1d"
    (project / "secrets.yml").write_text(
        f"- name: SOURCES__EXAMPLE__API_KEY\n  used_by: [jobs]\n  value: {pasted}: x\n"
    )

    with pytest.raises(SecretsError) as refused:
        load_manifest(project)

    error = refused.value
    assert str(error) == (
        f"{project / 'secrets.yml'}: line 3: mapping values are not allowed here"
    )
    assert error.__cause__ is None
    assert error.__context__ is None
    assert pasted not in "".join(traceback.format_exception(error))


def test_the_entrypoint_gives_the_command_its_secrets_and_prints_none(
    keys_dir: Path, project: Path, mb: Mb, terminal: Terminal, entrypoint: Start
) -> None:
    assert mb("set", NAME).exit_code == 0

    started = entrypoint(
        *("jobs", "--", "sh", "-c"),
        f'test "${NAME}" = "$EXPECTED" && printf "%s|" "$@"',
        *("zero", "it's", "a b", "$HOME", ""),
        MB_SECRETS_PROVIDER="sops",
        PROJECT_ROOT=str(project),
        SOPS_AGE_KEY_FILE=str(keys_dir / "jobs.key"),
        EXPECTED=terminal.value,
    )

    assert started.returncode == 0, started.stderr
    # Every argument arrives as it was given, quotes and dollar signs included.
    assert started.stdout == "it's|a b|$HOME||"
    assert terminal.value not in started.stdout + started.stderr


@pytest.mark.parametrize(
    "scenario",
    [
        "no key",
        "a stranger's key",
        "another container's key",
        "no encrypted file",
        "no provider",
        "an unknown provider",
    ],
)
def test_the_entrypoint_fails_closed_and_starts_nothing(
    tree: Path,
    keys_dir: Path,
    project: Path,
    mb: Mb,
    terminal: Terminal,
    entrypoint: Start,
    monkeypatch: pytest.MonkeyPatch,
    scenario: str,
) -> None:
    if scenario == "no encrypted file":
        # mb secrets init wrote it with no values; a deploy that lost it is broken.
        (project / "secrets" / "jobs.enc.yaml").unlink()
    else:
        assert mb("set", NAME).exit_code == 0
    monkeypatch.delenv("MB_SECRETS_PROVIDER", raising=False)
    # Each scenario breaks one thing in an otherwise working start.
    variables: dict[str, str | None] = {
        "MB_SECRETS_PROVIDER": "sops",
        "PROJECT_ROOT": str(project),
        "SOPS_AGE_KEY_FILE": str(keys_dir / "jobs.key"),
    }
    variables |= {
        "no key": {"SOPS_AGE_KEY_FILE": str(tree / "no_such.key")},
        "a stranger's key": {
            "SOPS_AGE_KEY_FILE": str(new_age_key(tree / "stranger.key"))
        },
        "another container's key": {"SOPS_AGE_KEY_FILE": str(keys_dir / "api.key")},
        "no encrypted file": {},
        "no provider": {"MB_SECRETS_PROVIDER": None},
        "an unknown provider": {"MB_SECRETS_PROVIDER": "vault"},
    }[scenario]
    marker = tree / "started"

    started = entrypoint(
        *("jobs", "--", "sh", "-c", 'touch "$1"', "sh", str(marker)),
        **{name: value for name, value in variables.items() if value is not None},
    )

    assert (project / "secrets" / "jobs.enc.yaml").exists() == (
        scenario != "no encrypted file"
    )
    assert started.returncode != 0
    assert not marker.exists()
    assert started.stdout == ""
    assert terminal.value not in started.stderr
