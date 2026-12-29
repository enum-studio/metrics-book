"""Raises the pinned DuckDB everywhere it is named, with its DuckLake extension.

    uv run --with "duckdb==VERSION" python apps/cli/scripts/raise_duckdb.py VERSION

Reads each platform's extension from extensions.duckdb.org and writes the digests and
the version into the pins. The DuckDB of this process loads the one for this machine,
which checks DuckDB's own signature; the image checks Linux's when it loads it. Then
run `uv lock` and sync_assets.py, and change the version
ducklake_extension_security_test.py expects: that one is a reviewer's to agree to, so
this script leaves it.
"""

import argparse
import gzip
import json
import re
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

import duckdb
import httpx

ROOT = Path(__file__).resolve().parents[3]
PINS = ROOT / "stack/runner/ducklake_extension.json"
DOCKERFILES = ("stack/runner/Dockerfile", "stack/agent_evals/Dockerfile")
PROJECTS = ("apps/cli/pyproject.toml", "stack/runner/pyproject.toml")
SOURCE = "https://extensions.duckdb.org/v{}/{}/ducklake.duckdb_extension.gz"

# Signed by DuckDB itself, as the stack asks.
SIGNED: dict[str, str | bool | int | float | list[str]] = {
    "allow_community_extensions": False
}


def replace(path: Path, old: str, new: str) -> None:
    text = path.read_text()
    if old not in text:
        raise SystemExit(f"{path.relative_to(ROOT)} does not name {old}")
    path.write_text(text.replace(old, new))


def load(extension: bytes) -> None:
    """Loads the extension as the stack does: DuckDB refuses one it did not sign."""
    with TemporaryDirectory() as folder, duckdb.connect(config=SIGNED) as connection:
        path = Path(folder) / "ducklake.duckdb_extension"
        path.write_bytes(extension)
        connection.load_extension(str(path))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version")
    version = parser.parse_args().version
    if not re.fullmatch(r"\d+\.\d+\.\d+", version) or version != duckdb.__version__:
        raise SystemExit(f"run this with DuckDB {version}, not {duckdb.__version__}")
    with duckdb.connect() as connection:
        found = connection.execute("select platform from pragma_platform()").fetchone()
    assert found is not None

    pins = json.loads(PINS.read_text())
    old = pins["duckdb_version"]
    digests: dict[str, str] = {}
    for platform, pin in pins["platforms"].items():
        archive = httpx.get(SOURCE.format(version, platform), timeout=60)
        archive.raise_for_status()
        extension = gzip.decompress(archive.content)
        if platform == found[0]:
            load(extension)
        fresh = {
            "gz_sha256": sha256(archive.content).hexdigest(),
            "sha256": sha256(extension).hexdigest(),
        }
        for name in pin:
            digests[pin[name]] = fresh[name]
            pin[name] = fresh[name]
    if found[0] not in pins["platforms"]:
        raise SystemExit(f"no extension is pinned for this machine, {found[0]}")

    PINS.write_text(json.dumps({**pins, "duckdb_version": version}, indent=2) + "\n")
    for name in DOCKERFILES:
        replace(ROOT / name, old, version)
        for before, after in digests.items():
            text = (ROOT / name).read_text()
            (ROOT / name).write_text(text.replace(before, after))
    for name in PROJECTS:
        replace(ROOT / name, f'"duckdb=={old}"', f'"duckdb=={version}"')
    print(f"DuckDB {old} -> {version}; now uv lock, sync_assets.py and the test")


if __name__ == "__main__":
    main()
