"""Refresh a project's access policies and their tests from the core's copy.

`mb init` copies the core's policies into `access/`, and the project owns them
from then on (docs/decisions/access.md). A later core can need rules an older
copy lacks, such as `domain.yaml` and the `declared` and `restricted` reader
rules a restricted domain closes on. This writes the core's copy of each policy
and policy test file, all or none, and keeps the project's own extra files.

A shipped file the project already has with other contents may hold the
project's own narrowed rules, so it is replaced only when the person names it
with `overwrite`; otherwise nothing is written and the refusal lists each such
file. With `dry_run` it writes nothing and returns the diff of every file, so a
person reviews what the project's own edits would lose before writing.

Every dataset that still carries the retired sensitivity tag is listed under
`retired_tags`: the current policies ignore it, so syncing them is the step that
would open such a dataset, and `mb check` and `mb build` refuse it until a
restricted domain closes the dataset instead.
"""

import difflib
from collections.abc import Collection
from pathlib import Path

from metrics_book.init import access_files
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result
from metrics_book.project import ProjectError
from metrics_book.project.domain_exposure import retired_tag_problems
from metrics_book.project.domain_uses import aml_blocks
from metrics_book.project.domains import load_domains
from metrics_book.semantic_rules.aml import AmlReadError
from metrics_book.upgrade.files import write_changes


def _current(path: Path) -> str | None:
    if path.is_symlink() or not path.is_file():
        return None
    try:
        return path.read_text()
    except UnicodeDecodeError:
        return None


def _retired(root: Path) -> list[dict[str, object]]:
    try:
        blocks = aml_blocks(root)
        domains = load_domains(root)
    except (AmlReadError, ProjectError):
        # mb check reports a file that does not read.
        return []
    return [
        {
            "code": each.code,
            "file": each.file,
            "field": each.field,
            "value": each.value,
            "suggestion": each.suggestion,
        }
        for each in retired_tag_problems(root, blocks, domains)
    ]


def sync_policies(
    root: Path, *, dry_run: bool, overwrite: Collection[str] = ()
) -> Result:
    """The core's policies over the project's `access/`: the diff, and the files
    changed, all written or none. A shipped file the project has with other
    contents is written only when `overwrite` names it."""
    expected = access_files()
    unknown = sorted(set(overwrite) - set(expected))
    if unknown:
        raise refuse(
            codes.ACCESS_POLICIES_OVERWRITE,
            f"--overwrite names {unknown[0]}, which is not a policy or policy "
            "test file the core ships",
            field="--overwrite",
            value=unknown[0],
            suggestion="Name a file mb access policies sync --dry-run lists, such "
            "as access/policies/dataset_readers.yaml.",
            exit_code=2,
        )
    changed: list[str] = []
    replaced: list[str] = []
    contents: dict[str, bytes] = {}
    diff: list[str] = []
    for relative, text in expected.items():
        current = _current(root / relative)
        if current == text:
            continue
        changed.append(relative)
        path = root / relative
        if not path.is_symlink() and path.is_file():
            replaced.append(relative)
        contents[relative] = text.encode()
        diff.extend(
            difflib.unified_diff(
                (current or "").splitlines(True),
                text.splitlines(True),
                fromfile="/dev/null" if current is None else relative,
                tofile=relative,
            )
        )
    kept = [each for each in replaced if each not in overwrite]
    if kept and not dry_run:
        flags = " ".join(f"--overwrite {each}" for each in kept)
        raise refuse(
            codes.ACCESS_POLICIES_OVERWRITE,
            f"{len(kept)} shipped file(s) differ from the core's copy and may "
            f"hold this project's own rules: {', '.join(kept)}; nothing was "
            "written",
            field="--overwrite",
            value=", ".join(kept),
            suggestion=f"Read mb access policies sync --dry-run, carry any rule "
            f"this project needs into a file of its own, then run mb access "
            f"policies sync {flags}.",
        )
    write_changes(root, tuple(changed), contents, dry_run=dry_run)
    own = sorted(
        path.relative_to(root).as_posix()
        for folder in ("access/policies", "access/tests")
        if (root / folder).is_dir()
        for path in (root / folder).rglob("*")
        if path.is_file() and path.relative_to(root).as_posix() not in expected
    )
    return Result(
        changed=() if dry_run else tuple(changed),
        details={
            "dry_run": dry_run,
            "files": changed,
            "replaced": replaced,
            "diff": "".join(diff),
            "kept": own,
            "retired_tags": _retired(root),
        },
    )
