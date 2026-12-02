"""Content-addressed Docker images with cleanup-compatible shared leases."""

import fcntl
import json
import subprocess
import threading
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import TextIO

from metrics_book.checks.test_images import _locked, _prefix, ensure_image
from testkit import cache

_LEASES: dict[Path, TextIO] = {}
_LEASE_LOCK = threading.Lock()


def core_image(kind: str) -> str:
    """Return the core jobs, api or eval image for this checkout."""
    return ensure_image(cache.CHECKOUT, kind)


def _tree(root: Path) -> str:
    parts: list[str | bytes] = []
    for path in [root, *sorted(root.rglob("*"))]:
        parts.extend((str(path.relative_to(root)), str(path.lstat().st_mode)))
        if path.is_symlink():
            parts.append(str(path.readlink()))
        elif path.is_file():
            parts.append(path.read_bytes())
    return cache.digest(*parts)


def image(
    dockerfile: str,
    *,
    context: Path | None = None,
    base: str | None = None,
    build_args: Mapping[str, str] = {},
    name: str = "derived",
    contexts: Mapping[str, Path] = {},
    options: Sequence[str] = (),
) -> str:
    """Build once per content key and retain a shared lease until process exit."""
    root = cache.CHECKOUT
    base_id = ""
    if base is not None:
        base_id = subprocess.run(
            ["docker", "image", "inspect", "--format={{.Id}}", base],
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()
    key = cache.digest(
        dockerfile,
        base_id,
        json.dumps(dict(build_args), sort_keys=True),
        json.dumps(list(options)),
        name,
        _tree(context) if context is not None else "",
        json.dumps({label: _tree(path) for label, path in sorted(contexts.items())}),
    )
    tag = _prefix(root, "project") + key
    state = root / ".metrics_book/state/test-images"
    state.mkdir(parents=True, exist_ok=True)
    with _LEASE_LOCK:
        if root not in _LEASES:
            lease = (state / "project-use.lock").open("a")
            fcntl.flock(lease, fcntl.LOCK_SH)
            _LEASES[root] = lease
    with _locked(root, tag):
        if subprocess.run(
            ["docker", "image", "inspect", tag], capture_output=True, check=False
        ).returncode:
            command = [
                "docker",
                "build",
                "--tag",
                tag,
                "--label",
                f"org.metrics-book.test-checkout={root.resolve()}",
            ]
            command.extend(options)
            command.extend(
                f"--build-arg={key}={value}"
                for key, value in sorted(build_args.items())
            )
            command.extend(
                f"--build-context={key}={value}"
                for key, value in sorted(contexts.items())
            )
            if context is not None:
                command.extend(("--file", "-", str(context)))
            else:
                command.append("-")
            cache.run(command, input=dockerfile)
    return tag
