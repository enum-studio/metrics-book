import difflib
import shutil
import tempfile
from collections import Counter
from pathlib import Path
from typing import Annotated, NoReturn

import typer

from metrics_book.brand.assets import ensure_inside, safe_write
from metrics_book.commands import DryRunOption, JsonOption, project_unusable
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import TERMS, ProjectError, find_root
from metrics_book.project.label_edit import UnsafeEditError, edit_labels
from metrics_book.project.label_uses import (
    DBT_FOLDER,
    TOP_LEVEL,
    LabelUse,
    Uses,
    label_uses,
)
from metrics_book.project.labels import FILE, NAME, Label, load_labels
from metrics_book.semantic_roots import SEMANTIC_FOLDER

app = typer.Typer(
    invoke_without_command=True,
    help=(
        "List the project's labels, show what carries one, and apply or remove "
        "one. A label organizes; it never opens a dataset."
    ),
)
CODES = (
    codes.LABELS_UNKNOWN,
    codes.LABELS_UNKNOWN_RESOURCE,
    codes.LABELS_EDIT_UNSAFE,
    codes.LABELS_INVALID,
    codes.REPOSITORY_NOT_FOUND,
    codes.PROJECT_UNUSABLE,
    codes.SYMLINK,
    codes.OUTSIDE_PROJECT,
    codes.TRANSACTION_ROLLBACK_FAILED,
)
ResourceArgument = Annotated[
    list[str],
    typer.Argument(
        help="Resources as kind:name, like dbt_model:orders, metric:<dataset>.<metric> "
        "or report:sales/weekly. A bare name works when only one resource has it."
    ),
]


def _root() -> Path:
    try:
        return find_root()
    except ProjectError as error:
        raise project_unusable(error) from error


def _declared(root: Path) -> dict[str, Label]:
    try:
        return load_labels(root)
    except ProjectError as error:
        raise refuse(
            codes.LABELS_INVALID,
            str(error),
            field=error.field or FILE,
            value=error.value,
            suggestion=error.suggestion
            or "Give each label a description and applies_when under labels:.",
        ) from error


def _names(use: LabelUse) -> list[str]:
    return list(dict.fromkeys(each for each in use.labels if isinstance(each, str)))


def _inherited(uses: Uses) -> dict[str, list[tuple[str, str]]]:
    """Each report's labels from its folders: (label, folder resource)."""
    folders = {use.name: use for use in uses.uses if use.kind == "report_folder"}
    out: dict[str, list[tuple[str, str]]] = {}
    for use in uses.uses:
        if use.kind != "report":
            continue
        parts = use.name.split("/")[:-1]
        found = []
        for depth in range(1, len(parts) + 1):
            folder = folders.get("/".join(parts[:depth]))
            if folder is not None:
                found += [(label, folder.resource) for label in _names(folder)]
        out[use.resource] = found
    return out


def _carriers(uses: Uses, label: str) -> list[dict[str, object]]:
    inherited = _inherited(uses)
    found: list[dict[str, object]] = []
    for use in uses.uses:
        if label in _names(use):
            found.append({"resource": use.resource, "kind": use.kind, "file": use.file})
        else:
            via = [
                folder
                for name, folder in inherited.get(use.resource, ())
                if name == label
            ]
            if via:
                found.append(
                    {
                        "resource": use.resource,
                        "kind": use.kind,
                        "file": use.file,
                        "inherited_from": via[0],
                    }
                )
    return found


def _nearest(label: str, declared: list[str]) -> str:
    near = difflib.get_close_matches(label, declared, n=1, cutoff=0.6)
    if near:
        return f"Use {near[0]}, the nearest declared label, or run mb labels."
    return (
        f"Declare it in {FILE} first: labels: {{{label}: {{description: ..., "
        "applies_when: ...}}, or run mb labels to list the declared labels."
    )


def _emit(command: str, result: Result, json_output: bool, text: str) -> NoReturn:
    emit(f"labels {command}".strip(), result, json_output=json_output, text=text)


def _list_text(
    rows: list[dict[str, object]], undeclared: list[dict[str, object]]
) -> str:
    if not rows and not undeclared:
        return f"No labels. Declare them in {FILE}."
    lines = []
    for row in rows:
        counts = row["counts"]
        kinds = ", ".join(
            f"{kind} {count}"
            for kind, count in (counts.items() if isinstance(counts, dict) else ())
        )
        lines.append(f"{row['name']}  {row['total']}  {row['description']}")
        if kinds:
            lines.append(f"    {kinds}")
    for row in undeclared:
        lines.append(f"{row['name']}  {row['total']}  (not declared in {FILE})")
    return "\n".join(lines)


@app.callback()
@refusing("labels", CODES)
def labels(context: typer.Context, json_output: JsonOption = False) -> None:
    """List each declared label with its description and a count per resource kind.

    A label found on a resource but missing from labels.yml is listed as
    undeclared; mb check refuses it. Reports count their own labels, and
    mb labels show adds the ones they take from a folder.

    Example: mb labels --json
    """
    if context.invoked_subcommand is not None:
        return
    root = _root()
    declared = _declared(root)
    uses = label_uses(root)
    counts: dict[str, Counter[str]] = {}
    for use in uses.uses:
        for name in _names(use):
            counts.setdefault(name, Counter())[use.kind] += 1
    rows: list[dict[str, object]] = [
        {
            "name": name,
            "description": label.description,
            "applies_when": label.applies_when,
            "color": label.color,
            "template": label.template,
            "total": sum(counts.get(name, Counter()).values()),
            "counts": dict(sorted(counts.get(name, Counter()).items())),
        }
        for name, label in sorted(declared.items())
    ]
    undeclared = [
        {
            "name": name,
            "total": sum(found.values()),
            "counts": dict(sorted(found.items())),
        }
        for name, found in sorted(counts.items())
        if name not in declared
    ]
    _emit(
        "",
        Result(details={"labels": rows, "undeclared": undeclared}),
        json_output,
        _list_text(rows, undeclared),
    )


@app.command()
@refusing("labels show", CODES)
def show(label: str, json_output: JsonOption = False) -> None:
    """List the resources that carry a label, with the file of each.

    A report in a labelled folder is listed with inherited_from.

    Example: mb labels show shopify --json
    """
    root = _root()
    declared = _declared(root)
    found = _carriers(label_uses(root), label)
    # An undeclared label some resource carries is shown, so it can be found
    # and fixed; mb check refuses it.
    if label not in declared and not found:
        raise refuse(
            codes.LABELS_UNKNOWN,
            f"{FILE} does not declare {label}",
            field="label",
            value=label,
            suggestion=_nearest(label, sorted(declared)),
        )
    text = "\n".join(
        f"{each['resource']}  {each['file']}"
        + (f"  (from {each['inherited_from']})" if "inherited_from" in each else "")
        for each in found
    )
    _emit(
        "show",
        Result(
            details={
                "label": label,
                "declared": label in declared,
                "description": declared[label].description
                if label in declared
                else None,
                "resources": found,
                "total": len(found),
            }
        ),
        json_output,
        text or f"No resource carries {label}.",
    )


def _resolve(uses: Uses, given: str) -> LabelUse:
    every = {use.resource: use for use in uses.uses}
    if given in every:
        return every[given]
    bare = [use for use in uses.uses if use.name == given]
    if len(bare) == 1:
        return bare[0]
    if len(bare) > 1:
        raise refuse(
            codes.LABELS_UNKNOWN_RESOURCE,
            f"{given} names {len(bare)} resources",
            field="resource",
            value=given,
            suggestion="Say which: " + ", ".join(use.resource for use in bare[:6]),
        )
    near = difflib.get_close_matches(given, list(every), n=3, cutoff=0.6)
    raise refuse(
        codes.LABELS_UNKNOWN_RESOURCE,
        "the project has no such resource",
        field="resource",
        value=given,
        suggestion=(
            "Did you mean " + ", ".join(near) + "?"
            if near
            else "Name it as kind:name, like dbt_model:orders or report:sales/weekly."
        ),
    )


def _change(
    command: str,
    label: str,
    given: list[str],
    *,
    add: bool,
    dry_run: bool,
    json_output: bool,
) -> NoReturn:
    root = _root()
    declared = _declared(root)
    before_uses = label_uses(root)
    targets = list(dict.fromkeys(_resolve(before_uses, each) for each in given))
    carried = any(label in _names(use) for use in targets)
    if label not in declared and (add or not carried):
        raise refuse(
            codes.LABELS_UNKNOWN,
            f"{FILE} does not declare {label}",
            field="label",
            value=label,
            suggestion=_nearest(label, sorted(declared)),
        )
    # A malformed label a resource still carries can be taken off it.
    if not NAME.fullmatch(label) and (add or not carried):
        raise refuse(
            codes.LABELS_INVALID,
            "a label is a snake_case name of 1 to 63 characters",
            field="label",
            value=label,
            suggestion="Use a name like shopify.",
        )
    original: dict[str, str | None] = {}
    texts: dict[str, str] = {}
    steps: list[dict[str, object]] = []
    # Bottom of the file first: an AML edit moves the lines below it.
    for use in sorted(targets, key=lambda each: (each.file, -each.line)):
        path = root / use.file
        ensure_inside(root, path)
        if use.file not in texts:
            exists = path.is_file()
            original[use.file] = path.read_text(newline="") if exists else None
            texts[use.file] = original[use.file] or ""
        current = _names(use)
        if add:
            wanted = current if label in current else [*current, label]
        else:
            wanted = [each for each in current if each != label]
        if wanted == current:
            steps.append({"resource": use.resource, "file": use.file, "changed": False})
            continue
        try:
            texts[use.file] = edit_labels(
                texts[use.file], use, wanted, None if add else label
            )
        except UnsafeEditError as error:
            raise refuse(
                codes.LABELS_EDIT_UNSAFE,
                f"{use.file} cannot be changed safely: {error}",
                field=f"{use.file}:{use.field}",
                value=use.resource,
                suggestion=f"Edit the labels key of {use.resource} by hand in "
                f"{use.file}, then run mb check.",
            ) from error
        steps.append({"resource": use.resource, "file": use.file, "changed": True})
    changed = tuple(file for file in texts if texts[file] != (original[file] or ""))
    diff = "".join(
        line
        for file in changed
        for line in difflib.unified_diff(
            (original[file] or "").splitlines(True),
            texts[file].splitlines(True),
            fromfile=file,
            tofile=file,
        )
    )
    if dry_run:
        try:
            _dry_read_back(
                root, texts, changed, targets, label, add=add, before=before_uses
            )
        except UnsafeEditError as error:
            raise refuse(
                codes.LABELS_EDIT_UNSAFE,
                f"the change would not read back: {error}",
                field=",".join(changed),
                value=label,
                suggestion="Edit the labels key by hand, then run mb check.",
            ) from error
    else:
        _write(
            root, changed, texts, original, targets, label, add=add, before=before_uses
        )
    _emit(
        command,
        Result(
            changed=() if dry_run else changed,
            details={
                "dry_run": dry_run,
                "label": label,
                "resources": steps,
                "files": list(changed),
                "diff": diff,
            },
        ),
        json_output,
        diff or "Nothing to change.",
    )


def _verify(
    after: Uses, targets: list[LabelUse], label: str, *, add: bool, before: Uses
) -> None:
    """The project read again must equal the project read before, with only the
    label added to or taken off the targets."""
    have = {use.resource: _names(use) for use in after.uses}
    wanted = {use.resource for use in targets}
    for use in before.uses:
        names = _names(use)
        if use.resource in wanted and add and label not in names:
            names = [*names, label]
        elif use.resource in wanted and not add:
            names = [each for each in names if each != label]
        if sorted(have.get(use.resource, [])) != sorted(names):
            raise UnsafeEditError(f"{use.resource} does not read back as it should")
    if set(have) != {use.resource for use in before.uses}:
        raise UnsafeEditError("the project's resources changed")
    if len(after.misplaced) != len(before.misplaced) or len(after.unreadable) != len(
        before.unreadable
    ):
        raise UnsafeEditError("a file no longer reads as before")


READ_BY_LABELS = (
    "stack.yml",
    FILE,
    "syncs.yml",
    DBT_FOLDER,
    SEMANTIC_FOLDER,
    "pipelines",
    TERMS,
    *TOP_LEVEL,
)
HEAVY = shutil.ignore_patterns(
    "target", "dbt_packages", "logs", "node_modules", ".git", ".venv", "__pycache__"
)


def _dry_read_back(
    root: Path,
    texts: dict[str, str],
    changed: tuple[str, ...],
    targets: list[LabelUse],
    label: str,
    *,
    add: bool,
    before: Uses,
) -> None:
    """The read-back of --dry-run: the changed files in a scratch copy of what
    labels read, so the diff shown is one a real run would keep."""
    with tempfile.TemporaryDirectory(prefix="mb-labels-") as scratch:
        copy = Path(scratch)
        for name in READ_BY_LABELS:
            source = root / name
            if source.is_symlink() or not source.exists():
                continue
            if source.is_dir():
                shutil.copytree(source, copy / name, symlinks=True, ignore=HEAVY)
            else:
                shutil.copy2(source, copy / name)
        for file in changed:
            path = copy / file
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(texts[file].encode())
        _verify(label_uses(copy), targets, label, add=add, before=before)


def _write(
    root: Path,
    changed: tuple[str, ...],
    texts: dict[str, str],
    original: dict[str, str | None],
    targets: list[LabelUse],
    label: str,
    *,
    add: bool,
    before: Uses,
) -> None:
    done: list[str] = []
    try:
        for file in changed:
            safe_write(root, root / file, texts[file].encode())
            done.append(file)
        _verify(label_uses(root), targets, label, add=add, before=before)
    except (UnsafeEditError, OSError, RefusalError) as error:
        stuck: list[Refusal] = []
        for file in reversed(done):
            value = original[file]
            try:
                if value is None:
                    (root / file).unlink(missing_ok=True)
                else:
                    safe_write(root, root / file, value.encode())
            except (OSError, RefusalError):
                stuck.append(
                    Refusal(
                        codes.TRANSACTION_ROLLBACK_FAILED,
                        file,
                        None,
                        "Could not restore a label file.",
                        "Restore this file from Git before retrying.",
                    )
                )
        if stuck:
            raise RefusalError(
                stuck,
                "Could not restore " + ", ".join(each.field for each in stuck),
            ) from error
        if isinstance(error, RefusalError):
            raise
        if isinstance(error, OSError):
            raise
        raise refuse(
            codes.LABELS_EDIT_UNSAFE,
            f"the change was undone: {error}",
            field=",".join(changed),
            value=label,
            suggestion="Edit the labels key by hand, then run mb check.",
        ) from error


@app.command()
@refusing("labels apply", CODES)
def apply(
    label: str,
    resources: ResourceArgument,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Put a declared label on resources, editing each resource's own file.

    All of it or none. An edit that would change anything else in a file is
    refused with labels.edit_unsafe. A resource that has the label is left as it is.
    With --dry-run, return the diff and write nothing.

    Example: mb labels apply shopify dbt_model:orders metric:sales.gross_sales --dry-run
    """
    _change(
        "apply", label, resources, add=True, dry_run=dry_run, json_output=json_output
    )


@app.command()
@refusing("labels remove", CODES)
def remove(
    label: str,
    resources: ResourceArgument,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Take a label off resources, editing each resource's own file.

    All of it or none. A label labels.yml no longer declares can still be removed
    from a resource that carries it. With --dry-run, return the diff and write nothing.

    Example: mb labels remove shopify dbt_model:orders --dry-run
    """
    _change(
        "remove", label, resources, add=False, dry_run=dry_run, json_output=json_output
    )
