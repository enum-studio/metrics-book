from dataclasses import dataclass
from pathlib import Path

import yaml

from metrics_book.init.agent_configs import TEMPLATES
from metrics_book.project import ProjectError, parse_yaml
from metrics_book.templates.lock import sha256

LOCK_PATH = ".metrics_book/managed.lock.yml"
HEADER = (
    "# Written by mb; mb upgrade reads this to tell a generated file "
    "from one you changed.\n"
)


@dataclass(frozen=True)
class ManagedLock:
    core: str
    files: dict[str, str]


def locked_targets() -> tuple[str, ...]:
    return tuple(
        sorted(
            {".gitignore", ".claude/settings.json", ".claude/launch.json", *TEMPLATES}
        )
    )


def write_lock(root: Path, core: str) -> None:
    files = {
        target: f"sha256:{sha256((root / target).read_bytes())}"
        for target in locked_targets()
        if (root / target).is_file()
    }
    path = root / LOCK_PATH
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        HEADER + yaml.safe_dump({"core": core, "files": files}, sort_keys=False)
    )
    # As write_file: the same mode on every machine, whatever the umask.
    path.chmod(0o644)


def read_lock(root: Path) -> ManagedLock | None:
    path = root / LOCK_PATH
    if not path.exists():
        return None
    try:
        document = parse_yaml(LOCK_PATH, path.read_text(newline=""))
    except UnicodeError as error:
        raise ProjectError(f"{LOCK_PATH}: expected UTF-8 text") from error
    if not isinstance(document, dict) or not isinstance(document.get("core"), str):
        raise ProjectError(f"{LOCK_PATH}: needs a mapping with core as text")
    files = document.get("files")
    if not isinstance(files, dict) or any(
        not isinstance(target, str) or not isinstance(digest, str)
        for target, digest in files.items()
    ):
        raise ProjectError(f"{LOCK_PATH}: files must map paths to digest strings")
    return ManagedLock(document["core"], dict(files))
