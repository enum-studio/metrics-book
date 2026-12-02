"""Small dbt projects for the dbt rules to run on, written to a temp folder.

Each is a real dbt project on DuckDB, parsed or built for real. None reads the
network: its packages are local ones.
"""

from collections.abc import Mapping
from pathlib import Path

PROJECT_FILE = """\
name: {name}
version: "1.0.0"
config-version: 2
profile: metrics_book
"""


def write_project(root: Path, files: Mapping[str, str], *, name: str = "acme") -> Path:
    """A dbt project named name at root, with files (path to text) added to it."""
    root.mkdir(parents=True, exist_ok=True)
    (root / "dbt_project.yml").write_text(PROJECT_FILE.format(name=name))
    for relative, text in files.items():
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    return root


def local_package(root: Path, name: str, files: Mapping[str, str]) -> Path:
    """A dbt package at root, to be listed in a project's packages.yml as local."""
    return write_project(root, files, name=name)


def requires_local(*packages: Path) -> str:
    """The text of a packages.yml that installs each of packages from its folder."""
    return "packages:\n" + "".join(f"  - local: {path}\n" for path in packages)
