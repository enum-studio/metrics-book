import os
import stat
import subprocess
import sys
import time
from collections.abc import Iterator
from pathlib import Path
from secrets import token_hex

import pytest
import yaml
from anfra_render_support import run_process_group
from docker_test_support import record_resource

ROOT = Path(__file__).resolve().parents[2]
TEST_PATH = "/opt/homebrew/opt/coreutils/libexec/gnubin:" + os.defpath
READER = "WAREHOUSE_TEST_READER_PRIVATE_KEY"
OTHER = "WAREHOUSE_TEST_READER_CREDENTIALS_JSON"
SCRIPT = ROOT / "stack/secrets/anfra_render.sh"


@pytest.mark.parametrize("marker", [False, True])
def test_default_credentials_are_removed(
    renderer: tuple[Path, Path, Path], marker: bool
) -> None:
    script, config, _ = renderer
    if marker:
        (config / "data_sources.credential").write_text(f"private_key {READER}\n")
    names = [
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
    ]
    names += [name.lower() for name in names] + [name.title() for name in names]
    result = render_process(
        script,
        {
            READER: token_hex(24),
            "SNOWFLAKE_DISABLE_PLATFORM_DETECTION": "false",
            **dict.fromkeys(names, token_hex(24)),
        },
        [
            sys.executable,
            "-c",
            f"import os; assert not set({names!r}) & os.environ.keys(); "
            "assert os.environ['SNOWFLAKE_DISABLE_PLATFORM_DETECTION'] == 'true'",
        ],
    )
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize("missing", [False, True])
def test_image_marker_renders_or_refuses_missing_reader(
    renderer: tuple[Path, Path, Path], missing: bool
) -> None:
    script, config, output = renderer
    image = config / "image"
    image.mkdir()
    (config / "data_sources.template.yml").rename(image / "data_sources.template.yml")
    (image / "data_sources.credential").write_text(f"private_key {READER}\n")
    script.write_text(script.read_text().replace("/repo/.anfra", str(image)))
    value = token_hex(24)
    result = render_process(script, {} if missing else {READER: value})
    assert result.returncode == int(missing), result.stderr
    if missing:
        assert "credential_invalid" in result.stderr
        assert not list(output.iterdir())
    else:
        assert (
            yaml.safe_load((output / "data_sources.yml").read_text())["data_sources"][
                "serve"
            ]["connection"]["private_key"]
            == value
        )


def test_pinned_client_requires_explicit_reader_json(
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


def test_pinned_reader_refuses_disk_output(tmp_path: Path, anfra_image: str) -> None:
    from anfra_render_support import run_anfra

    config, repo = tmp_path / "config", tmp_path / "repo"
    config.mkdir()
    repo.mkdir()
    (config / "data_sources.credential").write_text(f"private_key {READER}\n")
    result = run_anfra(
        anfra_image,
        config,
        repo,
        {READER: token_hex(24)},
        ["validate"],
        credential_tmpfs=False,
    )
    assert result.returncode == 1
    assert "credential_invalid" in result.stderr
    assert "output=not_private_tmpfs" in result.stderr


def test_shared_marker_takes_precedence(renderer: tuple[Path, Path, Path]) -> None:
    script, config, output = renderer
    image = config / "image"
    image.mkdir()
    (config / "data_sources.credential").write_text(f"private_key {READER}\n")
    (image / "data_sources.credential").write_text(f"credentials_json {OTHER}\n")
    script.write_text(script.read_text().replace("/repo/.anfra", str(image)))
    value = token_hex(24)
    assert render_process(script, {READER: value}).returncode == 0
    source = yaml.safe_load((output / "data_sources.yml").read_text())
    assert source["data_sources"]["serve"]["connection"]["private_key"] == value


@pytest.mark.parametrize("kind", ["mode", "link"])
def test_reader_refuses_non_private_output(
    renderer: tuple[Path, Path, Path], kind: str
) -> None:
    script, config, output = renderer
    (config / "data_sources.credential").write_text(f"private_key {READER}\n")
    if kind == "mode":
        output.chmod(0o755)
    else:
        target = output.with_name("target")
        output.rename(target)
        output.symlink_to(target)
    result = render_process(script, {READER: token_hex(24)})
    assert result.returncode == 1
    assert "output=not_private_tmpfs" in result.stderr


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
def renderer(tmp_path: Path) -> tuple[Path, Path, Path]:
    config, output = tmp_path / "config", tmp_path / "credentials"
    config.mkdir()
    output.mkdir(mode=0o700)
    script = tmp_path / "render.sh"
    script.write_text(host_renderer_source(config, output))
    (config / "data_sources.template.yml").write_text(
        "data_sources:\n  serve:\n    type: sample\n"
        "    connection:\n      user: reader\n"
    )
    script.chmod(0o755)
    return script, config, output


def host_renderer_source(config: Path, output: Path) -> str:
    # Byte-rendering tests use the host filesystem; pinned tests enforce tmpfs.
    result = render_process(Path("stat"), {}, ["-f", "-c", "%T", str(output)])
    result.check_returncode()
    filesystem = result.stdout.strip()
    return (
        SCRIPT.read_text()
        .replace("/data/anfra_config", str(config))
        .replace("/run/anfra_credentials", str(output))
        .replace("== tmpfs", f"== {filesystem}")
    )


@pytest.mark.parametrize("key", ["credentials_json", "private_key"])
@pytest.mark.parametrize("ending", ["", "\n", "\n\n"])
def test_render_round_trips_and_removes_environment(
    renderer: tuple[Path, Path, Path], key: str, ending: str
) -> None:
    script, config, output = renderer
    name = OTHER if key == "credentials_json" else READER
    value = token_hex(24) + '\n: "quoted"\nlast line' + ending
    (config / "data_sources.credential").write_text(f"{key} {name}\n")
    result = render_process(
        Path("bash"),
        {name: value, "SHELLOPTS": "xtrace"},
        [
            str(script),
            "bash",
            "-c",
            'test -z "${WAREHOUSE_TEST_READER_PRIVATE_KEY+x}'
            '${WAREHOUSE_TEST_READER_CREDENTIALS_JSON+x}"',
        ],
    )
    assert result.returncode == 0, result.stderr
    rendered = output / "data_sources.yml"
    assert (
        yaml.safe_load(rendered.read_text())["data_sources"]["serve"]["connection"][key]
        == value
    )
    assert stat.S_IMODE(rendered.stat().st_mode) == 0o600
    assert value not in result.stdout + result.stderr
    assert all(value not in path.read_text() for path in config.iterdir())
    assert list(output.iterdir()) == [rendered]


def test_without_marker_executes_unchanged(renderer: tuple[Path, Path, Path]) -> None:
    script, _, output = renderer
    result = render_process(
        Path("bash"),
        {},
        [
            str(script),
            "bash",
            "-c",
            'test "$1" = "two words" && test "$(umask)" = 0022 || exit 22; exit 23',
            "_",
            "two words",
        ],
    )
    assert result.returncode == 23
    assert not list(output.iterdir())


@pytest.mark.parametrize(
    "marker",
    [
        "password TEST_READER",
        "private_key bad-name",
        "private_key MISSING",
        "private_key",
        "private_key TEST_READER extra",
    ],
)
def test_refusal_never_discloses_value(
    renderer: tuple[Path, Path, Path], marker: str
) -> None:
    script, config, output = renderer
    value = token_hex(24)
    (config / "data_sources.credential").write_text(marker + "\n")
    result = render_process(Path("bash"), {"TEST_READER": value}, [str(script), "true"])
    assert result.returncode == 1
    assert "credential_invalid" in result.stderr
    assert value not in result.stdout + result.stderr
    assert not list(output.iterdir())


@pytest.mark.parametrize(
    "kind,key,variant,location",
    [
        ("bigquery", "credentials_json", "compact", "shared"),
        ("bigquery", "credentials_json", "pretty", "shared"),
        ("bigquery", "credentials_json", "leading", "shared"),
        ("snowflake", "private_key", "trailing0", "shared"),
        ("snowflake", "private_key", "trailing1", "shared"),
        ("snowflake", "private_key", "trailing2", "shared"),
        ("snowflake", "private_key", "crlf", "shared"),
        ("bigquery", "credentials_json", "compact", "image"),
        ("snowflake", "private_key", "trailing1", "image"),
    ],
)
def test_pinned_anfra_reads_private_tmpfs(
    tmp_path: Path, kind: str, key: str, variant: str, anfra_image: str, location: str
) -> None:
    import json

    import cryptography.hazmat.primitives.asymmetric.rsa as rsa
    import cryptography.hazmat.primitives.serialization as serialization

    config, repo = tmp_path / "config", tmp_path / "repo"
    config.mkdir()
    mounted_config = config
    (repo / ".anfra").mkdir(parents=True)
    if location == "image":
        config = repo / ".anfra"
    else:
        (repo / ".anfra/data_sources.yml").symlink_to(
            "/data/anfra_config/data_sources.yml"
        )
    (config / "data_sources.yml").symlink_to("/run/anfra_credentials/data_sources.yml")
    pem = (
        rsa.generate_private_key(public_exponent=65537, key_size=2048)
        .private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
        .decode()
    )
    value = (
        pem
        if key == "private_key"
        else json.dumps(
            {
                "type": "service_account",
                "project_id": "test",
                "private_key_id": "throwaway",
                "private_key": pem,
                "client_email": "reader@test.iam.gserviceaccount.com",
                "token_uri": "https://oauth2.googleapis.com/token",
            }
        )
    )
    if variant == "pretty":
        value = json.dumps(json.loads(value), indent=2)
    elif variant == "leading":
        value = " " + value
    elif variant.startswith("trailing"):
        value = value.rstrip("\n") + "\n" * int(variant[-1])
    elif variant == "crlf":
        value = value.replace("\n", "\r\n")
    connection = (
        {"project_id": "test"}
        if kind == "bigquery"
        else {
            "host": "test.snowflakecomputing.com",
            "port": 8443,
            "user": "reader",
            "authenticator": "SNOWFLAKE_JWT",
            "dbname": "test",
            "warehouse": "test",
        }
    )
    (config / "data_sources.template.yml").write_text(
        yaml.safe_dump(
            {
                "data_sources": {
                    "serve": {
                        "type": kind,
                        "settings": {"statement_timeout_ms": 1000},
                        "connection": connection,
                    }
                }
            },
            sort_keys=False,
        )
    )
    name = OTHER if key == "credentials_json" else READER
    (config / "data_sources.credential").write_text(f"{key} {name}\n")
    (repo / "sample.aml").write_text(
        "Model sample {\n type: 'table'\n data_source_name: 'serve'\n"
        " table_name: 'marts.sample'\n"
        " dimension number {\n label: 'Number'\n type: 'number'\n"
        " definition: @sql {{ #SOURCE.number }};;\n }\n}\n"
        "Dataset sample_data {\n data_source_name: 'serve'\n"
        " relationships: []\n models: [sample]\n}\n"
    )
    from anfra_render_support import run_anfra

    for command in (
        ["validate"],
        [
            "query",
            "compile",
            "--dataset",
            "sample_data",
            "explore { dimensions { sample.number } }",
        ],
    ):
        result = run_anfra(anfra_image, mounted_config, repo, {name: value}, command)
        assert result.returncode == 0, result.stderr
    invalid = run_anfra(
        anfra_image,
        mounted_config,
        repo,
        {name: "invalid"},
        ["query", "--lang", "sql", "--data-source", "serve", "select 1"],
    )
    valid = run_anfra(
        anfra_image,
        mounted_config,
        repo,
        {name: value},
        ["query", "--lang", "sql", "--data-source", "serve", "select 1"],
    )
    invalid_error = invalid.stdout + invalid.stderr
    valid_error = valid.stdout + valid.stderr
    assert invalid.returncode == 1
    assert valid.returncode == (124 if key == "private_key" else 1)
    if key == "private_key":
        assert "parse Private Key: invalid format" in invalid_error
        assert "snowflake_tls_client_hello" in valid_error
        assert "key" not in valid_error.lower()
    else:
        assert "bigquery: constructing client: invalid character" in invalid_error
        assert "bigquery: constructing client" not in valid_error
        assert "auth: cannot fetch token" in valid_error
    assert valid_error != invalid_error
    assert value not in valid.stdout + valid.stderr + invalid.stdout + invalid.stderr
    assert all(
        value not in path.read_text()
        for path in config.iterdir()
        if not path.is_symlink()
    )
    host_output = tmp_path / "host_output"
    host_output.mkdir(mode=0o700)
    host_script = tmp_path / "host_render.sh"
    host_script.write_text(host_renderer_source(config, host_output))
    host_script.chmod(0o755)
    assert render_process(host_script, {name: value}).returncode == 0
    assert (
        yaml.safe_load((host_output / "data_sources.yml").read_text())["data_sources"][
            "serve"
        ]["connection"][key]
        == value
    )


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


@pytest.mark.parametrize(
    "marker",
    [
        "private_key PGPASSWORD",
        "private_key PATH",
        "private_key BASHOPTS",
        "private_key WAREHOUSE_TEST_READER_CREDENTIALS_JSON",
        "private_key WAREHOUSE_TEST_PRIVATE_KEY",
        "credentials_json WAREHOUSE_TEST_CREDENTIALS_JSON",
    ],
)
def test_only_paired_reader_names(
    renderer: tuple[Path, Path, Path], marker: str
) -> None:
    script, config, _ = renderer
    (config / "data_sources.credential").write_text(marker + "\n")
    result = render_process(
        script,
        {
            "PGPASSWORD": token_hex(16),
            OTHER: token_hex(16),
            "WAREHOUSE_TEST_PRIVATE_KEY": token_hex(16),
            "WAREHOUSE_TEST_CREDENTIALS_JSON": token_hex(16),
        },
    )
    assert result.returncode == 1
    assert "credential_invalid" in result.stderr


@pytest.mark.parametrize("failure", ["extra", "empty", "unsupported", "oversize"])
def test_independent_input_guards(
    renderer: tuple[Path, Path, Path], failure: str
) -> None:
    script, config, output = renderer
    marker = f"private_key {READER}\n"
    value = token_hex(16)
    if failure == "extra":
        marker = marker.rstrip() + " extra\n"
    elif failure == "empty":
        value = ""
    elif failure == "unsupported":
        value += "\x01"
    else:
        marker += " " * 65536
    (config / "data_sources.credential").write_text(marker)
    result = render_process(script, {READER: value})
    assert result.returncode == 1
    assert "credential_invalid" in result.stderr
    assert not list(output.iterdir())
    if value:
        assert value not in result.stdout + result.stderr


def test_the_scratch_helpers_receive_no_exported_credential(
    renderer: tuple[Path, Path, Path], tmp_path: Path
) -> None:
    script, _, _ = renderer
    scratch, tools = tmp_path / "scratch", tmp_path / "tools"
    (scratch / "dead").mkdir(parents=True)
    (scratch / "loose").touch()
    tools.mkdir()
    seen = tmp_path / "seen"
    # flock is the first child of the block; it is not on every host.
    (tools / "flock").write_text(f"#!/bin/sh\nenv >> {seen}\n")
    (tools / "flock").chmod(0o755)
    link = tmp_path / "link"
    script.write_text(
        script.read_text()
        .replace("/data/anfra_scratch", str(scratch))
        .replace("/tmp/anfra_scratch", str(link))
    )
    result = render_process(
        script, {READER: token_hex(16), "PATH": f"{tools}:{TEST_PATH}"}
    )
    assert result.returncode == 0, result.stderr
    assert "PATH=" in seen.read_text()
    assert READER not in seen.read_text()
    assert list(scratch.iterdir()) == [link.resolve()]


def test_anfra_starts_when_it_can_neither_clear_nor_make_a_scratch_folder(
    renderer: tuple[Path, Path, Path], tmp_path: Path
) -> None:
    script, _, _ = renderer
    scratch, tools = tmp_path / "scratch", tmp_path / "tools"
    (scratch / "dead").mkdir(parents=True)
    tools.mkdir()
    for name, code in (("flock", 0), ("rm", 1), ("mktemp", 1)):
        (tools / name).write_text(f"#!/bin/sh\nexit {code}\n")
        (tools / name).chmod(0o755)
    script.write_text(
        script.read_text()
        .replace("/data/anfra_scratch", str(scratch))
        .replace("/tmp/anfra_scratch", str(tmp_path / "link"))
    )
    result = render_process(
        script, {"PATH": f"{tools}:{TEST_PATH}"}, ["echo", "started"]
    )
    assert (result.returncode, result.stdout) == (0, "started\n"), result.stderr
    assert f"anfra_scratch_left: {scratch / 'dead'}" in result.stderr
    assert "anfra_scratch_missing" in result.stderr


@pytest.mark.parametrize("boundary", ["mktemp", "template"])
def test_helpers_receive_no_exported_credential(
    renderer: tuple[Path, Path, Path], tmp_path: Path, boundary: str
) -> None:
    import sys

    script, config, _ = renderer
    (config / "data_sources.credential").write_text(f"private_key {READER}\n")
    # Observe actual child environments at each boundary without replacing a tool.
    probe = tmp_path / "probe.py"
    probe.write_text(
        "import os, sys\n"
        "assert not any(n.startswith('WAREHOUSE_') for n in os.environ)\n"
        "if sys.argv[1] == 'template': assert 'value' not in os.environ\n"
    )
    runner = tmp_path / "observe.sh"
    runner.write_text(
        "set -eT\n"
        "observe() {\n"
        "  if [[ $boundary == mktemp && $BASH_COMMAND == 'work=$(mktemp'* ]] ||\n"
        "     [[ $boundary == template &&\n"
        "        $BASH_COMMAND == 'snapshot '*template* ]]; then\n"
        '    "$python" "$probe" "$boundary" || exit 91\n'
        '    : > "$observed"\n'
        "  fi\n"
        "}\n"
        "trap observe DEBUG\n"
        'source "$script" true\n'
    )
    observed = tmp_path / "observed"
    result = render_process(
        Path("/bin/bash"),
        {
            READER: token_hex(16),
            "value": token_hex(16),
            "boundary": boundary,
            "python": sys.executable,
            "probe": str(probe),
            "observed": str(observed),
            "script": str(script),
        },
        ["-p", str(runner)],
    )
    assert result.returncode == 0, result.stderr
    assert observed.exists()


@pytest.mark.parametrize(
    "field,value,definition",
    [
        ("project_id", "example.com:my-project", "plain_setting"),
        ("dbname", "MY$DB", "warehouse_identifier"),
        ("warehouse", "WH$1", "warehouse_identifier"),
        ("user", "svc+reader@corp.example", "warehouse_user"),
        ("user", "-reader", "warehouse_user"),
    ],
)
def test_schema_settings_survive_generator_and_renderer(
    renderer: tuple[Path, Path, Path], field: str, value: str, definition: str
) -> None:
    import json

    import jsonschema

    from metrics_book_runner.warehouses.run_schemas import (
        write_credentialed_data_source,
    )

    schema = json.loads(
        (ROOT / "apps/cli/src/metrics_book/schemas/stack.schema.json").read_text()
    )
    jsonschema.validate(value, schema["$defs"][definition])
    script, config, output = renderer
    write_credentialed_data_source(
        config, {"type": "sample", "connection": {field: value}}, "private_key", READER
    )
    result = render_process(script, {READER: token_hex(16)})
    assert result.returncode == 0, result.stderr
    connection = yaml.safe_load((output / "data_sources.yml").read_text())[
        "data_sources"
    ]["serve"]["connection"]
    assert connection[field] == value


@pytest.mark.parametrize(
    "target", ["data_sources.credential", "data_sources.template.yml"]
)
@pytest.mark.parametrize(
    "kind", ["symlink", "valid_symlink", "dangling", "fifo", "directory"]
)
def test_non_regular_inputs_refuse_without_hanging(
    renderer: tuple[Path, Path, Path], target: str, kind: str
) -> None:
    script, config, _ = renderer
    (config / "data_sources.credential").write_text(f"private_key {READER}\n")
    path = config / target
    original = path.read_text()
    path.unlink()
    if kind == "valid_symlink":
        (config / "regular").write_text(original)
        path.symlink_to(config / "regular")
    elif kind in {"symlink", "dangling"}:
        path.symlink_to(
            "/proc/self/environ" if kind == "symlink" else config / "missing"
        )
    elif kind == "fifo":
        os.mkfifo(path)
    else:
        path.mkdir()
    values = {READER: token_hex(16), "PGPASSWORD": token_hex(16)}
    result = render_process(script, values)
    assert result.returncode == 1
    assert all(value not in result.stdout + result.stderr for value in values.values())
    assert "credential_invalid" in result.stderr


@pytest.mark.parametrize(
    "marker", [None, f"private_key {READER}", f"credentials_json {OTHER}"]
)
def test_both_reader_patterns_are_unset(
    renderer: tuple[Path, Path, Path], marker: str | None
) -> None:
    script, config, _ = renderer
    if marker:
        (config / "data_sources.credential").write_text(marker + "\n")
    result = render_process(
        script,
        {READER: token_hex(16), OTHER: token_hex(16)},
        [
            "/bin/bash",
            "-pc",
            'test -z "${WAREHOUSE_TEST_READER_PRIVATE_KEY+x}'
            '${WAREHOUSE_TEST_READER_CREDENTIALS_JSON+x}"',
        ],
    )
    assert result.returncode == 0, result.stderr


@pytest.mark.parametrize(
    "ending",
    [
        "      user: |\n",
        "      user: >\n",
        "      user: [reader]\n",
        "      user: reader:\n",
        "      user: reader",
        "    connection: {}\n",
    ],
)
def test_template_grammar_refuses_by_line_number(
    renderer: tuple[Path, Path, Path], ending: str
) -> None:
    script, config, _ = renderer
    (config / "data_sources.credential").write_text(f"private_key {READER}\n")
    (config / "data_sources.template.yml").write_text(
        "data_sources:\n  serve:\n    type: sample\n    connection:\n" + ending
    )
    result = render_process(script, {READER: token_hex(16)})
    assert result.returncode == 1
    assert "line=5" in result.stderr
    assert "user" not in result.stderr


@pytest.mark.parametrize(
    "value",
    [
        " leading space\n",
        "a\r\nb\r\n",
        "a\u0085      dbname: INJECTEDDB",
        "a\u2028      dbname: INJECTEDDB",
        "a\u2029      dbname: INJECTEDDB",
    ],
)
def test_escaped_scalar_round_trips(
    renderer: tuple[Path, Path, Path], value: str
) -> None:
    script, config, output = renderer
    (config / "data_sources.credential").write_text(f"private_key {READER}\n")
    result = render_process(script, {READER: value})
    assert result.returncode == 0, result.stderr
    connection = yaml.safe_load((output / "data_sources.yml").read_text())[
        "data_sources"
    ]["serve"]["connection"]
    assert connection == {"user": "reader", "private_key": value}


@pytest.mark.parametrize("value", ["a${PGPASSWORD}b", "a$${HOME}b", "${READER"])
def test_environment_reference_in_credential_is_refused(
    renderer: tuple[Path, Path, Path], value: str
) -> None:
    """anfra 0.25.0 expands ${NAME} and $${ in data_sources.yml values."""
    script, config, output = renderer
    (config / "data_sources.credential").write_text(f"private_key {READER}\n")
    result = render_process(script, {READER: value})
    assert result.returncode == 1
    assert "value=environment_reference" in result.stderr
    assert value not in result.stdout + result.stderr
    assert not (output / "data_sources.yml").exists()


def test_destination_directory_link_is_not_followed(
    renderer: tuple[Path, Path, Path], tmp_path: Path
) -> None:
    script, config, output = renderer
    (config / "data_sources.credential").write_text(f"private_key {READER}\n")
    planted = tmp_path / "planted"
    planted.mkdir()
    (output / "data_sources.yml").symlink_to(planted)
    result = render_process(script, {READER: token_hex(16)})
    assert result.returncode == 0, result.stderr
    assert not list(planted.iterdir())
    assert not (output / "data_sources.yml").is_symlink()


def test_privileged_shebang_ignores_startup_hooks(
    renderer: tuple[Path, Path, Path], tmp_path: Path
) -> None:
    script, config, _ = renderer
    (config / "data_sources.credential").write_text(f"private_key {READER}\n")
    hook = tmp_path / "startup.sh"
    hook.write_text(
        "printf 'startup_hook_ran\\n' >&2\ntrap 'printf debug_hook_ran >&2' DEBUG\n"
    )
    result = render_process(
        script,
        {
            READER: token_hex(16),
            "BASH_ENV": str(hook),
            "BASH_FUNC_set%%": "() { printf imported_function_ran >&2; }",
        },
    )
    assert result.returncode == 0
    assert result.stderr == ""


def test_cloud_to_local_switch_removes_stale_marker(
    renderer: tuple[Path, Path, Path], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from metrics_book.project import WarehouseConfig
    from metrics_book_runner.warehouses import load_warehouse
    from metrics_book_runner.warehouses.run_schemas import (
        write_credentialed_data_source,
    )

    script, config, _ = renderer
    write_credentialed_data_source(
        config,
        {"type": "sample", "connection": {"user": "reader"}},
        "private_key",
        READER,
    )
    marts = tmp_path / "marts"
    marts.mkdir()
    monkeypatch.setenv("MARTS_URI", marts.as_uri())
    manifest = tmp_path / "manifest.json"
    manifest.write_text('{"nodes": {}}')
    load_warehouse(WarehouseConfig("duckdb", {})).prepare_serving(manifest, config)
    assert not (config / "data_sources.credential").exists()
    assert not (config / "data_sources.template.yml").exists()
    assert render_process(script, {}).returncode == 0


@pytest.mark.parametrize("provider", ["env", "infisical"])
def test_full_chain_ignores_startup_hooks(
    renderer: tuple[Path, Path, Path], tmp_path: Path, provider: str
) -> None:
    script, config, _ = renderer
    (config / "data_sources.credential").write_text(f"private_key {READER}\n")
    hook = tmp_path / "startup.sh"
    hook.write_text("printf 'startup_hook_ran\\n' >&2\n")
    result = render_process(
        ROOT / "stack/secrets/with_secrets.sh",
        {
            "MB_SECRETS_PROVIDER": provider,
            READER: token_hex(16),
            "BASH_ENV": str(hook),
            "BASH_FUNC_set%%": "() { printf imported_function_ran >&2; }",
        },
        ["anfra", "--", str(script), "true"],
    )
    assert result.returncode == 0, result.stderr
    assert result.stderr == ""


@pytest.mark.parametrize(
    "target", ["data_sources.credential", "data_sources.template.yml"]
)
@pytest.mark.parametrize(
    "kind", ["symlink", "valid_symlink", "dangling", "fifo", "directory"]
)
def test_pinned_metadata_refuses_without_disclosure(
    tmp_path: Path, anfra_image: str, target: str, kind: str
) -> None:
    from anfra_render_support import run_anfra

    config, repo = tmp_path / "config", tmp_path / "repo"
    config.mkdir()
    repo.mkdir()
    (config / "data_sources.credential").write_text(f"private_key {READER}\n")
    (config / "data_sources.template.yml").write_text(
        "data_sources:\n  serve:\n    type: sample\n"
        "    connection:\n      user: reader\n"
    )
    path = config / target
    original = path.read_text()
    path.unlink()
    if kind == "valid_symlink":
        (config / "regular").write_text(original)
        path.symlink_to("/data/anfra_config/regular")
    elif kind in {"symlink", "dangling"}:
        path.symlink_to("/proc/self/environ" if kind == "symlink" else "/missing")
    elif kind == "fifo":
        os.mkfifo(path)
    else:
        path.mkdir()
    values = {READER: token_hex(24), "PGPASSWORD": token_hex(24)}
    result = run_anfra(anfra_image, config, repo, values, ["validate"])
    assert result.returncode == 1
    assert "credential_invalid" in result.stderr
    assert not any(value in result.stdout + result.stderr for value in values.values())
    assert "key=" not in result.stderr


@pytest.mark.parametrize(
    "kind,key", [("bigquery", "credentials_json"), ("snowflake", "private_key")]
)
@pytest.mark.parametrize("separator", ["\r", "\u0085", "\u2028"])
def test_pinned_yaml_line_break_cannot_inject_database(
    tmp_path: Path, anfra_image: str, kind: str, key: str, separator: str
) -> None:
    from anfra_render_support import run_anfra

    config, repo = tmp_path / "config", tmp_path / "repo"
    config.mkdir()
    (repo / ".anfra").mkdir(parents=True)
    (repo / ".anfra/data_sources.yml").symlink_to("/data/anfra_config/data_sources.yml")
    (config / "data_sources.yml").symlink_to("/run/anfra_credentials/data_sources.yml")
    connection = (
        {"project_id": "test"}
        if kind == "bigquery"
        else {
            "host": "test.snowflakecomputing.com",
            "port": 443,
            "user": "reader",
            "dbname": "original",
            "warehouse": "test",
            "authenticator": "SNOWFLAKE_JWT",
        }
    )
    (config / "data_sources.template.yml").write_text(
        yaml.safe_dump(
            {"data_sources": {"serve": {"type": kind, "connection": connection}}},
            sort_keys=False,
        )
    )
    name = OTHER if key == "credentials_json" else READER
    (config / "data_sources.credential").write_text(f"{key} {name}\n")
    value = "invalid" + separator + "      dbname: INJECTEDDB"
    result = run_anfra(
        anfra_image,
        config,
        repo,
        {name: value},
        ["query", "--lang", "sql", "--data-source", "serve", "select 1"],
    )
    error = result.stdout + result.stderr
    assert result.returncode in {1, 124}
    assert "database=INJECTEDDB" not in error
    assert (
        "parse Private Key: invalid format" in error
        if key == "private_key"
        else "bigquery: constructing client: invalid character" in error
    )


def test_unvalidated_marker_bytes_never_reach_refusal(
    renderer: tuple[Path, Path, Path],
) -> None:
    script, config, _ = renderer
    values = {"PGPASSWORD": token_hex(24), READER: token_hex(24)}
    (config / "data_sources.credential").write_bytes(
        b"\0".join(f"{key}={value}".encode() for key, value in values.items())
    )
    result = render_process(script, values)
    assert result.returncode == 1
    assert not any(value in result.stderr for value in values.values())
    assert "key=" not in result.stderr
    assert "env=" not in result.stderr


def test_open_descriptor_must_be_regular_even_with_buffered_fifo(
    renderer: tuple[Path, Path, Path],
) -> None:
    script, config, _ = renderer
    marker = config / "data_sources.credential"
    os.mkfifo(marker)
    reader = os.open(marker, os.O_RDONLY | os.O_NONBLOCK)
    try:
        writer = os.open(marker, os.O_WRONLY | os.O_NONBLOCK)
        try:
            os.write(writer, f"private_key {READER}\n".encode())
        finally:
            os.close(writer)
        result = render_process(script, {READER: token_hex(24)})
    finally:
        os.close(reader)
    assert result.returncode == 1
    assert "credential_invalid" in result.stderr


def test_metadata_reader_ignores_perl_startup_controls(
    renderer: tuple[Path, Path, Path], tmp_path: Path
) -> None:
    script, config, _ = renderer
    (config / "data_sources.credential").write_text(f"private_key {READER}\n")
    (tmp_path / "Leak.pm").write_text('BEGIN { print "perl_hook_ran\\n"; } 1;\n')
    result = render_process(
        script, {READER: token_hex(24), "PERL5OPT": "-MLeak", "PERL5LIB": str(tmp_path)}
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout == ""
