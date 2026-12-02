"""Adds the template library to the sdist and the wheel, file by file.

hatch's force-include copies a folder whole, whatever .gitignore and exclude say,
so a wheel built after `dbt deps` ran in templates/ would hold dbt_packages/.
Walking the library here leaves those folders, and any symlink, out.
"""

import importlib.util
import json
import os
import runpy
import stat
from collections.abc import Callable
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from hatchling.builders.hooks.plugin.interface import BuildHookInterface

# Where each target puts the library: the wheel inside the package, where
# metrics_book.templates.library reads it, and the sdist beside the package, where
# the wheel built from the sdist finds it.
DESTINATION = {"wheel": "metrics_book/templates/library", "sdist": "templates"}


def _read_regular_document(root: Path, path: Path) -> bytes:
    parts = path.relative_to(root).parts
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    with ExitStack() as descriptors:
        directory = os.open(root, flags)
        descriptors.callback(os.close, directory)
        for name in parts[:-1]:
            directory = os.open(name, flags, dir_fd=directory)
            descriptors.callback(os.close, directory)
        file = os.open(
            parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory
        )
        descriptors.callback(os.close, file)
        if not stat.S_ISREG(os.fstat(file).st_mode):
            raise ValueError(f"Expected a regular public document: {path}")
        with os.fdopen(file, "rb", closefd=False) as document:
            return document.read()


class TemplateLibraryHook(BuildHookInterface):
    PLUGIN_NAME = "custom"

    def initialize(self, version: str, build_info: dict[str, Any]) -> None:
        self._monitoring_assets()
        root = Path(self.root)
        manifest = root / "src/metrics_book/dev/runner_pyproject.toml"
        if not manifest.is_file():
            manifest = root.parent.parent / "stack/runner/pyproject.toml"
        # A rebuilt wheel reads the copy bundled into its sdist.
        prefix = "src/" if self.target_name == "sdist" else ""
        manifest_destination = f"{prefix}metrics_book/dev/runner_pyproject.toml"
        build_info["force_include"][str(manifest)] = manifest_destination
        self._public_documents(root, prefix, build_info["force_include"])
        library = self._library()
        generated = self._generated()

        def left_behind(path: Path) -> bool:
            # The library holds one folder per template, and generated() reads a
            # path from the template's root. A stray name such as .DS_Store can
            # also sit beside the templates.
            parts = path.relative_to(library).parts
            return generated(parts[:1]) or generated(parts[1:])

        destination = DESTINATION[self.target_name]
        for folder, subfolders, files in os.walk(library):
            subfolders[:] = [
                name
                for name in subfolders
                if not left_behind(Path(folder) / name)
                and not (Path(folder) / name).is_symlink()
            ]
            for name in files:
                path = Path(folder) / name
                if not left_behind(path) and not path.is_symlink():
                    relative = path.relative_to(library).as_posix()
                    build_info["force_include"][str(path)] = f"{destination}/{relative}"

    def _public_documents(
        self, root: Path, prefix: str, force_include: dict[str, str]
    ) -> None:
        package = root / "src/metrics_book"
        documents = runpy.run_path(str(package / "assets/public_documents.py"))
        self._document_directory = TemporaryDirectory()
        for relative in documents["PUBLIC_DOCUMENTS"]:
            original = documents["checkout_document"](package, relative)
            source = original if original is not None else package / relative
            content = _read_regular_document(
                package.parents[3] if original is not None else root, source
            )
            if original is not None and relative == documents["OPENAPI"]:
                # Keep the compact format in both distributions.
                content = (
                    json.dumps(
                        json.loads(content), sort_keys=True, separators=(",", ":")
                    )
                    + "\n"
                ).encode()
            staged = Path(self._document_directory.name) / relative
            staged.parent.mkdir(parents=True, exist_ok=True)
            staged.write_bytes(content)
            force_include[str(staged)] = f"{prefix}metrics_book/{relative}"

    def _monitoring_assets(self) -> None:
        package = Path(self.root) / "src/metrics_book"
        spec = importlib.util.spec_from_file_location(
            "monitoring_assets", package / "monitoring_assets.py"
        )
        if spec is None or spec.loader is None:
            raise RuntimeError("monitoring asset manifest is unavailable")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        for relative, allowed in module.MONITORING_ASSETS.items():
            directory = package / relative
            if directory.is_symlink() or any(
                parent.is_symlink()
                for parent in directory.parents
                if parent.is_relative_to(package)
            ):
                raise ValueError("monitoring asset directory is a symlink")
            found = set()
            for folder, subfolders, files in os.walk(directory, followlinks=False):
                for name in (*subfolders, *files):
                    path = Path(folder) / name
                    if path.is_symlink():
                        raise ValueError("monitoring assets cannot contain symlinks")
                for name in files:
                    found.add((Path(folder) / name).relative_to(directory).as_posix())
            if found != set(allowed):
                raise ValueError(
                    "monitoring asset listing differs from the runtime manifest"
                )

    def _generated(self) -> Callable[[tuple[str, ...]], bool]:
        """What the installer skips, from the one file that decides it.

        The package cannot be imported while it is being built, so the file is
        loaded by its path, which an unpacked sdist has too.
        """
        path = Path(self.root) / "src/metrics_book/templates/generated.py"
        spec = importlib.util.spec_from_file_location("generated", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module.generated

    def _library(self) -> Path:
        """templates/ of an unpacked sdist when there is one, else the checkout's."""
        root = Path(self.root)
        for candidate in (root / "templates", root.parent.parent / "templates"):
            if candidate.is_dir():
                return candidate
        raise FileNotFoundError(
            f"no template library: looked for {root / 'templates'} and "
            f"{root.parent.parent / 'templates'}"
        )
