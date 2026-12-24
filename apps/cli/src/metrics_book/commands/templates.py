"""mb templates: the template library, and installing a template into a project."""

import dataclasses
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Annotated, NoReturn

import typer

from metrics_book.commands import DryRunOption, JsonOption, project_unusable
from metrics_book.output import codes
from metrics_book.output.dry_run import applied, atomic_applied, preview
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import ProjectError, load_project
from metrics_book.project.domains import FILE as DOMAINS_FILE
from metrics_book.project.warehouse_drops import FILE as DROPS_FILE
from metrics_book.project.warehouse_drops import DropsError
from metrics_book.templates import TemplateError
from metrics_book.templates.copy import COPY_GUIDANCE, Copied, copy_items, read_guide
from metrics_book.templates.dbt_files import PACKAGES, PACKAGES_LOCK, PackageEditError
from metrics_book.templates.fills import ADAPTER_ID, FILLS
from metrics_book.templates.install import check_template, install_template
from metrics_book.templates.library import (
    Template,
    find_template,
    installed_templates,
)
from metrics_book.templates.lock import LOCK_FILE
from metrics_book.templates.look import put_on
from metrics_book.templates.policy_tags import TAGS, tags_suggestion
from metrics_book.templates.remove import remove_sample, remove_template

app = typer.Typer(no_args_is_help=True)

TemplateArgument = Annotated[str, typer.Argument(help="The template's id.")]
ProjectOption = Annotated[
    Path | None,
    typer.Option(
        "--project", help="A folder in the project. Default: the working directory."
    ),
]
TEMPLATE_CODES = (
    codes.SYNC_PACKAGE_CONTENTS_UNPINNED,
    codes.TEMPLATE_REFUSED,
    codes.TEMPLATE_UNKNOWN,
    codes.TEMPLATE_DIFFERS,
    codes.TEMPLATE_SAMPLE_NOT_INSTALLED,
    codes.TEMPLATE_FILLS_UNREADABLE,
    codes.TEMPLATE_PACKAGE_SEED_ENABLED,
    codes.USAGE_CONFLICT,
    codes.PROJECT_UNUSABLE,
    codes.WAREHOUSE_DROPS_INVALID,
)
COPY_CODES = (
    *TEMPLATE_CODES,
    codes.CONVENTIONS_INVALID,
    codes.CONVENTIONS_UNKNOWN,
    codes.CONVENTIONS_FIXED,
    codes.CONVENTIONS_CONFLICT,
    codes.CONVENTIONS_EXCEPTION_INVALID,
)
LOOK_CODES = (*TEMPLATE_CODES, *codes.BRAND, *codes.STYLES, *codes.LAYOUTS)


# Without a callback Typer makes the only command the whole of `mb templates`.
@app.callback()
def main() -> None:
    """The templates that ship with this mb: working slices of a setup to copy."""


@app.command("list")
@refusing("templates list", TEMPLATE_CODES)
def list_templates(json_output: JsonOption = False) -> None:
    """List the templates this mb carries.

    Example: mb templates list --json
    """
    with _reporting():
        templates = installed_templates()
    emit(
        "templates list",
        Result(details={"templates": [_summary(each) for each in templates]}),
        json_output=json_output,
        text="\n".join(
            f"{each.id}  version {each.version}\n  {each.description}"
            for each in templates
        ),
    )


@app.command()
@refusing("templates show", TEMPLATE_CODES)
def show(template_id: TemplateArgument, json_output: JsonOption = False) -> None:
    """Show what a template holds, and where each part lands in a project.

    Example: mb templates show ecommerce --json
    """
    with _reporting():
        template = _find(template_id)
        files = len(template.files())
    lines = [f"{template.id}  version {template.version}, {files} files"]
    lines.append(template.description)
    for part in template.parts:
        where = f"{part.source} -> {part.destination}"
        if part.destination is None:
            where = f"no files yet (phase {part.phase})"
        lines.append(f"  {part.name}: {where}")
    parts = [dataclasses.asdict(part) for part in template.parts]
    emit(
        "templates show",
        Result(
            details={
                **_summary(template),
                "files": files,
                "fills": dict(template.fills),
                "sample_fills": dict(template.sample_fills),
                "parts": parts,
                "hub_packages": [dataclasses.asdict(p) for p in template.hub_packages],
            }
        ),
        json_output=json_output,
        text="\n".join(lines),
    )


@app.command()
@refusing("templates install", TEMPLATE_CODES)
def install(
    template_id: TemplateArgument,
    project_path: ProjectOption = None,
    check: Annotated[
        bool,
        typer.Option(
            "--check",
            help=(
                "Change nothing; exit 1 if an installed file differs from the "
                "template or from templates.lock.yml."
            ),
        ),
    ] = False,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Copy a template into the project, with its sample data.

    The sample source lands in pipelines/ and the dbt files in the project's own
    dbt project, as models, tests and macros under templates/ecommerce/ in
    transform/models, tests and macros; each carries the dbt tag
    template:ecommerce. A hub package the models call, such as dbt_utils, is added
    to transform/packages.yml unless it is listed. templates.lock.yml records the
    SHA-256 of every file copied and the packages.yml entries added. The project
    owns transform/macros/staging_adapters.sql; install adds sample fills there
    and records only its own entries in the lock. mb never
    overwrites a file it did not install, or one changed since, and writes
    nothing when one is in the way. Installing again updates every file the
    template changed that the project has not edited since, and removes the
    files it dropped; with no change to the template it changes nothing. With
    --dry-run the install runs on a copy, and the result holds the diff.
    Budget rules and runtime monitoring files are regenerated in the same change.

    Example: mb templates install ecommerce --dry-run --json
    """
    if check and dry_run:
        raise refuse(
            codes.USAGE_CONFLICT,
            "--check and --dry-run cannot be combined",
            field="--check",
            suggestion="--check writes nothing already",
            exit_code=2,
        )
    with _reporting():
        project_root = _project_root(project_path)
        template = _find(template_id)
        library = installed_templates()
        if check:
            _report_check(
                template.id,
                check_template(load_project(project_root), template),
                json_output,
            )
        installation, changed, shown = _written(
            project_root,
            dry_run,
            lambda root: install_template(load_project(root), template, library),
            regenerate_monitoring=True,
        )
    lines = [f"{template.id} is already installed in {project_root}."]
    if installation.changed:
        verb = "Would install" if dry_run else "Installed"
        lines = [
            f"{verb} {template.id} version {template.version} in {project_root}: "
            f"{len(installation.written)} files copied, {len(installation.removed)} "
            f"removed, {installation.unchanged} already current."
        ]
        lines += [
            _updated_lock_text(path) or f"Wrote {path}."
            for path in installation.project_files
        ]
        lines += [
            f"Kept {path}: it is the same file as one the template installs."
            for path in installation.kept
        ]
        lines += [
            f"Kept {package} in transform/packages.yml: the organisation changed "
            "its entry."
            for package in installation.kept_packages
        ]
    lines += [
        f"Kept entry {entry} in warehouse_drops.yml: mb did not write it as it reads "
        "now. Delete the entry to keep its objects."
        for entry in installation.kept_drops
    ]
    emit(
        "templates install",
        Result(
            changed=changed,
            details={
                **_summary(template),
                "project": str(project_root),
                **dataclasses.asdict(installation),
                **shown,
            },
        ),
        json_output=json_output,
        text="\n".join(lines),
    )


@app.command()
@refusing("templates remove", TEMPLATE_CODES)
def remove(
    template_id: TemplateArgument,
    project_path: ProjectOption = None,
    sample_only: Annotated[
        bool,
        typer.Option(
            "--sample-only",
            help="Remove only the sample; keep the core models and metrics.",
        ),
    ] = False,
    force: Annotated[
        bool,
        typer.Option(
            "--force", help="Delete files changed since install too, not refuse."
        ),
    ] = False,
    keep_data: Annotated[
        bool,
        typer.Option(
            "--keep-data",
            help="Write no new warehouse drop entry. Withdraw a matching interrupted "
            "entry; data already dropped stays dropped. Report other entries still "
            "scheduled to drop data.",
        ),
    ] = False,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Delete the files the lock lists for a template, and the packages.yml
    entries install added.

    Lists the files changed since install and deletes nothing, unless --force.
    Removal adds warehouse_drops.yml for review in git. --keep-data writes no new
    entry and withdraws a matching interrupted entry. Data already dropped stays
    dropped. Other retained entries still schedule drops and are reported.
    Items copied with `mb templates copy` are the project's own and stay. With
    --dry-run the removal runs on a copy, and the result holds the diff.
    Budget rules and runtime monitoring files are regenerated in the same change.

    transform/macros/adapter_id.sql follows staging_adapters.sql: sample removal
    keeps both; full removal keeps both while the fills file holds your own fills
    or text.

    Previously formatted files stay formatted. Removal reflows only edited
    collections. Files already unformatted keep their formatting and report a
    warning suggesting mb fmt.

    --sample-only keeps the core and removes the sample's files and fills.
    The marts are empty until a source fills the contracts.

    Example: mb templates remove ecommerce --sample-only --dry-run --json
    """
    with _reporting():
        project_root = _project_root(project_path)
        template = _find(template_id)
        library = installed_templates()
        removal, changed, shown = _written(
            project_root,
            dry_run,
            lambda root: (
                remove_template(
                    load_project(root),
                    template,
                    force,
                    library,
                    keep_data=keep_data,
                    format_root=project_root,
                )
                if not sample_only
                else remove_sample(
                    load_project(root),
                    template,
                    force,
                    keep_data=keep_data,
                    format_root=project_root,
                )
            ),
            regenerate_monitoring=True,
        )
    lines = [
        f"{'Would remove' if dry_run else 'Removed'} {template.id} from "
        f"{project_root}: {len(removal.removed)} files."
    ]
    lines += [
        _updated_lock_text(path) or f"Restored {path}."
        for path in removal.project_files
        if path not in ("warehouse_drops.yml", FILLS)
    ]
    lines += [
        f"Kept {package} in transform/packages.yml: the organisation changed its entry."
        for package in removal.kept_packages
    ]
    if FILLS in removal.project_files:
        lines.append(
            f"{'Would remove' if dry_run else 'Removed'} "
            f"{'sample' if sample_only else 'template'} fills from {FILLS}."
            if sample_only or removal.kept_fills_file
            else f"{'Would delete' if dry_run else 'Deleted'} {FILLS}."
        )
    if removal.drop_entry is not None:
        lines.append(
            f"{'Would add' if dry_run else 'Added'} entry {removal.drop_entry} "
            "to warehouse_drops.yml. "
            "Review it before merging."
        )
    lines += [
        f"{'Would remove' if dry_run else 'Removed'} unrecorded entry {entry} "
        "from warehouse_drops.yml. Data already dropped stays dropped."
        for entry in removal.cancelled_drops
    ]
    lines += [
        f"Kept entry {entry} in warehouse_drops.yml: it will still drop data "
        "until someone removes it."
        for entry in removal.kept_drops
    ]
    if sample_only:
        lines.append("The marts are empty until a source fills the contracts.")
    lines += [f"Kept {model} in staging_adapters.sql." for model in removal.kept_fills]
    lines += [
        f"Removed {model} from staging_adapters.sql: it names the sample's filler, "
        "though the lock did not own the line."
        for model in removal.unowned_fills_removed
    ]
    if removal.kept_adapter_id_file:
        lines.append(f"Kept {removal.kept_adapter_id_file}: the fills file stays.")
    elif ADAPTER_ID in removal.removed:
        lines.append(f"{'Would delete' if dry_run else 'Deleted'} {ADAPTER_ID}.")
    if removal.kept_fills_file:
        lines.append(
            "Kept transform/macros/staging_adapters.sql: it holds the project's "
            "own text."
        )
    lines += [
        f"Kept domain {name} in access/domains.yml as the project's own: "
        f"{', '.join(resources)} still name it."
        for name, resources in removal.kept_domains.items()
    ]
    lines += [
        f"Kept label {name} in labels.yml as the project's own: "
        f"{', '.join(resources)} still carry it."
        for name, resources in removal.kept_labels.items()
    ]
    lines += [
        f"Warning: {warning['file']} was not formatted before removal; "
        f"run {warning['suggestion']}."
        for warning in removal.warnings
    ]
    emit(
        "templates remove",
        Result(
            changed=changed,
            details={**_summary(template), **dataclasses.asdict(removal), **shown},
        ),
        json_output=json_output,
        text="\n".join(lines),
    )


@app.command()
@refusing("templates copy", COPY_CODES)
def copy(
    template_id: TemplateArgument,
    items: Annotated[
        list[str],
        typer.Argument(
            help=(
                "What to copy: a metric (name, or <dataset>.<name>), a term (a "
                "term file's name, or a term dimension's) or a report (its file's "
                "name)."
            )
        ),
    ],
    project_path: ProjectOption = None,
    into: Annotated[
        str | None,
        typer.Option(
            "--into",
            help=(
                "Insert the metrics into this dataset file, a path in the "
                "project, instead of only printing them."
            ),
        ),
    ] = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Copy single items of a template, and print what they are built on.

    A metric or a term dimension is printed as AML with its tag lines, then the
    models and measures its definition names, for you to map onto the project's
    own; with --into a metric is also inserted into that dataset file. A term
    file lands in terms/, a report in semantic/apps/ with its _meta.yaml entry,
    and its datasets are printed. mb never overwrites a file, and writes nothing
    when any item cannot be copied. Copied items keep their template:<id>@<v>
    tag, are the project's own, and are not in templates.lock.yml. A term's
    domain the project does not declare is left out and named in left_out_domains.
    With --dry-run the copy runs on a copy of the project, and the result holds
    the diff. With conventions.yml, would_fail lists house style findings and
    suggested names. Rename the key, the label and the links, or add an exception.

    Example: mb templates copy ecommerce net_sales --dry-run --json
    """
    with _reporting():
        project_root = _project_root(project_path)
        template = _find(template_id)
        outcome, changed, shown = _written(
            project_root,
            dry_run,
            lambda root: copy_items(load_project(root), template, items, into),
        )
    copied = outcome.items
    conventions: dict[str, object] = {}
    if outcome.would_fail is not None:
        conventions = {
            "would_fail": [dataclasses.asdict(each) for each in outcome.would_fail],
            "guidance": COPY_GUIDANCE,
        }
    lines = [_copied_text(each) for each in copied]
    if outcome.would_fail is not None:
        lines.extend(
            f"{each.name}: {each.rule_id}; suggested_name: {each.suggested_name}"
            if each.suggested_name is not None
            else f"{each.name}: {each.rule_id}"
            for each in outcome.would_fail
        )
        lines.append(COPY_GUIDANCE)
    emit(
        "templates copy",
        Result(
            changed=changed,
            details={
                **_summary(template),
                "project": str(project_root),
                "items": [dataclasses.asdict(each) for each in copied],
                **conventions,
                **shown,
            },
        ),
        json_output=json_output,
        text="\n".join(lines),
    )


@app.command()
@refusing("templates look", LOOK_CODES)
def look(
    template_id: TemplateArgument,
    project_path: ProjectOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Put a template's look on the project: colours, fonts and sign-in picture.

    Install leaves the look out, so a project keeps its own brand. This writes the
    `brand:` and `palette:` keys of stack.yml, the fonts with their licences and
    the sign-in picture in brand/, and the palette in palettes/. It refuses a
    project that has a brand of its own, and never overwrites a file. The look is
    then the project's: change it with `mb brand`. To take it off, run
    `mb brand reset`, then delete palettes/ecommerce.yml and the font licences
    that are left in brand/fonts/. templates.lock.yml does not list the look, and
    removing the template keeps it. The public demo may wear this exact look or
    none.

    Example: mb templates look ecommerce --dry-run --json
    """
    with _reporting():
        project_root = _project_root(project_path)
        template = _find(template_id)
        _, changed, shown = _written(
            project_root,
            dry_run,
            lambda root: put_on(root, template),
            atomic=True,
        )
    verb = "would change" if dry_run else "changed"
    emit(
        "templates look",
        Result(
            changed=changed,
            details={**_summary(template), "project": str(project_root), **shown},
        ),
        json_output=json_output,
        text="\n".join(f"{verb} {path}" for path in changed)
        or f"{project_root} already has the look of {template.id}.",
    )


@app.command()
@refusing("templates guide", TEMPLATE_CODES)
def guide(template_id: TemplateArgument, json_output: JsonOption = False) -> None:
    """Print how a template defines things, for an agent writing similar ones.

    Example: mb templates guide ecommerce
    """
    with _reporting():
        template = _find(template_id)
        text = read_guide(template)
    emit(
        "templates guide",
        Result(details={**_summary(template), "guide": text}),
        json_output=json_output,
        text=f"{template.id} has no GUIDE.md." if text is None else text.rstrip("\n"),
    )


def _updated_lock_text(path: str) -> str | None:
    if path != PACKAGES_LOCK:
        return None
    return f"Rewrote {path} with core pins. Review packages outside the core pin table."


def _copied_text(copied: Copied) -> str:
    owner = f" of {copied.owner}" if copied.owner else ""
    lines = [f"{copied.item}: {copied.kind}{owner}, from {copied.source}"]
    if copied.block is not None:
        lines.append(copied.block)
    for reference in copied.references:
        lines.append(f"\n{reference.name}: {reference.kind}, from {reference.source}")
        lines.append(reference.block)
    if copied.datasets:
        lines.append(f"Its queries name: {', '.join(copied.datasets)}.")
    lines += [f"Wrote {path}." for path in copied.written]
    lines += [
        f"Left out the domain {domain}, which {DOMAINS_FILE} does not declare. "
        "Give the term a declared domain to list it in a folder of the catalog."
        for domain in copied.left_out_domains
    ]
    return "\n".join(lines)


def _summary(template: Template) -> dict[str, object]:
    return {
        "id": template.id,
        "version": template.version,
        "description": template.description,
    }


def _project_root(project_path: Path | None) -> Path:
    return load_project(project_path or Path.cwd()).root


def _find(template_id: str) -> Template:
    try:
        return find_template(template_id)
    except TemplateError as error:
        raise refuse(
            codes.TEMPLATE_UNKNOWN,
            str(error),
            field="template_id",
            value=template_id,
        ) from error


def _written[Outcome](
    root: Path,
    dry_run: bool,
    apply: Callable[[Path], Outcome],
    *,
    regenerate_monitoring: bool = False,
    atomic: bool = False,
) -> tuple[Outcome, tuple[str, ...], dict[str, object]]:
    """Applies a change to the project, or with --dry-run to a copy of it, and
    returns the files it wrote with the diff of them."""

    def prepared(target: Path) -> Outcome:
        outcome = apply(target)
        if regenerate_monitoring:
            from metrics_book.monitoring_config import MonitoringError
            from metrics_book.perf.format import format_rules

            try:
                format_rules(target.resolve(), write=True)
            except MonitoringError as error:
                raise RefusalError([error.refusal], str(error)) from error
            except ProjectError as error:
                raise refuse(
                    codes.TEMPLATE_REFUSED,
                    str(error),
                    field="monitoring",
                    suggestion="Fix the monitoring inputs and run again.",
                ) from error
        return outcome

    if dry_run:
        outcome, changed, diff = preview(root, prepared)
        return outcome, changed, {"dry_run": True, "diff": diff}
    if regenerate_monitoring or atomic:
        outcome, changed = atomic_applied(
            root, prepared, first=(DROPS_FILE,), last=(LOCK_FILE,)
        )
    else:
        outcome, changed = applied(root, prepared)
    return outcome, changed, {"dry_run": False}


def _report_check(template_id: str, problems: list[str], json_output: bool) -> NoReturn:
    refusals = tuple(
        Refusal(
            codes.TEMPLATE_DIFFERS,
            template_id,
            None,
            problem,
            tags_suggestion(template_id) if problem.startswith(f"{TAGS}:") else None,
        )
        for problem in problems
    )
    complaint = "\n  ".join([f"{template_id} differs from its install:", *problems])
    emit(
        "templates install",
        Result(
            refusals=refusals, details={"template": template_id, "problems": problems}
        ),
        json_output=json_output,
        text=f"{template_id} is installed as the template and the lock say.",
        complaint=complaint,
    )


@contextmanager
def _reporting() -> Iterator[None]:
    """Turns the errors a person can fix into a refusal with a code.

    A project that cannot be found or read is how the command was used (exit 2);
    a template that cannot be installed is a run that failed (exit 1).
    """
    try:
        yield
    except DropsError as error:
        raise RefusalError([error.refusal], str(error)) from error
    except ProjectError as error:
        raise project_unusable(error) from error
    except PackageEditError as error:
        raise refuse(
            codes.TEMPLATE_REFUSED,
            str(error),
            field=PACKAGES,
            suggestion="List the package by hand and run again.",
        ) from error
    except TemplateError as error:
        raise refuse(
            codes.TEMPLATE_REFUSED,
            str(error),
            field="template",
            suggestion=error.suggestion,
        ) from error
