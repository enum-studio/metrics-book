"""The jobs image bakes the DuckLake extension: pinned, verified, root-owned.

B8 of docs/specs/2026-12-09-ducklake-marts.md. The digests live in
stack/runner/ducklake_extension.json so the local-install check and the test
kit compare against the same pins the image build enforces.
"""

import json
import re

import pytest
from runner_support import REPOSITORY

DOCKERFILE = REPOSITORY / "stack/runner/Dockerfile"
PINS = json.loads((REPOSITORY / "stack/runner/ducklake_extension.json").read_text())
ARCHITECTURES = {"amd64": "linux_amd64", "arm64": "linux_arm64"}
SHA256 = re.compile(r"[0-9a-f]{64}")


def _stage(name: str) -> str:
    source = DOCKERFILE.read_text()
    return source.split(f" AS {name}\n", 1)[1].split("\nFROM ", 1)[0]


def _archive_stage(architecture: str) -> str:
    source = DOCKERFILE.read_text()
    return source.split(f"FROM scratch AS ducklake_archive_{architecture}\n", 1)[
        1
    ].split("\nFROM ", 1)[0]


def _runtime() -> str:
    return DOCKERFILE.read_text().rsplit("\nFROM ", 1)[1]


def test_pin_file_names_the_duckdb_version_and_every_digest() -> None:
    assert PINS["duckdb_version"] == "1.5.6"
    for platform in ARCHITECTURES.values():
        assert SHA256.fullmatch(PINS["platforms"][platform]["gz_sha256"])
    # A Mac's own install is compared by the local check; it has no archive pin.
    for platform, pin in PINS["platforms"].items():
        assert SHA256.fullmatch(pin["sha256"]), platform


@pytest.mark.parametrize("architecture", ARCHITECTURES)
def test_archive_stage_pins_the_official_host_archive(architecture: str) -> None:
    platform = ARCHITECTURES[architecture]
    stage = _archive_stage(architecture)
    pinned = PINS["platforms"][platform]["gz_sha256"]
    assert re.search(rf"ADD --checksum=sha256:{pinned}\s", stage), stage
    assert (
        f"https://extensions.duckdb.org/v{PINS['duckdb_version']}/{platform}"
        "/ducklake.duckdb_extension.gz /ducklake.duckdb_extension.gz"
    ) in stage


def test_decompressed_file_is_checked_against_the_pin_file() -> None:
    stage = _stage("ducklake_extension")
    for architecture, platform in ARCHITECTURES.items():
        digest = PINS["platforms"][platform]["sha256"]
        assert f"{architecture}) sum={digest} ;;" in stage
    assert "sha256sum --check" in stage
    assert "no DuckLake extension pinned" in stage
    # Decompression runs no downloaded code, so it runs on the build platform.
    header = DOCKERFILE.read_text().split(" AS ducklake_extension\n", 1)[0]
    assert header.rsplit("\n", 1)[1].startswith("FROM --platform=$BUILDPLATFORM ")


def test_file_is_root_owned_read_only_in_a_root_owned_folder() -> None:
    runtime = _runtime()
    assert (
        "COPY --from=ducklake_extension --chown=0:0 --chmod=0444 "
        "/out/ducklake.duckdb_extension \\\n"
        "  /opt/duckdb/extensions/v1.5.6/linux_${TARGETARCH}/ducklake.duckdb_extension"
    ) in runtime
    folders = (
        "/opt/duckdb /opt/duckdb/extensions /opt/duckdb/extensions/v1.5.6"
        ' \\\n    "/opt/duckdb/extensions/v1.5.6/linux_${TARGETARCH}"'
    )
    assert f"chmod 0755 {folders}" in runtime
    # The folders are made while the build still runs as root.
    assert runtime.index("chmod 0755 /opt/duckdb") < runtime.index("USER 1000:1000")
    # No later step may open the folder for writing.
    after = runtime.split("ENV MB_DUCKDB_EXTENSION_DIR", 1)[1].split("\n", 1)[1]
    assert "/opt/duckdb" not in after
    assert f"v{PINS['duckdb_version']}" in runtime


def test_runner_reads_the_extension_folder_from_the_environment() -> None:
    runtime = _runtime()
    assert "ENV MB_DUCKDB_EXTENSION_DIR=/opt/duckdb/extensions\n" in runtime


def test_the_image_fetches_nothing_at_runtime_and_turns_nothing_on() -> None:
    source = DOCKERFILE.read_text()
    runtime = _runtime()
    assert not re.search(r"\b(curl|wget)\b", runtime)
    # DuckDB SQL statements, in any case; apt-get install is not one of them.
    assert not re.search(r"\b(install|load)\s+(ducklake|'|\")", runtime, re.I)
    assert not re.search(r"autoinstall|autoload", runtime, re.I)
    assert "allow_unsigned_extensions" not in source
    assert "allow_community_extensions" not in source
    # The only network fetch of the extension is the pinned ADD, in a build stage.
    assert source.count("extensions.duckdb.org") == 2
    assert "extensions.duckdb.org" not in runtime


def test_project_image_inherits_and_leaves_the_extension_alone() -> None:
    project = (REPOSITORY / "stack/project/jobs.Dockerfile").read_text()
    assert "FROM ${BASE_IMAGE} AS project" in project
    assert "/opt/duckdb" not in project
    assert "MB_DUCKDB_EXTENSION_DIR" not in project
    assert "ducklake" not in project.lower()


def test_the_image_loads_the_extension_from_its_baked_folder(runner_image: str) -> None:
    """Docker. As the step identity, with autoload and autoinstall off, `ducklake`
    loads and its path is under /opt/duckdb: the image fetches nothing (D9)."""
    from testkit.postgres import container_name, docker

    script = """
import os, duckdb
folder = os.environ['MB_DUCKDB_EXTENSION_DIR']
connection = duckdb.connect(config={'extension_directory': folder,
    'autoinstall_known_extensions': False, 'autoload_known_extensions': False,
    'allow_community_extensions': False})
connection.load_extension('ducklake')
path, = connection.execute(
    "select install_path from duckdb_extensions() where extension_name = 'ducklake'"
).fetchone()
assert path.startswith('/opt/duckdb/'), path
print('checked')
"""
    assert (
        docker(
            "run",
            "--rm",
            "--init",
            "--pids-limit=256",
            f"--name={container_name()}_extension",
            "--user=1000:1000",
            "--network=none",
            "--entrypoint=python",
            runner_image,
            "-I",
            "-c",
            script,
        ).strip()
        == "checked"
    )
