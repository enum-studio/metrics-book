"""Taking a template out of a project: the inverse of installing it."""

from collections.abc import Iterable
from dataclasses import dataclass, field, replace
from pathlib import Path

from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.project import Project
from metrics_book.project.warehouse_drops import FILE as DROPS_FILE
from metrics_book.project.warehouse_drops import load_drops, write_drops
from metrics_book.templates import TemplateError
from metrics_book.templates.dbt_files import hub_package_undo, transfer_hub_package
from metrics_book.templates.drops import (
    entry_digest,
    pending_removal,
    removal_entry,
    removal_suffix,
)
from metrics_book.templates.evaluator_exceptions import undo_exceptions
from metrics_book.templates.fills import (
    ADAPTER_ID,
    FILLS,
    drop_fills,
    read_fills,
    read_fills_text,
    render_fills,
    replace_fills,
)
from metrics_book.templates.formatting import prepare_formatting
from metrics_book.templates.install import _remove
from metrics_book.templates.library import HubPackage, Template
from metrics_book.templates.lock import (
    LOCK_FILE,
    Installed,
    file_digest,
    fills_of,
    read_drop_records,
    read_lock,
    write_lock,
)
from metrics_book.templates.paths import project_path
from metrics_book.templates.policy_tags import undo_tags
from metrics_book.templates.service_accounts import undo_accounts
from metrics_book.templates.shell import remaining_page_check, undo_shell
from metrics_book.templates.template_domains import domains_in_use, undo_domains
from metrics_book.templates.template_labels import labels_in_use, undo_labels


@dataclass(frozen=True)
class Removal:
    removed: tuple[str, ...]
    """The files the lock listed for the template that were deleted."""
    project_files: tuple[str, ...]
    """The project's packages.yml, when install had written entries to it, now
    changed or deleted, and package-lock.yml, deleted because it changed."""
    kept_packages: tuple[str, ...]
    """Package entries retained because the organisation changed them."""
    sample_only: bool
    kept_fills: tuple[str, ...]
    drop_entry: str | None
    """The id of the warehouse_drops.yml entry written for review."""
    unowned_fills_removed: tuple[str, ...]
    """The sample's fillers taken out of the fills file though the lock owned no
    such line, because a person wrote them."""
    cancelled_drops: tuple[str, ...]
    kept_drops: tuple[str, ...]
    kept_adapter_id_file: str | None
    kept_fills_file: bool
    """A full remove left the fills file: it holds the project's own text."""
    warnings: tuple[dict[str, str], ...] = ()
    kept_domains: dict[str, list[str]] = field(default_factory=dict)
    """Template domains a project resource still names, with those resources:
    moved out of the template block into the project's own part of
    access/domains.yml."""
    kept_labels: dict[str, list[str]] = field(default_factory=dict)
    """Template labels a project resource still carries, kept in labels.yml."""


def remove_sample(
    project: Project,
    template: Template,
    force: bool,
    *,
    keep_data: bool = False,
    format_root: Path | None = None,
) -> Removal:
    return remove_template(
        project,
        template,
        force,
        (),
        keep_data=keep_data,
        sample_only=True,
        format_root=format_root,
    )


def remove_template(
    project: Project,
    template: Template,
    force: bool,
    library: Iterable[Template],
    *,
    keep_data: bool = False,
    sample_only: bool = False,
    format_root: Path | None = None,
) -> Removal:
    """Deletes every file the lock lists for template, and the packages.yml entries
    its install added, then drops the template from the lock.

    A file whose hash differs from the lock has changed since install: they are
    all listed and nothing is deleted, unless force. A lock file is deleted with
    the last template, unless it still records a warehouse_drops.yml entry.

    An entry goes only if the lock says this template's install added it, and not
    while another installed template calls the same package; those then hold the
    entry in the lock, to take it out when the last of them goes. A template the
    library lacks might call it, so it counts.
    """
    root = project.root.resolve()
    installed = read_lock(root)
    if template.id not in installed:
        raise refuse(
            codes.TEMPLATE_REFUSED,
            f"{template.id} is not installed: {LOCK_FILE} does not list it",
            field=LOCK_FILE,
            value=template.id,
            suggestion=f"mb templates install {template.id}",
        )
    entry = installed.pop(template.id)
    own_fills = fills_of(entry.edits)
    samples = template.sample_files() if sample_only else {}
    command = " ".join(
        (
            f"mb templates remove {template.id}",
            *(("--sample-only",) if sample_only else ()),
            *(("--keep-data",) if keep_data else ()),
        )
    )
    fills_text = read_fills_text(root) if own_fills or template.sample_fills else None
    current = read_fills(fills_text) if fills_text is not None else {}
    sample_fills = {key: [value] for key, value in template.sample_fills.items()}
    if sample_only:
        _refuse_unavailable_sample(
            template, entry, samples, own_fills, fills_text, current
        )
    dropping = sample_fills if sample_only else own_fills
    remaining = drop_fills(current, dropping)
    rest = replace_fills(fills_text, remaining) if fills_text is not None else None
    kept_fills_file = not sample_only and rest is not None and rest != render_fills({})
    keep_adapter_id = (sample_only or kept_fills_file) and ADAPTER_ID in entry.files
    locked = {
        path: digest
        for path, digest in entry.files.items()
        if (not sample_only or path in samples)
    }
    targets = {path: _target(root, path, command) for path in locked}
    changed = [
        path
        for path, target in targets.items()
        if target.is_file()
        and not (path == ADAPTER_ID and keep_adapter_id)
        and file_digest(path, target.read_bytes()) != locked[path]
    ]
    not_files = [
        path
        for path, target in targets.items()
        if target.exists() and not target.is_file()
    ]
    if not_files or (changed and not force):
        raise _in_the_way(changed, not_files, targets, command)

    library = tuple(library)
    undone: list[HubPackage] = []
    for edit in () if sample_only else entry.edits:
        hub_package = HubPackage.from_edit(edit)
        if hub_package is None:
            continue
        if not transfer_hub_package(
            installed, hub_package, library, entry.packages_empty
        ):
            undone.append(hub_package)
    undo, kept_packages = hub_package_undo(root, undone, entry.packages_empty)
    kept_fills: tuple[str, ...] = ()
    unowned_removed: tuple[str, ...] = ()
    if fills_text is not None:
        kept_fills = tuple(
            sorted({model for models in remaining.values() for model in models})
        )
        unowned_removed = tuple(
            sorted(
                {
                    model
                    for models in drop_fills(current, own_fills).values()
                    for model in models
                }
                - set(kept_fills)
            )
        )
        if not sample_only and rest == render_fills({}):
            undo[FILLS] = None
        elif rest != fills_text:
            undo[FILLS] = rest
    if sample_only:
        installed[template.id] = replace(
            entry,
            files={p: d for p, d in entry.files.items() if p not in locked},
            edits=tuple(
                edit
                for edit in entry.edits
                if not fills_of((edit,)) or drop_fills(fills_of((edit,)), dropping)
            ),
            sample_removed=True,
        )
    kept_labels: dict[str, list[str]] = {}
    kept_domains: dict[str, list[str]] = {}
    if not sample_only:
        # A label or domain a project resource still names stays, as the
        # project's own: removal never leaves it undeclared.
        kept_labels = labels_in_use(root, template, set(entry.files))
        kept_domains = domains_in_use(root, template, set(entry.files))
        # The account and tag blocks are not sample parts: removing only the
        # sample keeps them.
        undo.update(undo_accounts(root, template, entry.edits, force))
        undo.update(undo_tags(root, template, entry.edits, force))
        undo.update(undo_shell(root, template, entry.edits, force))
        undo.update(undo_labels(root, template, entry.edits, force, keep=kept_labels))
        undo.update(undo_domains(root, template, entry.edits, force, keep=kept_domains))
        undo.update(undo_exceptions(root, template, entry.edits, force))
    shared_files = {path for e in installed.values() for path in e.files}
    removed = [
        path
        for path, target in targets.items()
        if target.is_file()
        and path not in shared_files
        and not (path == ADAPTER_ID and keep_adapter_id)
    ]
    entries = load_drops(root)
    suffix = removal_suffix(root, template.id, sample_only=sample_only)
    drop_records = read_drop_records(root)
    reused = pending_removal(
        entries,
        template.id,
        suffix,
        sample_only=sample_only,
        recorded={key for values in drop_records.values() for key in values},
    )
    cancelled = (reused.id,) if keep_data and reused else ()
    if cancelled:
        entries = tuple(e for e in entries if e.id not in cancelled)
    drop_entry = None if keep_data else reused
    if not keep_data and drop_entry is None:
        drop_entry = removal_entry(
            root,
            template,
            set(locked) - shared_files,
            shared_files,
            sample_only=sample_only,
        )
    check_pages = remaining_page_check(root, template) if not sample_only else None
    formatting = prepare_formatting(root, undo, format_root or root)
    project_path(root, DROPS_FILE)
    for path in removed:
        _remove(root, targets[path])
    for path, text in undo.items():
        target = project_path(root, path)
        if text is None:
            _remove(root, target)
        else:
            target.write_bytes(text.encode())
    if drop_entry is not None:
        drop_records.setdefault(template.id, {})[drop_entry.id] = entry_digest(
            drop_entry
        )
    write_lock(root, installed, drop_records)
    if cancelled:
        if entries:
            write_drops(root, entries)
        else:
            _remove(root, project_path(root, DROPS_FILE))
    elif drop_entry is not None and reused is None:
        write_drops(root, (*entries, drop_entry))
    formatting.apply(root)
    if check_pages is not None:
        check_pages()
    return Removal(
        tuple(removed),
        (*((DROPS_FILE,) if drop_entry or cancelled else ()), *undo),
        kept_packages,
        sample_only,
        kept_fills,
        drop_entry.id if drop_entry else None,
        unowned_removed,
        cancelled,
        tuple(
            e.id
            for e in entries
            if e.id not in {key for values in drop_records.values() for key in values}
            and e.reason
            in (
                f"mb templates remove {template.id}",
                f"mb templates remove {template.id} --sample-only",
            )
        ),
        ADAPTER_ID
        if keep_adapter_id and project_path(root, ADAPTER_ID).is_file()
        else None,
        kept_fills_file,
        formatting.warnings,
        kept_domains,
        kept_labels,
    )


def _refuse_unavailable_sample(
    template: Template,
    entry: Installed,
    samples: dict[str, Path],
    own_fills: dict[str, list[str]],
    fills_text: str | None,
    current: dict[str, list[str]],
) -> None:
    """Refuses a --sample-only that cannot leave a whole project behind."""
    install = f"mb templates install {template.id}"
    rule: str | None = None
    value: str | int = template.id
    suggestion = install
    has_sample_line = any(
        filler in current.get(contract, ())
        for contract, filler in template.sample_fills.items()
    )
    omitted = sorted(set(samples) - set(entry.files))
    if not samples:
        rule = f"{template.id} has no sample parts."
        suggestion = "Choose a template with sample parts."
    elif entry.sample_removed:
        rule = f"The sample of {template.id} is already removed."
        suggestion = "Nothing to do."
    elif template.sample_fills and not own_fills and not has_sample_line:
        rule = (
            f"{LOCK_FILE} has no fill edit for {template.id}: its install predates "
            "the fills file. Install again to move it forward."
        )
    elif omitted:
        rule = (
            f"{LOCK_FILE} omits {len(omitted)} of the sample's files, such as "
            f"{omitted[0]}, so removal would leave them behind."
        )
        value = len(omitted)
    if rule is not None:
        raise refuse(
            codes.TEMPLATE_SAMPLE_NOT_INSTALLED,
            rule,
            field="--sample-only",
            value=value,
            suggestion=suggestion,
        )
    if own_fills and fills_text is None:
        raise refuse(
            codes.TEMPLATE_FILLS_UNREADABLE,
            f"{FILLS} is missing, and dbt parse fails without it while "
            f"{template.id} is installed.",
            field=FILLS,
            value="missing",
            suggestion=install,
        )


def _target(root: Path, path: str, command: str) -> Path:
    try:
        return project_path(root, path)
    except TemplateError as error:
        raise refuse(
            codes.TEMPLATE_REFUSED,
            str(error),
            field=path,
            value="symlink",
            suggestion=(
                f"Replace the link at {path} with the file or folder itself, "
                f"then run {command}."
            ),
        ) from error


def _in_the_way(
    changed: list[str],
    not_files: list[str],
    targets: dict[str, Path],
    command: str,
) -> RefusalError:
    refusals = [
        Refusal(
            codes.TEMPLATE_REFUSED,
            path,
            file_digest(path, targets[path].read_bytes()),
            "This file changed since installed: its SHA-256 differs from the lock.",
            f"{command} --force",
        )
        for path in changed
    ]
    refusals += [
        Refusal(
            codes.TEMPLATE_REFUSED,
            path,
            "not a file",
            "Something other than a file sits where the lock lists a file.",
            f"Move {path} away, then run {command}.",
        )
        for path in not_files
    ]
    return RefusalError(refusals, _refusal(changed, not_files))


def _refusal(changed: list[str], not_files: list[str]) -> str:
    lines = [f"{path}: changed since installed" for path in changed]
    lines += [f"{path}: not a file" for path in not_files]
    hint = (
        "Move the folders away, then remove again."
        if not_files
        else "Remove again with --force to delete the changed files too."
    )
    return (
        "Nothing was removed. These files are in the way:\n  "
        + "\n  ".join(lines)
        + f"\n{hint}"
    )
