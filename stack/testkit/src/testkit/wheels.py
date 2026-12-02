"""Installed CLI wheels shared by their build inputs."""

import runpy
import tomllib
from dataclasses import dataclass
from pathlib import Path

from testkit import cache


@dataclass(frozen=True)
class Wheel:
    wheel: Path
    mb: Path


def _key(source: Path) -> str:
    manifest = source / "apps/cli/pyproject.toml"
    project = tomllib.loads(manifest.read_text())
    config = project["tool"]["hatch"]["build"]
    target = config["targets"]["wheel"]
    packages = [manifest.parent / path for path in target["packages"]]
    hook = manifest.parent / target.get("hooks", {}).get("custom", {}).get(
        "path", "hatch_build.py"
    )
    library = source / "templates"
    generated = runpy.run_path(str(packages[0] / "templates/generated.py"))["generated"]
    bundled: list[str] = []
    public_documents = packages[0] / "assets/public_documents.py"
    if public_documents.is_file():
        sources = runpy.run_path(str(public_documents))["PUBLIC_DOCUMENTS"]
        bundled.extend(cache.digest(path, source / path) for path in sources.values())
    for path in sorted(library.rglob("*")):
        parts = path.relative_to(library).parts
        if (
            path.is_file()
            and not any(
                parent.is_symlink()
                for parent in (path, *path.parents)
                if parent.is_relative_to(library)
            )
            and not generated(parts[:1])
            and not generated(parts[1:])
        ):
            bundled.append(cache.digest(str(path.relative_to(source)), path))
    readme = project["project"].get("readme")
    settings = [
        path
        for path in (
            source / "pyproject.toml",
            source / ".python-version",
            source / ".gitignore",
            source / "uv.lock",
            *([manifest.parent / readme] if isinstance(readme, str) else []),
        )
        if path.is_file()
    ]
    return cache.digest(
        manifest,
        hook,
        *packages,
        *bundled,
        source / "stack/runner/pyproject.toml",
        *settings,
        cache.run(["uv", "--version"]),
        cache.run(["uv", "python", "find"], cwd=source),
    )


def wheel(source: Path = cache.CHECKOUT) -> Wheel:
    """Build and install once per source key. Callers must not write these paths."""

    def build(folder: Path) -> None:
        cache.run(
            [
                "uv",
                "build",
                "--package",
                "metrics-book",
                "--wheel",
                "--out-dir",
                str(folder / "dist"),
            ],
            cwd=source,
        )
        cache.run(["uv", "venv", str(folder / "venv")], cwd=source)
        cache.run(
            [
                "uv",
                "pip",
                "install",
                "--python",
                str(folder / "venv/bin/python"),
                str(next((folder / "dist").glob("*.whl"))),
            ],
            cwd=source,
        )

    folder = cache.entry("wheel", _key(source), build)
    return Wheel(next((folder / "dist").glob("*.whl")), folder / "venv/bin/mb")
