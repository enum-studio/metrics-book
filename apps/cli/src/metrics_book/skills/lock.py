"""skills.lock.yml: the third-party skills a repository installs, pinned by commit."""

import re
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

from metrics_book.project import ProjectError, parse_yaml
from metrics_book.skills.areas import AREAS, Area
from metrics_book.skills.errors import LockError

LOCK_NAME = "skills.lock.yml"

_SHA = re.compile(r"[0-9a-f]{40}")
_REPO = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")


@dataclass(frozen=True)
class Skill:
    path: str  # the skill's folder in the source repository
    area: Area

    @property
    def name(self) -> str:
        return PurePosixPath(self.path).name


@dataclass(frozen=True)
class Source:
    repo: str  # owner/name on GitHub
    sha: str
    licence: str  # as the source publishes it
    skills: tuple[Skill, ...]


@dataclass(frozen=True)
class Lock:
    sources: tuple[Source, ...]


def is_sha(value: str) -> bool:
    return _SHA.fullmatch(value) is not None


def load_lock(root: Path) -> Lock:
    path = root / LOCK_NAME
    if not path.is_file():
        raise LockError(f"{LOCK_NAME} not found in {root}")
    return parse_lock(path.read_text(newline=""))


def parse_lock(text: str) -> Lock:
    try:
        data = parse_yaml(LOCK_NAME, text)
    except ProjectError as error:
        raise LockError(str(error)) from None
    top = _mapping(data, "the file", {"format", "sources"})
    if top["format"] != 1:
        raise LockError(f"{LOCK_NAME}: format must be 1")
    sources = tuple(
        _source(item, f"sources[{index}]")
        for index, item in enumerate(_list(top["sources"], "sources"))
    )
    _reject_repeats([source.repo for source in sources], "repository")
    _reject_repeats(
        [f"{skill.name} in {skill.area}" for s in sources for skill in s.skills],
        "skill",
    )
    return Lock(sources)


def pin_sha(text: str, old: str, new: str) -> str:
    """The lock's text with one source's SHA replaced and everything else as written."""
    if text.count(old) != 1:
        raise LockError(f"{LOCK_NAME}: expected {old} exactly once")
    return text.replace(old, new)


def _source(value: object, where: str) -> Source:
    fields = _mapping(value, where, {"repo", "sha", "licence", "skills"})
    repo = _text(fields["repo"], f"{where}.repo")
    if not _REPO.fullmatch(repo):
        raise LockError(f"{LOCK_NAME}: {where}.repo must look like owner/name")
    sha = _text(fields["sha"], f"{where}.sha")
    if not is_sha(sha):
        raise LockError(f"{LOCK_NAME}: {where}.sha must be 40 lowercase hex digits")
    skills = tuple(
        _skill(item, f"{where}.skills[{index}]")
        for index, item in enumerate(_list(fields["skills"], f"{where}.skills"))
    )
    return Source(repo, sha, _text(fields["licence"], f"{where}.licence"), skills)


def _skill(value: object, where: str) -> Skill:
    fields = _mapping(value, where, {"path", "area"})
    path = _text(fields["path"], f"{where}.path")
    parsed = PurePosixPath(path)
    if parsed.is_absolute() or ".." in parsed.parts or not parsed.parts:
        raise LockError(f"{LOCK_NAME}: {where}.path must stay inside the source")
    area = _text(fields["area"], f"{where}.area")
    for known in AREAS:
        if area == known:
            return Skill(path, known)
    raise LockError(f"{LOCK_NAME}: {where}.area must be one of {', '.join(AREAS)}")


def _mapping(value: object, where: str, keys: set[str]) -> dict[str, object]:
    if not isinstance(value, dict) or set(value) != keys:
        raise LockError(f"{LOCK_NAME}: {where} must have exactly {sorted(keys)}")
    return value


def _list(value: object, where: str) -> list[object]:
    if not isinstance(value, list) or not value:
        raise LockError(f"{LOCK_NAME}: {where} must be a list with at least one item")
    return value


def _text(value: object, where: str) -> str:
    if not isinstance(value, str) or not value:
        raise LockError(f"{LOCK_NAME}: {where} must be text")
    return value


def _reject_repeats(names: list[str], what: str) -> None:
    for name in names:
        if names.count(name) > 1:
            raise LockError(f"{LOCK_NAME}: the {what} {name} is listed twice")
