"""What keeps a value out of argv, output and errors under the infisical provider."""

import json
import os
import re
import shutil
import sys
import threading
import traceback
from pathlib import Path
from typing import NotRequired, TypedDict

import pytest
from secrets_support import Mb, Start, Terminal, stack_yml

from metrics_book.monitoring_config import render_monitoring
from metrics_book.monitoring_paths import RUNTIME
from metrics_book.project import ProjectError, load_project, parse_stack
from metrics_book.secrets import CONTAINERS, SecretsError, load_manifest, provider_for
from metrics_book.secrets.manifest import RESERVED_NAMES
from metrics_book.secrets.providers import value_pipe

NAME = "SOURCES__SHOPIFY__ACCESS_TOKEN"
# Made up, with no account behind them.
SETTINGS = {
    "project_id": "0b5e7c1a-4f2d-4e8b-9a61-3c2f8d7e6b10",
    "environment": "prod",
    "domain": "https://secrets.example.com",
}
# What with_secrets.sh is given in the api container.
ENTRY = {
    "MB_SECRETS_PROVIDER": "infisical",
    "MB_INFISICAL_PROJECT_ID": SETTINGS["project_id"],
    "MB_INFISICAL_ENV": "prod",
    "MB_INFISICAL_DOMAIN": SETTINGS["domain"],
}
# The container's identity, in the file the host mounts: client id, client secret.
IDENTITY = ("api-identity", "api_client_secret_3e9a")
CREDENTIALS = [
    "INFISICAL_UNIVERSAL_AUTH_CLIENT_ID",
    "INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET",
]
READ_SHARED = "--secret-overriding=false"
# On every call: no telemetry and the log level stated.
FLAGS = ["--telemetry=false", "-l", "info"]


@pytest.mark.parametrize("container", ["serve_init", "anfra"])
def test_infisical_internal_containers_drop_inherited_transport(
    entrypoint: Start, container: str
) -> None:
    names = (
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
    script = "import os; print(any(name in os.environ for name in " + repr(names) + "))"
    result = entrypoint(
        container,
        "--",
        sys.executable,
        "-c",
        script,
        MB_SECRETS_PROVIDER="infisical",
        **dict.fromkeys(names, "synthetic-transport-setting"),
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout == "False\n"


# A shell test that fails when the token or the identity reached the command.
NO_CREDENTIALS = (
    'test -z "'
    + "".join(f"${{{name}-}}" for name in ["INFISICAL_TOKEN", *CREDENTIALS])
    + '"'
)


class InfisicalCall(TypedDict):
    argv: list[str]
    cwd: str
    cwd_entries: list[str]
    stdin: str
    environment: dict[str, str]
    pipe: NotRequired[str]
    was_fifo: NotRequired[bool]
    modes: NotRequired[list[int]]


class Fake:
    def __init__(self, directory: Path) -> None:
        self.bin = directory / "bin"
        self.bin.mkdir()
        script = self.bin / "infisical"
        fake = Path(__file__).with_name("fake_infisical.py")
        # -S: the fake needs only the standard library. Skipping site's startup
        # takes a fifth off each of the dozens of calls one mb check makes.
        script.write_text(f'#!/bin/sh\nexec "{sys.executable}" -S "{fake}" "$@"\n')
        script.chmod(0o755)
        self.log = directory / "infisical_calls.jsonl"
        self.log.touch()
        self.store_file = directory / "infisical_store.json"
        self.store_file.write_text("{}")
        # The image's /project/secret_names, which mb build writes: api's names.
        self.image = directory / "image"
        (self.image / "secret_names").mkdir(parents=True)
        (self.image / "secret_names" / "api").write_text(
            "AUTH_SECRET\nDATABASE_URL\nINFISICAL_UNIVERSAL_AUTH_CLIENT_ID\n"
        )
        self.identity = directory / "infisical_identity"
        self.identity.write_text("\n".join(IDENTITY) + "\n")
        self.identity.chmod(0o400)
        self.entry = {
            **ENTRY,
            "PROJECT_ROOT": str(self.image),
            "MB_INFISICAL_IDENTITY_FILE": str(self.identity),
        }

    def calls(self) -> list[InfisicalCall]:
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def given(self) -> str:
        return json.dumps([[call["argv"], call["stdin"]] for call in self.calls()])

    def store(self) -> dict[str, dict[str, str]]:
        return dict(json.loads(self.store_file.read_text()))

    def hold(self, path: str, **values: str) -> None:
        self.store_file.write_text(json.dumps({**self.store(), path: values}))


@pytest.fixture
def infisical(tree: Path, project: Path, monkeypatch: pytest.MonkeyPatch) -> Fake:
    (project / "stack.yml").write_text(stack_yml("infisical", **SETTINGS))
    fake = Fake(tree)
    monkeypatch.setenv("MB_INFISICAL_DOMAIN", SETTINGS["domain"])
    monkeypatch.setenv("PATH", f"{fake.bin}{os.pathsep}{os.environ['PATH']}")
    monkeypatch.setenv("FAKE_INFISICAL_LOG", str(fake.log))
    monkeypatch.setenv("FAKE_INFISICAL_STORE", str(fake.store_file))
    for name in [*CREDENTIALS, "INFISICAL_TOKEN", "FAKE_INFISICAL_FAIL"]:
        monkeypatch.delenv(name, raising=False)
    return fake


def scope(path: str, domain: str = SETTINGS["domain"]) -> list[str]:
    project = SETTINGS["project_id"]
    return ["--projectId", project, "--env", "prod", "--path", path, "--domain", domain]


def test_set_hands_the_value_through_a_private_pipe_it_removes(
    mb: Mb, terminal: Terminal, infisical: Fake
) -> None:
    result = mb("set", NAME)

    assert result.exit_code == 0, result.output
    assert infisical.store() == {"/jobs": {NAME: terminal.value}}
    [call] = infisical.calls()
    pipe = Path(str(call["pipe"]))
    assert call["argv"] == [
        *(
            "secrets",
            "set",
            f"{NAME}=@{pipe}",
            *scope("/jobs"),
            "--type",
            "shared",
            *FLAGS,
        )
    ]
    assert call["was_fifo"]
    assert call["modes"] == [0o600, 0o700]
    assert not pipe.parent.exists()
    assert terminal.value not in infisical.given()
    assert terminal.value not in json.dumps(call["environment"])
    # The CLI's table repeats the value; mb shows none of what it printed.
    assert terminal.value not in result.output


@pytest.mark.parametrize(
    ("failing", "said"),
    [("before", "could not reach the server"), ("echo", "secret [redacted] was")],
)
def test_a_failing_set_says_why_without_the_value_and_leaves_no_pipe(
    mb: Mb,
    terminal: Terminal,
    infisical: Fake,
    monkeypatch: pytest.MonkeyPatch,
    failing: str,
    said: str,
) -> None:
    # before: the CLI exits without opening the pipe, which mb must not wait on.
    monkeypatch.setenv("FAKE_INFISICAL_FAIL", failing)
    threads = threading.active_count()

    result = mb("set", NAME)

    assert result.exit_code == 1
    # The writer has finished, not left waiting on a pipe nobody reads.
    assert threading.active_count() == threads
    assert f"infisical failed: error: {said}" in result.output
    assert terminal.value not in result.output
    assert not Path(str(infisical.calls()[0]["pipe"])).parent.exists()


def test_list_and_check_keep_the_names_and_print_no_value(
    mb: Mb, infisical: Fake
) -> None:
    shared = "postgres://api_rw:shared_password_8d1f@postgres/metrics_book"
    infisical.hold("/api", DATABASE_URL=shared)
    infisical.hold("/jobs", DATABASE_URL=shared, **{NAME: "shpat_held_41d0"})

    listed = mb("list", "--json")
    checked = mb("check")

    jobs = json.loads(listed.stdout)["containers"]["jobs"]
    assert {entry["name"]: entry["set"] for entry in jobs}[NAME] is True
    # Two containers hold one value of a name each must hold its own of.
    assert checked.exit_code == 1
    assert "same value  DATABASE_URL  api, jobs" in checked.output
    argvs = [call["argv"] for call in infisical.calls()]
    listing = ["secrets", *scope("/jobs"), READ_SHARED, "--output", "json", *FLAGS]
    assert listing in argvs
    get = ["secrets", "get", "DATABASE_URL", "--plain", *scope("/api"), READ_SHARED]
    get += FLAGS
    assert get in argvs
    for value in (shared, "shpat_held_41d0"):
        assert value not in listed.output + checked.output


def test_exec_env_argv_signs_in_and_runs_the_containers_folder_alone(
    project: Path,
    infisical: Fake,
    mb: Mb,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    render_monitoring(project, project / RUNTIME)
    infisical.hold("/postgres_exporter", DATA_SOURCE_NAME="postgres://exporter")
    infisical.hold("/jobs", BACKUP_DATABASE_URL="postgres://jobs_only")
    identity = {CREDENTIALS[0]: "exporter", CREDENTIALS[1]: "exporter_secret_77"}
    for name, value in identity.items():
        monkeypatch.setenv(name, value)
    binary = project / "bin"
    binary.mkdir()
    marker = project / "launched"
    script = binary / "docker"
    script.write_text(
        f"#!{sys.executable}\nimport os, pathlib\n"
        "assert os.environ['DATA_SOURCE_NAME'] == 'postgres://exporter'\n"
        "assert 'BACKUP_DATABASE_URL' not in os.environ\n"
        f"assert not set({[*CREDENTIALS, 'INFISICAL_TOKEN']!r}) & set(os.environ)\n"
        f"pathlib.Path({str(marker)!r}).touch()\n"
    )
    script.chmod(0o755)
    monkeypatch.setenv("PATH", str(binary) + os.pathsep + os.environ["PATH"])
    started = mb("start", "--container", "postgres_exporter", "--json")
    assert started.exit_code == 0, started.output
    assert marker.is_file()
    login, export = infisical.calls()
    assert login["argv"] == [
        "login",
        "--method=universal-auth",
        "--plain",
        "--silent",
        "--domain",
        SETTINGS["domain"],
        *FLAGS,
    ]
    assert export["argv"] == [
        "export",
        *scope("/postgres_exporter"),
        "--format=json",
        *FLAGS,
    ]
    assert export["environment"]["INFISICAL_TOKEN"] == "token-for-exporter"
    assert set(CREDENTIALS) & set(login["environment"]) == set(CREDENTIALS)
    assert not set(CREDENTIALS) & set(export["environment"])
    assert "token-for" not in infisical.given() + started.output
    assert "serve_init_secret_77" not in infisical.given() + started.output


def test_a_missing_cli_says_it_is_not_installed(
    tree: Path,
    mb: Mb,
    terminal: Terminal,
    infisical: Fake,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("PATH", str(tree / "empty"))

    for result in (mb("list"), mb("set", NAME)):
        assert result.exit_code == 1
        assert result.output.strip() == "infisical is not installed."


def test_the_entrypoint_signs_in_as_its_container_and_runs_its_folder(
    infisical: Fake, entrypoint: Start
) -> None:
    infisical.hold("/api", AUTH_SECRET="auth_secret_value_0c4b")
    command = f'test "$AUTH_SECRET" = auth_secret_value_0c4b && {NO_CREDENTIALS}'

    started = entrypoint(
        *("api", "--", "sh", "-c", f'{command} && printf "%s|" "$HOME" "$@"'),
        *("sh", "it's", "a b"),
        **infisical.entry,
    )

    assert started.returncode == 0, started.stderr
    # The CLI gets /tmp as its home; the command gets its own back.
    assert started.stdout == f"{os.environ['HOME']}|it's|a b|"
    login, export = infisical.calls()
    assert login["argv"][-5:] == ["--domain", SETTINGS["domain"], *FLAGS]
    assert login["environment"][CREDENTIALS[0]] == IDENTITY[0]
    # The folder is read once, as one export, and never through infisical run.
    assert export["argv"] == [
        *("export", "--projectId", SETTINGS["project_id"], "--env", "prod"),
        *("--path", "/api", "--domain", SETTINGS["domain"], "--format=json", *FLAGS),
    ]
    assert export["environment"]["INFISICAL_TOKEN"] == "token-for-api-identity"
    assert not set(CREDENTIALS) & set(export["environment"])
    for call in infisical.calls():
        assert call["environment"]["INFISICAL_DISABLE_UPDATE_CHECK"] == "true"
        assert call["argv"][-3:] == FLAGS
    assert "token-for" not in infisical.given() + started.stdout + started.stderr
    assert "auth_secret_value_0c4b" not in started.stdout + started.stderr


@pytest.mark.parametrize("container", ["serve_init", "anfra"])
def test_the_entrypoint_starts_a_container_with_no_route_out_as_it_is(
    infisical: Fake, entrypoint: Start, container: str
) -> None:
    started = entrypoint(
        *(container, "--", "sh", "-c", 'printf %s "$GIVEN"'),
        MB_SECRETS_PROVIDER="infisical",
        GIVEN="set by whatever started it",
    )

    assert started.returncode == 0, started.stderr
    assert started.stdout == "set by whatever started it"
    assert infisical.calls() == []


@pytest.mark.parametrize(
    "broken",
    [
        *("MB_INFISICAL_PROJECT_ID", "MB_INFISICAL_ENV", "MB_INFISICAL_DOMAIN"),
        *("identity", "empty_identity", "http", "cli", "server", "names"),
        *("garbage", "leak"),
    ],
)
def test_the_infisical_entrypoint_fails_closed_and_starts_nothing(
    tree: Path, infisical: Fake, entrypoint: Start, broken: str
) -> None:
    variables = {
        "http": {"MB_INFISICAL_DOMAIN": "http://secrets.example.com"},
        "cli": {"PATH": "/usr/bin:/bin"},
        "server": {"FAKE_INFISICAL_FAIL": "before"},
        "names": {"PROJECT_ROOT": str(tree)},
        "identity": {"MB_INFISICAL_IDENTITY_FILE": str(tree / "missing")},
        "empty_identity": {"MB_INFISICAL_IDENTITY_FILE": "/dev/null"},
        "garbage": {"FAKE_INFISICAL_FAIL": "garbage"},
        "leak": {"FAKE_INFISICAL_FAIL": "leak"},
    }.get(broken, {broken: ""})
    marker = tree / "started"

    started = entrypoint(
        *("api", "--", "sh", "-c", 'touch "$1"', "sh", str(marker)),
        **(infisical.entry | variables),
    )

    assert started.returncode != 0
    assert not marker.exists()
    assert started.stdout == ""
    assert IDENTITY[1] not in started.stderr
    assert "auth_secret_value" not in started.stdout + started.stderr
    if broken in ENTRY:
        assert f"{broken} is not set" in started.stderr


def test_init_names_each_folder_and_where_each_identity_goes(
    mb: Mb, infisical: Fake
) -> None:
    listed = mb("init", "--json")
    told = mb("init")

    assert listed.exit_code == 0, listed.output
    folders = json.loads(listed.stdout)["folders"]
    assert folders == {
        c: f"/{c}"
        for c in (
            "api",
            "jobs",
            "serve_init",
            "anfra",
            "restore",
            "victoriametrics",
            "vmalert",
            "gatus",
            "postgres_exporter",
            "alertmanager",
            "restore",
        )
    }
    assert "API_INFISICAL_IDENTITY_FILE" in told.output
    assert "serve_init and anfra have no route out" in told.output
    assert "For every mb Infisical command and build" in told.output
    assert "Never derive it from the checkout" in told.output
    assert "Do not reuse an identity across environments" in told.output
    assert "Native monitors" in told.output
    assert "never mount" in told.output
    assert "Postgres needs no provider identity" in told.output
    assert infisical.calls() == []


@pytest.mark.parametrize(
    ("provider", "settings", "refusal"),
    [
        ("infisical", {"environment": "prod"}, "'project_id' is a required property"),
        (
            "infisical",
            {"project_id": SETTINGS["project_id"], "environment": "prod"},
            "'domain' is a required property",
        ),
        ("sops", {"environment": "prod"}, "are the infisical provider's settings"),
        ("infisical", {**SETTINGS, "domain": "http://x.example"}, "is an https:// URL"),
    ],
)
def test_stack_yml_holds_the_infisical_settings_for_infisical_alone(
    provider: str, settings: dict[str, str], refusal: str
) -> None:
    with pytest.raises(ProjectError, match=refusal):
        parse_stack(stack_yml(provider, **settings))
    parse_stack(stack_yml("infisical", **SETTINGS))


def test_check_fails_on_a_name_the_manifest_does_not_give_the_container(
    project: Path, mb: Mb, infisical: Fake
) -> None:
    manifest = load_manifest(project).applying_to(load_project(project).stack)
    given = {
        container: {
            s.name: (
                "synthetic-monitoring-password"
                if s.name == "VICTORIAMETRICS_PASSWORD"
                else f"{container}_{s.name}"
            )
            for s in manifest.for_container(container)
            if not s.held_by
        }
        for container in CONTAINERS
    }
    for container, values in given.items():
        infisical.hold(f"/{container}", **values)
    assert mb("check").exit_code == 0
    # Every name in a folder reaches the container: NODE_OPTIONS runs code there.
    stray = {"NODE_OPTIONS": "--require /tmp/x.js", NAME: "jobs_only"}
    infisical.hold("/api", **given["api"], **stray)

    result = mb("check")

    assert result.exit_code == 1
    assert "not in secrets.yml  api  NODE_OPTIONS" in result.output
    assert f"not in secrets.yml  api  {NAME}" in result.output
    assert "jobs_only" not in result.output


@pytest.mark.parametrize(
    ("read", "failing"),
    [("names", "garbage"), ("names", "leak"), ("digest", "leak")],
)
def test_a_listing_that_fails_or_cannot_be_read_quotes_no_value(
    project: Path,
    infisical: Fake,
    monkeypatch: pytest.MonkeyPatch,
    read: str,
    failing: str,
) -> None:
    infisical.hold("/jobs", **{NAME: "shpat_listed_value_5a1e"})
    monkeypatch.setenv("FAKE_INFISICAL_FAIL", failing)
    provider = provider_for(load_project(project))

    with pytest.raises(SecretsError) as refused:
        provider.names("jobs") if read == "names" else provider.digest("jobs", NAME)

    shown = "".join(traceback.format_exception(refused.value))
    assert "shpat_listed_value_5a1e" not in shown


def test_a_pipe_the_cli_closes_unread_fails_without_quoting_the_error(
    mb: Mb, terminal: Terminal, infisical: Fake, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Larger than any pipe buffer, so the writer is still writing when it closes.
    terminal.value = "v" * 1_000_000
    monkeypatch.setenv("FAKE_INFISICAL_FAIL", "close")

    result = mb("set", NAME)

    assert result.exit_code == 1
    assert result.output == "The value could not be written to the infisical CLI.\n"


@pytest.mark.parametrize("value", ["short", "v" * 1_000_000], ids=["short", "long"])
def test_a_value_left_in_the_pipe_is_refused(value: str) -> None:
    # The CLI answers success without opening the pipe, so only what is left in
    # it says the value never arrived.
    with pytest.raises(SecretsError, match="could not be written"), value_pipe(value):
        pass


def test_a_value_read_to_its_end_is_not_refused() -> None:
    for _ in range(200):
        with value_pipe("short") as pipe:
            assert pipe.read_text() == "short"


def test_the_entrypoint_traces_nothing_when_shellopts_asks_for_it(
    infisical: Fake, entrypoint: Start
) -> None:
    started = entrypoint("api", "--", "true", **infisical.entry, SHELLOPTS="xtrace")

    assert started.returncode == 0, started.stderr
    for value in (IDENTITY[1], "token-for"):
        assert value not in started.stderr


def test_the_command_gets_the_manifests_names_from_the_folder_and_no_other(
    tree: Path, infisical: Fake, entrypoint: Start
) -> None:
    # Whoever writes the folder in Infisical controls every key in it. NODE_OPTIONS
    # and LD_PRELOAD would run code in the api; LOG_LEVEL would override what
    # compose set; the identity's own names and the snapshot are not for it.
    infisical.hold(
        "/api",
        TMOUT="0.0001",
        AUTH_SECRET="auth_secret_value_0c4b",
        DATABASE_URL="postgres://api_rw",
        NODE_OPTIONS="--require /tmp/evil.js",
        LD_PRELOAD="/tmp/evil.so",
        LOG_LEVEL="trace",
        INFISICAL_UNIVERSAL_AUTH_CLIENT_ID="planted",
        PATH="/tmp/evil",
        EXTRA_FROM_THE_FOLDER="x",
    )
    script = (
        "for name in AUTH_SECRET DATABASE_URL NODE_OPTIONS LD_PRELOAD LOG_LEVEL "
        "EXTRA_FROM_THE_FOLDER INFISICAL_UNIVERSAL_AUTH_CLIENT_ID; "
        'do eval "value=\\${$name-unset}"; printf "%s=%s\\n" "$name" "$value"; done; '
        'printf "PATH=%s\\n" "$PATH"; env | grep -c MB_SNAPSHOT || true'
    )
    log_level = "info"

    started = entrypoint(
        *("api", "--", "sh", "-c", script),
        **infisical.entry,
        LOG_LEVEL=log_level,
    )

    assert started.returncode == 0, started.stderr
    seen = dict(
        line.split("=", 1) for line in started.stdout.splitlines() if "=" in line
    )
    assert seen["AUTH_SECRET"] == "auth_secret_value_0c4b"
    assert seen["DATABASE_URL"] == "postgres://api_rw"
    for dropped in ("NODE_OPTIONS", "LD_PRELOAD", "EXTRA_FROM_THE_FOLDER"):
        assert seen[dropped] == "unset", dropped
    assert seen["INFISICAL_UNIVERSAL_AUTH_CLIENT_ID"] == "unset"
    # A name the manifest does not give keeps the value it had before.
    assert seen["LOG_LEVEL"] == log_level
    assert "/tmp/evil" not in seen["PATH"]
    assert started.stdout.rstrip().endswith("0")


def test_a_shell_startup_file_in_the_folder_is_not_run_by_the_entrypoint(
    tree: Path, infisical: Fake, entrypoint: Start
) -> None:
    ran = tree / "bash_env_ran"
    startup = tree / "startup.sh"
    startup.write_text(f'touch "{ran}"\n')
    infisical.hold("/api", BASH_ENV=str(startup), ENV=str(startup))

    started = entrypoint("api", "--", "true", **infisical.entry)

    assert started.returncode == 0, started.stderr
    assert not ran.exists()


def test_the_hosts_identity_is_never_set_listed_as_missing_or_allowed_in_a_folder(
    mb: Mb, terminal: Terminal, infisical: Fake
) -> None:
    held = CREDENTIALS[0]

    refused = mb("set", held, "--container", "api")
    listed = mb("list")
    folder = mb("list", "--json")

    assert refused.exit_code == 2
    assert "held by the host" in refused.output
    assert terminal.prompts == []
    assert infisical.store() == {}
    assert re.search(rf"{held}\s+on the VM", listed.output)
    assert "missing" not in "".join(
        line for line in listed.output.splitlines() if held in line
    )
    api = json.loads(folder.stdout)["containers"]["api"]
    assert next(entry for entry in api if entry["name"] == held)["held_by"] == "host"
    assert json.loads(mb("check", "--json").stdout)["misplaced"] == []

    infisical.hold("/api", **{held: "planted_in_the_folder"})
    misplaced = mb("check", "--json")

    assert misplaced.exit_code == 1
    assert json.loads(misplaced.stdout)["misplaced"] == [
        {"container": "api", "name": held}
    ]
    assert "held by the host  api  " + held in mb("check").output
    assert "planted_in_the_folder" not in misplaced.output


def test_a_name_that_changes_how_a_program_runs_is_never_passed_even_if_listed(
    infisical: Fake, entrypoint: Start
) -> None:
    reserved = ["NODE_OPTIONS", "TMOUT", "PATH", "LD_PRELOAD", "BASH_ENV"]
    reserved += ["PYTHONSTARTUP", "HOME", "IFS"]
    (infisical.image / "secret_names" / "api").write_text(
        " ".join(["AUTH_SECRET", *reserved]) + "\n"
    )
    infisical.hold(
        "/api", AUTH_SECRET="s", **{name: "/tmp/planted" for name in reserved}
    )
    script = "".join(f'printf "%s|" "${{{name}-unset}}";' for name in reserved)

    started = entrypoint(
        *("api", "--", "sh", "-c", f'printf "%s|" "$AUTH_SECRET"; {script}'),
        **infisical.entry,
    )

    assert started.returncode == 0, started.stderr
    given = started.stdout.split("|")
    assert given[0] == "s"
    assert "/tmp/planted" not in given


def test_the_reserved_names_are_one_list_in_the_manifest_and_the_entrypoint(
    repo_root: Path, tmp_path: Path
) -> None:
    script = (repo_root / "stack/secrets/with_secrets.sh").read_text()
    between = script.split("# RESERVED_NAMES begins\n")[1]
    between = between.split("# RESERVED_NAMES ends")[0]
    shell = {
        pattern.strip()
        for line in between.splitlines()
        for pattern in line.removesuffix(") ;;").strip().split("|")
        if pattern.strip()
    }
    (tmp_path / "secrets.yml").write_text(
        "- name: NODE_OPTIONS\n  used_by: [api]\n  description: x\n"
        "  required: false\n  rotate_days: 30\n"
    )

    assert shell == set(RESERVED_NAMES)
    with pytest.raises(SecretsError, match="changes how a program loads or runs"):
        load_manifest(tmp_path)


def test_where_the_identity_goes_comes_from_the_image_not_the_host_or_the_folder(
    infisical: Fake, entrypoint: Start
) -> None:
    evil = "https://evil.example"
    infisical.hold("/api", MB_INFISICAL_DOMAIN=evil, MB_INFISICAL_PROJECT_ID="evil")
    host = {CREDENTIALS[0]: "host_id", CREDENTIALS[1]: "host_secret"}

    started = entrypoint(
        *("api", "--", "sh", "-c", 'printf "%s" "$MB_INFISICAL_DOMAIN"'),
        **infisical.entry,
        **host,
    )

    assert started.returncode == 0, started.stderr
    assert started.stdout == SETTINGS["domain"]
    login, export = infisical.calls()
    assert login["environment"][CREDENTIALS[0]] == IDENTITY[0]
    assert "evil" not in json.dumps([login["argv"], export["argv"]])
    assert "host_secret" not in infisical.given()


def test_the_env_provider_gives_the_command_no_identity_or_token(
    entrypoint: Start, tree: Path
) -> None:
    started = entrypoint(
        *("api", "--", "sh", "-c", NO_CREDENTIALS),
        **{"MB_SECRETS_PROVIDER": "env", "PROJECT_ROOT": str(tree)},
        **dict.fromkeys([*CREDENTIALS, "INFISICAL_TOKEN"], "set_by_the_host"),
    )

    assert started.returncode == 0, started.stderr


def test_no_secret_value_is_on_any_argument_list_the_entrypoint_starts(
    tree: Path, infisical: Fake, entrypoint: Start
) -> None:
    # A spy first on PATH records the argv of every env it is started as; the
    # entrypoint must not start one with a value in it, since ps, auditd and eBPF
    # monitors record argument lists.
    spy = tree / "spy"
    spy.mkdir()
    record = tree / "env_argv"
    (spy / "env").write_text(f'#!/bin/sh\nprintf "%s\\n" "$@" >> "{record}"\n')
    (spy / "env").chmod(0o755)
    infisical.hold("/api", AUTH_SECRET="s3cr3t-value", DATABASE_URL="postgres://x")

    started = entrypoint(
        *("api", "--", "sh", "-c", 'printf "%s" "$AUTH_SECRET"'),
        **infisical.entry,
        PATH=f"{spy}{os.pathsep}{os.environ['PATH']}",
    )

    assert started.returncode == 0, started.stderr
    assert started.stdout == "s3cr3t-value"
    assert "s3cr3t-value" not in (record.read_text() if record.exists() else "")


@pytest.mark.parametrize(
    ("mode", "accepted"),
    [(0o400, True), (0o600, True), (0o644, False), (0o640, False), (0o604, False)],
)
def test_an_identity_file_others_can_read_is_refused(
    infisical: Fake, entrypoint: Start, mode: int, accepted: bool
) -> None:
    infisical.identity.chmod(mode)

    started = entrypoint("api", "--", "true", **infisical.entry)

    assert (started.returncode == 0) is accepted, started.stderr
    if not accepted:
        assert "readable by group or others" in started.stderr
        assert IDENTITY[1] not in started.stderr
        assert infisical.calls() == []


def test_a_value_that_is_not_well_formed_text_is_refused_by_either_parser(
    infisical: Fake, entrypoint: Start, tree: Path
) -> None:
    # A lone surrogate: python refuses to encode it; node must refuse it too.
    folder = '[{"key": "AUTH_SECRET", "value": "a\\ud800b"}]'
    node = shutil.which("node")
    assert node is not None
    (tree / "folder.json").write_text(folder)
    for runtime in ("python3", "node"):
        bin_dir = tree / f"only_{runtime}"
        bin_dir.mkdir()
        for tool in ("sh", "bash", "env", "base64", "tr", "od", "cut", "ls", "cat"):
            (bin_dir / tool).symlink_to(shutil.which(tool) or "")
        (bin_dir / runtime).symlink_to(shutil.which(runtime) or node)
        (bin_dir / "infisical").write_text(
            '#!/bin/sh\ncase "$1" in login) echo t;; '
            f'export) cat "{tree}/folder.json";; esac\n'
        )
        (bin_dir / "infisical").chmod(0o755)

        started = entrypoint(
            *("api", "--", "true"),
            **{**infisical.entry, "PATH": str(bin_dir)},
        )

        assert started.returncode != 0, runtime
        assert "could not be read" in started.stderr, runtime


@pytest.mark.parametrize("command", ["set", "check"])
@pytest.mark.parametrize("domain", [None, "https://synthetic-other.invalid"])
def test_every_provider_call_requires_independent_domain(
    mb: Mb,
    terminal: Terminal,
    infisical: Fake,
    monkeypatch: pytest.MonkeyPatch,
    command: str,
    domain: str | None,
) -> None:
    monkeypatch.delenv("MB_INFISICAL_DOMAIN", raising=False)
    if domain:
        monkeypatch.setenv("MB_INFISICAL_DOMAIN", domain)
    result = mb(command, *([NAME] if command == "set" else []), "--json")
    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["field"] == "MB_INFISICAL_DOMAIN"
    assert refusal["value"] == ("mismatch" if domain else "missing")
    assert SETTINGS["domain"] not in result.output
    assert not domain or domain not in result.output
    assert not infisical.calls()


def test_provider_uses_an_empty_directory_outside_checkout(
    project: Path, mb: Mb, infisical: Fake
) -> None:
    for name in (".infisical.json", ".infisical.yaml"):
        (project / name).write_text("synthetic-hostile-config")
    assert mb("list", "--json").exit_code == 0
    assert infisical.calls()
    for call in infisical.calls():
        assert not Path(call["cwd"]).is_relative_to(project)
        assert call["cwd_entries"] == []
        assert not Path(call["cwd"]).exists()


@pytest.mark.parametrize("domain", [None, "", "https://different.example.invalid"])
def test_init_binds_domain_before_printing_setup(
    infisical: Fake,
    mb: Mb,
    monkeypatch: pytest.MonkeyPatch,
    domain: str | None,
) -> None:
    if domain is None:
        monkeypatch.delenv("MB_INFISICAL_DOMAIN", raising=False)
    else:
        monkeypatch.setenv("MB_INFISICAL_DOMAIN", domain)
    result = mb("init", "--json")
    assert result.exit_code == 1
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == "secrets.refused"
    assert refusal["field"] == "MB_INFISICAL_DOMAIN"
    assert refusal["value"] == ("missing" if not domain else "mismatch")
    assert "outside the project" in refusal["suggestion"]
    assert SETTINGS["domain"] not in result.output
    assert "different.example.invalid" not in result.output
    assert not infisical.calls()
