import gzip
import io
import json
import sys
import tarfile
from pathlib import Path
from subprocess import CalledProcessError, CompletedProcess
from types import ModuleType
from uuid import uuid4

import pytest
import testkit
import yaml
import zstandard
from apps.cli.tests.cli_support import resource_prefix
from docker_test_support import record_resource, remove_image_tags

from metrics_book.dev.images import (
    CoreImages,
    base_images,
    project_build_commands,
)
from metrics_book.dev.test_resources import owned_arguments
from metrics_book.dev.workspace import Workspace
from metrics_book.project import load_project, parse_yaml


def assert_no_image_canary(archive: Path, canary: str, history: str) -> None:
    assert canary not in history, "canary leaked into image history"
    # Scan parent layers too: a later deletion does not remove their contents.
    with tarfile.open(archive, mode="r|") as saved:
        for member in saved:
            assert canary not in member.name, "canary leaked into image filename"
            if not member.isfile():
                continue
            extracted = saved.extractfile(member)
            assert isinstance(extracted, io.BufferedReader)
            stream = extracted
            magic = stream.peek(4)[:4]
            content = (
                gzip.GzipFile(fileobj=stream)
                if magic.startswith(b"\x1f\x8b")
                else zstandard.ZstdDecompressor().stream_reader(stream)
                if magic == b"\x28\xb5\x2f\xfd"
                else stream
            )
            with content:
                overlap = b""
                while chunk := content.read(65536):
                    chunk = overlap + chunk
                    assert canary.encode() not in chunk, (
                        "canary leaked into image archive"
                    )
                    overlap = chunk[-len(canary) + 1 :]


def image_archive(files: dict[str, bytes]) -> bytes:
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w") as archive:
        for name, content in files.items():
            member = tarfile.TarInfo(name)
            member.size = len(content)
            archive.addfile(member, io.BytesIO(content))
    return output.getvalue()


@pytest.mark.parametrize(
    "leak", ["none", "file", "deleted", "env", "label", "history", "filename"]
)
@pytest.mark.parametrize("compression", ["plain", "gzip", "zstd"])
def test_image_canary_scan(tmp_path: Path, leak: str, compression: str) -> None:
    canary = uuid4().hex
    value = canary if leak in {"file", "deleted", "env", "label"} else "safe"
    config = {
        "Env": ["TOKEN=" + (value if leak == "env" else "safe")],
        "Labels": {"token": value if leak == "label" else "safe"},
    }
    layer = image_archive(
        {
            "credential": b"x" * 65018 + value.encode()
            if leak in {"file", "deleted"}
            else b"safe"
        }
    )
    if compression == "gzip":
        layer = gzip.compress(layer)
    elif compression == "zstd":
        layer = zstandard.ZstdCompressor().compress(layer)
    archive = tmp_path / "image.tar"
    archive.write_bytes(
        image_archive(
            {
                "manifest.json": json.dumps(
                    [{"Config": "config.json", "Layers": ["first.tar", "last.tar"]}]
                ).encode(),
                "config.json": json.dumps(config).encode(),
                **({canary: b"safe"} if leak == "filename" else {}),
                "first.tar": layer,
                "last.tar": image_archive({".wh.credential": b""})
                if leak == "deleted"
                else image_archive({}),
            }
        )
    )
    history = "RUN " + (canary if leak == "history" else "true")
    if leak == "none":
        assert_no_image_canary(archive, canary, history)
    else:
        with pytest.raises(AssertionError, match="canary leaked"):
            assert_no_image_canary(archive, canary, history)


def cloud_image_plan(
    tmp_path: Path, warehouse: str, monkeypatch: pytest.MonkeyPatch
) -> tuple[Path, str, str, list[list[str]]]:
    repo_root = Path(__file__).resolve().parents[2]
    root = testkit.project(
        tmp_path / "project", "railway_cloud", code_owner="@test-operator"
    )
    stack = root / "stack.yml"
    document = parse_yaml("stack.yml", stack.read_text())
    settings = (
        {
            "project": "image-proof",
            "location": "EU",
            "reader_service_account": "reader@image-proof.iam.gserviceaccount.com",
            "max_bytes_billed_per_query": 1,
            "max_chain_runs_per_day": 24,
        }
        if warehouse == "bigquery"
        else {
            "account": "image-proof",
            "database": "PROOF",
            "warehouse": "PROOF",
            "owner_user": "OWNER",
            "owner_role": "OWNER",
            "reader_user": "READER",
            "reader_role": "READER",
            "statement_timeout_seconds": 60,
            "max_chain_runs_per_day": 24,
        }
    )
    document["warehouse"] = {"type": warehouse, "settings": settings}
    document["secrets"]["provider"] = "env"
    stack.write_text(yaml.safe_dump(document))
    canary = uuid4().hex
    variable = f"WAREHOUSE_{warehouse.upper()}_READER_" + (
        "CREDENTIALS_JSON" if warehouse == "bigquery" else "PRIVATE_KEY"
    )
    monkeypatch.setenv(variable, canary)
    (root / "reader_credentials.json").write_text(json.dumps({"private_key": canary}))
    prefix = f"{resource_prefix()}-railway-{warehouse}"
    jobs = prefix + "_jobs"
    commands = project_build_commands(
        Workspace(load_project(root), repo_root),
        uuid4().hex,
        CoreImages(jobs, jobs),
        base_images(root / "compose.yml"),
        target="railway",
    )
    (command,) = [
        argv
        for argv in commands
        if argv[argv.index("--file") + 1].endswith("/anfra.Dockerfile")
    ]
    command[command.index("--tag") + 1] = prefix + "_anfra"
    return root, canary, variable, commands


@pytest.mark.parametrize("warehouse", ["bigquery", "snowflake"])
def test_railway_cloud_image_plan(
    tmp_path: Path, warehouse: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, canary, variable, commands = cloud_image_plan(
        tmp_path, warehouse, monkeypatch
    )
    assert load_project(root).stack.warehouse.type == warehouse
    (command,) = [
        argv
        for argv in commands
        if argv[argv.index("--file") + 1].endswith("/anfra.Dockerfile")
    ]
    arguments = dict(
        command[index + 1].split("=", 1)
        for index, argument in enumerate(command)
        if argument == "--build-arg"
    )
    assert "--ulimit=core=1:1" in command
    assert arguments["ANFRA_ENV_NAMES"].split() == [variable]
    assert all(canary not in argument for argv in commands for argument in argv)
    assert command[command.index("--tag") + 1].startswith(resource_prefix())


@pytest.mark.parametrize("warehouse", ["bigquery", "snowflake"])
def test_railway_cloud_image(
    subprocess: ModuleType,
    tmp_path: Path,
    warehouse: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    repo_root = Path(__file__).resolve().parents[2]
    _, canary, _, commands = cloud_image_plan(tmp_path, warehouse, monkeypatch)
    prefix = f"{resource_prefix()}-railway-{warehouse}"
    jobs = prefix + "_jobs"
    (command,) = [
        argv
        for argv in commands
        if argv[argv.index("--file") + 1].endswith("/anfra.Dockerfile")
    ]
    image = command[command.index("--tag") + 1]
    for tag in (jobs, image):
        record_resource("image", tag)
    record_resource("container", prefix)

    def docker(*argv: str, check: bool = True) -> CompletedProcess[str]:
        result: CompletedProcess[str] = subprocess.run(
            ["docker", *owned_arguments(argv)],
            capture_output=True,
            text=True,
            check=False,
        )
        if check:
            assert result.returncode == 0, result.stdout + result.stderr
        return result

    try:
        docker(
            "build",
            "--progress=plain",
            f"--file={repo_root / 'stack/runner/Dockerfile'}",
            f"--build-arg=WAREHOUSE_EXTRA={warehouse}",
            f"--tag={jobs}",
            str(repo_root),
        )
        docker(*command[1:])
        archive = tmp_path / "image.tar"
        docker("image", "save", "--output", str(archive), image)
        assert_no_image_canary(
            archive, canary, docker("history", "--no-trunc", image).stdout
        )
        flags = (
            "run",
            "--rm",
            f"--name={prefix}",
            "--pids-limit=512",
            "--init",
            "--network=none",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges:true",
            "--tmpfs=/tmp:size=64m",
            "--memory=1g",
            "--cpus=1",
        )
        files = docker(
            *flags,
            "--entrypoint=sh",
            image,
            "-ec",
            "cat /repo/.anfra/data_sources.credential; "
            "cat /repo/.anfra/data_sources.template.yml; "
            "readlink /repo/.anfra/data_sources.yml; "
            "test ! -e /run/anfra_credentials/data_sources.yml",
        ).stdout
        marker, template = files.split("\n", 1)
        field, variable = marker.split()
        assert field == (
            "credentials_json" if warehouse == "bigquery" else "private_key"
        )
        assert variable == (
            f"WAREHOUSE_{warehouse.upper()}_READER_"
            + ("CREDENTIALS_JSON" if warehouse == "bigquery" else "PRIVATE_KEY")
        )
        template, link = template.rsplit("\n", 2)[:2]
        assert link == "/run/anfra_credentials/data_sources.yml"
        (source,) = yaml.safe_load(template)["data_sources"].values()
        assert source["type"] == warehouse
        assert field not in source["connection"]
        if warehouse == "snowflake":
            assert source["connection"]["user"] == "READER"
        config = json.loads(
            docker("image", "inspect", "--format", "{{json .Config}}", image).stdout
        )
        assert not any(value.startswith("WAREHOUSE_") for value in config["Env"])
        refused = docker(*flags, image, check=False)
        assert refused.returncode == 1
        assert "output=not_private_tmpfs" in refused.stderr
    finally:
        failure = sys.exception()
        cleanup_errors: list[str] = []
        try:
            removed = docker("rm", "--force", "--volumes", prefix, check=False)
            if removed.returncode and "No such container" not in removed.stderr:
                cleanup_errors.append(removed.stderr)
        except OSError as error:
            cleanup_errors.append(str(error))
        try:
            remove_image_tags(image, jobs)
        except (OSError, RuntimeError, CalledProcessError) as error:
            cleanup_errors.append(str(error))
        if cleanup_errors:
            detail = "Railway image cleanup failed: " + "; ".join(cleanup_errors)
            if failure is None:
                raise RuntimeError(detail)
            failure.add_note(detail)
