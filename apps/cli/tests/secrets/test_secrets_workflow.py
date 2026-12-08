"""set (stdin, the clipboard), show, copy, run, generate and check, with a person
and a clipboard played by the seams in conftest.py."""

import json
import os
import subprocess
from pathlib import Path

import pytest
from secrets_support import (
    FakeClipboard,
    Mb,
    Terminal,
    names_held,
)
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.commands import secrets as secrets_command
from metrics_book.project import load_project
from metrics_book.secrets import SecretSpec, provider_for
from metrics_book.secrets.clipboard import NoClipboardError, digest_of

NAME = "SOURCES__SHOPIFY__ACCESS_TOKEN"
SHORT = "SOURCES__KLAVIYO__KEY"
SIGNING = "DBT_ENV_SECRET_ALERT_SIGNING_KEY"
SHPAT = "shpat_" + "ab12" * 8
MANIFEST = f"""\
- name: {NAME}
  used_by: [jobs]
  description: Shopify Admin API token
  required: true
  rotate_days: 30
  how_to_get: https://admin.shopify.example/apps
  format: ^shpat_[0-9a-f]{{32}}$
- name: {SHORT}
  used_by: [jobs]
  description: Klaviyo private key
  required: false
  rotate_days: 365
  hint: none
- name: SOURCES__PIN__CODE
  used_by: [jobs]
  description: A four digit code
  required: false
  rotate_days: 365
  format: "[0-9]{{4}}"
- name: {SIGNING}
  used_by: [jobs]
  description: Signs alerts. Rotating it invalidates every open alert link.
  required: false
  rotate_days: 365
  generate: 16
"""
OLD = "2020-01-01T00:00:00+00:00"


@pytest.fixture
def workflow(project: Path, keys_dir: Path) -> Path:
    (project / "secrets.yml").write_text(MANIFEST)
    return project


def document(result: object) -> dict[str, object]:
    return json.loads(result.stdout)  # type: ignore[attr-defined]


def commit_all(project: Path, when: str) -> None:
    """A commit dated `when`, so the file's last change is a known day."""
    environment = {
        **os.environ,
        "GIT_CONFIG_GLOBAL": os.devnull,
        "GIT_AUTHOR_DATE": when,
        "GIT_COMMITTER_DATE": when,
    }
    for command in (
        ["init", "-q"],
        ["add", "."],
        *(["-c", "user.name=t", "-c", "user.email=t@t.t", "commit", "-qm", "x"],),
    ):
        subprocess.run(
            ["git", *command],
            cwd=project,
            env=environment,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=True,
        )


@pytest.mark.parametrize("source", ["terminal", "stdin", "clipboard"])
def test_a_value_that_breaks_the_format_is_refused_without_being_repeated(
    workflow: Path,
    clipboard: FakeClipboard,
    monkeypatch: pytest.MonkeyPatch,
    source: str,
) -> None:
    wrong = "shpat_not_hex_but_long_enough_0000"
    arguments = ["secrets", "set", NAME, "--json"]
    typed = b""
    monkeypatch.setattr(
        secrets_command, "stdin_is_terminal", lambda: source == "terminal"
    )
    if source == "terminal":
        monkeypatch.setattr(secrets_command, "read_secret", lambda _: wrong)
    elif source == "stdin":
        typed = wrong.encode() + b"\n"
    else:
        clipboard.text = wrong
        arguments.append("--from-clipboard")

    result = CliRunner().invoke(app, arguments, input=typed)

    assert result.exit_code == 1
    assert wrong not in result.output
    assert names_held(workflow, "jobs") == set()
    assert document(result)["refusals"][0]["code"] == "secrets.format_mismatch"  # type: ignore[index]
    # Cleared as soon as it is read, whether or not the value was taken.
    assert clipboard.text == ""


def test_from_clipboard_sets_the_value_and_clears_the_clipboard(
    workflow: Path, mb: Mb, clipboard: FakeClipboard
) -> None:
    clipboard.text = SHPAT + "\n"

    result = mb("set", NAME, "--from-clipboard", "--json")

    assert result.exit_code == 0, result.output
    assert clipboard.text == ""
    assert document(result)["hint"] == "shpat_…ab12 (38 characters)"
    assert SHPAT not in result.output


def test_copy_puts_the_value_on_the_clipboard_and_schedules_its_clearing(
    workflow: Path, mb: Mb, terminal: Terminal, clipboard: FakeClipboard
) -> None:
    terminal.value = SHPAT
    assert mb("set", NAME).exit_code == 0

    result = mb("copy", NAME, "--json")

    assert result.exit_code == 0, result.output
    assert (clipboard.text, clipboard.concealed) == (SHPAT, True)
    assert clipboard.scheduled == [digest_of(SHPAT)]
    assert document(result)["clears_after_seconds"] == 45
    assert SHPAT not in result.output


def test_copy_refuses_a_name_with_no_value_and_a_machine_with_no_clipboard(
    workflow: Path,
    mb: Mb,
    terminal: Terminal,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    unset = mb("copy", NAME, "--json")
    terminal.value = SHPAT
    assert mb("set", NAME).exit_code == 0

    def none() -> None:
        raise NoClipboardError("There is no clipboard over ssh.")

    monkeypatch.setattr(secrets_command, "open_clipboard", none)
    ssh = mb("copy", NAME, "--json")

    assert document(unset)["refusals"][0]["code"] == "secrets.not_set"  # type: ignore[index]
    assert document(ssh)["refusals"][0]["code"] == "secrets.no_clipboard"  # type: ignore[index]


def test_show_gives_the_hint_and_says_when_the_provider_records_no_date(
    workflow: Path, mb: Mb, terminal: Terminal
) -> None:
    terminal.value = SHPAT
    assert mb("set", NAME).exit_code == 0

    shown = document(mb("show", NAME, "--json"))

    assert shown["containers"] == [
        {
            "container": "jobs",
            "set": True,
            "hint": "shpat_…ab12 (38 characters)",
            "set_at": None,
            "due": None,
        }
    ]
    assert shown["set_dates"] == "no commit has changed this secrets file yet"


def test_show_dates_a_value_by_its_files_last_commit(
    workflow: Path, mb: Mb, terminal: Terminal
) -> None:
    terminal.value = SHPAT
    assert mb("set", NAME).exit_code == 0
    commit_all(workflow, OLD)

    row = document(mb("show", NAME, "--json"))["containers"][0]  # type: ignore[index]

    assert row["set_at"] == OLD
    assert row["due"] == "2020-01-31T00:00:00+00:00"


def test_a_name_marked_hint_none_shows_its_length_only(
    workflow: Path, mb: Mb, terminal: Terminal
) -> None:
    terminal.value = "k" * 40
    result = mb("set", SHORT, "--json")

    assert document(result)["hint"] == "40 characters"
    assert document(mb("show", SHORT, "--json"))["containers"][0]["hint"] == (  # type: ignore[index]
        "40 characters"
    )


def test_check_lists_a_name_past_its_rotation_as_a_warning(
    workflow: Path, mb: Mb, terminal: Terminal
) -> None:
    terminal.value = SHPAT
    assert mb("set", NAME).exit_code == 0
    commit_all(workflow, OLD)

    result = mb("check", "--json")

    assert [entry["name"] for entry in document(result)["overdue"]] == [NAME]  # type: ignore[attr-defined]
    assert "overdue (warning)  jobs  " + NAME in mb("check").output


def set_both(mb: Mb, terminal: Terminal, other: str = "x" * 24) -> None:
    terminal.value = SHPAT
    assert mb("set", NAME).exit_code == 0
    terminal.value = other
    assert mb("set", SHORT).exit_code == 0


def test_run_redacts_the_value_from_stdout_and_stderr(
    workflow: Path, mb: Mb, terminal: Terminal
) -> None:
    terminal.value = SHPAT
    assert mb("set", NAME).exit_code == 0

    printed = f'echo "token ${NAME}"; echo "${NAME}" >&2'
    result = mb("run", "--only", NAME, "--json", "--", "sh", "-c", printed)

    assert result.exit_code == 0, result.output
    assert document(result)["stdout"] == "token [redacted]\n"
    assert document(result)["stderr"] == "[redacted]\n"
    assert SHPAT not in result.output
    plain = mb("run", "--only", NAME, "--", "sh", "-c", printed)
    assert SHPAT not in plain.output
    assert "[redacted]" in plain.output


def test_run_gives_the_command_only_the_names_asked_for(
    workflow: Path, mb: Mb, terminal: Terminal, monkeypatch: pytest.MonkeyPatch
) -> None:
    set_both(mb, terminal)
    monkeypatch.setenv("FROM_THE_PARENT", "1")
    probe = f'echo "${{{SHORT}-unset}} ${{FROM_THE_PARENT-unset}} ${{HOME+home}}"'

    result = mb("run", "--only", NAME, "--json", "--", "sh", "-c", probe)

    assert document(result)["stdout"] == "unset unset home\n"


def test_run_passes_the_commands_exit_code_through_and_mbs_own_refusals_apart(
    workflow: Path, mb: Mb, terminal: Terminal
) -> None:
    terminal.value = SHPAT
    assert mb("set", NAME).exit_code == 0

    ran = mb("run", "--only", NAME, "--json", "--", "sh", "-c", "exit 7")
    refused = mb("run", "--only", NAME, "--json", "--", "no-such-command-here")

    assert ran.exit_code == 7
    assert (document(ran)["ok"], document(ran)["refusals"]) == (True, [])
    assert document(ran)["exit_code"] == 7
    assert refused.exit_code == 1
    assert document(refused)["refusals"][0]["code"] == "secrets.run_failed"  # type: ignore[index]


@pytest.mark.parametrize(
    ("only", "exit_code", "code"),
    [
        ("AUTH_SECRET", 1, "secrets.core_name"),
        ("DATABASE_URL", 1, "secrets.core_name"),
        ("NO_SUCH_NAME", 2, "secrets.unknown_name"),
        (NAME, 1, "secrets.not_set"),
        (f"{NAME},AUTH_SECRET", 1, "secrets.core_name"),
        (",", 2, "usage.conflict"),
    ],
)
def test_run_refuses_core_names_unknown_names_and_names_with_no_value(
    workflow: Path, mb: Mb, only: str, exit_code: int, code: str
) -> None:
    result = mb("run", "--only", only, "--json", "--", "true")

    assert result.exit_code == exit_code
    assert document(result)["refusals"][0]["code"] == code  # type: ignore[index]


def test_generate_writes_a_random_value_from_the_secrets_module(
    workflow: Path, mb: Mb, monkeypatch: pytest.MonkeyPatch
) -> None:
    asked: list[int] = []

    def token_hex(size: int) -> str:
        asked.append(size)
        return "cd" * size

    monkeypatch.setattr(secrets_command, "token_hex", token_hex)

    result = mb("generate", SIGNING, "--json")

    assert asked == [16]
    assert document(result)["generated"][0]["hint"] == "…cdcd (32 characters)"  # type: ignore[index]
    assert names_held(workflow, "jobs") == {SIGNING}


def test_generate_makes_hex_of_twice_the_requested_bytes(
    workflow: Path, mb: Mb
) -> None:
    hint = document(mb("generate", SIGNING, "--json"))["generated"][0]["hint"]  # type: ignore[index]

    assert hint.endswith(" (32 characters)")


def test_generate_refuses_a_set_name_without_rotate_and_repeats_what_rotating_does(
    workflow: Path, mb: Mb
) -> None:
    assert mb("generate", SIGNING).exit_code == 0

    refused = mb("generate", SIGNING, "--json")
    rotated = mb("generate", SIGNING, "--rotate", "--json")

    assert refused.exit_code == 1
    refusal = document(refused)["refusals"][0]  # type: ignore[index]
    assert refusal["code"] == "secrets.already_set"
    assert "invalidates every open alert link" in refusal["rule"]
    assert rotated.exit_code == 0
    assert (
        "invalidates every open alert link"
        in (
            document(rotated)["generated"][0]["rotating"]  # type: ignore[index]
        )
    )


def test_generate_missing_makes_only_the_names_that_are_not_set(
    workflow: Path, mb: Mb
) -> None:
    assert mb("generate", SIGNING).exit_code == 0

    result = mb("generate", "--missing", "--json")

    assert [each["name"] for each in json.loads(result.stdout)["generated"]] == [
        "AUTH_SECRET",
        "VICTORIAMETRICS_PASSWORD",
        "VICTORIAMETRICS_ADMIN_KEY",
        "SYNC_MASKING_KEY",
        "PIPELINES_PSEUDONYMIZE_KEY",
    ]
    assert names_held(workflow, "jobs") == {
        SIGNING,
        "VICTORIAMETRICS_PASSWORD",
        "SYNC_MASKING_KEY",
        "PIPELINES_PSEUDONYMIZE_KEY",
    }
    assert names_held(workflow, "api") == {
        "AUTH_SECRET",
        "VICTORIAMETRICS_PASSWORD",
    }


@pytest.mark.parametrize(
    ("arguments", "exit_code", "code"),
    [
        ([NAME], 1, "secrets.not_generated"),
        ([], 2, "usage.conflict"),
        ([SIGNING, "--missing"], 2, "usage.conflict"),
        (["--missing", "--rotate"], 2, "usage.conflict"),
    ],
)
def test_generate_refuses_what_it_cannot_make(
    workflow: Path, mb: Mb, arguments: list[str], exit_code: int, code: str
) -> None:
    result = mb("generate", *arguments, "--json")

    assert result.exit_code == exit_code
    assert document(result)["refusals"][0]["code"] == code  # type: ignore[index]


def test_a_format_must_match_the_whole_value(
    workflow: Path, mb: Mb, terminal: Terminal
) -> None:
    terminal.value = "12345"
    refused = mb("set", "SOURCES__PIN__CODE", "--json")
    terminal.value = "1234"
    accepted = mb("set", "SOURCES__PIN__CODE", "--json")

    assert document(refused)["refusals"][0]["code"] == "secrets.format_mismatch"  # type: ignore[index]
    assert accepted.exit_code == 0


def test_the_clipboard_is_cleared_even_when_the_value_on_it_is_refused(
    workflow: Path, mb: Mb, clipboard: FakeClipboard
) -> None:
    clipboard.text = ""
    empty = mb("set", NAME, "--from-clipboard", "--json")
    clipboard.text = "not a token"
    wrong = mb("set", NAME, "--from-clipboard", "--json")

    assert (empty.exit_code, wrong.exit_code) == (2, 1)
    assert clipboard.text == ""


def test_copy_refuses_a_core_name_unless_a_person_is_at_a_terminal(
    workflow: Path,
    mb: Mb,
    terminal: Terminal,
    clipboard: FakeClipboard,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    terminal.value = "f" * 40 + "deadbeef"
    assert mb("set", "AUTH_SECRET").exit_code == 0
    monkeypatch.setattr(secrets_command, "stdin_is_terminal", lambda: False)

    refused = mb("copy", "AUTH_SECRET", "--json")

    assert refused.exit_code == 1
    assert document(refused)["refusals"][0]["code"] == "secrets.core_name"  # type: ignore[index]
    assert clipboard.text == ""
    monkeypatch.setattr(secrets_command, "stdin_is_terminal", lambda: True)
    assert mb("copy", "AUTH_SECRET", "--json").exit_code == 0
    assert clipboard.text == terminal.value


def test_run_gives_the_command_a_fresh_empty_home_that_is_removed_after(
    workflow: Path, mb: Mb, terminal: Terminal
) -> None:
    terminal.value = SHPAT
    assert mb("set", NAME).exit_code == 0

    result = mb(
        *("run", "--only", NAME, "--json", "--", "sh", "-c"),
        'echo "$HOME"; ls -A "$HOME" | wc -l',
    )

    home, entries = document(result)["stdout"].split("\n")[:2]  # type: ignore[attr-defined]
    assert home != os.environ["HOME"]
    assert entries.strip() == "0"
    assert not Path(home).exists()


def test_a_run_command_cannot_find_the_operators_key_through_home(
    workflow: Path, mb: Mb, terminal: Terminal, keys_dir: Path
) -> None:
    secret = "f" * 40 + "deadbeef"
    terminal.value = secret
    assert mb("set", "AUTH_SECRET").exit_code == 0
    terminal.value = SHPAT
    assert mb("set", NAME).exit_code == 0
    relative = keys_dir.relative_to(Path.home()) / "operator.key"
    script = (
        f'SOPS_AGE_KEY_FILE="$HOME/{relative}" '
        "sops decrypt --extract '[\"AUTH_SECRET\"]' secrets/api.enc.yaml"
    )

    result = mb("run", "--only", NAME, "--json", "--", "sh", "-c", script)

    assert document(result)["stdout"] == ""
    assert secret not in result.output


def test_generate_gives_each_container_its_own_value_for_a_per_container_name() -> None:
    counter = iter(range(10))
    make = secrets_command.generated_values

    each = make(
        spec(per_container=True), ("api", "jobs"), lambda n: f"{next(counter)}" * n
    )
    shared = make(spec(per_container=False), ("api", "jobs"), lambda n: "aa" * n)

    assert each["api"] != each["jobs"]
    assert shared["api"] == shared["jobs"]


def spec(*, per_container: bool) -> SecretSpec:
    return SecretSpec(
        "X", ("api", "jobs"), "d", True, 30, per_container=per_container, generate=16
    )


SHARED = "VICTORIAMETRICS_PASSWORD"


def test_generate_missing_refuses_to_split_a_shared_name_a_container_already_holds(
    workflow: Path, mb: Mb
) -> None:
    # The value is the test's own: generate must neither read nor replace it.
    provider_for(load_project(workflow)).set("api", SHARED, "held-by-api")

    result = mb("generate", "--missing", "--json")

    assert result.exit_code == 1
    body = document(result)
    refusal = next(each for each in body["refusals"] if each["field"] == SHARED)  # type: ignore[attr-defined]
    assert refusal["code"] == "secrets.shared_split"
    assert refusal["value"] == "jobs, victoriametrics, vmalert"
    assert (
        "mb secrets copy VICTORIAMETRICS_PASSWORD --container api"
        in (refusal["suggestion"])
    )
    assert names_held(workflow, "jobs") & {SHARED} == set()
    assert "held-by-api" not in result.output
    # Another name still generates, and the refusal lists what was written.
    assert "AUTH_SECRET" in names_held(workflow, "api")
    assert body["changed"]


def test_generate_missing_gives_a_fresh_project_one_shared_value(
    workflow: Path, mb: Mb
) -> None:
    assert mb("generate", "--missing").exit_code == 0

    holders = ("api", "jobs", "victoriametrics", "vmalert")
    assert all(SHARED in names_held(workflow, each) for each in holders)
