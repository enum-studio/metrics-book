"""mb tags: the project's column policy tags, where they are applied, and a way
to apply one (docs/specs/2026-11-28-column-policy-tags-and-masking.md)."""

import re
from collections.abc import Sequence
from pathlib import Path
from typing import Annotated, Final

import typer
import yaml

from metrics_book.commands import DryRunOption, JsonOption, project_unusable
from metrics_book.output import codes
from metrics_book.output.dry_run import atomic_applied, preview
from metrics_book.output.refusal import refuse
from metrics_book.output.result import Result, emit, refusing
from metrics_book.project import ProjectError, as_refusal, find_root
from metrics_book.project.policy_tags import (
    NEEDS,
    OWNERS,
    POLICY_TAGS_FILE,
    DbtColumn,
    PolicyTag,
    aml_tags,
    dbt_columns,
    load_policy_tags,
    mask_fits,
    mask_name,
    meta_declassify,
    meta_tags,
    read_dbt_yaml,
)
from metrics_book.semantic_rules.aml import AmlReadError, read_repo

CODES = (
    codes.POLICY_TAGS_UNDECLARED,
    codes.PROJECT_UNUSABLE,
    codes.POLICY_TAGS_COLUMN_UNKNOWN,
    codes.POLICY_TAGS_EDIT_REFUSED,
    codes.POLICY_TAGS_MASK_TYPE,
    *codes.SHARED,
)
HINT = (
    "Hints only: an identifier example matches whole _-separated words of a "
    "column name, and a prose example matches a description holding the whole "
    "phrase. Each source, seed and snapshot column is listed on its own; model "
    "columns of one name are grouped under the most upstream model as "
    "same-named columns, which may still hold different values. Review each "
    "one, tag the column where the value enters the project, usually the "
    "dbt source, and run mb tags apply <tag> <column> --downstream so every "
    "column derived from it carries the tag too."
)
# Where a column's value first appears, most upstream first: the order
# candidates are listed in and same-named model columns are grouped in.
OWNER_KEYS = {kind: key for key, kind in OWNERS.items()}
UPSTREAM_RANK = {"source": 0, "seed": 1, "snapshot": 2}
LAYER_RANK = (("stg_", 3), ("int_", 4))
# What mb tags --help and mb tags list --help both print: bare mb tags runs
# mb tags list.
LIST_HELP: Final = """List, show and apply the project's column policy tags; bare
mb tags runs mb tags list. mb tags list prints every policy tag with its
description, applies_when, examples and policy, the columns and fields tagged
in files, every declassification, and every lineage refusal mb check gives.
Read mb tags show <tag> before tagging a column.

Tags are declared in access/policy_tags.yml. A column carries a tag in
meta.policy_tags (meta.pii: true counts as pii where the project declares
pii), and an AML field adds one with @tag('policy:<tag>'). At runtime only
declared tags are masked: nothing is inherited. So every column that carries
the value carries the tag in its YAML: mb tags apply <tag> <column>
--downstream writes it onto every column derived from a tagged one. A column
derived from a tagged one that no longer carries the value states
meta.declassify with a reason instead. mb check refuses a column whose lineage
reaches a tag it neither carries nor declassifies (policy_tags.lineage_untagged)
and a tagged column passing an untagged one through
(policy_tags.upstream_untagged), and a source column a model reads that no YAML
declares (policy_tags.source_column_undeclared); lineage_refusals lists all three,
each with what fixes it. Listing them runs dbt compile offline when a column
carries a tag.

Example: mb tags list --json
"""
app = typer.Typer(invoke_without_command=True)
ProjectOption = Annotated[
    Path | None,
    typer.Option(
        "--project", help="A folder in the project. Default: the working directory."
    ),
]


def _project(project: Path | None) -> tuple[Path, dict[str, PolicyTag]]:
    try:
        root = find_root(project)
        return root, load_policy_tags(root)
    except ProjectError as error:
        raise as_refusal(error) from error


def _tag(tags: dict[str, PolicyTag], name: str) -> PolicyTag:
    if name not in tags:
        raise refuse(
            codes.POLICY_TAGS_UNDECLARED,
            f"tag {name} is not declared in {POLICY_TAGS_FILE}",
            field="tag",
            value=name,
            suggestion=(
                f"Use a declared tag ({', '.join(tags) or 'none yet'}), or declare "
                f"{name} in {POLICY_TAGS_FILE} with description, applies_when, "
                "examples, mask and aggregates."
            ),
        )
    return tags[name]


def _usage(
    root: Path, tags: dict[str, PolicyTag]
) -> tuple[dict[str, list[dict[str, object]]], list[dict[str, object]]]:
    """Where each tag is applied in the project's files, and every declassification."""
    applied: dict[str, list[dict[str, object]]] = {name: [] for name in tags}
    declassified: list[dict[str, object]] = []
    try:
        columns, _ = dbt_columns(root)
        blocks = read_repo(root / "semantic") if (root / "semantic").is_dir() else ()
    except ProjectError as error:
        raise as_refusal(error) from error
    except AmlReadError as error:
        raise project_unusable(error) from error
    for column in columns:
        for tag in meta_tags(column.meta, tags):
            applied.setdefault(tag, []).append(
                {
                    "column": column.address,
                    "kind": column.kind,
                    "file": column.file,
                    "line": column.line,
                }
            )
        for tag, reason in meta_declassify(column.meta).items():
            declassified.append(
                {
                    "column": column.address,
                    "file": column.file,
                    "line": column.line,
                    "tag": tag,
                    "reason": reason,
                }
            )
    for block in blocks:
        for field in block.fields:
            for tag in aml_tags(field.tags):
                applied.setdefault(tag, []).append(
                    {
                        "field": f"{field.model or block.name}.{field.name}",
                        "kind": field.kind,
                        "file": field.path.relative_to(root).as_posix(),
                        "line": field.start_line,
                    }
                )
    return applied, declassified


def _described(tag: PolicyTag, applied: list[dict[str, object]]) -> dict[str, object]:
    return {**tag.published(), "applied": applied}


def _mask_text(tag: PolicyTag) -> str:
    return f"round to {tag.round_step}" if tag.mask == "round" else tag.mask


# What each aggregates setting lets a caller who sees the tag masked compute.
AGGREGATES_TEXT: Final = {
    "allowed": (
        "anyone can compute aggregates on real values, including per person "
        "when a per-person dimension exists; use count_only or deny to hide "
        "individual values"
    ),
    "count_only": (
        "anyone may count values; only a reader of the tag sums or compares them"
    ),
    "deny": "no aggregate runs over the value without the tag",
}


@app.callback(help=LIST_HELP)
@refusing("tags list", CODES)
def tags_list(
    context: typer.Context,
    project: ProjectOption = None,
    json_output: JsonOption = False,
) -> None:
    if context.invoked_subcommand is not None:
        return
    _list(project, json_output)


@app.command("list", help=LIST_HELP)
@refusing("tags list", CODES)
def list_command(
    project: ProjectOption = None,
    json_output: JsonOption = False,
) -> None:
    _list(project, json_output)


def _list(project: Path | None, json_output: bool) -> None:
    root, tags = _project(project)
    applied, declassified = _usage(root, tags)
    refusals = _refusals(root, tags)
    listed = [_described(tag, applied.get(name, [])) for name, tag in tags.items()]
    text = (
        "\n".join(
            f"{name}: {tag.description} (mask {_mask_text(tag)}, "
            f"aggregates {tag.aggregates}, {len(applied.get(name, []))} applied)"
            for name, tag in tags.items()
        )
        or f"No policy tags: {POLICY_TAGS_FILE} declares none."
    )
    text += "".join(_refusal_lines(refusals))
    emit(
        "tags list",
        Result(
            details={
                "tags": listed,
                "declassified": declassified,
                "lineage_refusals": refusals,
            }
        ),
        json_output=json_output,
        text=text,
    )


def _refusals(root: Path, tags: dict[str, PolicyTag]) -> list[dict[str, object]]:
    """Every lineage refusal mb check gives, as its whole finding lines."""
    from metrics_book.checks.policy_tags import guarded_lineage, lineage_findings

    try:
        columns, _ = dbt_columns(root)
        lineage = guarded_lineage(root, tags, columns)
    except ProjectError as error:
        raise as_refusal(error) from error
    if lineage is None:
        return []
    return [dict(finding) for finding in lineage_findings(root, lineage, columns)]


def _refusal_lines(refusals: list[dict[str, object]]) -> list[str]:
    if not refusals:
        return []
    return [f"\nmb check refuses {len(refusals)}:"] + [
        f"\n  {each['what']}. Fix: {each['suggestion']}" for each in refusals
    ]


@app.command("show")
@refusing("tags show", CODES)
def show(
    tag: Annotated[str, typer.Argument(help="A declared tag, such as pii.")],
    project: ProjectOption = None,
    json_output: JsonOption = False,
) -> None:
    """Show one tag in full: what it means, when to apply it, examples and
    counter-examples, its mask and aggregates, where it is applied, and each
    lineage refusal mb check gives for it.

    Read it before tagging a column.

    Example: mb tags show pii --json
    """
    root, tags = _project(project)
    policy = _tag(tags, tag)
    applied, declassified = _usage(root, tags)
    refusals = [each for each in _refusals(root, tags) if each["value"] == tag]
    described = _described(policy, applied.get(tag, []))
    lines = [
        f"{tag}: {policy.description}",
        f"Applies when: {policy.applies_when}",
        "Examples: " + "; ".join(policy.examples),
        "Not examples: " + ("; ".join(policy.not_examples) or "none"),
        f"Mask: {_mask_text(policy)}; aggregates: {policy.aggregates}",
        f"Aggregates {policy.aggregates}: "
        + AGGREGATES_TEXT.get(
            policy.aggregates, "unknown, so the api reads it as deny"
        ),
        f"Owner: {policy.owner or 'none'}",
    ]
    emit(
        "tags show",
        Result(
            details={
                "tag": described,
                "declassified": [d for d in declassified if d["tag"] == tag],
                "lineage_refusals": refusals,
            }
        ),
        json_output=json_output,
        text="\n".join(lines) + "".join(_refusal_lines(refusals)),
    )


@app.command("apply")
@refusing("tags apply", CODES)
def apply(
    tag: Annotated[str, typer.Argument(help="A declared tag, such as pii.")],
    column: Annotated[
        str,
        typer.Argument(
            help="<model>.<column>, or <source>.<table>.<column> for a source column."
        ),
    ],
    downstream_option: Annotated[
        bool,
        typer.Option(
            "--downstream",
            help="Also tag every column derived from this one, through column "
            "lineage, except one that declassifies the tag.",
        ),
    ] = False,
    upstream_option: Annotated[
        bool,
        typer.Option(
            "--upstream",
            help="Also tag every column this one passes through unchanged or "
            "renamed, never one it is computed from.",
        ),
    ] = False,
    project: ProjectOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Add a tag to a column's meta.policy_tags in the YAML file that declares it.

    At runtime only declared tags are masked, so every column that carries the
    value carries the tag in its YAML. With --downstream the tag is also written
    onto every column derived from this one; with --upstream onto every column
    this one passes through unchanged or renamed. Column lineage comes from dbt
    compile, run offline. A column whose lineage cannot be traced, or one no
    YAML declares, is listed under needs_review and not written. Every file is
    edited in place, keeping its comments, all of it or none. With --dry-run,
    show the diff and write nothing.

    Example: mb tags apply pii shop.customers.email --downstream --dry-run --json
    """
    root, tags = _project(project)
    policy = _tag(tags, tag)
    target = _column(root, column)
    targets = [] if tag in meta_tags(target.meta, tags) else [target]
    needs_review: list[dict[str, str]] = []
    if downstream_option or upstream_option:
        walked, needs_review = _walked(
            root, tags, target, tag, downstream_option, upstream_option
        )
        targets += [each for each in walked if each.address != target.address]
    for each in targets:
        if mask_fits(policy.mask, each.data_type) is not True:
            raise _mask_unfit(tag, policy, each)

    def write(base: Path) -> None:
        for each in targets:
            _add_tag(base, each, tag, tags)

    if dry_run:
        _, changed, diff = preview(root, write)
        details: dict[str, object] = {"dry_run": True, "diff": diff}
    else:
        _, changed = atomic_applied(root, write)
        details = {"dry_run": False}
    written = [each.address for each in targets]
    lines = [str(details.get("diff") or "")] if details.get("diff") else []
    if not dry_run and written:
        lines.append(f"Tagged {', '.join(written)} with {tag}.")
    if not written and needs_review:
        lines.append(
            f"Nothing written: {len(needs_review)} column(s) need review before "
            f"they can carry {tag}."
        )
    elif not written and (downstream_option or upstream_option):
        lines.append(f"{target.address} and every column it reaches carry {tag}.")
    elif not written:
        lines.append(f"{target.address} already carries {tag}.")
    lines += [f"Review {item['column']}: {item['reason']}" for item in needs_review]
    emit(
        "tags apply",
        Result(
            changed=changed,
            details={
                **details,
                "tag": tag,
                "column": target.address,
                "file": target.file,
                "already_tagged": tag in meta_tags(target.meta, tags),
                "tagged": written,
                "needs_review": needs_review,
            },
        ),
        json_output=json_output,
        text="\n".join(lines),
    )


def _walked(
    root: Path,
    tags: dict[str, PolicyTag],
    target: DbtColumn,
    tag: str,
    down: bool,
    up: bool,
) -> tuple[list[DbtColumn], list[dict[str, str]]]:
    """The declared columns the walks reach that do not carry the tag yet, and
    those they cannot write."""
    from metrics_book.checks.policy_tags import COMPILED_DIALECT, _Compiled
    from metrics_book.project.column_tags import downstream, trace_lineage, upstream
    from metrics_book.project.package_hooks import locked_revisions

    try:
        manifest = _Compiled(root).manifest()
        columns, _ = dbt_columns(root)
    except (ProjectError, OSError, ValueError) as error:
        raise (
            as_refusal(error)
            if isinstance(error, ProjectError)
            else refuse(
                codes.PROJECT_UNUSABLE,
                f"dbt compile could not be read: {error}",
                field="transform",
                value=type(error).__name__,
                suggestion="Fix the error dbt compile reports, then rerun.",
            )
        ) from error
    lineage = trace_lineage(manifest, tags, COMPILED_DIALECT, locked_revisions(root))
    start = lineage.by_address(target.address)
    if len(start) != 1:
        raise refuse(
            codes.POLICY_TAGS_COLUMN_UNKNOWN,
            f"{target.address} is not a column dbt compile reports",
            field="column",
            value=target.address,
            suggestion="Name a column of a model or source dbt compiles, then rerun.",
        )
    reached = []
    needs_review: list[dict[str, str]] = []
    for walk in (
        *((downstream(lineage, start[0], tag),) if down else ()),
        *((upstream(lineage, start[0], tag),) if up else ()),
    ):
        reached += walk.targets
        needs_review += [i for i in walk.needs_review if i not in needs_review]
    by_address = {column.address: column for column in columns}
    found: list[DbtColumn] = []
    for column in reached:
        declared = by_address.get(column.address)
        if declared is None:
            needs_review.append(
                {
                    "column": column.address,
                    "reason": "no YAML in the project declares it, such as a "
                    "package model's column",
                }
            )
        elif declared not in found and tag not in meta_tags(declared.meta, tags):
            found.append(declared)
    return found, needs_review


@app.command("candidates")
@refusing("tags candidates", CODES)
def candidates(
    tag: Annotated[str, typer.Argument(help="A declared tag, such as pii.")],
    project: ProjectOption = None,
    json_output: JsonOption = False,
) -> None:
    """List columns not tagged with the tag whose name or description matches
    one of its examples.

    Hints only, never a tag: review each candidate against mb tags show <tag>,
    then mb tags apply. It reads names and descriptions in the dbt YAML and
    skips a column that already carries the tag in its meta.

    Example: mb tags candidates pii --json
    """
    root, tags = _project(project)
    policy = _tag(tags, tag)
    phrases = _phrases(policy.examples)
    excluded = {phrase for phrase, _ in _phrases(policy.not_examples)}
    try:
        columns, _ = dbt_columns(root)
    except ProjectError as error:
        raise as_refusal(error) from error
    # A source, seed or snapshot column is where a value enters, so two of one
    # name are two values; only model columns are grouped by name.
    groups: dict[str, list[tuple[DbtColumn, list[str]]]] = {}
    for column in columns:
        name = column.name.lower()
        if tag in meta_tags(column.meta, tags) or name.replace("_", " ") in excluded:
            continue
        matched = _matches(column, phrases)
        if matched:
            key = f"model:{name}" if column.kind == "model" else column.address
            groups.setdefault(key, []).append((column, matched))
    rows: list[tuple[DbtColumn, list[str], list[str]]] = []
    for group in groups.values():
        ordered = sorted(group, key=lambda each: _upstream_rank(each[0]))
        head, matched = ordered[0]
        rows.append((head, matched, [each.address for each, _ in ordered[1:]]))
    rows.sort(key=lambda row: _upstream_rank(row[0]))
    found = [
        {
            "column": head.address,
            "kind": head.kind,
            "file": head.file,
            "line": head.line,
            "matched": matched,
            "same_named": same_named,
        }
        for head, matched, same_named in rows
    ]
    emit(
        "tags candidates",
        Result(details={"tag": tag, "candidates": found, "hint": HINT}),
        json_output=json_output,
        text="\n".join(
            f"{head.address}: matches {', '.join(matched)}{_same_named(same_named)}"
            for head, matched, same_named in rows
        )
        or "No candidates.",
    )


def _mask_unfit(tag: str, policy: PolicyTag, target: DbtColumn) -> Exception:
    """The refusal mb check would give the column once tagged."""
    name = mask_name(policy.mask)
    need = NEEDS[name][0] if name in NEEDS else "another type"
    return refuse(
        codes.POLICY_TAGS_MASK_TYPE,
        f"tag {tag} masks with {name}, which needs {need}; {target.address} is "
        f"{target.data_type or 'of no declared type'}",
        field="column",
        value=target.data_type or "undeclared",
        suggestion=(
            f"Declare the column's data_type as {need} in {target.file}, or use "
            "a tag whose mask is sha256, null, constant or deny."
        ),
    )


def _same_named(addresses: list[str]) -> str:
    if not addresses:
        return ""
    noun = "column" if len(addresses) == 1 else "columns"
    return f" (and {len(addresses)} same-named model {noun})"


def _phrases(examples: Sequence[str]) -> list[tuple[str, bool]]:
    """Each example as a lower-case phrase, and whether it is an identifier
    (email, full_name), whose words a column name may hold."""
    found: list[tuple[str, bool]] = []
    for example in examples:
        for written in re.split(r"[,;]", example.split(":")[0]):
            piece = " ".join(written.strip().lower().split())
            identifier = bool(re.fullmatch(r"[a-z][a-z0-9_]*", piece))
            phrase = piece.replace("_", " ") if identifier else piece
            if phrase:
                found.append((phrase, identifier))
    return found


def _matches(column: DbtColumn, phrases: list[tuple[str, bool]]) -> list[str]:
    """The examples a column matches: an identifier (email, full_name) whose
    words run in order among the `_`-separated words of the column name, or a
    prose example whose whole phrase the description holds. An identifier is
    not looked for in descriptions, which name values such as 'email' far more
    often than they describe a person's address."""
    words = f" {' '.join(column.name.lower().split('_'))} "
    description = (
        f" {' '.join(re.findall(r'[a-z0-9]+', (column.description or '').lower()))} "
    )
    matched: set[str] = set()
    for phrase, identifier in phrases:
        spoken = " ".join(re.findall(r"[a-z0-9]+", phrase))
        if not spoken:
            continue
        if identifier and f" {spoken} " in words:
            matched.add(phrase.replace(" ", "_"))
        elif not identifier and f" {spoken} " in description:
            matched.add(phrase)
    return sorted(matched)


def _upstream_rank(column: DbtColumn) -> tuple[int, str, int]:
    rank = UPSTREAM_RANK.get(column.kind)
    if rank is None:
        rank = next(
            (value for prefix, value in LAYER_RANK if column.owner.startswith(prefix)),
            5,
        )
    return rank, column.file, column.line


def _column(root: Path, address: str) -> DbtColumn:
    try:
        columns, owners = dbt_columns(root)
    except ProjectError as error:
        raise as_refusal(error) from error
    matches = [column for column in columns if column.address == address]
    if len(matches) == 1:
        return matches[0]
    owner, _, name = address.rpartition(".")
    declared = [each for each in owners if each.owner == owner]
    if len(matches) > 1:
        suggestion = "Keep one declaration of the column, then rerun."
    elif declared:
        suggestion = (
            f"Declare the column in {declared[0].file} under {owner}'s columns "
            f"as - name: {name}, then rerun."
        )
    else:
        suggestion = (
            "Name a column a .yml declares: <model>.<column>, or "
            "<source>.<table>.<column> for a source column."
        )
    raise refuse(
        codes.POLICY_TAGS_COLUMN_UNKNOWN,
        f"{address} is {'declared twice' if matches else 'not declared'} in the "
        "project's dbt YAML",
        field="column",
        value=address,
        suggestion=suggestion,
    )


def _add_tag(
    root: Path, column: DbtColumn, tag: str, tags: dict[str, PolicyTag]
) -> None:
    path = root / column.file
    text = path.read_text(newline="")
    edited = _edited(text, column, tag)
    path.write_text(edited, newline="")
    reread = read_dbt_yaml(column.file, edited)
    columns, _ = dbt_columns(root)
    after = [each for each in columns if each.address == column.address]
    if (
        not isinstance(reread, dict)
        or len(after) != 1
        or tag not in meta_tags(after[0].meta, tags)
    ):
        raise _edit_refused(column, "the edited file does not carry the tag")
    lost = set(meta_tags(column.meta, tags)) - set(meta_tags(after[0].meta, tags))
    if lost:
        raise _edit_refused(
            column,
            "the edited file drops " + ", ".join(sorted(lost)) + ", which it carried",
        )


def _edit_refused(column: DbtColumn, why: str) -> Exception:
    return refuse(
        codes.POLICY_TAGS_EDIT_REFUSED,
        f"{column.file}: cannot add the tag to {column.address}: {why}",
        field=column.file,
        value=column.address,
        suggestion=(
            f"Add the tag by hand under the column's meta: in {column.file}, as "
            "meta: { policy_tags: [<tag>] }, then run mb check."
        ),
    )


def _edited(text: str, column: DbtColumn, tag: str) -> str:
    """text with tag added to the column's meta.policy_tags; comments and the
    rest of the file are kept as written."""
    try:
        document = yaml.compose(text, Loader=yaml.SafeLoader)
    except yaml.YAMLError:
        raise _edit_refused(column, "the file does not read as YAML") from None
    node = _column_node(document, column)
    if not isinstance(node, yaml.MappingNode) or node.flow_style:
        raise _edit_refused(column, "the column is not a block mapping")
    keys = {key.value: (key, value) for key, value in node.value}
    config = keys.get("config")
    metas = [
        value
        for value in (
            _child(config[1], "meta") if config is not None else None,
            keys["meta"][1] if "meta" in keys else None,
        )
        if value is not None
    ]
    # dbt reads config.meta over meta, key by key: add the tag to the mapping
    # whose policy_tags dbt reads, or to the one that wins when neither has it.
    meta = next(
        (each for each in metas if _child(each, "policy_tags") is not None),
        metas[0] if metas else None,
    )
    newline = "\r\n" if "\r\n" in text else "\n"
    lines = text.splitlines(keepends=True)
    if meta is None:
        name = keys["name"][0]
        indent = " " * name.start_mark.column
        line = f"{indent}meta: {{ policy_tags: [{tag}] }}{newline}"
        lines.insert(name.end_mark.line + 1, line)
        return "".join(lines)
    if not isinstance(meta, yaml.MappingNode):
        raise _edit_refused(column, "its meta is not a mapping")
    existing = _child(meta, "policy_tags")
    if existing is None:
        if meta.flow_style:
            at = meta.start_mark.index + 1
            insert = f" policy_tags: [{tag}]" + ("," if meta.value else " ")
            return text[:at] + insert + text[at:]
        first = meta.value[0][0]
        lines.insert(
            first.start_mark.line,
            f"{' ' * first.start_mark.column}policy_tags: [{tag}]{newline}",
        )
        return "".join(lines)
    if not isinstance(existing, yaml.SequenceNode):
        raise _edit_refused(column, "its meta.policy_tags is not a list")
    if existing.flow_style:
        names = [item.value for item in existing.value] + [tag]
        rendered = "[" + ", ".join(names) + "]"
        return (
            text[: existing.start_mark.index]
            + rendered
            + text[existing.end_mark.index :]
        )
    last = existing.value[-1]
    lines.insert(
        last.end_mark.line + 1, f"{' ' * existing.start_mark.column}- {tag}{newline}"
    )
    return "".join(lines)


def _child(node: yaml.Node | None, key: str) -> yaml.Node | None:
    if not isinstance(node, yaml.MappingNode):
        return None
    return next((value for k, value in node.value if k.value == key), None)


def _column_node(document: yaml.Node | None, column: DbtColumn) -> yaml.Node | None:
    def named(node: yaml.Node | None, name: str) -> yaml.Node | None:
        if not isinstance(node, yaml.SequenceNode):
            return None
        return next(
            (
                item
                for item in node.value
                if _child(item, "name") is not None
                and getattr(_child(item, "name"), "value", None) == name
            ),
            None,
        )

    if column.kind in OWNER_KEYS:
        owner = named(_child(document, OWNER_KEYS[column.kind]), column.owner)
    else:
        source, table = column.owner.split(".", 1)
        owner = named(
            _child(named(_child(document, "sources"), source), "tables"), table
        )
    return named(_child(owner, "columns"), column.name)
