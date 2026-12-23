"""Putting the locked skills where an agent loads them."""

import os
import shutil
import tempfile
from collections.abc import Iterator, Sequence
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
from pathlib import Path

from metrics_book import __version__
from metrics_book.assets import ASSETS
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.remote.display import visible
from metrics_book.skills.archive import MAX_UNPACKED_BYTES, extract_archive
from metrics_book.skills.areas import AREAS, RepoKind, area_path, repo_kind_of
from metrics_book.skills.errors import LockError, SkillsError, UnsafeArchiveError
from metrics_book.skills.lock import LOCK_NAME, Lock, Skill, Source
from metrics_book.skills.upstream import Upstream

# Claude Code reads the first; Codex reads the second.
SKILL_FOLDERS = (Path(".claude/skills"), Path(".agents/skills"))
_BLOCK_BYTES = 4096


@dataclass(frozen=True)
class Placement:
    """One skill of one source, and the folders it is installed into."""

    source: Source | None
    skill: Skill
    # Relative to the repository root. Empty when this kind of repository has no
    # folder for the skill's area.
    directories: tuple[Path, ...]
    core_version: str | None = None

    @property
    def bundled(self) -> bool:
        return self.source is None

    @property
    def repo(self) -> str:
        return self.source.repo if self.source else "metrics-book/core"

    @property
    def pin(self) -> str | None:
        return self.source.sha if self.source else self.core_version

    @property
    def licence(self) -> str:
        return self.source.licence if self.source else "Apache-2.0"


def plan_placements(lock: Lock, repo_kind: RepoKind) -> list[Placement]:
    placements = []
    for source in lock.sources:
        for skill in source.skills:
            placements.append(
                Placement(source, skill, directories_for(skill, repo_kind))
            )
    return placements


def directories_for(skill: Skill, repo_kind: RepoKind) -> tuple[Path, ...]:
    area = area_path(skill.area, repo_kind)
    return (
        ()
        if area is None
        else tuple(area / folder / skill.name for folder in SKILL_FOLDERS)
    )


def bundled_placements(repo_kind: RepoKind) -> list[Placement]:
    return [
        Placement(None, skill, directories_for(skill, repo_kind), __version__)
        for area in AREAS
        for folder in sorted((ASSETS / "skills" / area).glob("*"))
        if (folder / "SKILL.md").is_file()
        for skill in (Skill(str(folder.relative_to(ASSETS / "skills")), area),)
    ]


OWNER_FILE = ".metrics_book_skill"


def check_collisions(placements: Sequence[Placement], root: Path) -> None:
    names = {each.skill.name for each in placements if each.bundled}
    for each in placements:
        if not each.bundled and each.skill.name in names:
            raise refuse(
                codes.SKILLS_REFUSED,
                f"{each.skill.name} is bundled with the core",
                field=LOCK_NAME,
                value=each.skill.name,
                suggestion="remove the colliding third-party skill from the lock",
            )
        for directory in each.directories:
            destination = root / directory
            marker = destination / OWNER_FILE
            if any(
                path.is_symlink()
                for path in (destination, *destination.parents)
                if path.is_relative_to(root)
            ) or (
                each.bundled
                and destination.exists()
                and (
                    not marker.is_file()
                    or marker.is_symlink()
                    or marker.read_bytes() != each.skill.path.encode()
                )
            ):
                raise refuse(
                    codes.SKILLS_REFUSED,
                    f"{directory} is linked or is not a core-owned skill placement",
                    field=str(directory),
                    value=each.skill.name,
                    suggestion=f"move the existing skill out of {directory}, then sync",
                )


def obsolete_placements(placements: Sequence[Placement], root: Path) -> list[Path]:
    wanted = {path for each in placements for path in each.directories}
    obsolete = []
    for area in AREAS:
        base = area_path(area, repo_kind_of(root))
        if base is None:
            continue
        for folder in SKILL_FOLDERS:
            parent = root / base / folder
            if not parent.is_dir() or any(
                path.is_symlink()
                for path in (parent, *parent.parents)
                if path.is_relative_to(root)
            ):
                continue
            for path in sorted(parent.iterdir()):
                marker = path / OWNER_FILE
                if (
                    path.is_dir()
                    and not path.is_symlink()
                    and path.relative_to(root) not in wanted
                    and marker.is_file()
                    and not marker.is_symlink()
                    and marker.read_bytes() == f"{area}/{path.name}".encode()
                ):
                    obsolete.append(path.relative_to(root))
    return obsolete


def install(
    placements: Sequence[Placement], root: Path, upstream: Upstream
) -> list[Path]:
    """Stage all sources before replacing any skill; roll back a failed placement."""
    check_collisions(placements, root)
    removed = obsolete_placements(placements, root)
    wanted = [placement for placement in placements if placement.directories]
    with ExitStack() as stack:
        work = Path(
            stack.enter_context(tempfile.TemporaryDirectory(prefix="mb-skills-"))
        )
        trees: dict[Source, Path] = {}
        staged: list[tuple[Path | None, Path]] = [
            (None, root / path) for path in removed
        ]
        for index, each in enumerate(wanted):
            if each.source is not None and each.source not in trees:
                trees[each.source] = stack.enter_context(
                    source_tree(upstream, each.source)
                )
            if each.source is None:
                source = ASSETS / "skills" / each.skill.path
                _check_links(source, each.skill)
            else:
                source = locate_skill(trees[each.source], each.source, each.skill)
            prepared = work / str(index) / each.skill.name
            replace_directory(source, prepared)
            if each.bundled:
                (prepared / OWNER_FILE).write_text(each.skill.path)
                document = prepared / "SKILL.md"
                prefix = "../" * len(each.directories[0].parts)
                standards = (
                    "docs/standards"
                    if repo_kind_of(root) == "core"
                    else ".metrics_book/standards"
                )
                document.write_text(
                    document.read_text().replace(
                        "](.metrics_book/standards/", f"]({prefix}{standards}/"
                    )
                )
            staged.extend(
                (prepared, root / directory) for directory in each.directories
            )
        backups: list[tuple[Path, Path | None]] = []
        try:
            for index, (staged_source, destination) in enumerate(staged):
                backup = None
                if destination.exists():
                    backup = work / f"backup-{index}"
                    shutil.copytree(destination, backup, symlinks=True)
                backups.append((destination, backup))
                if staged_source is None:
                    shutil.rmtree(destination)
                else:
                    replace_directory(staged_source, destination)
        except (OSError, SkillsError):
            for destination, backup in reversed(backups):
                if destination.exists():
                    shutil.rmtree(destination)
                if backup is not None:
                    shutil.copytree(backup, destination, symlinks=True)
            raise

    return removed


@contextmanager
def source_tree(upstream: Upstream, source: Source) -> Iterator[Path]:
    """The files of a source at its pinned commit, in a temporary folder."""
    with tempfile.TemporaryDirectory(prefix="mb-skills-") as work:
        archive = Path(work) / "source.tar.gz"
        upstream.download(source.repo, source.sha, archive)
        yield extract_archive(archive, Path(work) / "tree", source.sha)


def locate_skill(tree: Path, source: Source, skill: Skill) -> Path:
    folder = tree / skill.path
    if not (folder / "SKILL.md").is_file():
        raise LockError(
            f"{LOCK_NAME} names {skill.path} in {source.repo}, "
            f"which has no SKILL.md there at {source.sha[:12]}"
        )
    for marker in folder.rglob(OWNER_FILE):
        raise LockError(
            f"third-party skill {skill.name} contains reserved file "
            f"{visible(str(marker.relative_to(tree)), keep='')}"
        )
    _check_links(folder, skill)
    return folder


def _check_links(folder: Path, skill: Skill) -> None:
    # The archive check keeps a link inside the repository; a skill is copied
    # on its own, so a link must stay inside the skill's folder, or the copy
    # would follow it and take in files that are not part of the skill.
    inside = Path(os.path.realpath(folder))
    for current, names, files in os.walk(folder):
        for name in (*names, *files):
            path = Path(current) / name
            if not path.is_symlink():
                continue
            link = visible(str(path.relative_to(folder)), keep="")
            target = Path(os.path.realpath(path))
            if not target.is_relative_to(inside):
                raise UnsafeArchiveError(
                    f"skill {skill.name} has a link {link} "
                    "that leads outside the skill folder"
                )
            # The copy follows a link in a linked folder again. One to its own
            # folder or a folder above it is such a link, as are two folders that
            # link to each other.
            if target.is_dir() and _links_to_a_folder(target):
                raise UnsafeArchiveError(
                    f"skill {skill.name} has a link {link} to a folder that itself "
                    "holds a link to a folder"
                )
    _check_copied_size(folder, skill)


def _links_to_a_folder(folder: Path) -> bool:
    return any(
        Path(current, name).is_symlink()
        for current, names, _ in os.walk(folder)
        for name in names
    )


def _check_copied_size(folder: Path, skill: Skill) -> None:
    # A linked file is copied once for each link, so a small archive can still
    # make a large copy. A file takes at least one block of the disk.
    total = 0
    for current, names, files in os.walk(folder, followlinks=True):
        total += _BLOCK_BYTES * len(names)
        for name in files:
            path = Path(current) / name
            total += max(_BLOCK_BYTES, path.stat().st_size if path.is_file() else 0)
        if total > MAX_UNPACKED_BYTES:
            raise UnsafeArchiveError(
                f"skill {skill.name} takes more than {MAX_UNPACKED_BYTES} bytes "
                "with its links followed"
            )


def replace_directory(source: Path, destination: Path) -> None:
    # Copy beside the destination first, so a failed copy leaves the old skill.
    staging = destination.with_name(f".{destination.name}.new")
    if staging.exists():
        shutil.rmtree(staging)
    destination.parent.mkdir(parents=True, exist_ok=True)
    try:
        shutil.copytree(source, staging)
    except OSError as error:
        shutil.rmtree(staging, ignore_errors=True)
        raise SkillsError(
            f"could not install {destination.name} into {destination.parent}: {error}"
        ) from error
    if destination.exists():
        shutil.rmtree(destination)
    staging.rename(destination)
