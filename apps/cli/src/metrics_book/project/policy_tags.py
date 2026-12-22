"""Column policy tags: access/policy_tags.yml, and where a project applies them.

A tag is a project's own: `access/policy_tags.yml` declares each one with what
an agent needs to apply it (docs/specs/2026-11-28-column-policy-tags-and-masking.md,
decision 2). dbt columns carry tags in `meta.policy_tags`, drop one their
lineage brings with `meta.declassify`, and `meta.pii: true` is shorthand for
`pii` in a project that declares it. An AML dimension or measure adds tags with
`@tag('policy:<tag>')`. The catalog job, `mb check` and `mb tags` read them all
through this module.
"""

import os
import re
from collections.abc import Collection, Iterable, Iterator, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

import yaml

from metrics_book.project import ProjectError, parse_yaml, validate

POLICY_TAGS_FILE = "access/policy_tags.yml"
TAG_NAME = re.compile(r"[a-z][a-z0-9_]{0,62}")
REQUIRED = ("description", "applies_when", "examples", "mask", "aggregates")
OPTIONAL = ("not_examples", "owner")
AML_PREFIX = "policy:"
PII = "pii"
YAML_SUFFIXES = (".yml", ".yaml")
SKIPPED_FOLDERS = frozenset({"dbt_packages", "target", "logs", "node_modules"})


@dataclass(frozen=True)
class PolicyTag:
    name: str
    description: str
    applies_when: str
    examples: tuple[str, ...]
    # sha256 | sha256_number | round | null | constant | deny | last4 | year
    mask: str
    # allowed | count_only | deny; always deny when the mask is deny.
    aggregates: str
    not_examples: tuple[str, ...] = ()
    owner: str | None = None
    # The step `round` rounds down to, an integer above 0; None for any other mask.
    round_step: int | None = None

    def published(self) -> dict[str, object]:
        """The tag as the catalog publishes it: every field, absent ones empty,
        and `round_step` only for the `round` mask."""
        published: dict[str, object] = {
            "name": self.name,
            "description": self.description,
            "applies_when": self.applies_when,
            "examples": list(self.examples),
            "not_examples": list(self.not_examples),
            "owner": self.owner,
            "mask": self.mask,
            "aggregates": self.aggregates,
        }
        if self.mask == "round":
            published["round_step"] = self.round_step
        return published


def mask_name(written: object) -> str:
    """A mask's name as `policy_tags.yml` writes it: `mask: sha256`, `mask: null`
    (YAML's null or the word) or `mask: {round: {step: 10000}}`."""
    if written is None:
        return "null"
    if isinstance(written, dict) and "round" in written:
        return "round"
    return str(written)


def round_step(written: object) -> int | None:
    """The step of a `mask: {round: {step: <n>}}`, or None for any other mask."""
    if isinstance(written, dict) and isinstance(written.get("round"), dict):
        step = written["round"].get("step")
        return step if isinstance(step, int) and not isinstance(step, bool) else None
    return None


def read_document(root: Path) -> object | None:
    """access/policy_tags.yml as YAML, or None when the project has none."""
    path = root / POLICY_TAGS_FILE
    if path.is_symlink():
        raise ProjectError(
            f"{POLICY_TAGS_FILE}: a regular file without links is required",
            field=POLICY_TAGS_FILE,
            value="symlink",
            suggestion=f"Replace the link with a regular {POLICY_TAGS_FILE}.",
        )
    if not path.is_file():
        return None
    document: object = parse_yaml(POLICY_TAGS_FILE, path.read_text(newline=""))
    return document


def load_policy_tags(root: Path) -> dict[str, PolicyTag]:
    """Every tag the project declares, by name; {} when it declares none.

    A file that breaks its schema raises ProjectError naming the key.
    """
    document = read_document(root)
    if document is None:
        return {}
    validate(POLICY_TAGS_FILE, document, "policy_tags")
    assert isinstance(document, dict)
    return {
        name: PolicyTag(
            name=name,
            description=spec["description"].strip(),
            applies_when=spec["applies_when"].strip(),
            examples=tuple(spec["examples"]),
            mask=mask_name(spec["mask"]),
            aggregates=spec["aggregates"],
            not_examples=tuple(spec.get("not_examples", ())),
            owner=spec.get("owner"),
            round_step=round_step(spec["mask"]),
        )
        for name, spec in sorted(document["tags"].items())
    }


def column_meta(column: Mapping[str, Any]) -> dict[str, Any]:
    """A dbt column's meta as dbt merges it: `config.meta` over `meta`."""
    meta = column.get("meta")
    config = column.get("config")
    merged: dict[str, Any] = dict(meta) if isinstance(meta, dict) else {}
    if isinstance(config, dict) and isinstance(config.get("meta"), dict):
        merged.update(config["meta"])
    return merged


def meta_tags(meta: Mapping[str, Any], declared: Collection[str]) -> tuple[str, ...]:
    """The tags a column's meta names directly, sorted and unique.

    `pii: true` counts as `pii` only where the project declares `pii`. A name
    that is not text is kept as its text, so `mb check` can refuse it.
    """
    tags: set[str] = set()
    named = meta.get("policy_tags")
    if isinstance(named, list):
        tags.update(str(tag) for tag in named)
    elif named is not None:
        tags.add(str(named))
    if meta.get(PII) is True and PII in declared:
        tags.add(PII)
    return tuple(sorted(tags))


def meta_declassify(meta: Mapping[str, Any]) -> dict[str, object]:
    """`meta.declassify` as written: tag to reason. `mb check` refuses a bad one."""
    declassify = meta.get("declassify")
    if isinstance(declassify, dict):
        return {str(tag): reason for tag, reason in declassify.items()}
    return {} if declassify is None else {"": declassify}


def aml_tags(tags: Iterable[str]) -> tuple[str, ...]:
    """The policy tags among an AML field's `@tag` values, sorted and unique."""
    return tuple(
        sorted(
            {tag.removeprefix(AML_PREFIX) for tag in tags if tag.startswith(AML_PREFIX)}
        )
    )


# The catalog sync reads types with these too, so a mask fits alike there.
TEXT = re.compile(r"(text|string|varchar|char|character|nvarchar|nchar|bpchar)\b")
# Some warehouses write timestamp_ntz, _ltz and _tz; SQL Server datetime2 and
# datetimeoffset.
TEMPORAL = re.compile(
    r"(date|datetime|datetime2|datetimeoffset|timestamp|timestamptz|"
    r"timestamp_(s|ms|ns|ntz|ltz|tz))\b"
)
NUMBER = re.compile(
    r"(number|numeric|decimal|bignumeric|bigdecimal|int|integer|bigint|smallint|"
    r"tinyint|hugeint|uhugeint|ubigint|uinteger|usmallint|utinyint|int\d+|uint\d+|"
    r"float\d*|double|real|money|wei)\b"
)
# `INTEGER[]`, `DATE[3]`, `ARRAY<INT64>`, Postgres's `ARRAY`, `LIST(...)`.
ARRAY = re.compile(r"(array|list)\b|[^\[]*\[")
# The type each mask needs, in words; a mask missing here fits any type.
NEEDS = {
    "sha256_number": ("a number", NUMBER),
    "round": ("a number", NUMBER),
    "last4": ("text", TEXT),
    "year": ("a date or timestamp", TEMPORAL),
}


def mask_fits(mask: object, data_type: str | None) -> bool | None:
    """Whether a mask, as written or by name, fits a column type: True, False,
    or None when the type is unknown. `sha256_number` and `round` need a number,
    `last4` text and `year` a date or timestamp; the others fit any type. An
    array (`INTEGER[]`, `ARRAY<INT64>`) fits only those others."""
    need = NEEDS.get(mask_name(mask))
    if need is None:
        return True
    if not data_type:
        return None
    lowered = data_type.strip().lower()
    return not ARRAY.match(lowered) and bool(need[1].match(lowered))


Kind = Literal["model", "source", "seed", "snapshot"]
# The dbt_project.yml keys naming where dbt reads YAML, each with its default.
PATHS = {
    "model-paths": "models",
    "seed-paths": "seeds",
    "snapshot-paths": "snapshots",
}
# The top-level keys of a dbt properties file whose entries carry columns.
OWNERS: dict[str, Kind] = {"models": "model", "seeds": "seed", "snapshots": "snapshot"}


@dataclass(frozen=True)
class DbtColumn:
    """A column a project's dbt YAML declares, on a model, seed, snapshot or
    source table."""

    kind: Kind
    # A model's, seed's or snapshot's name, or `<source>.<table>` for a source table.
    owner: str
    name: str
    file: str
    line: int
    data_type: str | None
    description: str | None
    meta: Mapping[str, Any] = field(default_factory=dict)
    # Its data tests as written, one entry each.
    tests: tuple[Any, ...] = ()

    @property
    def address(self) -> str:
        return f"{self.owner}.{self.name}"


@dataclass(frozen=True)
class DbtOwner:
    """A model, seed, snapshot or source table a project's dbt YAML declares."""

    kind: Kind
    owner: str
    file: str


def dbt_yaml_files(root: Path) -> list[Path]:
    """The YAML files under the project's dbt model, seed and snapshot paths, in
    path order."""
    transform = root / "transform"
    folders = list(PATHS.values())
    project = transform / "dbt_project.yml"
    if project.is_file():
        try:
            document = parse_yaml("transform/dbt_project.yml", project.read_text())
        except ProjectError:
            document = None
        if isinstance(document, dict):
            folders = []
            for key, default in PATHS.items():
                paths = document.get(key, [default])
                if isinstance(paths, list) and all(isinstance(p, str) for p in paths):
                    folders.extend(paths)
                else:
                    folders.append(default)
    found: set[Path] = set()
    for folder in dict.fromkeys(folders):
        base = transform / folder
        if not base.is_dir() or base.is_symlink():
            continue
        for directory, names, files in os.walk(base):
            names[:] = sorted(
                name
                for name in names
                if name not in SKIPPED_FOLDERS
                and not Path(directory, name).is_symlink()
            )
            found.update(
                Path(directory, name)
                for name in sorted(files)
                if name.endswith(YAML_SUFFIXES)
                and not Path(directory, name).is_symlink()
            )
    return sorted(found)


def dbt_columns(root: Path) -> tuple[list[DbtColumn], list[DbtOwner]]:
    """Every column the project's dbt YAML declares, and every model, seed,
    snapshot or source table, with the file each is in."""
    columns: list[DbtColumn] = []
    owners: list[DbtOwner] = []
    for path in dbt_yaml_files(root):
        relative = path.relative_to(root).as_posix()
        document = read_dbt_yaml(relative, path.read_text(newline=""))
        if not isinstance(document, dict):
            continue
        for kind, owner, entries in _owners(document):
            owners.append(DbtOwner(kind, owner, relative))
            for entry in entries:
                if not isinstance(entry, dict) or not isinstance(
                    entry.get("name"), str
                ):
                    continue
                data_type = entry.get("data_type")
                description = entry.get("description")
                columns.append(
                    DbtColumn(
                        kind,
                        owner,
                        entry["name"],
                        relative,
                        getattr(entry, "line", 0),
                        data_type if isinstance(data_type, str) else None,
                        description if isinstance(description, str) else None,
                        column_meta(entry),
                        tuple(entry.get("data_tests") or entry.get("tests") or ()),
                    )
                )
    return columns, owners


class _Located(dict[Any, Any]):
    """A mapping read from YAML, with the line it starts on."""

    line = 0


class _LineLoader(yaml.SafeLoader):
    """yaml.SafeLoader that records the line each mapping starts on."""


def _located(loader: yaml.SafeLoader, node: yaml.MappingNode) -> Iterator[_Located]:
    mapping = _Located()
    mapping.line = node.start_mark.line + 1
    yield mapping
    mapping.update(loader.construct_mapping(node))


_LineLoader.add_constructor("tag:yaml.org,2002:map", _located)


def read_dbt_yaml(relative: str, text: str) -> object:
    """A dbt YAML file as dbt reads it: anchors and merge keys included. Each
    mapping carries the line it starts on as `.line`."""
    try:
        # _LineLoader is a SafeLoader: it builds plain data, never objects.
        return yaml.load(text, Loader=_LineLoader)
    except yaml.MarkedYAMLError as error:
        mark = error.problem_mark
        where = f"{relative}: line {mark.line + 1}" if mark else relative
        raise ProjectError(f"{where}: {error.problem}", field=relative) from error
    except (yaml.YAMLError, RecursionError, ValueError) as error:
        raise ProjectError(f"{relative}: {error}", field=relative) from error


def _owners(document: Mapping[str, Any]) -> Iterator[tuple[Kind, str, list[object]]]:
    for key, kind in OWNERS.items():
        entries = document.get(key)
        for entry in entries if isinstance(entries, list) else []:
            if isinstance(entry, dict) and isinstance(entry.get("name"), str):
                columns = entry.get("columns")
                yield (
                    kind,
                    entry["name"],
                    columns if isinstance(columns, list) else [],
                )
    sources = document.get("sources")
    if isinstance(sources, list):
        for source in sources:
            if not isinstance(source, dict) or not isinstance(source.get("name"), str):
                continue
            tables = source.get("tables")
            for table in tables if isinstance(tables, list) else []:
                if isinstance(table, dict) and isinstance(table.get("name"), str):
                    columns = table.get("columns")
                    yield (
                        "source",
                        f"{source['name']}.{table['name']}",
                        columns if isinstance(columns, list) else [],
                    )
