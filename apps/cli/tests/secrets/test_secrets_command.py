import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest
import yaml
from secrets_support import PROJECT_NAME, Mb, Start, Terminal, names_held, stack_yml

from metrics_book.project import ProjectError, load_project
from metrics_book.secrets import SopsProvider, keys, provider_for
from metrics_book.secrets.providers import infisical_provider


def test_init_writes_a_key_per_container_and_rules_that_add_the_operator(
    project: Path, mb: Mb
) -> None:
    document = json.loads(mb("init", "--json").stdout)

    keys = {key["owner"]: key for key in document["keys"]}
    assert set(keys) == {"api", "jobs", "serve_init", "anfra", "operator"}
    assert keys["jobs"]["vm_path"] == "/etc/metrics-book/age/jobs.key"
    assert keys["operator"]["vm_path"] is None
    rules = yaml.safe_load((project / "secrets" / ".sops.yaml").read_text())
    jobs_rule = rules["creation_rules"][1]
    assert jobs_rule["path_regex"] == r"(^|/)jobs\.enc\.yaml$"
    operator = keys["operator"]["public_key"]
    assert jobs_rule["age"] == f"{keys['jobs']['public_key']},{operator}"


def test_init_says_where_each_key_goes_on_the_vm(project: Path, mb: Mb) -> None:
    result = mb("init")

    assert result.exit_code == 0, result.output
    assert "/etc/metrics-book/age/serve_init.key" in result.output
    assert "/run/secrets/age.key" in result.output
    for container in ("api", "jobs", "serve_init", "anfra", "restore"):
        assert f"  secrets/{container}.enc.yaml\n" in result.output


def test_init_names_the_host_variable_compose_mounts_each_key_from(
    project: Path, mb: Mb
) -> None:
    result = mb("init", "--json")

    keys = {key["owner"]: key for key in json.loads(result.stdout)["keys"]}
    assert {owner: key["compose_variable"] for owner, key in keys.items()} == {
        "api": "API_AGE_KEY_FILE",
        "jobs": "JOBS_AGE_KEY_FILE",
        "serve_init": "SERVE_INIT_AGE_KEY_FILE",
        "anfra": "ANFRA_AGE_KEY_FILE",
        "operator": None,
    }
    text = mb("init").output
    assert "JOBS_AGE_KEY_FILE=/etc/metrics-book/age/jobs.key" in text


def test_init_lists_each_containers_file_in_json(project: Path, mb: Mb) -> None:
    document = json.loads(mb("init", "--json").stdout)

    files = [Path(file) for file in document["files"]]
    assert [file.name for file in files] == [
        "api.enc.yaml",
        "jobs.enc.yaml",
        "serve_init.enc.yaml",
        "anfra.enc.yaml",
        "victoriametrics.enc.yaml",
        "vmalert.enc.yaml",
        "gatus.enc.yaml",
        "postgres_exporter.enc.yaml",
        "alertmanager.enc.yaml",
        "restore.enc.yaml",
    ]
    assert {file.parent.resolve() for file in files} == {
        (project / "secrets").resolve()
    }


def test_init_gives_each_container_a_file_its_entrypoint_starts_from_with_no_values(
    project: Path, keys_dir: Path, entrypoint: Start
) -> None:
    for container in ("api", "jobs", "serve_init", "anfra", "restore"):
        assert names_held(project, container) == set()

    # anfra on a duckdb warehouse never gets a value, and still starts.
    started = entrypoint(
        *("anfra", "--", "sh", "-c", "printf started"),
        MB_SECRETS_PROVIDER="sops",
        PROJECT_ROOT=str(project),
        SOPS_AGE_KEY_FILE=str(keys_dir / "anfra.key"),
    )

    assert started.returncode == 0, started.stderr
    assert started.stdout == "started"


def contents(*folders: Path) -> dict[Path, bytes]:
    """Every file in the folders, by resolved path."""
    return {
        path.resolve(): path.read_bytes()
        for folder in folders
        for path in folder.iterdir()
        if path.is_file()
    }


def resolved(paths: list[str]) -> set[Path]:
    return {Path(path).resolve() for path in paths}


def test_init_never_replaces_a_key_a_file_is_encrypted_to(
    project: Path, keys_dir: Path, mb: Mb
) -> None:
    (keys_dir / "api.key").unlink()
    before = contents(project / "secrets", keys_dir)

    result = mb("init")

    assert result.exit_code == 1
    assert f"{keys_dir / 'api.key'} is missing" in result.output
    assert contents(project / "secrets", keys_dir) == before


def test_init_run_again_leaves_every_key_and_file_as_it_was(
    project: Path, keys_dir: Path, mb: Mb
) -> None:
    before = contents(project / "secrets", keys_dir)

    document = json.loads(mb("init", "--json").stdout)

    assert contents(project / "secrets", keys_dir) == before
    assert document["created"] == []
    assert document["updated"] == []
    assert resolved(document["kept"]) == set(before)


def test_a_failed_init_removes_what_it_created_and_a_rerun_works(
    tree: Path, project: Path, mb: Mb, monkeypatch: pytest.MonkeyPatch
) -> None:
    failing = tree / "failing_bin"
    failing.mkdir()
    (failing / "sops").write_text("#!/bin/sh\necho 'stand-in failure' >&2\nexit 1\n")
    (failing / "sops").chmod(0o755)
    path = os.environ["PATH"]
    monkeypatch.setenv("PATH", f"{failing}{os.pathsep}{path}")

    failed = mb("init")

    assert failed.exit_code == 1
    assert "stand-in failure" in failed.output
    assert "removed the keys and files this run created" in failed.output
    folder = tree / "home" / ".config" / "metrics-book" / "age" / PROJECT_NAME
    assert not folder.exists()
    assert not (project / "secrets").exists()

    monkeypatch.setenv("PATH", path)
    rerun = json.loads(mb("init", "--json").stdout)

    assert len(rerun["created"]) == 5 + 1 + 10
    assert rerun["kept"] == []


def test_init_gives_a_project_made_before_anfra_its_key_and_file_alone(
    project: Path, mb: Mb
) -> None:
    with pytest.MonkeyPatch.context() as before_anfra:
        before_anfra.setattr(
            keys, "ENTRYPOINT_CONTAINERS", ("api", "jobs", "serve_init")
        )
        before_anfra.setattr(
            keys,
            "PROVIDER_CONTAINERS",
            ("api", "jobs", "serve_init", *keys.PROVIDER_CONTAINERS[4:-1]),
        )
        older = json.loads(mb("init", "--json").stdout)
    keys_dir = Path(older["keys_dir"])
    rules = (project / "secrets" / ".sops.yaml").resolve()
    before = contents(project / "secrets", keys_dir)
    older_rules = yaml.safe_load(before.pop(rules))["creation_rules"]

    document = json.loads(mb("init", "--json").stdout)

    anfra_key = (keys_dir / "anfra.key").resolve()
    anfra_file = (project / "secrets" / "anfra.enc.yaml").resolve()
    assert resolved(document["created"]) == {
        anfra_key,
        anfra_file,
        (project / "secrets/restore.enc.yaml").resolve(),
    }
    assert resolved(document["updated"]) == {rules}
    after = contents(project / "secrets", keys_dir)
    assert {path: after[path] for path in before} == before
    assert (
        yaml.safe_load(after[rules])["creation_rules"][: len(older_rules)]
        == older_rules
    )
    decrypted = subprocess.run(
        ["sops", "decrypt", str(anfra_file)],
        env={**os.environ, "SOPS_AGE_KEY_FILE": str(anfra_key)},
        capture_output=True,
        check=False,
    )
    assert decrypted.returncode == 0, decrypted.stderr


def test_two_checkouts_of_one_project_share_one_keys_folder(
    tree: Path,
    keys_dir: Path,
    project: Path,
    mb: Mb,
    terminal: Terminal,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    assert mb("set", "SOURCES__EXAMPLE__API_KEY").exit_code == 0
    other = tree / "shop_second_checkout"
    shutil.copytree(project, other)
    monkeypatch.chdir(other)

    # Re-setting a value opens the file with the operator's key, which only the
    # folder named for the project (not for the checkout) holds.
    result = mb("set", "SOURCES__EXAMPLE__API_KEY")

    assert result.exit_code == 0, result.output


def test_a_folder_with_no_stack_yml_is_not_a_project(
    tree: Path, mb: Mb, monkeypatch: pytest.MonkeyPatch
) -> None:
    empty = tree / "empty"
    empty.mkdir()
    monkeypatch.chdir(empty)

    result = mb("list")

    assert result.exit_code == 2
    assert "make a project with mb init" in result.output


def test_check_fails_until_every_required_name_is_set_for_every_container(
    keys_dir: Path, mb: Mb, terminal: Terminal
) -> None:
    before = mb("check", "--json")
    assert before.exit_code == 1
    assert json.loads(before.stdout)["missing"] == [
        {"container": "api", "name": "DATABASE_URL"},
        {"container": "api", "name": "MIGRATOR_DATABASE_URL"},
        {"container": "api", "name": "AUDIT_DATABASE_URL"},
        {"container": "api", "name": "AUTH_SECRET"},
        {"container": "jobs", "name": "DATABASE_URL"},
        {"container": "jobs", "name": "SOURCES__SHOPIFY__ACCESS_TOKEN"},
        {"container": "jobs", "name": "SOURCES__EXAMPLE__API_KEY"},
    ]

    assert mb("set", "DATABASE_URL", "--container", "api").exit_code == 0
    # Each container logs in as its own role.
    terminal.value = "a_login_of_jobs_own"
    for arguments in (
        ("DATABASE_URL", "--container", "jobs"),
        ("MIGRATOR_DATABASE_URL",),
        ("AUDIT_DATABASE_URL",),
        ("AUTH_SECRET",),
        ("SOURCES__SHOPIFY__ACCESS_TOKEN",),
        ("SOURCES__EXAMPLE__API_KEY",),
    ):
        assert mb("set", *arguments).exit_code == 0

    after = mb("check")
    # The destination credential is optional, so missing it passes the check.
    assert after.exit_code == 0, after.output
    listed = [line.split() for line in mb("list").output.splitlines()]
    assert ["DESTINATION__DUCKDB__CREDENTIALS__TOKEN", "missing"] in listed
    assert ["missing,", "required"] not in [line[1:] for line in listed]


def test_set_with_a_container_writes_only_that_containers_file(
    keys_dir: Path, project: Path, mb: Mb, terminal: Terminal
) -> None:
    assert mb("set", "AUTH_SECRET", "--container", "api").exit_code == 0

    assert names_held(project, "api") == {"AUTH_SECRET"}
    assert names_held(project, "jobs") == set()
    refused = mb("set", "SOURCES__EXAMPLE__API_KEY", "--container", "serve_init")
    assert refused.exit_code == 2
    assert "for jobs only" in refused.output


def test_exec_env_starts_the_command_with_the_latest_value(
    keys_dir: Path,
    project: Path,
    mb: Mb,
    terminal: Terminal,
    entrypoint: Start,
) -> None:
    assert mb("set", "SOURCES__SHOPIFY__ACCESS_TOKEN").exit_code == 0
    terminal.value = "shpat_test_replaced_value_77c2"
    assert mb("set", "SOURCES__SHOPIFY__ACCESS_TOKEN").exit_code == 0
    provider = provider_for(load_project(project))
    assert isinstance(provider, SopsProvider)
    assert provider.age_key_file == keys_dir / "operator.key"

    started = entrypoint(
        "jobs",
        "--",
        "sh",
        "-c",
        'test "$SOURCES__SHOPIFY__ACCESS_TOKEN" = "$EXPECTED"',
        MB_SECRETS_PROVIDER="sops",
        PROJECT_ROOT=str(project),
        SOPS_AGE_KEY_FILE=str(keys_dir / "jobs.key"),
        EXPECTED=terminal.value,
    )

    assert started.returncode == 0
    assert provider.names("jobs") == {"SOURCES__SHOPIFY__ACCESS_TOKEN"}


# What a duckdb project with secrets_support's MANIFEST requires.
REQUIRED = (
    "DATABASE_URL",
    "MIGRATOR_DATABASE_URL",
    "AUDIT_DATABASE_URL",
    "AUTH_SECRET",
    "SOURCES__SHOPIFY__ACCESS_TOKEN",
    "SOURCES__EXAMPLE__API_KEY",
)


@pytest.fixture
def env_project(project: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    (project / "stack.yml").write_text(stack_yml("env"))
    for name in REQUIRED:
        monkeypatch.delenv(name, raising=False)
    return project


def test_check_with_the_env_provider_reads_this_process_and_says_so(
    env_project: Path, mb: Mb, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert mb("check").exit_code == 1

    for name in REQUIRED:
        monkeypatch.setenv(name, "from-the-environment")
    result = mb("check")

    assert result.exit_code == 0, result.output
    assert "environment of this process, not of the containers" in result.output


def test_set_with_the_env_provider_refuses_before_asking_for_a_value(
    env_project: Path, mb: Mb, terminal: Terminal
) -> None:
    result = mb("set", "SOURCES__EXAMPLE__API_KEY")

    assert result.exit_code == 2
    assert "stores nothing" in result.output
    assert terminal.prompts == []


def test_the_env_entrypoint_runs_the_command_as_it_is(entrypoint: Start) -> None:
    started = entrypoint(
        *("api", "--", "sh", "-c", 'printf "%s" "$MB_SECRETS_PROVIDER $1"', "x"),
        "it's",
        MB_SECRETS_PROVIDER="env",
    )

    assert (started.returncode, started.stdout) == (0, "env it's")


def test_infisical_settings_in_a_stack_file_with_a_key_twice_are_refused(
    project: Path,
) -> None:
    settings = {"project_id": "p", "environment": "prod", "domain": "https://x.test"}
    stack = project / "stack.yml"
    stack.write_text(stack_yml("infisical", **settings))
    loaded = load_project(project)
    stack.write_text(stack.read_text() + "name: other\n")

    with pytest.raises(ProjectError, match=r"^stack\.yml: line \d+: "):
        infisical_provider(loaded)
