"""Copying a template into a project, and checking that the copy is still whole."""

import os
import shutil
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path

from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.project import Project
from metrics_book.templates import TemplateError
from metrics_book.templates.dbt_files import (
    DBT_PROJECT,
    PACKAGES,
    TRANSFORM,
    hub_package_reconcile,
    missing_hub_packages,
    transfer_hub_package,
)
from metrics_book.templates.drops import cancel_drops
from metrics_book.templates.evaluator_exceptions import (
    exception_problems,
    reconcile_exceptions,
)
from metrics_book.templates.fills import (
    FILLS,
    add_fills,
    drop_fills,
    read_fills,
    read_fills_text,
    render_fills,
    replace_fills,
)
from metrics_book.templates.library import HubPackage, Template
from metrics_book.templates.lock import (
    LOCK_FILE,
    Installed,
    file_digest,
    fill_edit,
    fills_of,
    read_lock,
    write_lock,
)
from metrics_book.templates.paths import project_path
from metrics_book.templates.policy_tags import reconcile_tags, tag_problems
from metrics_book.templates.service_accounts import account_problems, reconcile_accounts
from metrics_book.templates.shell import reconcile_shell, shell_problems
from metrics_book.templates.template_domains import (
    domain_problems,
    reconcile_domains,
)
from metrics_book.templates.template_labels import (
    label_problems,
    reconcile_labels,
)

CONFLICTS_SHOWN = 20


@dataclass(frozen=True)
class Installation:
    written: tuple[str, ...]
    """Template files copied now: new, or replaced by a newer version of them."""
    removed: tuple[str, ...]
    """Files an older version of the template installed and this one dropped."""
    unchanged: int
    project_files: tuple[str, ...]
    """Project files edited outside the copied template files: packages.yml, the
    fills file, access/service_accounts.yml and access/policy_tags.yml when
    written, and package-lock.yml,
    when it deleted it because packages.yml changed."""
    kept: tuple[str, ...]
    """Locked files that are another name for a file the template installs."""
    kept_packages: tuple[str, ...]
    """Package entries retained because the organisation changed them."""
    kept_drops: tuple[str, ...]
    """warehouse_drops.yml entries a removal seems to have written, that install
    did not cancel: someone edited them, or the lock does not record them."""

    @property
    def changed(self) -> bool:
        return bool(
            self.written
            or self.removed
            or self.project_files
            or self.kept
            or self.kept_packages
        )


def install_template(
    project: Project, template: Template, library: Iterable[Template]
) -> Installation:
    """Copies every file of template into the project, and locks them.

    A file is overwritten only when mb installed it and it has not changed since;
    otherwise nothing at all is written, and the error lists the files in the way.
    Installing again is a no-op, and installing a newer version of the template
    updates its files and removes the ones it dropped. The edits outside the
    template's files are packages.yml, the fills file and a labelled
    service-account block; the lock records the entries it added.
    """
    root = project.root.resolve()
    installed = read_lock(root)
    locked = installed.pop(template.id, None)
    keep_out = locked is not None and locked.sample_removed
    sources = template.files(sample=not keep_out)
    if any(path.startswith(f"{TRANSFORM}/") for path in sources) and not (
        project_path(root, DBT_PROJECT).is_file()
    ):
        raise TemplateError(
            f"{DBT_PROJECT} is missing, and {template.id} copies its dbt models "
            "into it. mb init writes that file: restore it from Git, or make the "
            "project again with mb init."
        )
    wanted = {
        path: file_digest(path, source.read_bytes()) for path, source in sources.items()
    }
    previous = dict(locked.files) if locked is not None else {}
    targets = {path: project_path(root, path) for path in (*wanted, *previous)}

    to_write: list[str] = []
    to_remove: list[str] = []
    to_keep: list[str] = []
    wanted_targets = [targets[path] for path in wanted]
    in_the_way: list[str] = []
    for path, digest in wanted.items():
        if _is_not_a_file(targets[path]):
            in_the_way.append(f"{path}: not a file")
            continue
        found = _hash_on_disk(path, targets[path])
        if found == digest:
            continue
        if found is None or found == previous.get(path):
            to_write.append(path)
        else:
            reason = "changed since installed" if path in previous else "not from mb"
            in_the_way.append(f"{path}: {reason}")
    for path, digest in previous.items():
        found = _hash_on_disk(path, targets[path])
        if path in wanted or found is None:
            continue
        if _is_one_of(targets[path], wanted_targets):
            to_keep.append(path)
        elif found == digest:
            to_remove.append(path)
        else:
            in_the_way.append(f"{path}: changed since installed")
    if in_the_way:
        raise refuse(
            codes.TEMPLATE_REFUSED,
            _conflicts(in_the_way),
            field="template",
            value=template.id,
            suggestion=(
                "Move the listed conflicting files outside the project to preserve "
                f"their contents, then run mb templates install {template.id}. "
                "Reconcile your saved changes with the installed files afterwards."
            ),
        )

    needed = {package.package for package in template.hub_packages}
    packages_empty = locked.packages_empty if locked else None
    library = tuple(library)
    owned: list[HubPackage] = []
    for edit in locked.edits if locked else ():
        package = HubPackage.from_edit(edit)
        if package is None:
            continue
        if package.package not in needed and transfer_hub_package(
            installed, package, library, packages_empty
        ):
            continue
        owned.append(package)
    edits, owned_edits, kept_packages, packages_empty = hub_package_reconcile(
        root, owned, template.hub_packages, packages_empty
    )
    fill_edits: tuple[str, ...] = ()
    own = fills_of(locked.edits if locked else ())
    if template.fills or template.sample_fills or own:
        text = read_fills_text(root)
        current = read_fills(text) if text is not None else {}
        retained = drop_fills(current, own)
        adding = {} if keep_out else {k: [v] for k, v in template.sample_fills.items()}
        adding = add_fills(adding, {k: [v] for k, v in template.fills.items()})
        intended = add_fills(retained, adding)
        fill_edits = tuple(
            fill_edit(key, model)
            for key, models in adding.items()
            for model in models
            if model not in retained.get(key, ()) or (locked is not None and not own)
        )
        if text is None or intended != drop_fills(current, {}):
            edits[FILLS] = (
                render_fills(intended)
                if text is None
                else replace_fills(text, intended)
            )
    account_changes, account_edits = reconcile_accounts(
        root, template, locked.edits if locked else ()
    )
    tag_changes, tag_edits = reconcile_tags(
        root, template, locked.edits if locked else ()
    )
    shell_changes, shell_edits = reconcile_shell(
        root, template, locked.edits if locked else ()
    )
    label_changes, label_edits = reconcile_labels(
        root, template, locked.edits if locked else ()
    )
    domain_changes, domain_edits = reconcile_domains(
        root, template, locked.edits if locked else ()
    )
    exception_changes, exception_edits = reconcile_exceptions(
        root, template, locked.edits if locked else ()
    )
    edits.update(account_changes)
    edits.update(tag_changes)
    edits.update(shell_changes)
    edits.update(label_changes)
    edits.update(domain_changes)
    edits.update(exception_changes)
    owned_edits = (
        *owned_edits,
        *account_edits,
        *tag_edits,
        *shell_edits,
        *label_edits,
        *domain_edits,
        *exception_edits,
    )
    edit_targets = {path: project_path(root, path) for path in edits}
    for path in to_write:
        targets[path].parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(sources[path], targets[path])
    for path in to_remove:
        _remove(root, targets[path])
    for path, text in edits.items():
        if text is None:
            _remove(root, edit_targets[path])
        else:
            edit_targets[path].parent.mkdir(parents=True, exist_ok=True)
            edit_targets[path].write_bytes(text.encode())
    installed[template.id] = Installed(
        template.version, wanted, (*owned_edits, *fill_edits), packages_empty, keep_out
    )
    write_lock(root, installed)
    cancelled, kept_drops = cancel_drops(root, template.id, keep_sample=keep_out)
    if cancelled:
        edits["warehouse_drops.yml"] = ""
    return Installation(
        tuple(to_write),
        tuple(to_remove),
        len(wanted) - len(to_write),
        tuple(edits),
        tuple(to_keep),
        kept_packages,
        kept_drops,
    )


def check_template(project: Project, template: Template) -> list[str]:
    """What is wrong with the installed copy of template, one sentence each.

    Changes nothing. A file is wrong when it differs from the template or from the
    lock, is missing, or is not in the lock; the lock is wrong when it lists a file
    the template no longer has.
    """
    root = project.root.resolve()
    installed = read_lock(root).get(template.id)
    if installed is None:
        return [f"{template.id} is not installed: {LOCK_FILE} does not list it"]
    problems = account_problems(root, template, installed.edits)
    problems.extend(tag_problems(root, template, installed.edits))
    problems.extend(shell_problems(root, template, installed.edits))
    problems.extend(label_problems(root, template, installed.edits))
    problems.extend(domain_problems(root, template, installed.edits))
    problems.extend(exception_problems(root, template, installed.edits))
    wanted = template.files(sample=not installed.sample_removed)
    for path, source in wanted.items():
        target = project_path(root, path)
        if _is_not_a_file(target):
            problems.append(f"{path}: not a file")
            continue
        found = _hash_on_disk(path, target)
        reasons = []
        if found != file_digest(path, source.read_bytes()):
            reasons.append("differs from the template")
        if path not in installed.files:
            reasons.append("is not in the lock")
        elif found != installed.files[path]:
            reasons.append("differs from the lock")
        if found is None:
            problems.append(f"{path}: missing")
        elif reasons:
            problems.append(f"{path}: {' and '.join(reasons)}")
    problems.extend(
        f"{path}: in the lock, but the template no longer has it"
        for path in installed.files
        if path not in wanted
    )
    if installed.version != template.version:
        problems.append(
            f"{LOCK_FILE} has {template.id} at version {installed.version}, "
            f"and the template is at {template.version}"
        )
    try:
        problems.extend(
            f"{PACKAGES}: lacks {package}, which {template.id}'s dbt models call"
            for package in missing_hub_packages(root, template.hub_packages)
        )
    except TemplateError as error:
        problems.append(str(error))
    return problems


def _hash_on_disk(relative: str, path: Path) -> str | None:
    return file_digest(relative, path.read_bytes()) if path.is_file() else None


def _is_not_a_file(path: Path) -> bool:
    """A folder or anything else sits where a file goes: copying would go inside it."""
    return path.exists() and not path.is_file()


def _is_one_of(path: Path, others: Iterable[Path]) -> bool:
    """Whether path is another name for one of others, as on a disk that ignores
    case, or through a hard link; such a file must not be removed as a dropped one."""
    return any(other.exists() and os.path.samefile(path, other) for other in others)


def _conflicts(lines: list[str]) -> str:
    shown = lines[:CONFLICTS_SHOWN]
    if len(lines) > CONFLICTS_SHOWN:
        shown.append(f"and {len(lines) - CONFLICTS_SHOWN} more")
    return (
        "Nothing was written. These files are in the way:\n  "
        + "\n  ".join(shown)
        + "\nMove or delete them, then install again."
    )


def _remove(root: Path, target: Path) -> None:
    """Deletes the file and any folder it leaves empty, up to the project.

    root is the resolved project folder and target a project_path under it.
    """
    target.unlink()
    for folder in target.parents:
        if folder == root or any(folder.iterdir()):
            break
        folder.rmdir()
