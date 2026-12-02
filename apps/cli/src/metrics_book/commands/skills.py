"""mb skills: install bundled and pinned third-party agent skills, and move a pin."""

from collections.abc import Sequence
from pathlib import Path
from typing import Annotated

import typer

from metrics_book.checks.report import enter_repository_root
from metrics_book.commands import DryRunOption, JsonOption
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.skills.areas import RepoKind, repo_kind_of
from metrics_book.skills.errors import SkillsError
from metrics_book.skills.install import (
    Placement,
    bundled_placements,
    check_collisions,
    install,
    obsolete_placements,
    plan_placements,
)
from metrics_book.skills.lock import LOCK_NAME, Lock, Source, load_lock, pin_sha
from metrics_book.skills.update import SourceUpdate, diff_against_newest
from metrics_book.skills.upstream import GitHubUpstream, Upstream

upstream: Upstream = GitHubUpstream()

app = typer.Typer(no_args_is_help=True)


# Without a callback Typer makes the only command the whole of `mb skills`.
@app.callback()
def main() -> None:
    """Core skills and third-party agent skills pinned in skills.lock.yml."""


@app.command()
@refusing(
    "skills sync",
    (
        codes.SKILLS_REFUSED,
        codes.SKILLS_UNKNOWN_SOURCE,
        codes.SKILLS_AMBIGUOUS_SOURCE,
        *codes.SHARED,
    ),
)
def sync(
    source: Annotated[
        str | None,
        typer.Argument(help="With --update: one source, as owner/name. Default: all"),
    ] = None,
    update: Annotated[
        bool,
        typer.Option(
            "--update",
            help="Show what the newest commits change; install nothing.",
        ),
    ] = False,
    dry_run: DryRunOption = False,
    yes: Annotated[
        bool,
        typer.Option(
            "--yes", help="With --update: write the newest commits to the lock."
        ),
    ] = False,
    json_output: JsonOption = False,
) -> None:
    """Install bundled core skills and the skills skills.lock.yml pins.

    A skill is installed into <area>/.claude/skills/ and <area>/.agents/skills/,
    which Git ignores, so every clone gets exactly the pinned version. The
    area folders differ between the core and a project; a project has none for
    the api and monitoring areas, so those skills are skipped there.

    Bundled skills follow the installed core version. A colliding project or
    third-party skill is refused; move it or remove its lock entry and sync again.

    With --update the newest commit of each source is downloaded and a unified
    diff of every installed skill against it is shown. The lock changes only with
    --yes; run `mb skills sync` afterwards to install what it now pins.

    Example: mb skills sync --update --json
    """
    if (yes or source is not None) and not update:
        raise refuse(
            codes.USAGE_CONFLICT,
            "--yes and SOURCE only go with --update",
            field="--update",
            suggestion="add --update",
            exit_code=2,
        )
    if update and dry_run:
        raise refuse(
            codes.USAGE_CONFLICT,
            "--update writes nothing without --yes, so --dry-run adds nothing",
            field="--dry-run",
            suggestion="drop --dry-run",
            exit_code=2,
        )
    root = enter_repository_root()
    try:
        lock = load_lock(root)
        repo_kind = repo_kind_of(root)
        placements = plan_placements(lock, repo_kind)
        if update:
            sources = _selected(lock, source)
            _show_updates(
                [
                    diff_against_newest(each, placements, root, upstream)
                    for each in sources
                ],
                root,
                write=yes,
                json_output=json_output,
            )
        else:
            placements += bundled_placements(repo_kind)
            if dry_run:
                check_collisions(placements, root)
                removed = obsolete_placements(placements, root)
            else:
                removed = install(placements, root, upstream)
            _show_installed(
                placements,
                repo_kind,
                removed=removed,
                dry_run=dry_run,
                json_output=json_output,
            )
    except SkillsError as error:
        raise refuse(codes.SKILLS_REFUSED, str(error), field=LOCK_NAME) from error


def _selected(lock: Lock, name: str | None) -> list[Source]:
    if name is None:
        return list(lock.sources)
    chosen = [
        source
        for source in lock.sources
        if name in (source.repo, source.repo.split("/")[1])
    ]
    if not chosen:
        known = ", ".join(source.repo for source in lock.sources)
        raise refuse(
            codes.SKILLS_UNKNOWN_SOURCE,
            f"{name} is not a source in {LOCK_NAME}; the sources are {known}",
            field="source",
            value=name,
        )
    if len(chosen) > 1:
        matches = ", ".join(source.repo for source in chosen)
        raise refuse(
            codes.SKILLS_AMBIGUOUS_SOURCE,
            f"{name} matches several sources in {LOCK_NAME}; use one of {matches}",
            field="source",
            value=name,
        )
    return chosen


def _show_installed(
    placements: Sequence[Placement],
    repo_kind: RepoKind,
    *,
    removed: Sequence[Path],
    dry_run: bool,
    json_output: bool,
) -> None:
    def status(placement: Placement) -> str:
        if not placement.directories:
            return "skipped"
        return "would_install" if dry_run else "installed"

    lines = []
    for placement in placements:
        area = placement.skill.area
        pin = placement.source.sha[:7] if placement.source else placement.pin
        line = (
            f"{status(placement)}  {area}  {placement.skill.name}  "
            f"{placement.repo}@{pin}"
        )
        if not placement.directories:
            line += f"  (no {area} folder in a {repo_kind})"
        lines.append(line)
    skills = [
        {
            "status": status(placement),
            "repo": placement.repo,
            "sha": placement.source.sha if placement.source else None,
            "core_version": placement.core_version,
            "licence": placement.licence,
            "skill": placement.skill.name,
            "area": placement.skill.area,
            "directories": [str(path) for path in placement.directories],
        }
        for placement in placements
    ]
    lines.extend(
        f"{'would_remove' if dry_run else 'removed'}  {path}" for path in removed
    )
    changed = tuple(
        str(path) for each in placements for path in each.directories
    ) + tuple(map(str, removed))
    emit(
        "skills sync",
        Result(
            changed=changed,
            details={
                "dry_run": dry_run,
                "repo_kind": repo_kind,
                "skills": skills,
                "removed": list(map(str, removed)),
            },
        ),
        json_output=json_output,
        text="\n".join(lines),
    )


def _show_updates(
    updates: Sequence[SourceUpdate], root: Path, *, write: bool, json_output: bool
) -> None:
    moved = [each for each in updates if each.moved]
    if write and moved:
        lock_path = root / LOCK_NAME
        text = lock_path.read_text()
        for each in moved:
            text = pin_sha(text, each.source.sha, each.newest_sha)
        lock_path.write_text(text)
    lines = []
    for each in updates:
        if not each.moved:
            lines.append(f"{each.source.repo} is up to date at {each.source.sha[:7]}")
            continue
        lines.append(
            f"{each.source.repo}: {each.source.sha[:7]} -> {each.newest_sha[:7]}"
        )
        lines.append((each.diff or "No installed skill differs.").rstrip("\n"))
    if moved and write:
        lines.append(f"Pinned the newest commits in {LOCK_NAME}. Run `mb skills sync`.")
    elif moved:
        lines.append(f"{LOCK_NAME} is unchanged. Run again with --yes to pin them.")
    sources = [
        {
            "repo": each.source.repo,
            "from": each.source.sha,
            "to": each.newest_sha,
            "moved": each.moved,
            "diff": each.diff,
        }
        for each in updates
    ]
    emit(
        "skills sync",
        Result(
            changed=(LOCK_NAME,) if write and moved else (),
            details={"written": write and bool(moved), "sources": sources},
        ),
        json_output=json_output,
        text="\n".join(lines),
    )
