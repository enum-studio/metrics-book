import json
import os
import shlex
import subprocess
import sys
from collections.abc import Callable
from dataclasses import asdict, replace
from pathlib import Path
from typing import Annotated

import typer

from metrics_book.brand.assets import ensure_inside, safe_remove
from metrics_book.commands import DryRunOption, JsonOption, project_unusable
from metrics_book.output import codes
from metrics_book.output.dry_run import (
    compare,
    files_under,
    preview,
)
from metrics_book.output.dry_run import (
    contents as file_contents,
)
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Result, emit, filesystem, refusing
from metrics_book.project import ProjectError, find_root
from metrics_book.upgrade import (
    ASSISTANT_POLICIES,
    SECRET_POLICIES,
    UpgradeOutcome,
    apply_upgrade,
    plan_upgrade,
)
from metrics_book.upgrade.files import interruptions, write_changes
from metrics_book.upgrade.migrations import MIGRATIONS

CheckRunner = Callable[[Path], tuple[int, str]]


def real_check(root: Path) -> tuple[int, str]:
    lock = root / "transform/package-lock.yml"
    existed = lock.exists()
    try:
        completed = subprocess.run(
            [sys.executable, "-m", "metrics_book", "check", "--all", "--json"],
            cwd=root,
            capture_output=True,
            text=True,
            check=False,
            stdin=subprocess.DEVNULL,
        )
        return completed.returncode, completed.stdout
    finally:
        if not existed and lock.exists():
            safe_remove(root, lock)


def run_upgrade(
    root: Path, version: str, *, dry_run: bool, check_runner: CheckRunner
) -> Result:
    plan = plan_upgrade(root, version)
    root = find_root(root)
    before = file_contents(root)
    contents: dict[str, bytes] = {}

    def apply(copy: Path) -> UpgradeOutcome:
        def remap(text: str) -> str:
            return text.replace(str(copy) + "/", "")

        try:
            outcome = apply_upgrade(copy, plan)
            for path in copy.rglob("*"):
                if path.is_symlink():
                    relative = path.relative_to(copy)
                    original = root / relative
                    if not original.is_symlink() or os.readlink(
                        original
                    ) != os.readlink(path):
                        ensure_inside(copy, path)
            contents.update(
                {
                    name: path.read_bytes()
                    for name, path in files_under(copy).items()
                    if not path.is_symlink()
                }
            )
            return outcome
        except RefusalError as error:
            raise RefusalError(
                [
                    replace(
                        item,
                        field=remap(item.field),
                        value=remap(item.value)
                        if isinstance(item.value, str)
                        else item.value,
                        rule=remap(item.rule),
                        suggestion=remap(item.suggestion)
                        if item.suggestion
                        else item.suggestion,
                    )
                    for item in error.refusals
                ],
                remap(str(error)),
                error.exit_code,
                details=error.details,
            ) from error
        except OSError as error:
            raise OSError(
                error.errno, error.strerror, remap(str(error.filename))
            ) from error

    with interruptions():
        outcome, changed, diff = preview(root, apply)
    added = sorted(set(contents) - before.keys())
    undo = ["git restore --worktree -- ."]
    if added:
        undo.append(shlex.join(["git", "clean", "-fx", "--", *added]))
    details: dict[str, object] = {
        "dry_run": dry_run,
        "diff": diff,
        "changelog": [asdict(entry) for entry in plan.changelog],
        "migrations": list(plan.migrations),
        "kept": list(outcome.kept),
        "migrated": list(outcome.migrated),
        "policies_added": list(outcome.policies),
        "policies_missing": list(outcome.policies_missing),
        "codeowners_files": list(outcome.codeowners),
        "undo": undo,
    }
    try:
        write_changes(root, changed, contents, dry_run=dry_run)
    except (OSError, RefusalError) as failure:
        actual = compare(before, file_contents(root))[0]
        if isinstance(failure, OSError):
            failure = filesystem(failure)
        return Result(
            changed=actual,
            refusals=tuple(failure.refusals),
            details={**details, **failure.details},
        )
    if dry_run:
        return Result(changed=changed, details=details)
    try:
        with interruptions():
            status, stdout = check_runner(root)
    except RefusalError as failure:
        return Result(
            changed=compare(before, file_contents(root))[0],
            refusals=tuple(failure.refusals),
            details={**details, **failure.details},
        )
    except (OSError, UnicodeError) as failure:
        actual = compare(before, file_contents(root))[0]
        refused = refuse(
            codes.UPGRADE_CHECK_FAILED,
            "the check runner completes and returns JSON",
            field="check",
            value=type(failure).__name__,
            suggestion="fix the check runner or run the undo commands",
        )
        return Result(changed=actual, refusals=tuple(refused.refusals), details=details)
    actual = compare(before, file_contents(root))[0]
    try:
        check = json.loads(stdout)
        if not isinstance(check, dict):
            raise ValueError("check output must be a JSON object")
    except ValueError:
        error = refuse(
            codes.UPGRADE_CHECK_FAILED,
            "mb check returns a JSON object",
            field="check.stdout",
            value=f"{len(stdout)} characters of invalid output",
            suggestion="fix the check runner, then run mb check --all --json",
        )
        return Result(changed=actual, refusals=tuple(error.refusals), details=details)
    if status:
        error = refuse(
            codes.UPGRADE_CHECK_FAILED,
            "mb check --all passes",
            field="check.exit_code",
            value=status,
            suggestion="Fix what the check names and commit, or undo with: "
            + " && ".join(undo),
        )
        return Result(
            changed=actual,
            refusals=tuple(error.refusals),
            details={**details, "check": check},
        )
    return Result(changed=actual, details=details)


@refusing(
    "upgrade",
    (
        codes.PROJECT_UNUSABLE,
        codes.SYMLINK,
        codes.OUTSIDE_PROJECT,
        codes.UPGRADE_VERSION_INVALID,
        codes.UPGRADE_DIRTY_TREE,
        codes.UPGRADE_MB_VERSION_MISMATCH,
        codes.UPGRADE_DOWNGRADE,
        codes.UPGRADE_FORMAT_AHEAD,
        codes.UPGRADE_NO_MIGRATION,
        codes.UPGRADE_CHANGELOG_MISSING,
        codes.UPGRADE_MIGRATION_FAILED,
        codes.UPGRADE_CHECK_FAILED,
        codes.CONVENTIONS_INVALID,
        codes.CONVENTIONS_UNKNOWN,
        codes.CONVENTIONS_FIXED,
        codes.CONVENTIONS_CONFLICT,
        codes.CONVENTIONS_EXCEPTION_INVALID,
    ),
)
def command(
    version: Annotated[str, typer.Argument(help="The installed mb's core version.")],
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Move this project to VERSION, refresh managed files and run mb check --all.

    Start with a clean git tree and mb at VERSION. Edited agent configs are kept
    and listed in kept. A failed check leaves the changes for you to fix and commit.
    Missing monitoring textfile ignores are appended to .gitignore, preserving edits.
    An edited .gitignore has its legacy unanchored target/, dbt_packages/ and logs/
    lines anchored to transform/, shown in the --dry-run diff.
    A project without the policies of the Secrets section gets secret.yaml,
    secret_readers.yaml and their test, listed in policies_added: admins can then
    open it. A project that has such a policy under any name, or a file of any of
    those names, keeps what it has. One that git history shows has had secret.yaml
    or secret_readers.yaml gets nothing, so a section closed by deleting them stays
    closed. A shallow clone gets nothing either, since its history cannot tell: run
    the upgrade in a full one. policies_missing lists the two when the project is
    left without any: mb access policies sync adds them.
    A project without a policy for assistants gets assistant.yaml and its test,
    listed in policies_added too. As shipped it takes nothing from anybody. A
    project that has one under any name keeps it, and one that deleted it gets it
    back, since mb check refuses a project without it: close it with EFFECT_DENY.
    A project with no CODEOWNERS gets .github/CODEOWNERS. One with a file there,
    in its root or in docs/ keeps it, and missing owners of folders it holds go
    into the one GitHub reads, the first of those three. codeowners_files lists
    them, that one first, when there is more than one: GitHub reads no other, so
    a person merges them.
    Never commits. A dry run shows the diff and changelog and runs no check.
    Files are staged before installation. SIGINT and SIGTERM during installation
    are deferred through cleanup. The upgrade stays installed and stops before
    the check: run mb check --all --json, then review and commit or undo.
    SIGKILL and power loss cannot be caught. Git shows what changed afterward.
    To undo, run the commands in the top-level undo list. It restores tracked
    files and removes only files this upgrade added.

    From project format 1 to 2 the design kit's file checks and the palette
    rules input at 3:1 and lighter dark grounds refuse (mb help kit). The
    migration moves a project palette's input to the nearest passing colour,
    rewrites a font-size or space literal that is exactly a type or space token
    to that token, and writes the palette, look and kit blocks into every
    report, as mb fmt does. A radius, shadow or face literal stays, and so does
    a literal with no exact match. `migrated` lists, by from_format,
    colours_moved (file, field, old, new, ratio), colours_left (an input with
    no passing colour at its hue), orderings_left (a dark ground that is not
    lighter, never guessed), literals_rewritten (file, line, property, old,
    new), kit_refusals_left (every kit finding that still refuses: a literal,
    a misused role or a composition, with code, field, value, suggestion) and
    files_unreadable (a report, block or page that is not UTF-8, which
    refuses as kit.file.encoding and is left as it is: save it as UTF-8);
    text lists the same.

    From format 7 to 8 no file changes but stack.yml. `migrated` lists
    places_to_check (file, line, found, reason): SQL and Python that DuckDB 2
    may read in another way. files_unreadable names the files it could not
    read there.

    Example: mb upgrade 0.1.0 --dry-run --json
    """
    try:
        result = run_upgrade(
            Path(os.environ.get("PROJECT_ROOT", Path.cwd())),
            version,
            dry_run=dry_run,
            check_runner=real_check,
        )
    except ProjectError as error:
        raise project_unusable(error) from error
    entries = result.details["changelog"]
    assert isinstance(entries, list)
    text = "\n".join(str(entry["text"]) for entry in entries)
    migrated = result.details.get("migrated")
    chain = {migration.from_format: migration for migration in MIGRATIONS}
    for report in migrated if isinstance(migrated, list) else []:
        migration = chain.get(report.get("from_format"))
        lines = migration.describe(report) if migration else []
        text += "".join(f"\n{line}" for line in lines)
    added = result.details.get("policies_added")
    assert isinstance(added, list | None)
    for policies, meaning in (
        (
            SECRET_POLICIES,
            "once this is deployed, admins can open the Secrets section, where "
            "values never show.",
        ),
        (
            ASSISTANT_POLICIES,
            "what a person's assistant may do, for you to narrow. As it stands it "
            "takes nothing from anybody.",
        ),
    ):
        if written := [each for each in added or () if each in policies]:
            text += f"\nAdded {', '.join(written)}: {meaning}"
    if result.details.get("policies_missing"):
        text += (
            "\nThis project has no policy for the Secrets section, so nobody can open "
            "it, admins included, and the upgrade added none. To let admins in, read "
            "mb access policies sync --dry-run, then run mb access policies sync."
        )
    if files := result.details.get("codeowners_files"):
        assert isinstance(files, list)
        others = " and ".join(files[1:])
        text += (
            f"\nCODEOWNERS is in {' and '.join(files)}. GitHub reads {files[0]} only, "
            f"so no owner named in {others} is asked. Upgrade deleted and moved "
            "nothing: a person moves the lines that still count into "
            f"{files[0]}, above its own lines since the last match wins, and removes "
            f"{others}."
        )
    text += (
        str(result.details["diff"])
        if dry_run
        else "\nReview and commit the upgrade changes."
    )
    if not result.ok and not json_output and entries:
        typer.echo(text)
    emit("upgrade", result, json_output=json_output, text=text)
