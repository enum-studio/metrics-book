import difflib
from pathlib import Path
from typing import NoReturn

import typer

from metrics_book.brand.assets import safe_write
from metrics_book.checks.domains import (
    ManifestUnavailableError,
    dbt_manifest,
    parsed_manifest,
)
from metrics_book.commands import DryRunOption, JsonOption, project_unusable
from metrics_book.output import codes
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import ProjectError, find_root
from metrics_book.project.domain_uses import (
    Use,
    aml_blocks,
    aml_uses,
    dbt_uses,
)
from metrics_book.project.domains import (
    DBT_PROJECT,
    FILE,
    Domain,
    first_segment,
    load_domains,
    nearest_domain,
    read_groups,
    wanted_groups,
)
from metrics_book.project.model_domains import (
    declared_domains,
    effective_domains,
    restricted_by_node,
)
from metrics_book.semantic_rules.aml import AmlReadError

app = typer.Typer(
    invoke_without_command=True,
    help=(
        "List the project's domains, show what is in one, and write the dbt "
        "groups. A domain names an owner and decides access; a label never does."
    ),
)
CODES = (
    codes.DOMAINS_UNKNOWN,
    codes.DOMAINS_INVALID,
    codes.REPOSITORY_NOT_FOUND,
    codes.PROJECT_UNUSABLE,
    codes.SYMLINK,
    codes.OUTSIDE_PROJECT,
)
KINDS = {"dataset": "datasets", "dbt": "models", "source": "raw_tables"}
COUNTED = (*KINDS.values(), "metrics")


def _root() -> Path:
    try:
        return find_root()
    except ProjectError as error:
        raise project_unusable(error) from error


def _declared(root: Path) -> dict[str, Domain]:
    try:
        return load_domains(root)
    except ProjectError as error:
        raise refuse(
            codes.DOMAINS_INVALID,
            str(error),
            field=error.field or FILE,
            value=error.value,
            suggestion=error.suggestion or "Give each domain an owner under domains:.",
        ) from error


def _members(root: Path) -> tuple[list[Use], str]:
    """What is in each domain, one entry per member, and where it was read from.

    Datasets and metrics come from AML. Models and raw tables come from dbt's
    manifest, one per node with the domain dbt resolved, folder `+group`
    included; when dbt cannot parse the project, from the files that name a
    domain, which count a folder's `+group` once."""
    try:
        blocks = aml_blocks(root)
    except AmlReadError:
        # mb check reports a file that does not read.
        blocks = ()
    aml = aml_uses(root, blocks)
    if not (root / DBT_PROJECT).is_file():
        return aml, "manifest"
    try:
        manifest = dbt_manifest(root / "transform")
    except ManifestUnavailableError:
        return [*aml, *dbt_uses(root)], "files"
    nodes = [
        Use(
            "dbt" if node.startswith("dbt_model:") else "source",
            node.split(":", 1)[1],
            domain,
            "transform",
            "manifest",
        )
        for node, domains in effective_domains(manifest).items()
        for domain in domains.split(",")
    ]
    return [*aml, *nodes], "manifest"


def _counts(uses: list[Use], name: str) -> dict[str, int]:
    found = dict.fromkeys(COUNTED, 0)
    for use in uses:
        if first_segment(use.domain) == name and use.kind != "misplaced":
            found[KINDS.get(use.kind, "metrics")] += 1
    return found


def _roles(name: str, domain: Domain) -> list[str]:
    """The roles that open the domain once access enforces it: admin, the
    domain's own viewer, and viewer while the domain is unrestricted."""
    return ["admin", f"{name}_viewer", *([] if domain.restricted else ["viewer"])]


def _nearest(name: str, declared: list[str]) -> str:
    if near := nearest_domain(name, declared):
        return f"Use {near}, the nearest declared domain: mb domains show {near}."
    return (
        f"Declare it in {FILE} first: domains: {{{name}: {{owner: <email>}}}}, "
        "or run mb domains to list the declared domains."
    )


def _emit(command: str, result: Result, json_output: bool, text: str) -> NoReturn:
    emit(f"domains {command}".strip(), result, json_output=json_output, text=text)


@app.callback()
@refusing("domains", CODES)
def domains(context: typer.Context, json_output: JsonOption = False) -> None:
    """List each declared domain with its owner, restriction and counts.

    The counts are datasets, dbt models, raw tables and metrics actually in
    each domain: models and raw tables from dbt's manifest, a folder's +group
    counting every model in it (counted_from says manifest, or files when dbt
    cannot parse the project). A domain a resource names but
    access/domains.yml does not declare is listed as undeclared; mb check
    refuses it. A metric counts by the first part of its domain: tag.

    Example: mb domains --json
    """
    if context.invoked_subcommand is not None:
        return
    root = _root()
    declared = _declared(root)
    uses, counted_from = _members(root)
    counts = {name: _counts(uses, name) for name in declared}
    rows: list[dict[str, object]] = [
        {
            "name": name,
            "owner": domain.owner,
            "restricted": domain.restricted,
            "template": domain.template,
            "counts": counts[name],
        }
        for name, domain in sorted(declared.items())
    ]
    undeclared = sorted(
        {first_segment(use.domain) for use in uses if use.kind != "misplaced"}
        - declared.keys()
    )
    lines = [
        f"{name}  {'restricted' if domain.restricted else 'open'}  {domain.owner}  "
        + ", ".join(f"{kind} {count}" for kind, count in counts[name].items())
        for name, domain in sorted(declared.items())
    ]
    lines += [f"{name}  (not declared in {FILE})" for name in undeclared]
    _emit(
        "",
        Result(
            details={
                "domains": rows,
                "undeclared": undeclared,
                "counted_from": counted_from,
            }
        ),
        json_output,
        "\n".join(lines) or f"No domains. Declare them in {FILE}.",
    )


@app.command()
@refusing("domains show", CODES)
def show(name: str, json_output: JsonOption = False) -> None:
    """List what is in a domain, what it restricts downstream and who opens it.

    Datasets, models, raw tables and metrics are listed with the file each is
    written in. A restricted domain also lists the models and raw tables built
    on it, which it restricts too. Roles are the ones that open the domain; the
    people who hold them are not listed.

    Example: mb domains show people --json
    """
    root = _root()
    declared = _declared(root)
    if name not in declared:
        raise refuse(
            codes.DOMAINS_UNKNOWN,
            f"{FILE} does not declare {name}",
            field="domain",
            value=name,
            suggestion=_nearest(name, sorted(declared)),
        )
    domain = declared[name]
    uses, counted_from = _members(root)
    members = [
        use
        for use in uses
        if first_segment(use.domain) == name and use.kind != "misplaced"
    ]
    listed: dict[str, list[dict[str, str]]] = {kind: [] for kind in COUNTED}
    for use in members:
        listed[KINDS.get(use.kind, "metrics")].append(
            {"name": use.name, "file": use.file, "domain": use.domain}
        )
    downstream: list[str] = []
    if domain.restricted:
        try:
            manifest = parsed_manifest(root)
        except ManifestUnavailableError:
            manifest = None
        if manifest:
            own = {key for key, each, _ in declared_domains(manifest) if each == name}
            downstream = sorted(
                node
                for node, found in restricted_by_node(manifest, {name}).items()
                if name in found and node not in own
            )
    roles = _roles(name, domain)
    text = "\n".join(
        [
            f"{name}  {'restricted' if domain.restricted else 'open'}  "
            f"owner {domain.owner}",
            f"opened by {', '.join(roles)}",
            *(
                f"{kind}: " + ", ".join(each["name"] for each in found)
                for kind, found in listed.items()
                if found
            ),
            *([f"restricts downstream: {', '.join(downstream)}"] if downstream else []),
        ]
    )
    _emit(
        "show",
        Result(
            details={
                "domain": name,
                "owner": domain.owner,
                "restricted": domain.restricted,
                "template": domain.template,
                **listed,
                "restricts_downstream": downstream,
                "roles": roles,
                "counted_from": counted_from,
            }
        ),
        json_output,
        text,
    )


@app.command()
@refusing("domains sync", CODES)
def sync(dry_run: DryRunOption = False, json_output: JsonOption = False) -> None:
    """Write the dbt groups that access/domains.yml declares.

    Writes _groups.yml in the first of the project's model-paths, one group per
    domain with its owner. mb check refuses a copy that differs. With --dry-run,
    return the diff and write nothing. A project without a dbt project has
    nothing to write.

    Example: mb domains sync --dry-run --json
    """
    root = _root()
    declared = _declared(root)
    if not (root / DBT_PROJECT).is_file():
        _emit(
            "sync",
            Result(details={"dry_run": dry_run, "files": [], "diff": ""}),
            json_output,
            "No dbt project, so no groups to write.",
        )
    relative, found, problem = read_groups(root)
    if problem is not None:
        raise refuse(
            codes.OUTSIDE_PROJECT if problem == "outside" else codes.SYMLINK,
            f"{relative} must be a plain file inside transform/; it is {problem}",
            field=relative,
            value=problem,
            suggestion="Delete it, keep model-paths inside transform/, and run "
            "mb domains sync again.",
        )
    old = found or ""
    new = wanted_groups(declared, found) or old
    diff = "".join(
        difflib.unified_diff(
            old.splitlines(True),
            new.splitlines(True),
            fromfile=relative,
            tofile=relative,
        )
    )
    changed = (relative,) if old != new else ()
    if changed and not dry_run:
        safe_write(root, root / relative, new.encode())
    _emit(
        "sync",
        Result(
            changed=() if dry_run else changed,
            details={
                "dry_run": dry_run,
                "files": list(changed),
                "diff": diff,
                "groups": sorted(declared),
            },
        ),
        json_output,
        diff or "Nothing to change.",
    )
