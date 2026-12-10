"""The pinned DuckLake extension, fetched once per machine for the tests.

A test never fetches: it gets a folder holding the extension for the installed
DuckDB, checked against the digest `stack/runner/ducklake_extension.json` pins
for the jobs image (docs/specs/2026-12-09-ducklake-marts.md, D9). The first
caller on a machine installs it from DuckDB's own extension host; every later
run and worker reads the cache, so `mb check` works offline after that.
"""

import hashlib
import json
import platform
from pathlib import Path

import duckdb

from testkit import cache

PINS = Path(__file__).resolve().parents[4] / "stack/runner/ducklake_extension.json"
SYSTEMS = {"Linux": "linux", "Darwin": "osx"}
MACHINES = {"x86_64": "amd64", "aarch64": "arm64", "arm64": "arm64", "amd64": "amd64"}


def platform_name() -> str:
    system = SYSTEMS[platform.system()]
    machine = MACHINES[platform.machine().lower()]
    # DuckDB names a Mac's build osx_arm64 and a Linux one linux_amd64.
    return f"osx_{machine}" if system == "osx" else f"linux_{machine}"


def extension_directory() -> Path:
    """A folder of DuckDB extensions that holds the pinned `ducklake`."""
    pins = json.loads(PINS.read_text())
    version = duckdb.__version__
    if version != pins["duckdb_version"]:
        raise RuntimeError(
            f"duckdb {version} is installed but the jobs image pins "
            f"{pins['duckdb_version']}; sync the environment with uv sync"
        )
    name = platform_name()
    pinned = pins["platforms"].get(name)
    if pinned is None:
        raise RuntimeError(
            f"the jobs image pins no ducklake extension for {name}; add its sha256 "
            "to stack/runner/ducklake_extension.json before testing on it"
        )

    def verify(folder: Path) -> None:
        installed = folder / f"v{version}" / name / "ducklake.duckdb_extension"
        digest = hashlib.sha256(installed.read_bytes()).hexdigest()
        if digest != pinned["sha256"]:
            raise RuntimeError(
                f"the installed ducklake extension is {digest}, not the "
                f"{pinned['sha256']} the jobs image pins"
            )

    def build(folder: Path) -> None:
        connection = duckdb.connect(
            config={
                "extension_directory": str(folder),
                "autoinstall_known_extensions": False,
                "autoload_known_extensions": False,
            }
        )
        connection.execute("install ducklake")
        connection.close()
        verify(folder)

    folder = cache.entry("ducklake", cache.digest(version, name), build)
    # A cached folder is checked on every use, not only when it was built.
    verify(folder)
    return folder
