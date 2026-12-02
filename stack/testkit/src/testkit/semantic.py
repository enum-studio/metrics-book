"""The template's semantic state, built once per Git-visible content key."""

import hashlib
import subprocess
import sys
from pathlib import Path

from testkit import cache

SEMANTIC_INPUTS = (
    Path("templates/ecommerce/transform"),
    Path("templates/ecommerce/sample_data"),
    Path("templates/ecommerce/template.yml"),
    Path("templates/ecommerce/warehouse_objects.json"),
    Path("templates/ecommerce/semantic/scripts/dev_anfra.py"),
    Path("stack/runner/src/metrics_book_runner/warehouses"),
    Path("stack/runner/src/metrics_book_runner/artifacts.py"),
    Path("stack/runner/src/metrics_book_runner/identity.py"),
    Path("stack/runner/src/metrics_book_runner/descendants.py"),
    Path("stack/runner/src/metrics_book_runner/records.py"),
    Path("stack/runner/src/metrics_book_runner/lock.py"),
    Path("uv.lock"),
    *(
        Path("apps/cli/src/metrics_book") / module
        for module in (
            "init",
            "templates",
            "project",
            "semantic_rules",
            "dbt_profile.py",
            "assets/project",
            "assets/__init__.py",
            "commands/init.py",
            "commands/templates.py",
            "perf/format.py",
        )
    ),
)


def semantic() -> Path:
    """One shared read-only semantic build, kept under the checkout's state."""
    allowed = cache.CHECKOUT / ".metrics_book/state"
    folder = cache.root().resolve()
    if allowed.is_symlink() or not folder.is_relative_to(allowed):
        raise ValueError(
            f"semantic state must be a folder under {allowed}; "
            "set MB_TEST_CACHE to a folder there"
        )
    key = visible_key(SEMANTIC_INPUTS, cache.CHECKOUT)
    # A linked entry would hand readers a build outside the checkout's state.
    if not (folder / "semantic" / key / "entry").resolve().is_relative_to(allowed):
        raise ValueError(f"semantic state must be a folder under {allowed}")
    return cache.entry("semantic", key, _build)


def visible_key(paths: tuple[Path, ...], checkout: Path) -> str:
    """A key over the names and bytes of the files Git tracks or would track
    under paths, so ignored output (dbt's target, logs, packages) never counts."""
    listed = subprocess.run(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"]
        + [str(path) for path in paths],
        cwd=checkout,
        check=True,
        capture_output=True,
    ).stdout.decode()
    digest = hashlib.sha256()
    for name in sorted(name for name in listed.split("\0") if name):
        path = checkout / name
        if path.exists():
            digest.update(f"{name}\0".encode())
            digest.update(path.read_bytes())
    return digest.hexdigest()[:16]


def _build(state: Path) -> None:
    subprocess.run(
        [
            sys.executable,
            "templates/ecommerce/semantic/scripts/dev_anfra.py",
            "build",
            "--state",
            str(state.resolve()),
        ],
        cwd=cache.CHECKOUT,
        check=True,
        timeout=600,
    )
