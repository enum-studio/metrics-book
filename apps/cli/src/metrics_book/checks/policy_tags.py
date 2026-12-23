"""Refuse column policy tags that masking could not apply, and list every
declassification (docs/specs/2026-11-28-column-policy-tags-and-masking.md).

A tag must be declared in access/policy_tags.yml with every required field. A
dbt column or AML field may name only declared tags. A mask must fit the type
of the column it is declared on. No tag is named so that its `<tag>_reader`
role is a built-in functional role. A declassify needs a reason and a tag the
column's lineage brings to it.

Masking applies only declared tags, so this check is the guard that every
column a tagged value reaches carries the tag (metrics_book.project.
column_tags): it refuses a column whose lineage reaches a tag it neither
carries nor declassifies, failing closed where it cannot trace, and a tagged
column passing an untagged one through. It traces the SQL `dbt compile` writes
offline on the dev profile, run only when some column carries a tag.

Each refusal is a finding line (checks/findings.py). Each declassification is a
finding with code `policy_tags.declassified`, which does not fail the check.
Neither does a warning: a note narrowed or a budget split by a tagged dimension,
and a tagged metric whose targets are published in an untagged column.
"""

import argparse
import json
import sys
from collections.abc import Callable, Collection, Iterable, Iterator, Mapping
from pathlib import Path
from typing import Any

import yaml

from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.output import codes
from metrics_book.project import (
    STACK_FILE,
    ProjectError,
    describe,
    schema_errors,
)
from metrics_book.project.column_tags import (
    Lineage,
    column_key,
    declassify_unchanged_text,
    gap_text,
    trace_lineage,
    undeclared_text,
    upward_text,
)
from metrics_book.project.entity_keys import KEY as ENTITY_KEYS
from metrics_book.project.inputs import definition_inputs
from metrics_book.project.metric_values import FILE as METRIC_VALUES
from metrics_book.project.metric_values import read_metric_values
from metrics_book.project.package_hooks import (
    PACKAGE_HOOKS,
    PACKAGE_LOCK,
    PackageHook,
    locked_revisions,
)
from metrics_book.project.pages import link_keys
from metrics_book.project.policy_tags import (
    NEEDS,
    OPTIONAL,
    POLICY_TAGS_FILE,
    REQUIRED,
    TAG_NAME,
    DbtColumn,
    aml_tags,
    dbt_columns,
    mask_fits,
    mask_name,
    meta_declassify,
    meta_tags,
    read_document,
)
from metrics_book.project.slack_channels import PREFIX as CHANNEL
from metrics_book.project.value_descriptions import meta_value_descriptions
from metrics_book.semantic_rules.aml import AmlBlock, AmlField, AmlReadError, read_repo
from metrics_book.semantic_rules.tagged_fields import SOURCE_COLUMN, Read, TaggedFields
from metrics_book.semantic_rules.writes import target_metrics
from metrics_book.verify.roles import FUNCTIONAL_ROLES

SHAPE = (
    "tags: { <tag>: { description: ..., applies_when: ..., examples: [...], "
    "mask: sha256, aggregates: count_only } }; mask is sha256, sha256_number, "
    "null, constant, deny, last4, year or {round: {step: 10000}}, and aggregates "
    "is allowed, count_only or deny"
)
# Tags whose reader role is a built-in functional role (verify/roles.py).
RESERVED = frozenset(
    role.removesuffix("_reader")
    for role in FUNCTIONAL_ROLES
    if role.endswith("_reader")
)
# What an AML field's type is, in the words mask_fits reads.
AML_TYPES = {
    "text": "text",
    "date": "date",
    "datetime": "timestamp",
    "timestamp": "timestamp",
    "number": "number",
    "truefalse": "boolean",
}

Finding = dict[str, object]


def project_of(path: Path) -> Path | None:
    """The project a changed file belongs to, when the file can change a tag:
    any file under transform/ can, a Python model or a seed included."""
    for root in path.parents:
        if (root / STACK_FILE).is_file():
            relative = path.relative_to(root)
            if relative == Path(POLICY_TAGS_FILE) or relative == Path(STACK_FILE):
                return root
            top = relative.parts[0] if relative.parts else ""
            if top == "transform":
                return root
            if top == "semantic" and path.suffix == ".aml":
                return root
            if relative == Path("semantic") / METRIC_VALUES:
                return root
            if top in ("records", "alerts") and path.suffix == ".yml":
                return root
            return None
    return None


def _finding(
    root: Path,
    file: str,
    line: int | None,
    code: str,
    what: str,
    field: str,
    value: object,
    rule: str,
    suggestion: str,
) -> Finding:
    return {
        "file": str(root / file),
        "line": line or None,
        "what": what,
        "code": code,
        "field": field,
        "value": value,
        "rule": rule,
        "suggestion": suggestion,
    }


def declared_tags(root: Path) -> tuple[dict[str, Mapping[str, Any]], list[Finding]]:
    """The declared tags by name, as written, and what is wrong with the file."""
    findings: list[Finding] = []
    document = read_document(root)
    if document is None:
        return {}, findings
    tags = document.get("tags") if isinstance(document, dict) else None
    if not isinstance(tags, dict):
        findings.append(
            _finding(
                root,
                POLICY_TAGS_FILE,
                1,
                codes.POLICY_TAGS_INVALID,
                "access/policy_tags.yml must be a mapping with tags:",
                POLICY_TAGS_FILE,
                type(document).__name__,
                "The file holds one mapping, tags, of tag name to its policy.",
                SHAPE,
            )
        )
        return {}, findings
    for error in schema_errors(document, "policy_tags"):
        # Each tag is validated alone below; this is the one rule over all.
        if error.validator == "maxProperties":
            findings.append(
                _finding(
                    root,
                    POLICY_TAGS_FILE,
                    None,
                    codes.POLICY_TAGS_FIELD_INVALID,
                    f"{POLICY_TAGS_FILE} declares {len(tags)} tags",
                    f"{POLICY_TAGS_FILE}:tags",
                    len(tags),
                    describe(error),
                    "Keep at most 50 tags, the most one Cerbos batch decides: "
                    "merge tags that share a policy.",
                )
            )
    declared: dict[str, Mapping[str, Any]] = {}
    for name, spec in tags.items():
        where = f"{POLICY_TAGS_FILE}:tags.{name}"
        if not isinstance(name, str) or not TAG_NAME.fullmatch(name):
            findings.append(
                _finding(
                    root,
                    POLICY_TAGS_FILE,
                    None,
                    codes.POLICY_TAGS_FIELD_INVALID,
                    f"tag name {name!r} is not lower case letters, digits and _",
                    where,
                    str(name),
                    "A tag name matches ^[a-z][a-z0-9_]{0,62}$.",
                    "Rename the tag in lower case, such as pii or salary.",
                )
            )
            continue
        if name in RESERVED:
            findings.append(
                _finding(
                    root,
                    POLICY_TAGS_FILE,
                    None,
                    codes.POLICY_TAGS_FIELD_INVALID,
                    f"tag {name} would be unmasked by the built-in role {name}_reader",
                    where,
                    name,
                    "Role <tag>_reader unmasks a tag, so no tag is named for a "
                    "built-in functional role: "
                    + ", ".join(sorted(f"{each}_reader" for each in RESERVED))
                    + ".",
                    f"Rename the tag, such as {name}_data, and its columns' "
                    "meta.policy_tags with it.",
                )
            )
        declared[name] = spec if isinstance(spec, dict) else {}
        for key in REQUIRED:
            if key not in declared[name]:
                findings.append(
                    _finding(
                        root,
                        POLICY_TAGS_FILE,
                        None,
                        codes.POLICY_TAGS_FIELD_MISSING,
                        f"tag {name} has no {key}",
                        f"{where}.{key}",
                        "missing",
                        "Every tag has description, applies_when, examples, "
                        "mask and aggregates; " + " and ".join(OPTIONAL) + " are "
                        "optional.",
                        f"Add {key} to tag {name}, in this shape: {SHAPE}",
                    )
                )
        for error in schema_errors({"tags": {name: spec}}, "policy_tags"):
            if error.validator == "required":
                continue
            location = ".".join(str(part) for part in error.absolute_path)
            suggestion = (
                error.schema.get("suggestion")
                if isinstance(error.schema, dict)
                else None
            )
            findings.append(
                _finding(
                    root,
                    POLICY_TAGS_FILE,
                    None,
                    codes.POLICY_TAGS_FIELD_INVALID,
                    f"tag {name}: {describe(error)}",
                    f"{POLICY_TAGS_FILE}:{location}",
                    error.instance
                    if isinstance(error.instance, (str, int, float))
                    else type(error.instance).__name__,
                    describe(error),
                    str(suggestion or f"Write tag {name} in this shape: {SHAPE}"),
                )
            )
    return declared, findings


def findings(root: Path) -> Iterator[Finding]:
    declared, problems = declared_tags(root)
    yield from problems
    names = set(declared)
    columns, _ = dbt_columns(root)
    declassifying: list[tuple[DbtColumn, dict[str, object]]] = []
    for column in columns:
        meta = column.meta
        where = f"{column.file}:{column.address}"
        raw = meta.get("policy_tags")
        if raw is not None and (
            not isinstance(raw, list) or any(not isinstance(t, str) for t in raw)
        ):
            yield _finding(
                root,
                column.file,
                column.line,
                codes.POLICY_TAGS_FIELD_INVALID,
                f"{column.address}: meta.policy_tags must be a list of tag names",
                f"{where}.meta.policy_tags",
                type(raw).__name__,
                "meta.policy_tags is a list of declared tag names.",
                "Write meta: { policy_tags: [pii] }.",
            )
        for tag in meta_tags(meta, names):
            if tag not in names:
                yield _undeclared(root, column.file, column.line, where, tag)
                continue
            fits = mask_fits(declared[tag].get("mask"), column.data_type)
            if fits is not True:
                yield _mask_type(
                    root,
                    column.file,
                    column.line,
                    where,
                    tag,
                    declared[tag].get("mask"),
                    column.data_type,
                )
        declassify = meta_declassify(meta)
        if declassify:
            declassifying.append((column, declassify))
    try:
        blocks = read_repo(root / "semantic") if (root / "semantic").is_dir() else ()
    except AmlReadError:
        # The semantic check refuses an AML file it cannot read.
        blocks = ()
    for block in blocks:
        for field in block.fields:
            file = field.path.relative_to(root).as_posix()
            where = f"{file}:{field.model or block.name}.{field.name}"
            for tag in aml_tags(field.tags):
                if tag not in names:
                    yield _undeclared(root, file, field.start_line, where, tag)
                    continue
                kind = AML_TYPES.get((field.type or "").lower(), field.type)
                if field.kind != "dimension":
                    kind = kind or "number"
                if mask_fits(declared[tag].get("mask"), kind) is not True:
                    yield _mask_type(
                        root,
                        file,
                        field.start_line,
                        where,
                        tag,
                        declared[tag].get("mask"),
                        field.type,
                    )
    lineage = guarded_lineage(root, names, columns)
    if lineage is not None:
        yield from lineage_findings(root, lineage, columns)
        yield from _later_run_unread(root, lineage, columns)
    yield from _declassifications(root, names, declassifying, lineage)
    fields = tagged_fields(names, columns, blocks, lineage)
    yield from _narrow_by_tagged(root, names, fields.dimension_tags)
    yield from _values_tagged(root, fields.dimension_tags)
    yield from _entity_keys_tagged(root, blocks, fields.dimension_tags)
    yield from _column_values_tagged(root, columns, fields)
    yield from _unplaced_dimensions(root, names, blocks, fields)
    yield from _targets_untagged(root, declared, fields)
    yield from _channel_alerts_tagged(root, declared, fields)


def _channel_alerts_tagged(
    root: Path, declared: Mapping[str, Mapping[str, Any]], fields: TaggedFields
) -> Iterator[Finding]:
    """Refuses a channel alert on a number or breakdown a policy tag covers. Who
    reads a channel is not known, so no tag's reader role can be asked for."""
    alerts = root / "alerts"
    for path in sorted(alerts.glob("*.yml")) if alerts.is_dir() else ():
        try:
            text = path.read_text()
            document = yaml.safe_load(text)
        except (OSError, yaml.YAMLError):
            continue  # The write declarations check refuses a file it cannot read.
        if not isinstance(document, dict) or not isinstance(
            document.get("notify"), list
        ):
            continue
        channels = [
            target
            for target in document["notify"]
            if isinstance(target, str) and target.startswith(CHANNEL)
        ]
        if not channels:
            continue
        metric = str(document.get("metric"))
        tagged = {
            metric: {
                tag
                for field, block in fields.metrics(metric.rpartition(".")[2])
                if "." not in metric or block.name == metric.partition(".")[0]
                for read in fields.reads(field, block)
                for tag in read.tags
                if _withholds(tag, declared[tag], read, field.type)
            }
        }
        for dimension in document.get("by") or ():
            tagged[str(dimension)] = fields.dimension_tags(str(dimension))
        file = path.relative_to(root).as_posix()
        for name, tags in tagged.items():
            if not tags:
                continue
            listed = ", ".join(sorted(tags))
            yield _finding(
                root,
                file,
                next(
                    (
                        number
                        for number, line in enumerate(text.splitlines(), 1)
                        if name in line
                    ),
                    None,
                ),
                codes.ALERTS_CHANNEL_POLICY_TAG,
                f"{path.stem} sends {name} to a Slack channel, and it carries the "
                f"policy tag{'s' if len(tags) > 1 else ''} {listed}",
                f"{file}:notify",
                channels[0],
                "A channel gets only what every viewer may see, and a policy tag "
                "hides a value from those without its reader role.",
                f"Notify people or roles instead of {channels[0]}, or use a metric "
                "and breakdown without a policy tag.",
            )


def tagged_fields(
    names: Collection[str],
    columns: list[DbtColumn],
    blocks: Iterable[AmlBlock],
    lineage: Lineage | None,
) -> TaggedFields:
    """The semantic fields with the tags of the columns they read: each one a
    column declares or inherits and does not declassify."""

    def carried(column: DbtColumn) -> set[str]:
        declassified = set(meta_declassify(column.meta))
        return {
            tag
            for tag in {*meta_tags(column.meta, names), *_needed(lineage, column)}
            if tag in names and tag not in declassified
        }

    return TaggedFields(names, columns, blocks, carried)


def _values_tagged(root: Path, tags_of: Callable[[str], set[str]]) -> Iterator[Finding]:
    """Refuses an order, tones or names over the values of a dimension that carries a
    policy tag. Both hold the values as written and reach readers with a page,
    where a query would mask them."""
    path = root / "semantic" / METRIC_VALUES
    document = read_metric_values(root / "semantic")
    file = path.relative_to(root).as_posix()
    for setting, code, kind, after in (
        (
            "value_order",
            codes.POLICY_TAGS_VALUE_ORDER_TAGGED,
            "An order is",
            "its values sort on their own",
        ),
        (
            "value_tones",
            codes.POLICY_TAGS_VALUE_TONES_TAGGED,
            "Tones are",
            "its values need no colour",
        ),
        (
            "value_names",
            codes.POLICY_TAGS_VALUE_NAMES_TAGGED,
            "Names are",
            "its values need no names",
        ),
        (
            "value_descriptions",
            codes.POLICY_TAGS_VALUE_DESCRIPTIONS_TAGGED,
            "Descriptions are",
            "its values need no descriptions",
        ),
    ):
        fields = document.get(setting)
        for dimension in sorted(fields) if isinstance(fields, dict) else ():
            tags = sorted(tags_of(dimension))
            if not tags:
                continue
            yield _finding(
                root,
                file,
                _line_under(path.read_text(), setting, dimension),
                code,
                f"{setting} lists the values of {dimension}, which carries the "
                f"policy tag{'s' if len(tags) > 1 else ''} {', '.join(tags)}",
                f"{file}:{setting}.{dimension}",
                dimension,
                f"{kind} sent with the page as written, and may not hold values "
                "a policy tag masks.",
                f"Remove {setting}.{dimension}; {after}.",
            )


def _entity_keys_tagged(
    root: Path, blocks: Iterable[AmlBlock], tags_of: Callable[[str], set[str]]
) -> Iterator[Finding]:
    """Refuses a link whose key carries a policy tag, whether metric_values.yml
    declares the key or it has the name of the page's parameter: its value goes
    into the address of the page it opens, and a masked one opens nothing."""
    # A dimension written in a dataset goes by the model it names.
    dimensions = [
        (f"{field.model or block.name}.{field.name}", field)
        for block in blocks
        for field in block.fields
        if field.kind == "dimension"
    ]
    declared = read_metric_values(root / "semantic").get(ENTITY_KEYS)
    declared = declared if isinstance(declared, dict) else {}
    path = root / "semantic" / METRIC_VALUES
    for key, parameter in sorted(declared.items()):
        # The key and the field the page itself is read by hold the same values.
        for name in dict.fromkeys(
            (key, *(name for name, field in dimensions if field.name == parameter))
        ):
            if tags := sorted(tags_of(name)):
                file = path.relative_to(root).as_posix()
                yield _entity_key_tagged(
                    root,
                    file,
                    _line_under(path.read_text(), ENTITY_KEYS, key),
                    f"{file}:{ENTITY_KEYS}.{key}",
                    name,
                    tags,
                    f"Remove {ENTITY_KEYS}.{key}, or declare a key without a tag.",
                )
    for path in sorted(definition_inputs(root, "pages")):
        try:
            text = path.read_text()
            document = yaml.safe_load(text)
            keys = sorted(set(link_keys(document)))
        except (OSError, yaml.YAMLError, AttributeError, KeyError, TypeError):
            continue  # The shell check refuses a page file it cannot read.
        file = path.relative_to(root).as_posix()
        for key, link in keys:
            model = key.rpartition(".")[0]
            # A row can open its page by its model's own key in place of the
            # field the table is written with.
            # A bare name is that of any field so named.
            for name in dict.fromkeys(
                (
                    *([key] if model else ()),
                    *(
                        name
                        for name, field in dimensions
                        if (field.primary_key and field.owner == model)
                        or (not model and field.name == key)
                    ),
                )
            ):
                if key in declared or not (tags := sorted(tags_of(name))):
                    continue
                yield _entity_key_tagged(
                    root,
                    file,
                    next(
                        (
                            number
                            for number, line in enumerate(text.splitlines(), 1)
                            if key in line or f" {key.rpartition('.')[2]}" in line
                        ),
                        None,
                    ),
                    f"{file}:{key}",
                    name,
                    tags,
                    f"Remove the link to {link}, or use a key without a tag.",
                )


def _entity_key_tagged(
    root: Path,
    file: str,
    line: int | None,
    where: str,
    dimension: str,
    tags: list[str],
    fix: str,
) -> Finding:
    return _finding(
        root,
        file,
        line,
        codes.POLICY_TAGS_ENTITY_KEY_TAGGED,
        f"{dimension} is an entity key and carries the policy "
        f"tag{'s' if len(tags) > 1 else ''} {', '.join(tags)}",
        where,
        dimension,
        "An entity key is written in the address of the page a row opens, "
        "where no mask reaches it, so its column carries no policy tag.",
        fix,
    )


def _column_values_tagged(
    root: Path, columns: list[DbtColumn], fields: TaggedFields
) -> Iterator[Finding]:
    """Refuses `meta.value_descriptions` on a dbt column that carries a policy
    tag: the text names the values the tag masks, and reaches every reader of
    the column as written."""
    for column in columns:
        if meta_value_descriptions(column.meta) is None:
            continue
        tags = sorted(fields.carried(column))
        if not tags:
            continue
        where = f"{column.file}:{column.owner}.{column.name}.meta.value_descriptions"
        yield _finding(
            root,
            column.file,
            column.line,
            codes.POLICY_TAGS_VALUE_DESCRIPTIONS_TAGGED,
            f"{column.owner}.{column.name} describes its values and carries the "
            f"policy tag{'s' if len(tags) > 1 else ''} {', '.join(tags)}",
            where,
            f"{column.owner}.{column.name}",
            "Descriptions are sent with the page as written, and may not name "
            "values a policy tag masks.",
            f"Remove meta.value_descriptions from {column.owner}.{column.name}; "
            "its values need no descriptions.",
        )


def _line_under(text: str, setting: str, key: str) -> int | None:
    """The line of `key:` after the top-level `setting:`, one-based."""
    inside = False
    for number, line in enumerate(text.splitlines(), 1):
        if not line.startswith((" ", "#")) and line.strip():
            inside = line.startswith(f"{setting}:")
        elif inside and line.strip().startswith(f"{key}:"):
            return number
    return None


def _narrow_by_tagged(
    root: Path, names: Collection[str], tags_of: Callable[[str], set[str]]
) -> Iterator[Finding]:
    """Warns on each record type whose attach.narrow_by names a dimension that
    carries a policy tag. A note's narrow is masked for a reader without the
    tag, so a pii value written there reaches only readers who may unmask
    it."""
    records = root / "records"
    if not names or not records.is_dir():
        return
    breakdowns = _breakdown_targets(read_metric_values(root / "semantic"))
    for path in sorted(records.glob("*.yml")):
        try:
            text = path.read_text()
            document = yaml.safe_load(text)
        except (OSError, yaml.YAMLError):
            continue  # The records check refuses a file it cannot read.
        file = path.relative_to(root).as_posix()
        split_by = document.get("split_by") if isinstance(document, dict) else None
        if isinstance(split_by, dict):
            yield from _split_by_findings(
                root, path, file, text, split_by, breakdowns, tags_of
            )
        attach = document.get("attach") if isinstance(document, dict) else None
        narrow_by = attach.get("narrow_by") if isinstance(attach, dict) else None
        if not isinstance(narrow_by, list):
            continue
        for index, dimension in enumerate(narrow_by):
            if not isinstance(dimension, str):
                continue
            tags = sorted(tags_of(dimension))
            if not tags:
                continue
            line = next(
                (
                    number
                    for number, each in enumerate(text.splitlines(), 1)
                    if dimension in each
                ),
                None,
            )
            finding = _finding(
                root,
                file,
                line,
                codes.POLICY_TAGS_NARROW_BY_TAGGED,
                f"{path.stem} narrows notes by {dimension}, which carries the "
                f"policy tag{'s' if len(tags) > 1 else ''} {', '.join(tags)}",
                f"{file}:attach.narrow_by[{index}]",
                dimension,
                "A note's narrow is a data exit: a reader a tag is masked for "
                "sees the narrow value masked as a query shows it, and a deny "
                "value left out. A warning: it does not fail the check.",
                f"Narrow {path.stem} by an untagged dimension instead of "
                f"{dimension}, or keep it if masked narrows are what you want.",
            )
            finding["severity"] = "warning"
            yield finding


def _unplaced_dimensions(
    root: Path,
    names: Collection[str],
    blocks: Iterable[AmlBlock],
    fields: TaggedFields,
) -> Iterator[Finding]:
    """Warns on each dimension whose own `policy:` tag no column it reads
    declares. The API follows a tag to the column of a model's dimension that
    names it with `#SOURCE.` or writes no definition, but the lineage check
    reads the YAML alone, so it guards no other column that holds the value."""
    for block in blocks:
        for field in block.fields:
            if field.kind != "dimension":
                continue
            bound = block.kind == "model" and (
                field.definition is None or SOURCE_COLUMN.search(field.definition)
            )
            tags = {tag for tag in aml_tags(field.tags) if tag in names}
            if not tags:
                continue
            # A read whose column cannot be told names its mart as `<mart>.*`.
            columns: set[str] = set()
            for read in fields.reads(field, block):
                if read.column and not read.column.endswith(".*"):
                    tags -= read.tags
                    columns.add(read.column)
            if not tags:
                continue
            file = field.path.relative_to(root).as_posix()
            dimension = f"{field.model or block.name}.{field.name}"
            listed = ", ".join(sorted(tags))
            finding = _finding(
                root,
                file,
                field.start_line,
                codes.POLICY_TAGS_UNPLACED_DIMENSION,
                f"{dimension} carries the policy tag{'s' if len(tags) > 1 else ''} "
                f"{listed}, which no column it reads declares",
                f"{file}:{dimension}",
                dimension,
                (
                    "A tag masks columns. The API follows this one to the column "
                    "the dimension reads, and to no other model that holds the "
                    "value. The column's YAML does not declare it, so mb check "
                    "cannot tell which other columns need it. "
                    if bound
                    else "A tag masks columns. The API puts this one on the columns "
                    "anfra compiles the dimension to, only for a query that names "
                    "it: a reader the tag is masked for can still read and filter "
                    "those columns by their own names. "
                )
                + "A warning: it does not fail the check.",
                f"Declare meta: {{ policy_tags: [{listed}] }} on "
                + (
                    ", ".join(sorted(columns))
                    if columns
                    else f"each column whose value {dimension} shows"
                )
                + ".",
            )
            finding["severity"] = "warning"
            yield finding


def _breakdown_targets(values: Mapping[str, Any]) -> dict[str, set[str]]:
    """Each breakdown key to every dimension a dataset or a metric override of
    metric_values.yml binds it to."""
    found: dict[str, set[str]] = {}
    for section in ("datasets", "metrics"):
        entries = values.get(section)
        for entry in entries.values() if isinstance(entries, dict) else ():
            bound = entry.get("breakdowns") if isinstance(entry, dict) else None
            for key, target in bound.items() if isinstance(bound, dict) else ():
                if isinstance(key, str) and isinstance(target, str):
                    found.setdefault(key, set()).add(target)
    return found


def _split_by_findings(
    root: Path,
    path: Path,
    file: str,
    text: str,
    split_by: Mapping[Any, Any],
    breakdowns: Mapping[str, set[str]],
    tags_of: Callable[[str], set[str]],
) -> Iterator[Finding]:
    """Warns on each budget split key bound to a dimension that carries a
    policy tag. The split's value is published to the warehouse as
    `_split_value`, so the project must tag that column itself: nothing there
    masks it for a reader without the tag."""
    for metric, requested in split_by.items():
        if not isinstance(requested, list):
            continue
        for key in requested:
            if not isinstance(key, str):
                continue
            tags = sorted(
                {tag for target in breakdowns.get(key, ()) for tag in tags_of(target)}
            )
            if not tags:
                continue
            line = next(
                (
                    number
                    for number, each in enumerate(text.splitlines(), 1)
                    if key in each
                ),
                None,
            )
            finding = _finding(
                root,
                file,
                line,
                codes.POLICY_TAGS_SPLIT_BY_TAGGED,
                f"{path.stem} splits {metric} by {key}, which is bound to a "
                f"dimension carrying the policy tag{'s' if len(tags) > 1 else ''} "
                f"{', '.join(tags)}",
                f"{file}:split_by.{metric}",
                key,
                "A split's value is published to the warehouse as "
                "`_split_value`, which no tag on the dimension masks: the API "
                "masks the split it reads, the published column is the "
                "project's to tag. A warning: it does not fail the check.",
                f"Tag the `_split_value` column of raw_records.{path.stem} with "
                f"{', '.join(tags)}, or split {metric} by an untagged breakdown.",
            )
            finding["severity"] = "warning"
            yield finding


def _withholds(tag: str, spec: Mapping[str, Any], read: Read, type: str | None) -> bool:
    """Whether a tag hides the value of a metric that reads a tagged column so,
    as the API answers a reader without the tag. The total of an `allowed`
    column and the count of a `count_only` one are shown, and so are their
    targets. An expression over the column and a filter on it are refused
    whatever the tag allows, and a filter on its aggregate unless it is
    `allowed` (apps/api/src/semantic/masked-plan.ts)."""
    aggregates = spec.get("aggregates")
    kind = AML_TYPES.get((type or "number").lower(), type)
    if mask_name(spec.get("mask")) == "deny" or aggregates == "deny":
        return True
    if mask_fits(spec.get("mask"), kind) is not True:
        return True
    if aggregates == "allowed":
        return not read.aggregate
    return (
        aggregates != "count_only" or read.use == "filter" or read.aggregate != "count"
    )


def _target_types(
    root: Path, blocks: Iterable[AmlBlock]
) -> Iterator[tuple[str, set[str], bool]]:
    """Each record type whose records are targets, one value for a metric and a
    period: its file, the bare names of its metrics and whether a chain
    publishes them. Last, every metric with a `plan_` metric."""
    records = root / "records"
    for path in sorted(records.glob("*.yml")) if records.is_dir() else ():
        try:
            document = yaml.safe_load(path.read_text())
        except (OSError, yaml.YAMLError):
            continue  # The records check refuses a file it cannot read.
        attach = document.get("attach") if isinstance(document, dict) else None
        if not isinstance(attach, dict) or attach.get("date") != "period":
            continue
        listed = attach.get("metrics")
        if listed == "any":
            names = {field.name for _, field in target_metrics(list(blocks))}
        elif isinstance(listed, list):
            names = {str(name).rpartition(".")[2] for name in listed}
        else:
            continue
        file = path.relative_to(root).as_posix()
        yield file, names, document.get("publish") is True
    # A plan may come from another source than records.
    names = {
        field.name
        for block in blocks
        for field in block.fields
        if field.kind == "metric"
    }
    planned = {name for name in names if f"plan_{name}" in names}
    yield "semantic", planned, False


def _targets_untagged(
    root: Path, declared: Mapping[str, Mapping[str, Any]], fields: TaggedFields
) -> Iterator[Finding]:
    """Warns on each metric a policy tag withholds whose targets are published
    in a mart column without that tag. The API withholds the metric's
    `plan_` metrics with it, but a query written against the column follows the
    column's own tag (docs/decisions/budgets.md)."""
    if not declared:
        return
    types = list(_target_types(root, fields.blocks))

    def published(metric: str) -> set[Read]:
        """The columns `plan_<metric>` takes its value from."""
        return {
            read
            for plan, block in fields.metrics(f"plan_{metric}")
            for read in fields.reads(plan, block)
            if read.column and read.use == "value" and not read.counted
        }

    # A metric without a plan metric has its published targets beside the rest.
    shared = {
        read for _, names, _ in types for name in names for read in published(name)
    }
    # Some of those may hold one metric's targets alone, which carry its tag.
    shared = {read for read in shared if not read.tags} or shared
    seen: set[str] = set()
    for records, names, publishes in types:
        for name in sorted(names - seen):
            withheld = {
                tag
                for metric, block in fields.metrics(name)
                for read in fields.reads(metric, block)
                for tag in read.tags
                if _withholds(tag, declared[tag], read, metric.type)
            }
            plans = fields.metrics(f"plan_{name}")
            if not withheld or not (plans or publishes):
                continue
            seen.add(name)
            missing: dict[str, set[str]] = {}
            for read in published(name) if plans else shared:
                # Which column a `<mart>.*` is cannot be told, nor its tags.
                carried = set() if read.column.endswith(".*") else read.tags
                hiding = {tag for tag in carried if _hides_total(declared[tag])}
                # A tag that cannot hide a total has another do it.
                missing.setdefault(read.column, set()).update(
                    tag
                    for tag in withheld - hiding
                    if not hiding or _hides_total(declared[tag])
                )
            metric, block = (plans or fields.metrics(name))[0]
            for column, tags in sorted(missing.items()):
                if tags:
                    yield _target_untagged(
                        root,
                        records,
                        name,
                        metric,
                        block,
                        column,
                        sorted(tags),
                        sorted(tag for tag in tags if _hides_total(declared[tag])),
                    )


def _hides_total(spec: Mapping[str, Any]) -> bool:
    """Whether a tag can sit on an amount and hides its sum: one that allows
    aggregates shows every reader the targets, summed by day."""
    if mask_name(spec.get("mask")) == "deny":
        return True
    fits = mask_fits(spec.get("mask"), "number") is True
    return fits and spec.get("aggregates") != "allowed"


def _target_untagged(
    root: Path,
    records: str,
    name: str,
    field: AmlField,
    block: AmlBlock,
    column: str,
    tags: list[str],
    hiding: list[str],
) -> Finding:
    file = field.path.relative_to(root).as_posix()
    mart, _, shared = column.rpartition(".")
    listed = ", ".join(tags)
    noun = "tags" if len(tags) > 1 else "tag"
    source = f"plan_{name}" if records == "semantic" else records
    tagged = (
        f"meta: {{ policy_tags: [{', '.join(hiding)}] }}"
        if hiding
        else "a tag of its own, such as one with mask: deny and aggregates: deny, "
        f"since {listed} cannot hide a sum of numbers,"
    )
    finding = _finding(
        root,
        file,
        field.start_line,
        codes.POLICY_TAGS_TARGET_UNTAGGED,
        f"{name} carries the policy {noun} {listed} and takes targets "
        f"({source}), which are published in {column} "
        + (f"without the {noun}" if hiding else "with no tag that hides them"),
        f"{file}:{block.name}.{field.name}",
        column,
        "A metric's targets are withheld with its value, but a query written "
        "against the plan mart follows the tags of the column alone. Any reader "
        "of the dataset can read these targets there. A warning: it does not "
        "fail the check.",
        f"Move the SQL of {mart} to an int_ model, with the tests on its targets, "
        f"and select {mart} from it, with the targets of {name} in a column of "
        f"their own, such as {name}_target_value"
        + (". " if shared == "*" else f", and {shared} null on their rows. ")
        + f"Tag that column with {tagged} and read it in plan_{name}. Keep the "
        f"models above {mart} out of datasets and syncs: they still hold these "
        "targets.",
    )
    finding["severity"] = "warning"
    return finding


def guarded_lineage(
    root: Path, names: Collection[str], columns: list[DbtColumn]
) -> Lineage | None:
    """The project's column lineage as the guard traces it, or None when no
    column carries a declared tag or there is no dbt project to compile."""
    if not (root / "transform/dbt_project.yml").is_file() or not any(
        tag in names for column in columns for tag in meta_tags(column.meta, names)
    ):
        return None
    compiled = _Compiled(root)
    lineage = trace_lineage(
        compiled.manifest(), names, COMPILED_DIALECT, locked_revisions(root)
    )
    lineage.later_unread = compiled.unread
    return lineage


def _later_run_unread(
    root: Path, lineage: Lineage, columns: list[DbtColumn]
) -> Iterator[Finding]:
    """Warns on each incremental model whose later-run SQL asks the warehouse a
    question while it renders. Its first-build SQL is judged; a relation only
    its later runs read is not, until the lineage step on the server."""
    files = {column.owner: column.file for column in columns if column.kind == "model"}
    for id in lineage.later_unread:
        name = lineage.names.get(id, id)
        file = files.get(name, "transform")
        finding = _finding(
            root,
            file,
            None,
            codes.POLICY_TAGS_LATER_RUN_UNREAD,
            f"mb check cannot compile the SQL later runs of {name} build, so it "
            "judged only its first build",
            f"{file}:{name}",
            name,
            "mb check compiles without a warehouse, so SQL that calls run_query "
            "or looks a relation up while it renders has no later-run form to "
            "judge. The policy_tag_lineage step judges it on the server, before "
            "publish. A warning: it does not fail the check.",
            f"Read {{{{ this }}}} in a subquery of {name}'s SQL instead of "
            "through run_query or adapter.get_relation, so mb check judges what "
            "later runs build.",
        )
        finding["severity"] = "warning"
        yield finding


def _undeclared(root: Path, file: str, line: int, where: str, tag: str) -> Finding:
    return _finding(
        root,
        file,
        line,
        codes.POLICY_TAGS_UNDECLARED,
        f"tag {tag} is not declared in {POLICY_TAGS_FILE}",
        where,
        tag,
        "Every tag a column or semantic field names is declared in "
        f"{POLICY_TAGS_FILE}.",
        f"Declare {tag} under tags: in {POLICY_TAGS_FILE} in this shape: {SHAPE}; "
        "or use a declared tag (mb tags list).",
    )


def _mask_type(
    root: Path,
    file: str,
    line: int,
    where: str,
    tag: str,
    mask: object,
    data_type: str | None,
) -> Finding:
    name = mask_name(mask)
    need = NEEDS[name][0] if name in NEEDS else "another type"
    return _finding(
        root,
        file,
        line,
        codes.POLICY_TAGS_MASK_TYPE,
        f"tag {tag} masks with {name}, which needs {need}; the column is "
        f"{data_type or 'of no declared type'}",
        where,
        data_type or "undeclared",
        "sha256_number and round need a number, last4 text and year a date or "
        "timestamp; sha256, null, constant and deny fit any type.",
        f"Declare the column's data_type as {need}, or tag it with a tag whose "
        "mask is sha256, null, constant or deny.",
    )


def _declassifications(
    root: Path,
    names: set[str],
    declassifying: list[tuple[DbtColumn, dict[str, object]]],
    lineage: Lineage | None,
) -> Iterator[Finding]:
    """A declassify needs a reason and a tag the column's lineage brings to it,
    as the guard traces it; every valid one is listed."""
    for column, declassify in declassifying:
        where = f"{column.file}:{column.address}.meta.declassify"
        needed = _needed(lineage, column)
        # lineage_findings refuses these with policy_tags.declassify_unchanged.
        unchanged = _unchanged(lineage, column)
        for tag, reason in declassify.items():
            if not tag or not isinstance(reason, str) or not reason.strip():
                yield _finding(
                    root,
                    column.file,
                    column.line,
                    codes.POLICY_TAGS_DECLASSIFY_REASON,
                    f"{column.address}: declassifying {tag or 'a tag'} needs a reason",
                    f"{where}.{tag}" if tag else where,
                    type(reason).__name__ if not isinstance(reason, str) else "",
                    "meta.declassify maps each dropped tag to the reason it no "
                    "longer applies.",
                    f'Write meta: {{ declassify: {{ {tag or "pii"}: "Hashed in '
                    'stg_customers with the project salt" } }.',
                )
                continue
            if tag not in names:
                yield _undeclared(root, column.file, column.line, where, tag)
                continue
            if tag in unchanged:
                continue
            if column.kind == "source" or tag not in needed:
                yield _finding(
                    root,
                    column.file,
                    column.line,
                    codes.POLICY_TAGS_DECLASSIFY_NOT_INHERITED,
                    f"{column.address}: declassifies {tag}, which its column "
                    "lineage does not bring to it",
                    f"{where}.{tag}",
                    tag,
                    "A column declassifies only a tag its column lineage brings "
                    "to it from an upstream column; a column mb check cannot "
                    "trace may declassify any tag upstream of its model.",
                    f"Remove {tag} from meta.declassify on {column.address}.",
                )
                continue
            yield _finding(
                root,
                column.file,
                column.line,
                codes.POLICY_TAGS_DECLASSIFIED,
                f"{column.address} declassifies {tag}: {reason}",
                f"{where}.{tag}",
                reason,
                "Listed for review; a declassification does not fail the check. "
                "The column does not carry the tag, so masking leaves it clear.",
                "None needed.",
            )


def _needed(lineage: Lineage | None, column: DbtColumn) -> set[str]:
    """The tags a declared column's lineage brings to it."""
    if lineage is None:
        return set()
    return {
        tag
        for each in lineage.by_address(column.address)
        if each.owner.startswith(("model.", "seed.", "snapshot."))
        for tag in lineage.required.get(column_key(each.owner, each.name), {})
    }


def _unchanged(lineage: Lineage | None, column: DbtColumn) -> set[str]:
    """The tags a declared column declassifies while passing them through."""
    if lineage is None:
        return set()
    return {
        tag
        for each in lineage.by_address(column.address)
        for tag in lineage.declassify_unchanged.get(
            column_key(each.owner, each.name), {}
        )
    }


# `mb check` traces the SQL dbt compiles on its DuckDB dev profile.
COMPILED_DIALECT = "duckdb"


class _Compiled:
    """The manifest `dbt compile` writes for a project on the dev profile,
    offline, compiled once and only when a finding needs it. An incremental
    model also holds the SQL a deployment's later runs compile, which reads its
    own table; `unread` names each whose later-run SQL no compile without a
    warehouse can give."""

    def __init__(self, root: Path) -> None:
        self.root = root
        self._manifest: dict[str, Any] | None = None
        self.unread: list[str] = []

    def manifest(self) -> dict[str, Any]:
        if self._manifest is None:
            from metrics_book.dbt_rules.dialect import add_later_runs, offline_compile
            from metrics_book.dbt_rules.harness import dev_harness

            with dev_harness(self.root / "transform") as harness:
                compiled = offline_compile(harness, check=False)
                if compiled.returncode:
                    raise ProjectError(
                        "dbt compile failed, so mb check cannot trace which "
                        "columns carry a policy tag",
                        field="transform",
                        value=compiled.returncode,
                        suggestion="Fix the error dbt compile reports, then rerun "
                        "mb check.",
                    )
                text = (harness.target / "manifest.json").read_text()
                manifest: dict[str, Any] = json.loads(text)
                self.unread = add_later_runs(harness, manifest)
            self._manifest = manifest
        return self._manifest


LINEAGE_RULE = (
    "A column whose lineage reaches a column carrying a tag carries the "
    "tag too or declassifies it with a reason; a column mb check cannot "
    "trace takes every tag upstream of its model. At runtime only "
    "declared tags are masked."
)
SOURCE_COLUMN_RULE = (
    "In a project that tags a column, each source column a model reads is "
    "declared in YAML, where a person decides whether it needs a policy tag. "
    "dlt's own columns (_dlt_id, _dlt_load_id and the like) need none."
)
PACKAGE_HOOK_RULE = (
    "A dbt package's pre-hook, post-hook or on-run hook may write any value "
    "into any relation, so it runs only when the core's allowlist names the "
    "package at the revision the lock pins and the hook's exact text; any "
    "other makes every project model untraced."
)


def package_hook_suggestion(hook: PackageHook) -> str:
    allowed = [
        f"{name} at {revision} ({entry.version})"
        for (name, revision), entry in PACKAGE_HOOKS.items()
        if name == hook.package
    ]
    if allowed:
        return (
            f"Pin {' or '.join(allowed)} with mb packages lock, remove any "
            f"hook the project adds to {hook.package}'s models, and remove any "
            f"dispatch: entry or macro that overrides one {hook.package}'s hooks "
            "call, such as default__get_node_values or statement, then rerun "
            "mb check."
        )
    return (
        f"Remove package {hook.package}, or the hook from {hook.node}, then rerun "
        "mb check; a package's hooks are allowed only when the core lists them."
    )


UPSTREAM_RULE = (
    "A tag on a model column is on every column it passes through "
    "unchanged or renamed too, so an upstream preview never shows what "
    "the column masks."
)


def lineage_findings(
    root: Path, lineage: Lineage, columns: list[DbtColumn]
) -> Iterator[Finding]:
    """`policy_tags.lineage_untagged` for each gap the guard finds and
    `policy_tags.upstream_untagged` for each tag that must also be on a column
    passed through, and `policy_tags.source_column_undeclared` for each source
    column a model reads that no YAML declares."""
    declared = {column.address: column for column in columns}
    files = {column.owner: column.file for column in columns if column.kind == "model"}
    for hook in lineage.package_hooks:
        yield _finding(
            root,
            PACKAGE_LOCK,
            None,
            codes.POLICY_TAGS_PACKAGE_HOOK,
            f"{hook.reason()}, which mb check cannot trace",
            f"{PACKAGE_LOCK}:{hook.package}",
            f"{hook.node}.{hook.key}",
            PACKAGE_HOOK_RULE,
            package_hook_suggestion(hook),
        )
    for gap in lineage.gaps:
        column = gap.column
        written = declared.get(column.address) if column.declared else None
        file = written.file if written else files.get(column.file_owner, "transform")
        line = written.line if written else None
        unchanged = lineage.declassify_unchanged.get(
            column_key(column.owner, column.name), {}
        )
        if gap.tag in unchanged:
            what, rule, suggestion = declassify_unchanged_text(gap, unchanged[gap.tag])
            yield _finding(
                root,
                file,
                line,
                codes.POLICY_TAGS_DECLASSIFY_UNCHANGED,
                what,
                f"{file}:{column.address}.meta.declassify.{gap.tag}",
                gap.tag,
                rule,
                suggestion,
            )
            continue
        what, suggestion = gap_text(gap)
        yield _finding(
            root,
            file,
            written.line if written else None,
            codes.POLICY_TAGS_LINEAGE_UNTAGGED,
            what,
            f"{file}:{column.address}.meta.policy_tags",
            gap.tag,
            LINEAGE_RULE,
            suggestion,
        )
    for upward in lineage.upward:
        column = upward.column
        written = declared.get(column.address)
        file = written.file if written else files.get(column.file_owner, "transform")
        what, suggestion = upward_text(upward)
        yield _finding(
            root,
            file,
            written.line if written else None,
            codes.POLICY_TAGS_UPSTREAM_UNTAGGED,
            what,
            f"{file}:{column.address}.meta.policy_tags",
            upward.parent,
            UPSTREAM_RULE,
            suggestion,
        )
    tables = {column.owner: column.file for column in columns}
    for read in lineage.undeclared:
        # The file that declares the table's other columns, else the table.
        file = tables.get(
            lineage.names[read.source],
            f"transform/{read.file}" if read.file else "transform",
        )
        what, suggestion = undeclared_text(read)
        yield _finding(
            root,
            file,
            None,
            codes.POLICY_TAGS_SOURCE_COLUMN_UNDECLARED,
            what,
            f"{file}:{read.address}",
            read.name,
            SOURCE_COLUMN_RULE,
            suggestion,
        )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("paths", nargs="+", type=Path)
    paths = parser.parse_args().paths
    refused = False
    for root in dict.fromkeys(
        root for path in paths if (root := project_of(path.absolute()))
    ):
        try:
            for finding in findings(root):
                print(json.dumps(finding))
                refused |= finding["code"] != codes.POLICY_TAGS_DECLASSIFIED and (
                    finding.get("severity") != "warning"
                )
        except (ProjectError, OSError, ValueError) as error:
            print(
                json.dumps(
                    _finding(
                        root,
                        POLICY_TAGS_FILE,
                        None,
                        codes.PROJECT_UNUSABLE,
                        str(error),
                        "project",
                        str(root),
                        str(error),
                        "Fix the project file named by the rule.",
                    )
                )
            )
            refused = True
    sys.stdout.flush()
    return int(refused)


register(
    Check(
        "policy_tags",
        "access",
        words("{python} -m metrics_book.checks.policy_tags {files}"),
        lambda path: project_of(path) is not None,
        resources=frozenset({"dbt-packages"}),
        # It runs dbt compile, so it waits for the groups check like every check
        # that runs dbt: dbt's own error on an undefined group never comes first.
        after=frozenset({"domains_groups"}),
    )
)

if __name__ == "__main__":
    raise SystemExit(main())
