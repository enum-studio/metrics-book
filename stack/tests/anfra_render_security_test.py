import os
import subprocess
import sys
import time
from collections.abc import Iterator
from pathlib import Path
from secrets import token_hex

import pytest
from anfra_render_support import run_process_group
from docker_test_support import record_resource

from metrics_book.project.warehouse_traits import warehouse_traits
from metrics_book.secrets.manifest import read_entries

ROOT = Path(__file__).resolve().parents[2]
TEST_PATH = "/opt/homebrew/opt/coreutils/libexec/gnubin:" + os.defpath
CREDENTIAL = "WAREHOUSE_TEST_READER_PRIVATE_KEY"
SCRIPT = ROOT / "stack/secrets/anfra_render.sh"


def test_default_credentials_are_removed(renderer: Path) -> None:
    names = [
        "WAREHOUSE_BIGQUERY_CREDENTIALS_JSON",
        "WAREHOUSE_SNOWFLAKE_PRIVATE_KEY",
        "ANFRA_CANAL_QUERY_ENV_WAREHOUSE_SNOWFLAKE_PRIVATE_KEY",
        "SNOWFLAKE_DISABLE_PLATFORM_DETECTION",
        "GOOGLE_APPLICATION_CREDENTIALS",
        "GOOGLE_API_KEY",
        "GCLOUD_PROJECT",
        "GCE_METADATA_HOST",
        "GCE_METADATA_IP",
        "CLOUDSDK_CONFIG",
        "ANFRA_CANAL_QUERY_ENV_GOOGLE_APPLICATION_CREDENTIALS",
        "ANFRA_CANAL_QUERY_ENV_GCE_METADATA_HOST",
        "SF_PASSWORD",
        "AZURE_CLIENT_SECRET",
        "ANFRA_CANAL_QUERY_ENV_SF_PASSWORD",
        "ANFRA_CANAL_QUERY_ENV_AZURE_CLIENT_SECRET",
        "SNOWFLAKE_HOME",
        "SNOWFLAKE_DEFAULT_CONNECTION_NAME",
        "SNOWFLAKE_PASSWORD",
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        "AWS_PROFILE",
        "AWS_SHARED_CREDENTIALS_FILE",
        "AWS_CONFIG_FILE",
        "AWS_WEB_IDENTITY_TOKEN_FILE",
        "AWS_CONTAINER_CREDENTIALS_FULL_URI",
        "ANFRA_CANAL_QUERY_ENV_SNOWFLAKE_DISABLE_PLATFORM_DETECTION",
        "ANFRA_CANAL_QUERY_ENV_SNOWFLAKE_HOME",
        "ANFRA_CANAL_QUERY_ENV_SNOWFLAKE_DEFAULT_CONNECTION_NAME",
        "ANFRA_CANAL_QUERY_ENV_AWS_ACCESS_KEY_ID",
        "ANFRA_CANAL_QUERY_ENV_AWS_CONTAINER_CREDENTIALS_FULL_URI",
        "PGPASSWORD",
        "PGHOST",
        "PGSERVICEFILE",
        "ANFRA_CANAL_QUERY_ENV_PGPASSWORD",
        "ANFRA_NODE_ENV_PGHOST",
    ]
    names += [name.lower() for name in names] + [name.title() for name in names]
    result = render_process(
        renderer,
        {CREDENTIAL: token_hex(24), **dict.fromkeys(names, token_hex(24))},
        [
            sys.executable,
            "-c",
            f"import os; assert not set({[CREDENTIAL, *names]!r}) & os.environ.keys()",
        ],
    )
    assert result.returncode == 0, result.stderr


def warehouse_names() -> list[str]:
    """Every name a warehouse has: its secrets and what it sets for its dbt step."""
    core = ROOT / "apps/cli/src/metrics_book/secrets/core.yml"
    names = [
        secret.name
        for secret in read_entries(core, core=True)
        if any(setting == "warehouse.type" for setting, _ in secret.only_when)
    ]
    for traits in warehouse_traits().values():
        names += traits.fixed_environment_names
    assert any("BIGQUERY" in name for name in names)
    assert any("SNOWFLAKE" in name for name in names)
    return names


def test_no_warehouse_variable_reaches_the_pinned_anfra(anfra_image: str) -> None:
    """The image's own chain, with the command anfra is replaced by `env`."""
    values = dict.fromkeys(
        [*warehouse_names(), CREDENTIAL, "GOOGLE_APPLICATION_CREDENTIALS"],
        token_hex(24),
    )
    result = run_process_group(
        [
            *("docker", "run", "--rm", "--network=none", "--read-only"),
            *("--cap-drop=ALL", "--security-opt=no-new-privileges:true"),
            *("--pids-limit=64", "--tmpfs=/tmp:size=64m"),
            *("--env", "MB_SECRETS_PROVIDER=env", "--env", "MB_KEPT=yes"),
            *(option for name in values for option in ("--env", name)),
            *(anfra_image, "env"),
        ],
        env={"PATH": os.environ["PATH"], "HOME": os.environ["HOME"], **values},
        timeout=120,
        text=True,
    )
    assert result.returncode == 0, result.stderr
    names = {line.partition("=")[0] for line in result.stdout.splitlines()}
    assert "MB_KEPT" in names
    assert not names & values.keys()
    assert not any(value in result.stdout for value in values.values())


def test_pinned_client_reads_no_ambient_credential(
    tmp_path: Path, anfra_image: str
) -> None:
    from anfra_render_support import run_anfra

    config, repo = tmp_path / "config", tmp_path / "repo"
    config.mkdir()
    (repo / ".anfra").mkdir(parents=True)
    (repo / ".anfra/data_sources.yml").write_text(
        "data_sources:\n  serve:\n    type: bigquery\n"
        "    connection:\n      project_id: test\n"
    )
    (repo / "credential_probe.json").write_text("{}")
    values = {"GOOGLE_APPLICATION_CREDENTIALS": "/repo/credential_probe.json"}
    command = ["query", "--lang", "sql", "--data-source", "serve", "select 1"]
    control = run_anfra(anfra_image, config, repo, values, command, render=False)
    scrubbed = run_anfra(anfra_image, config, repo, values, command)
    assert control.returncode == scrubbed.returncode == 1
    for result in (control, scrubbed):
        error = result.stdout + result.stderr
        assert "CredentialsJson" in error and "required" in error
        assert "missing 'type' field" not in error


@pytest.fixture(scope="module")
def anfra_image(
    docker_engine: None, tmp_path_factory: pytest.TempPathFactory
) -> Iterator[str]:
    from anfra_render_support import build_anfra_image

    yield from build_anfra_image(tmp_path_factory.mktemp("anfra_image"), ROOT)


def start_on_scratch(anfra_image: str, name: str, mount: str) -> str:
    """anfra's own chain under compose's limits, with a file left as by a spill.
    Returns the folder it made for itself."""
    record_resource("container", name)
    docker(
        *("run", "--detach", "--name", name, "--network=none", "--read-only"),
        *("--cap-drop=ALL", "--security-opt=no-new-privileges:true"),
        *("--pids-limit=64", "--tmpfs=/tmp:size=64m", mount),
        "--entrypoint=anfra_render.sh",
        *(anfra_image, "/usr/bin/tini", "--", "sh", "-c"),
        "mkdir /tmp/anfra_scratch/run && touch /tmp/anfra_scratch/run/spilled"
        " && echo ready && exec sleep 300",
    )
    deadline = time.monotonic() + 60
    while "ready" not in docker("logs", name):
        assert time.monotonic() < deadline
        time.sleep(0.2)
    return docker("exec", name, "readlink", "/tmp/anfra_scratch").strip()


def test_each_anfra_spills_to_a_folder_of_its_own_and_clears_the_dead_ones(
    anfra_image: str,
) -> None:
    from apps.cli.tests.cli_support import resource_prefix

    prefix = f"{resource_prefix()}-scratch-{token_hex(6)}"
    record_resource("volume", prefix)
    docker("volume", "create", prefix)
    mount = f"--volume={prefix}:/data/anfra_scratch"
    names = [f"{prefix}-{index}" for index in range(3)]

    def folders(name: str) -> set[str]:
        listed = docker("exec", name, "sh", "-c", "ls -d /data/anfra_scratch/*/run")
        return {line.removesuffix("/run") for line in listed.split()}

    try:
        # The project's image holds this folder, and a new volume takes its owner.
        docker(
            *("run", "--rm", "--network=none", "--user=0:0", mount),
            *("--entrypoint=install", anfra_image),
            *("-d", "-o", "1000", "-g", "1000", "-m", "0700", "/data/anfra_scratch"),
        )
        one = start_on_scratch(anfra_image, names[0], mount)
        two = start_on_scratch(anfra_image, names[1], mount)
        # The second start left the first one's files alone: it still runs.
        assert one != two
        assert folders(names[1]) == {one, two}
        docker("kill", names[0])
        # Nothing a dead process left stops the next start, and loose files go too.
        docker(
            *("exec", names[1], "sh", "-c"),
            "cd /data/anfra_scratch && touch .loose loose && mkdir .dead"
            " && mkdir -m 0 shut",
        )
        three = start_on_scratch(anfra_image, names[2], mount)
        assert folders(names[2]) == {two, three}
        everything = docker("exec", names[2], "ls", "-A", "/data/anfra_scratch")
        assert {f"/data/anfra_scratch/{name}" for name in everything.split()} == {
            two,
            three,
        }
        mode = docker("exec", names[2], "stat", "-c", "%a %u", three).strip()
        assert mode == "700 1000"
    finally:
        for arguments in (("rm", "--force", *names), ("volume", "rm", prefix)):
            run_process_group(["docker", *arguments], timeout=120)


def docker(*arguments: str) -> str:
    result = run_process_group(["docker", *arguments], timeout=120, text=True)
    assert result.returncode == 0, result.stderr
    return result.stdout


@pytest.fixture
def renderer(tmp_path: Path) -> Path:
    script = tmp_path / "render.sh"
    script.write_text(SCRIPT.read_text())
    script.chmod(0o755)
    return script


def render_process(
    script: Path, values: dict[str, str], command: list[str] | None = None
) -> subprocess.CompletedProcess[str]:
    arguments = [str(script), *(command if command is not None else ["true"])]
    return run_process_group(
        arguments,
        env={"PATH": TEST_PATH, **values},
        text=True,
        timeout=300,
    )


def test_the_command_is_executed_unchanged(renderer: Path) -> None:
    result = render_process(
        Path("bash"),
        {},
        [
            str(renderer),
            "bash",
            "-c",
            'test "$1" = "two words" && test "$(umask)" = 0022 || exit 22; exit 23',
            "_",
            "two words",
        ],
    )
    assert result.returncode == 23


def test_the_scratch_helpers_receive_no_exported_credential(
    renderer: Path, tmp_path: Path
) -> None:
    scratch, tools = tmp_path / "scratch", tmp_path / "tools"
    (scratch / "dead").mkdir(parents=True)
    (scratch / "loose").touch()
    tools.mkdir()
    seen = tmp_path / "seen"
    # flock is the first child of the block; it is not on every host.
    (tools / "flock").write_text(f"#!/bin/sh\nenv >> {seen}\n")
    (tools / "mktemp").write_text(
        f'#!/bin/sh\nenv >> {seen}\nPATH={TEST_PATH} exec mktemp "$@"\n'
    )
    for tool in tools.iterdir():
        tool.chmod(0o755)
    link = tmp_path / "link"
    renderer.write_text(
        renderer.read_text()
        .replace("/data/anfra_scratch", str(scratch))
        .replace("/tmp/anfra_scratch", str(link))
    )
    result = render_process(
        renderer, {CREDENTIAL: token_hex(16), "PATH": f"{tools}:{TEST_PATH}"}
    )
    assert result.returncode == 0, result.stderr
    # flock three times, for the volume, the dead folder and its own, and mktemp.
    assert seen.read_text().count(f"PATH={tools}") == 4
    assert CREDENTIAL not in seen.read_text()
    assert list(scratch.iterdir()) == [link.resolve()]


def test_anfra_starts_when_it_can_neither_clear_nor_make_a_scratch_folder(
    renderer: Path, tmp_path: Path
) -> None:
    scratch, tools = tmp_path / "scratch", tmp_path / "tools"
    (scratch / "dead").mkdir(parents=True)
    tools.mkdir()
    for name, code in (("flock", 0), ("rm", 1), ("mktemp", 1)):
        (tools / name).write_text(f"#!/bin/sh\nexit {code}\n")
        (tools / name).chmod(0o755)
    renderer.write_text(
        renderer.read_text()
        .replace("/data/anfra_scratch", str(scratch))
        .replace("/tmp/anfra_scratch", str(tmp_path / "link"))
    )
    result = render_process(
        renderer, {"PATH": f"{tools}:{TEST_PATH}"}, ["echo", "started"]
    )
    assert (result.returncode, result.stdout) == (0, "started\n"), result.stderr
    assert f"anfra_scratch_left: {scratch / 'dead'}" in result.stderr
    assert "anfra_scratch_missing" in result.stderr


def test_privileged_shebang_ignores_startup_hooks(
    renderer: Path, tmp_path: Path
) -> None:
    hook = tmp_path / "startup.sh"
    hook.write_text(
        "printf 'startup_hook_ran\\n' >&2\ntrap 'printf debug_hook_ran >&2' DEBUG\n"
    )
    result = render_process(
        renderer,
        {
            CREDENTIAL: token_hex(16),
            "BASH_ENV": str(hook),
            "BASH_FUNC_set%%": "() { printf imported_function_ran >&2; }",
        },
    )
    assert result.returncode == 0
    assert result.stderr == ""


@pytest.mark.parametrize("provider", ["env", "infisical"])
def test_full_chain_ignores_startup_hooks(
    renderer: Path, tmp_path: Path, provider: str
) -> None:
    hook = tmp_path / "startup.sh"
    hook.write_text("printf 'startup_hook_ran\\n' >&2\n")
    result = render_process(
        ROOT / "stack/secrets/with_secrets.sh",
        {
            "MB_SECRETS_PROVIDER": provider,
            CREDENTIAL: token_hex(16),
            "BASH_ENV": str(hook),
            "BASH_FUNC_set%%": "() { printf imported_function_ran >&2; }",
        },
        ["anfra", "--", str(renderer), "true"],
    )
    assert result.returncode == 0, result.stderr
    assert result.stderr == ""
