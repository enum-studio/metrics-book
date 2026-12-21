import json
import os
import re
import stat
import subprocess
from pathlib import Path

import pytest
import yaml

from metrics_book import __version__
from metrics_book.assets import ASSETS
from metrics_book.dbt_rules.evaluator import EVALUATOR_VERSION
from metrics_book.init import (
    FirstCommit,
    InitError,
    init_project,
    make_project,
    name_from_directory,
)
from metrics_book.init.agents import (
    BEGIN,
    END,
    ManagedBlockError,
    managed_block,
    topic_files,
    with_managed_block,
)
from metrics_book.init.compose import project_compose
from metrics_book.monitoring_assets import MONITORING_FILES
from metrics_book.monitoring_paths import RUNTIME, RUNTIME_FILES
from metrics_book.project import (
    ProjectError,
    Schedule,
    StackConfig,
    WarehouseConfig,
    load_project,
)

IMAGE_VARIABLES = {
    "api": "MB_API_IMAGE",
    "jobs": "MB_JOBS_IMAGE",
    "anfra": "MB_ANFRA_IMAGE",
    "cerbos": "MB_CERBOS_IMAGE",
}


@pytest.fixture
def acme(tmp_path: Path) -> Path:
    init_project(tmp_path / "acme", "acme")
    return tmp_path / "acme"


def git(root: Path, *arguments: str) -> str:
    completed = subprocess.run(
        ["git", "-C", str(root), *arguments], capture_output=True, text=True, check=True
    )
    return completed.stdout.strip()


def test_init_writes_a_project_that_loads_pinned_to_this_mb(tmp_path: Path) -> None:
    project = init_project(tmp_path / "acme", "acme")

    assert project == load_project(tmp_path / "acme")
    assert project.stack == StackConfig(
        name="acme",
        format=4,
        core=__version__,
        warehouse=WarehouseConfig("duckdb", {}),
        secrets_provider="sops",
        schedules=(Schedule("chain", "0 * * * *", 600),),
        search_provider="openai",
        search_model="text-embedding-3-large",
        checks_off=(),
        sign_in_providers=(),
    )
    compose = (tmp_path / "acme/compose.yml").read_text()
    assert "sync_state" not in compose
    assert "SYNC_STATE_URI" not in compose and "SYNC_API_ORIGIN" not in compose


def test_sync_project_compose_mounts_private_jobs_state() -> None:
    compose = project_compose("acme", syncs_enabled=True)
    assert "SYNC_API_ORIGIN: ${MB_SYNC_API_ORIGIN:-}" in compose
    assert "SYNC_STATE_URI: file:///data/sync" in compose
    assert "source: sync_state" in compose
    assert "  sync_state: {}" in compose


def test_init_writes_the_project_layout(acme: Path) -> None:
    files = {
        path.relative_to(acme).as_posix()
        for path in acme.rglob("*")
        if path.is_file() and ".git" not in path.relative_to(acme).parts
    }
    standards = {
        f".metrics_book/standards/{path.name}"
        for path in (ASSETS / "standards").glob("*.md")
    }
    topics = {f".metrics_book/agents/{name}" for name in topic_files()}
    stack = {
        f".metrics_book/stack/{path.relative_to(ASSETS / 'stack').as_posix()}"
        for path in (ASSETS / "stack").rglob("*")
        if path.is_file()
    }
    access = {
        f"access/{path.relative_to(ASSETS / 'project/access').as_posix()}"
        for path in (ASSETS / "project/access").rglob("*")
        if path.is_file()
    }

    assert files == {
        "stack.yml",
        "compose.yml",
        "compose.warehouse_gateway.yml",
        "AGENTS.md",
        "secrets.yml",
        "shell.yml",
        "labels.yml",
        ".gitignore",
        ".github/CODEOWNERS",
        ".metrics_book/managed.lock.yml",
        # Cursor must ignore the same private files as the other agent tools.
        ".cursorignore",
        ".claude/settings.json",
        ".claude/launch.json",
        "access/service_accounts.yml",
        "access/domains.yml",
        "perf/budgets.yml",
        ".metrics_book/stack/monitoring/rules.yml",
        # Deployment reads these deterministic rendered files directly from git.
        *(str(RUNTIME / name) for name in RUNTIME_FILES),
        ".mcp.json",
        ".codex/config.toml",
        ".codex/rules/default.rules",
        ".cursor/mcp.json",
        ".cursor/cli.json",
        ".cursor/environment.json",
        ".devcontainer/devcontainer.json",
        *(
            f"{folder}/.gitkeep"
            for folder in [
                "pipelines",
                "terms",
                "pages",
                "jobs",
                "perf",
                "secrets",
                "actions",
                "records",
                "connections",
                "alerts",
            ]
        ),
        "transform/seeds/dbt_project_evaluator_exceptions.csv",
        "transform/models/README.md",
        "transform/models/templates/README.md",
        "transform/tests/.gitkeep",
        "transform/dbt_project.yml",
        "transform/packages.yml",
        "transform/package-lock.yml",
        "transform/macros/generate_schema_name.sql",
        "transform/macros/profiling.sql",
        "transform/macros/json_values.sql",
        "semantic/models/.gitkeep",
        "semantic/datasets/.gitkeep",
        "semantic/apps/.gitkeep",
        *access,
        *standards,
        *topics,
        *stack,
    }
    assert stack == {
        ".metrics_book/stack/runner/src/metrics_book_runner/warehouse_gateway.py",
        ".metrics_book/stack/postgres/init/01_roles_and_databases.sh",
        ".metrics_book/stack/postgres/init/02_access_owner.sql",
        ".metrics_book/stack/postgres/init/03_sync_roles.sql",
        ".metrics_book/stack/postgres/init/04_publication.sql",
        ".metrics_book/stack/postgres/init/05_sender_hba.sh",
        # Run by mb secrets provision with bash, never by the entrypoint.
        ".metrics_book/stack/postgres/init/activate_sender",
        ".metrics_book/stack/postgres/init/pg_hba.conf",
        ".metrics_book/stack/postgres/sandbox/01_restore.sql",
        ".metrics_book/stack/cerbos/config.yaml",
        ".metrics_book/stack/monitoring/prepare_store.py",
        ".metrics_book/stack/monitoring/filesystem/.gitkeep",
        ".metrics_book/stack/monitoring/textfiles/.gitkeep",
        # The frozen native profile ships only its allowlisted templates.
        *(f".metrics_book/stack/monitoring/{name}" for name in MONITORING_FILES),
    }
    assert "naming.md" in {Path(name).name for name in standards}
    assert {
        "access/policies/dataset.yaml",
        "access/tests/default_roles_test.yaml",
    } <= access
    assert yaml.safe_load((acme / "secrets.yml").read_text()) == []


def test_the_access_policies_and_their_tests_are_the_cores_defaults(
    acme: Path,
) -> None:
    for source in (ASSETS / "project/access").rglob("*.yaml"):
        copy = acme / "access" / source.relative_to(ASSETS / "project/access")
        assert copy.read_text() == source.read_text()


def test_init_writes_the_dbt_project_with_the_stacks_rules_and_no_template(
    acme: Path,
) -> None:
    text = (acme / "transform/dbt_project.yml").read_text()
    dbt_project = yaml.safe_load(text)

    assert dbt_project["name"] == "acme"
    assert dbt_project["profile"] == "metrics_book"
    assert dbt_project["flags"] == {"indirect_selection": "buildable"}
    assert dbt_project["models"] == {"acme": {"+pre-hook": "{{ start_profiling() }}"}}
    assert "ecommerce" not in text


def test_init_lists_the_evaluator_at_the_version_mb_check_runs(acme: Path) -> None:
    packages = yaml.safe_load((acme / "transform/packages.yml").read_text())

    assert packages == {
        "packages": [
            {"package": "dbt-labs/dbt_project_evaluator", "version": EVALUATOR_VERSION}
        ]
    }
    lock = yaml.safe_load((acme / "transform/package-lock.yml").read_text())
    assert {entry["name"] for entry in lock["packages"]} == {
        "dbt_utils",
        "dbt_project_evaluator",
    }
    from metrics_book.dbt_packages import validate_lock

    validate_lock(acme)


def test_init_writes_the_stacks_macros_as_the_core_has_them(acme: Path) -> None:
    for name in ["generate_schema_name.sql", "profiling.sql", "json_values.sql"]:
        written = (acme / "transform/macros" / name).read_text()
        assert written == (ASSETS / "project" / name).read_text()


def test_the_standards_are_the_cores_own(acme: Path) -> None:
    for source in (ASSETS / "standards").glob("*.md"):
        assert (acme / ".metrics_book/standards" / source.name).read_text() == (
            source.read_text()
        )


def test_init_commits_the_project_to_a_new_repository_on_main(
    tmp_path: Path,
) -> None:
    _, first_commit = make_project(tmp_path / "acme", "acme")

    acme = tmp_path / "acme"
    assert first_commit is FirstCommit.MADE
    assert git(acme, "rev-parse", "--show-toplevel") == str(acme.resolve())
    assert git(acme, "symbolic-ref", "--short", "HEAD") == "main"
    assert git(acme, "log", "--format=%s") == "Start the project with mb init"
    assert git(acme, "status", "--porcelain") == ""


def test_the_new_project_ignores_the_monitoring_textfiles(tmp_path: Path) -> None:
    make_project(tmp_path / "acme", "acme")
    acme = tmp_path / "acme"
    textfiles = acme / ".metrics_book/stack/monitoring/textfiles"
    textfiles.mkdir(parents=True, exist_ok=True)
    (textfiles / "metrics_book_host.prom").write_text("x 1\n")

    assert git(acme, "status", "--porcelain", "--untracked=all") == ""
    assert git(acme, "check-ignore", str(textfiles / "metrics_book_host.prom"))


def test_init_writes_exact_modes_under_a_group_writable_umask(tmp_path: Path) -> None:
    """mb check refuses a host monitoring copy whose mode is not the core's, so
    a Linux user with umask 002 must still get 0644 files and 0755 scripts."""
    from metrics_book.checks.cerbos import _server_refusal

    previous = os.umask(0o002)
    try:
        init_project(tmp_path / "acme", "acme")
    finally:
        os.umask(previous)
    project = tmp_path / "acme"
    written = [
        path
        for path in project.rglob("*")
        if path.is_file() and ".git" not in path.relative_to(project).parts
    ]
    assert written
    assert {
        path.relative_to(project).as_posix(): stat.S_IMODE(path.stat().st_mode)
        for path in written
        if stat.S_IMODE(path.stat().st_mode)
        != (0o755 if path.suffix == ".sh" else 0o644)
    } == {}
    assert _server_refusal(project) is None


@pytest.mark.usefixtures("no_git_identity")
def test_without_a_git_identity_the_project_is_left_uncommitted(
    tmp_path: Path,
) -> None:
    _, first_commit = make_project(tmp_path / "acme", "acme")

    acme = tmp_path / "acme"
    assert first_commit is FirstCommit.NO_GIT_IDENTITY
    assert git(acme, "symbolic-ref", "--short", "HEAD") == "main"
    assert git(acme, "rev-list", "--all") == ""
    assert "?? stack.yml" in git(acme, "status", "--porcelain", "--untracked=all")


def test_init_inside_a_git_repository_makes_no_second_one_and_no_commit(
    tmp_path: Path,
) -> None:
    subprocess.run(["git", "init", "--quiet", str(tmp_path)], check=True)

    _, first_commit = make_project(tmp_path / "examples" / "acme", "acme")

    assert first_commit is FirstCommit.INSIDE_A_REPOSITORY
    assert not (tmp_path / "examples" / "acme" / ".git").exists()
    assert git(tmp_path, "rev-list", "--all") == ""


def test_init_refuses_a_folder_that_is_not_empty(tmp_path: Path) -> None:
    (tmp_path / "notes.txt").write_text("mine\n")

    with pytest.raises(InitError, match="is not empty"):
        init_project(tmp_path, "acme")
    assert [path.name for path in tmp_path.iterdir()] == ["notes.txt"]


def test_init_refuses_a_file(tmp_path: Path) -> None:
    (tmp_path / "acme").write_text("")

    with pytest.raises(InitError, match="is a file"):
        init_project(tmp_path / "acme", "acme")


@pytest.mark.parametrize("name", ["Acme", "acme-shop", "acme #shop", "acme\nformat: 2"])
def test_init_refuses_a_name_that_does_not_fit_and_writes_nothing(
    tmp_path: Path, name: str
) -> None:
    with pytest.raises(ProjectError, match=r"^stack\.yml: name: .+ snake_case"):
        init_project(tmp_path / "acme", name)
    assert not (tmp_path / "acme").exists()


@pytest.mark.parametrize("name", ["null", "true", "false", "yes", "no", "on", "off"])
def test_init_refuses_a_name_yaml_reads_as_a_value_and_leaves_the_folder_empty(
    tmp_path: Path, name: str
) -> None:
    target = tmp_path / "acme"
    target.mkdir()

    with pytest.raises(
        ProjectError, match=rf'^stack\.yml: name is "{name}"; YAML reads that word as'
    ):
        init_project(target, name)

    assert list(target.iterdir()) == []
    assert init_project(target, "acme").stack.name == "acme"


@pytest.mark.parametrize(
    ("folder", "name"),
    [("acme-shop", "acme_shop"), ("Acme Shop", "acme_shop"), ("acme", "acme")],
)
def test_the_default_name_is_the_folders_in_snake_case(folder: str, name: str) -> None:
    assert name_from_directory(Path("/work") / folder) == name


def test_compose_is_the_cores_with_the_projects_image_names(acme: Path) -> None:
    text = (acme / "compose.yml").read_text()

    for service, variable in IMAGE_VARIABLES.items():
        unset = f"${{{variable}:?{variable} is not set; mb build sets it"
        named = f"{unset} to acme-{service}:<git sha>}}"
        assert named in text
        text = text.replace(named, unset + "}")
    text = text.replace("source: ./.metrics_book/stack/", "source: ./")
    project_textfiles = (
        "${MB_TEXTFILES_PATH:-./.metrics_book/stack/monitoring/textfiles}"
    )
    assert project_textfiles in text
    text = text.replace(
        project_textfiles, "${MB_TEXTFILES_PATH:-./monitoring/textfiles}"
    )
    expected = yaml.safe_load((ASSETS / "compose.yml").read_text())
    expected["services"]["jobs"]["environment"].pop("SYNC_API_ORIGIN")
    expected["services"]["jobs"]["environment"].pop("SYNC_STATE_URI")
    expected["services"]["jobs"]["volumes"] = [
        volume
        for volume in expected["services"]["jobs"]["volumes"]
        if volume.get("source") != "sync_state"
    ]
    expected["volumes"].pop("sync_state")
    assert yaml.safe_load(text) == expected


def test_every_file_compose_binds_is_in_the_project(acme: Path) -> None:
    services = yaml.safe_load((acme / "compose.yml").read_text())["services"]
    # Monitor runtime files are rendered when the optional profile is selected.
    for service in services.values():
        assert service.get("profiles") in (None, ["restarts_only"])
    binds = [
        volume["source"]
        for service in services.values()
        if not service.get("profiles")
        for volume in service.get("volumes", [])
        if isinstance(volume, dict) and volume["type"] == "bind"
    ]

    # The age keys and machine identities are the host's, never the project's;
    # unset, each container gets an empty file and fails closed.
    host = [source for source in binds if source.startswith("${")]
    assert host == [
        "${API_AGE_KEY_FILE:-/dev/null}",
        "${API_INFISICAL_IDENTITY_FILE:-/dev/null}",
        "${ANFRA_AGE_KEY_FILE:-/dev/null}",
        "${SERVE_INIT_AGE_KEY_FILE:-/dev/null}",
        "${JOBS_AGE_KEY_FILE:-/dev/null}",
        "${JOBS_INFISICAL_IDENTITY_FILE:-/dev/null}",
        "${BACKUP_PATH:-./backups}",
        # The isolated restore service reads the backup too.
        "${BACKUP_PATH:-./backups}",
    ]
    project = [source for source in binds if source not in host]
    assert project == [
        "./.metrics_book/stack/postgres/init",
        "./.metrics_book/stack/cerbos/config.yaml",
        "./.metrics_book/stack/postgres/sandbox",
    ]
    for source in project:
        assert (acme / source).exists(), source


def test_the_postgres_init_scripts_are_committed_executable(acme: Path) -> None:
    # The postgres entrypoint runs an executable script and sources any other;
    # the health check also runs 05_sender_hba.sh directly.
    scripts = sorted((acme / ".metrics_book/stack/postgres/init").glob("*.sh"))

    assert [script.name for script in scripts] == [
        "01_roles_and_databases.sh",
        "05_sender_hba.sh",
    ]
    for script in scripts:
        assert script.stat().st_mode & 0o111 == 0o111, script.name
        assert git(acme, "ls-files", "--stage", "--", str(script)).startswith("100755")


def test_compose_says_mb_writes_it(acme: Path) -> None:
    text = (acme / "compose.yml").read_text()

    assert text.startswith("# Written by mb from the stack/compose.yml")
    assert "compose_security_test" not in text


def test_claude_may_run_mb_and_may_not_read_secret_files(acme: Path) -> None:
    permissions = json.loads((acme / ".claude/settings.json").read_text())[
        "permissions"
    ]

    assert "Bash(mb *)" in permissions["allow"]
    assert {
        "Read(**/.env*)",
        "Read(**/*.key)",
        "Read(~/.config/metrics-book/age/**)",
    } <= set(permissions["deny"])


def test_git_ignores_env_files_keys_and_duckdb_files(acme: Path) -> None:
    for name in [".env", ".env.local", "secrets/jobs.key", "build.duckdb"]:
        (acme / name).parent.mkdir(parents=True, exist_ok=True)
        (acme / name).write_text("x\n")
        assert git(acme, "check-ignore", name) == name
    (acme / "secrets/jobs.enc.yaml").write_text("x: 1\n")
    assert git(acme, "status", "--porcelain", "--", "secrets/jobs.enc.yaml")


def test_agents_md_holds_the_projects_part_then_the_managed_block_once(
    acme: Path,
) -> None:
    text = (acme / "AGENTS.md").read_text()

    assert text.startswith("# acme\n\n## This project\n")
    assert text.count(BEGIN) == text.count(END) == 1
    assert managed_block() in text
    workflow = (acme / ".metrics_book/agents/workflow.md").read_text()
    assert ".metrics_book/state/check/progress-<UTC time>-<pid>.jsonl" in workflow
    assert "newest file is the latest run" in workflow
    assert text.index("## This project") < text.index(BEGIN)


def test_the_block_stays_short_and_points_to_each_topic_file_once(acme: Path) -> None:
    block = managed_block()
    topics = sorted((acme / ".metrics_book/agents").glob("*.md"))

    assert topics and {t.name for t in topics} == set(topic_files())
    # Claude Code recommends under 200 lines a file; Codex reads 32 KiB of
    # AGENTS.md files in all, and mb init writes the project's own part first.
    assert block.count("\n") <= 260
    assert len(block.encode()) <= 20 * 1024
    for topic in topics:
        pointer = f"`.metrics_book/agents/{topic.name}`"
        assert block.count(pointer) == 1, topic.name
        assert topic.read_text().count("\n") <= 200, topic.name
        assert "Read it before you " in topic.read_text(), topic.name
    named = set(re.findall(r"`\.metrics_book/agents/([a-z-]+\.md)`", block))
    assert named == {t.name for t in topics}


def test_the_always_on_rules_stay_in_the_block_not_behind_a_pointer() -> None:
    block = managed_block()
    for rule in (
        "Never read, print (`env`, `echo $NAME`), log or commit a secret value.",
        "Never delete, skip or loosen a security test to make a change pass.",
        "Agents do not run access-changing commands unless a person tells them to.",
        "Agents do not run curation-changing commands unless a person tells them to.",
        "never edit them\n  by hand.",
        "1. A branch per task; never commit to `main`.",
        "A policy tag such as `pii` marks columns whose values not everyone may see.",
        "on a deployment, in the jobs service, only when a person asks for it",
        "when a person\nasks for it, a chain can build only what changed",
        "An agent never runs activation against a deployment.",
        "Production agents remain read-only and use `mb verify`.",
        "Only people may enqueue an operations job",
        "Keep it out of transcripts, logs and other tools.",
        "keep them private and\nout of git.",
        "Changes to `sops.age` recipients or `enc` need explicit review",
        "only when a person asks: it\nmessages the whole team.",
        "Never roll back\nor open a revert pull request",
        "Anonymous demo access: never enable it for real data.",
        "Agents never inspect it.",
        "Require code owner review on main.",
    ):
        assert rule in block, rule


def test_the_managed_block_names_only_standards_that_ship(acme: Path) -> None:
    block = managed_block()
    named = {
        word.strip("`,")
        for word in block.split()
        if word.strip("`,").startswith(".metrics_book/standards/")
        and word.strip("`,").endswith(".md")
    }

    assert len(named) == 7
    for path in named:
        assert (acme / path).is_file(), path


def test_rewriting_the_block_keeps_what_the_organisation_wrote(acme: Path) -> None:
    own = "## This project\n\nOrders from the test shop are excluded.\n"
    text = f"# acme\n\nNotes above.\n\n{BEGIN}\nan old block\n{END}\n\n{own}"

    rewritten = with_managed_block(text)

    assert rewritten == f"# acme\n\nNotes above.\n\n{managed_block()}\n{own}"


def test_rewriting_needs_both_markers() -> None:
    with pytest.raises(ManagedBlockError, match="no block from"):
        with_managed_block(f"# acme\n\n{BEGIN}\nno end\n")


def test_init_uses_database_access_without_an_assignment_file(tmp_path: Path) -> None:
    from metrics_book.project import load_database_project

    project = init_project(tmp_path / "database_project", "database_project")
    assert not (project.root / "access/assignments.yml").exists()
    assert (project.root / "access/service_accounts.yml").is_file()
    assert load_database_project(project.root).stack.name == "database_project"
