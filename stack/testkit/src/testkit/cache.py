"""One cache entry per kind and content key, built once under a lock."""

import fcntl
import hashlib
import os
import shutil
import subprocess
from collections.abc import Callable, Iterable, Mapping
from pathlib import Path

CHECKOUT = Path(__file__).resolve().parents[4]
READY = "ready"


def root() -> Path:
    """Where entries live: MB_TEST_CACHE, else the checkout's own state folder."""
    configured = os.environ.get("MB_TEST_CACHE")
    return Path(configured) if configured else CHECKOUT / ".metrics_book/state/test"


def digest(*parts: str | bytes | Path | Iterable[Path]) -> str:
    """A key over strings, bytes and the names and bytes of files and folders."""
    hashed = hashlib.sha256()
    for part in parts:
        if isinstance(part, str | bytes):
            data = part.encode() if isinstance(part, str) else part
            hashed.update(len(data).to_bytes(8, "big") + data)
            continue
        for top in [part] if isinstance(part, Path) else part:
            base = top if top.is_dir() else top.parent
            for path in [top] if top.is_file() else sorted(top.rglob("*")):
                if path.is_file() and "__pycache__" not in path.parts:
                    name = str(path.relative_to(base))
                    hashed.update(name.encode() + b"\0" + path.read_bytes())
    return hashed.hexdigest()[:24]


def run(
    command: list[str],
    *,
    cwd: Path | None = None,
    input: str | None = None,
    env: Mapping[str, str] | None = None,
) -> str:
    """Run one setup command; a failure carries the command's own output."""
    try:
        return subprocess.run(
            command,
            cwd=cwd,
            input=input,
            env=env,
            text=True,
            check=True,
            capture_output=True,
        ).stdout
    except subprocess.CalledProcessError as error:
        error.add_note(error.stdout + error.stderr)
        raise


def entry(kind: str, key: str, build: Callable[[Path], None]) -> Path:
    """The folder for (kind, key), calling build(folder) the first time anywhere.

    Concurrent callers wait on one lock per entry; a build that fails leaves
    no ready entry, so the next caller builds again from an empty folder.
    """
    folder = root() / kind / key
    if (folder / READY).exists():
        return folder / "entry"
    folder.mkdir(parents=True, exist_ok=True)
    with (folder / "lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not (folder / READY).exists():
            if (folder / "entry").exists():
                shutil.rmtree(folder / "entry")
            (folder / "entry").mkdir()
            build(folder / "entry")
            (folder / READY).touch()
    return folder / "entry"
