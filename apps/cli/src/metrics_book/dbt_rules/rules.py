"""The rules, over a dbt manifest.json or a catalog.json.

They hold the project's own models only, a template's copied in among them: a
template's models are the project's. A package from the hub has models called `fct_`
and `int_` that carry none of our tests.

Contracts need no comparison with the catalog's types: dbt-duckdb
enforces a mart's contract as the model builds (docs/design/ecommerce_marts.md).
"""

import re
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any

import yaml

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.dbt_rules.adapter_traits import lake_marts
from metrics_book.dbt_rules.projects import conventions_root
from metrics_book.marts import MartLayout
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.project.cloud_types import (
    LAKE_TYPES,
    cast_advice,
    copied_types,
    lake_type,
)
from metrics_book.project.profile_settings import (
    column_profile,
    model_setting_problems,
    tested_profile_roles,
)

Document = dict[str, Any]

LAYERS = ("staging", "intermediate", "marts")
# Only intermediate models may sit deeper, in a subfolder with a number in its name
# that shows the order of steps (docs/standards/sql.md, File names).
NUMBERED_SUBFOLDERS_IN = "intermediate"
# A mart outside any package sits in <models>/marts/, named without a package
# (docs/standards/sql.md, File names).
MARTS_OUTSIDE_PACKAGES = "marts"
# A template's models are copied to <models>/templates/<id>/, below which they sit
# in the same folders as the organisation's own (docs/decisions/templates.md).
TEMPLATES_FOLDER = "templates"
LAYOUT_RULE = "docs/standards/sql.md, Packages"
NO_LOGIC_TAG = "no_logic"
# Postgres cuts identifiers at 63, and a dbt unit test names each input it is given
# `__dbt__cte__<name>`, 12 characters more.
MAX_RELATION_NAME = 51
# Postgres cuts an identifier at 63 bytes, not characters, and dbt names a unit test's
# relation, a model's relation and every column after what the yml says.
MAX_IDENTIFIER_BYTES = 63
# A model keeps one name: its relation is its name (docs/standards/sql.md).
ALIAS_RULE = "models.one_name"
SNAKE_CASE = re.compile(r"[a-z][a-z0-9]*(_[a-z0-9]+)*")
MODEL_NAME = re.compile(r"[a-z][a-z0-9_]*")
BOOLEAN_TYPES = frozenset({"boolean", "bool"})


def model_layer(fqn: Sequence[str]) -> str | None:
    return next((part for part in fqn[1:-1] if part in LAYERS), None)


@dataclass(frozen=True)
class Failure:
    file: str
    subject: str
    message: str
    rule_id: str | None = None
    # Set when an agent can match the failure by a code.
    refusal: Refusal | None = None

    def __str__(self) -> str:
        return f"{self.file}: {self.subject}: {self.message}"


def manifest_failures(
    manifest: Document,
    root: Path,
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    excepted_models: frozenset[str] = frozenset(),
    exceptions: Exceptions | None = None,
) -> list[Failure]:
    """What a parsed project breaks, with file paths under root."""
    project = conventions_root(root)
    # The rules harness always parses with a duckdb profile, so the project's
    # own stack.yml names the warehouse its models are built on.
    adapter = _warehouse(project) or manifest["metadata"].get("adapter_type")
    exceptions = exceptions or Exceptions()
    failures: list[Failure] = []
    tested = tested_profile_roles(
        manifest, {node["unique_id"] for node in own_models(manifest)}
    )
    for node in own_models(manifest):
        style = model_style(node, root, project, conventions, default_style)
        model_exceptions = (
            Exceptions()
            if _is_default(node, root, project, default_style)
            else exceptions
        )
        excepted = model_exceptions is exceptions and (
            node["name"] in excepted_models
            or bool(exceptions.rules(node["name"], ("models.prefixes",)))
        )
        layout = _layout_failures(node, root, conventions=style, excepted=excepted)
        if excepted:
            normal_layout = _layout_failures(node, root, conventions=style)
            if any(f.rule_id == "models.prefixes" for f in normal_layout) or (
                normal_layout and not layout
            ):
                exceptions.waives("models.prefixes", node["name"])
        failures.extend(
            (
                *_unit_test_failures(
                    node, manifest, root, conventions=style, excepted=excepted
                ),
                *_column_failures(
                    node, root, conventions=style, exceptions=model_exceptions
                ),
                *_contract_failures(node, root, conventions=style, excepted=excepted),
                *_copy_type_failures(node, adapter, root),
                *_date_order_failures(
                    node,
                    root,
                    adapter=adapter,
                    conventions=style,
                    exceptions=model_exceptions,
                ),
                *_relation_name_failures(node, root),
                *_alias_failures(node, root),
                *_partition_failures(node, adapter, root),
                *_partition_mapping_failures(node, adapter, root),
                *_mart_materialization_failures(node, root),
                *_profile_setting_failures(
                    node, tested.get(node["unique_id"], {}), root
                ),
                *layout,
            )
        )
    failures.extend(_identifier_length_failures(manifest, root))
    failures.extend(_lake_option_failures(manifest, root))
    return sorted(failures, key=lambda failure: (failure.file, failure.subject))


def _warehouse(project: Path) -> str | None:
    """The warehouse type the project's stack.yml names, if it names one."""
    try:
        stack = yaml.safe_load((project / "stack.yml").read_text())
    except (OSError, UnicodeError, yaml.YAMLError):
        return None
    warehouse = stack.get("warehouse") if isinstance(stack, dict) else None
    kind = warehouse.get("type") if isinstance(warehouse, dict) else None
    return kind if isinstance(kind, str) else None


def catalog_failures(
    manifest: Document,
    catalog: Document,
    root: Path,
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    excepted_models: frozenset[str] = frozenset(),
    exceptions: Exceptions | None = None,
) -> list[Failure]:
    """The column rules over the columns a build made, declared in yml or not."""
    project = conventions_root(root)
    exceptions = exceptions or Exceptions()
    models = {node["unique_id"]: node for node in own_models(manifest)}
    failures = [
        Failure(
            _file(models[unique_id], root),
            f"{models[unique_id]['name']}.{column['name']}",
            f"the built column {problem[0]}; rename it in the model's SQL",
            problem[1],
        )
        for unique_id, built in catalog["nodes"].items()
        if unique_id in models
        for style in (
            model_style(models[unique_id], root, project, conventions, default_style),
        )
        for column in built["columns"].values()
        if (
            problem := column_problem(
                column["name"],
                column["type"],
                conventions=style,
            )
        )
        and (
            _is_default(models[unique_id], root, project, default_style)
            or not exceptions.waives(
                problem[1], f"{models[unique_id]['name']}.{column['name']}"
            )
        )
    ]
    return sorted(failures, key=lambda failure: (failure.file, failure.subject))


def model_style(
    node: Document,
    root: Path,
    project: Path,
    conventions: Conventions,
    default_style: frozenset[str],
) -> Conventions:
    return DEFAULTS if _is_default(node, root, project, default_style) else conventions


def _is_default(
    node: Document, root: Path, project: Path, default_style: frozenset[str]
) -> bool:
    source = (root / node["original_file_path"]).relative_to(project).as_posix()
    return source in default_style


def own_models(manifest: Document) -> Iterator[Document]:
    project = manifest["metadata"]["project_name"]
    for node in manifest["nodes"].values():
        if node["resource_type"] == "model" and node["package_name"] == project:
            yield node


def column_problem(
    name: str, data_type: str | None, *, conventions: Conventions = DEFAULTS
) -> tuple[str, str | None] | None:
    """What is wrong with a column's name given its type, or None if nothing is."""
    if not SNAKE_CASE.fullmatch(name):
        return f"{name} is not lowercase snake_case", None
    kind = (data_type or "").lower().split("(")[0].strip()
    if (
        "columns.boolean_prefixes" not in conventions.off
        and kind in BOOLEAN_TYPES
        and not name.startswith(conventions.boolean_prefixes)
    ):
        return (
            f"{name} is a boolean, so its name starts with "
            f"{' or '.join(conventions.boolean_prefixes)}",
            "columns.boolean_prefixes",
        )
    if (
        "columns.timestamp_suffix" not in conventions.off
        and kind.startswith("timestamp")
        and not name.endswith(conventions.timestamp_suffix)
    ):
        return (
            f"{name} is a timestamp, so its name ends with "
            f"{conventions.timestamp_suffix}",
            "columns.timestamp_suffix",
        )
    if (
        "columns.date_suffix" not in conventions.off
        and kind == "date"
        and not name.endswith(conventions.date_suffix)
    ):
        return (
            f"{name} is a date, so its name ends with {conventions.date_suffix}",
            "columns.date_suffix",
        )
    return None


def _file(node: Document, root: Path) -> str:
    """The yml that declares the model, or its SQL file when no yml does."""
    declared_in: str | None = node.get("patch_path")
    relative = (
        declared_in.split("://", 1)[1] if declared_in else node["original_file_path"]
    )
    return (root / relative).as_posix()


def _unit_test_failures(
    node: Document,
    manifest: Document,
    root: Path,
    *,
    conventions: Conventions = DEFAULTS,
    excepted: bool = False,
) -> list[Failure]:
    name = node["name"]
    tested = {
        (test["package_name"], test["model"])
        for test in manifest["unit_tests"].values()
    }
    if (
        not (
            name.startswith(conventions.unit_tested_prefixes)
            or (
                excepted
                and _folder_layer(_model_folders(node)[1])
                in (NUMBERED_SUBFOLDERS_IN, MARTS_OUTSIDE_PACKAGES)
            )
        )
        or NO_LOGIC_TAG in node["tags"]
        or (node["package_name"], name) in tested
    ):
        return []
    return [
        Failure(
            _file(node, root),
            name,
            f"has no dbt unit test and is not tagged {NO_LOGIC_TAG}; add a "
            f"unit_tests entry with `model: {name}` to the yml beside it, or "
            f"tag the model {NO_LOGIC_TAG} if it only selects and renames",
        )
    ]


def _column_failures(
    node: Document,
    root: Path,
    *,
    conventions: Conventions = DEFAULTS,
    exceptions: Exceptions,
) -> list[Failure]:
    return [
        Failure(
            _file(node, root),
            f"{node['name']}.{column['name']}",
            f"{problem[0]}; rename it",
            problem[1],
        )
        for column in node["columns"].values()
        if (
            problem := column_problem(
                column["name"],
                column["data_type"],
                conventions=conventions,
            )
        )
        and not exceptions.waives(problem[1], f"{node['name']}.{column['name']}")
    ]


def _contract_failures(
    node: Document,
    root: Path,
    *,
    conventions: Conventions = DEFAULTS,
    excepted: bool = False,
) -> list[Failure]:
    if not (
        node["name"].startswith(conventions.mart_prefixes)
        or (
            excepted
            and _folder_layer(_model_folders(node)[1]) == MARTS_OUTSIDE_PACKAGES
        )
    ):
        return []
    file = _file(node, root)
    failures = []
    if not node["contract"]["enforced"]:
        failures.append(
            Failure(
                file,
                node["name"],
                "is a mart without an enforced contract; set "
                "`config: {contract: {enforced: true}}` in its yml",
            )
        )
    failures.extend(
        Failure(
            file,
            f"{node['name']}.{column['name']}",
            "has no data_type; a mart's contract declares every column's type",
        )
        for column in node["columns"].values()
        if not column["data_type"]
    )
    return failures


COPY_TYPE_RULE = (
    f"The copy into DuckDB takes {', '.join(LAKE_TYPES)} and an ARRAY of one of these."
)


def _copy_type_failures(
    node: Document, adapter: str | None, root: Path
) -> list[Failure]:
    """The declared types of a mart built in the cloud that the copy would refuse,
    found before a run spends anything."""
    if not copied_types(adapter) or model_layer(node["fqn"]) != "marts":
        return []
    columns = {column["name"]: column for column in node["columns"].values()}
    refused: dict[str, str] = {}
    for name, column in columns.items():
        parent, nested, _ = name.partition(".")
        declared = column["data_type"]
        if nested:
            # A nested field makes its parent a STRUCT, declared or not.
            if not columns.get(parent, {}).get("data_type"):
                refused[parent] = "STRUCT"
        elif declared and lake_type(declared) is None:
            refused[name] = declared
    failures = []
    for name, declared in refused.items():
        subject = f"{node['name']}.{name}"
        suggestion = cast_advice(name, declared)
        failures.append(
            Failure(
                _file(node, root),
                subject,
                f"is {declared}, which the copy into DuckDB cannot take; {suggestion}",
                codes.COPY_TYPE_REFUSED,
                Refusal(
                    codes.COPY_TYPE_REFUSED,
                    subject,
                    declared,
                    COPY_TYPE_RULE,
                    suggestion,
                ),
            )
        )
    return failures


DATE_ORDER_RULE = "models.date_ordered_prefixes"
ORDERED_TAIL = re.compile(r"\border\s+by\b", re.IGNORECASE)
FINAL_SELECT = re.compile(r"\bselect\b", re.IGNORECASE)
COMMENTS = re.compile(r"\{#.*?#\}|/\*.*?\*/|--[^\n]*", re.DOTALL)
JINJA = re.compile(r"\{\{.*?\}\}|\{%.*?%\}", re.DOTALL)
# The e-commerce template's macro that writes the order by on each warehouse.
ORDER_MACRO = re.compile(r"^\{\{-?\s*order_by_date\s*\(")


def _date_order_failures(
    node: Document,
    root: Path,
    *,
    adapter: str | None = None,
    conventions: Conventions = DEFAULTS,
    exceptions: Exceptions | None = None,
) -> list[Failure]:
    """A fact mart is ordered by its date, so DuckDB can skip the rows a date window
    misses (docs/standards/performance.md, Storage). `sorted_by` orders it on every
    warehouse. Where dbt builds in the lake a final `order by` does too. The copy
    from a cloud warehouse reads no order, and sorts by the partition or the cluster
    columns where `sorted_by` names none."""
    config = node.get("config", {})
    copied = adapter is not None and not lake_marts(adapter)
    if (
        DATE_ORDER_RULE in conventions.off
        or not node["name"].startswith(conventions.date_ordered_prefixes)
        or not node["original_file_path"].endswith(".sql")
        # A view or an ephemeral model stores no rows to order.
        or config.get("materialized") in ("view", "ephemeral")
        # A manifest without the model's code says nothing about its order.
        or not isinstance(node.get("raw_code"), str)
        # DuckLake keeps the order `sorted_by` names, on insert and on merge.
        or config.get("sorted_by")
        or (
            (config.get("partition_by") or config.get("cluster_by"))
            if copied
            else _final_select_is_ordered(node["raw_code"])
        )
        or (exceptions is not None and exceptions.waives(DATE_ORDER_RULE, node["name"]))
    ):
        return []
    return [
        Failure(
            (root / node["original_file_path"]).as_posix(),
            node["name"],
            "ends unordered; set `sorted_by: <date>` in its config, or "
            + (
                "`partition_by` or `cluster_by` on it"
                if copied
                else "end its final select with `select * from final order by <date>`"
            )
            + ", where <date> is the column the semantic layer joins to the date "
            "dimension (docs/standards/performance.md, Storage)",
            DATE_ORDER_RULE,
        )
    ]


def layout_failures(
    manifest: Document,
    layouts: Mapping[str, MartLayout],
    root: Path,
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    exceptions: Exceptions | None = None,
) -> list[Failure]:
    """A fact mart a build wrote in more than one row group, with every date
    column's row group ranges overlapping: the rows reached the warehouse
    unsorted, whatever its SQL says (docs/standards/performance.md, Storage)."""
    project = conventions_root(root)
    exceptions = exceptions or Exceptions()
    failures = []
    for node in own_models(manifest):
        style = model_style(node, root, project, conventions, default_style)
        layout = layouts.get(node.get("alias") or node["name"])
        if (
            layout is None
            or DATE_ORDER_RULE in style.off
            or not node["name"].startswith(style.date_ordered_prefixes)
            or layout.row_groups < 2
            or not layout.dates
            or layout.sorted_by is not None
            or (
                not _is_default(node, root, project, default_style)
                and exceptions.waives(DATE_ORDER_RULE, node["name"])
            )
        ):
            continue
        closest = min(layout.dates, key=lambda date: date.overlapping_row_groups)
        failures.append(
            Failure(
                (root / node["original_file_path"]).as_posix(),
                node["name"],
                f"was built as {layout.rows} rows in {layout.row_groups} row "
                "groups whose dates overlap in every date column "
                f"({closest.column}: {closest.overlapping_row_groups} of "
                f"{layout.row_groups - 1} row groups start before another ends, "
                "so a date filter reads every overlapping row group); set "
                "`sorted_by: <date>` in its config, or end its final select with "
                "`order by <date>`, last, so nothing reorders the rows after it "
                "(docs/standards/performance.md, Storage)",
                DATE_ORDER_RULE,
            )
        )
    return failures


FILE_COUNT_RULE = "marts.max_files"
FILE_SIZE_RULE = "marts.min_median_file_bytes"


def file_layout_failures(
    manifest: Document,
    layouts: Mapping[str, MartLayout],
    root: Path,
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    exceptions: Exceptions | None = None,
) -> list[Failure]:
    """A mart whose lake files are too many, or too small once there are more
    than a few: a view reads every file's footer, so the file count is its read
    cost (docs/standards/performance.md, Storage: file count is read cost)."""
    project = conventions_root(root)
    exceptions = exceptions or Exceptions()
    failures = []
    for node in own_models(manifest):
        style = model_style(node, root, project, conventions, default_style)
        layout = layouts.get(node.get("alias") or node["name"])
        if layout is None:
            continue
        waivable = not _is_default(node, root, project, default_style)
        settings = (
            f"marts.max_files {style.max_files}, marts.min_median_file_bytes "
            f"{style.min_median_file_bytes} and marts.small_file_count "
            f"{style.small_file_count}"
        )
        measured = (
            f"was built as {layout.files} files with a median of "
            f"{layout.median_file_bytes} bytes ({settings})"
        )
        coarser = "partition by a coarser grain (the month of its date, or none)"
        source = "(docs/standards/performance.md, Storage: file count is read cost)"
        for rule, broken, fix in (
            (
                FILE_COUNT_RULE,
                FILE_COUNT_RULE not in style.off and layout.files > style.max_files,
                f"{coarser}, or raise marts.max_files in conventions.yml {source}",
            ),
            (
                FILE_SIZE_RULE,
                layout.files > style.small_file_count
                and layout.median_file_bytes < style.min_median_file_bytes,
                f"{coarser}, or in conventions.yml lower "
                "marts.min_median_file_bytes or raise marts.small_file_count "
                f"{source}",
            ),
        ):
            if broken and not (waivable and exceptions.waives(rule, node["name"])):
                failures.append(
                    Failure(
                        (root / node["original_file_path"]).as_posix(),
                        node["name"],
                        f"{measured}, over {rule}; {fix}",
                        rule,
                    )
                )
    return failures


def _partition_failures(
    node: Document, adapter: str | None, root: Path
) -> list[Failure]:
    """Only marts reach the lake, so a partition on any other model does
    nothing: its table stays in the build file."""
    config = node.get("config", {})
    keys = ["partitioned_by"]
    if lake_marts(adapter):
        # Where a mart is no lake table, dbt reads partition_by on any layer.
        keys.append("partition_by")
    key = next((key for key in keys if config.get(key)), None)
    if key is None or model_layer(node["fqn"]) == "marts":
        return []
    return [
        Failure(
            (root / node["original_file_path"]).as_posix(),
            node["name"],
            f"dbt_rules.partition_outside_marts: sets {key} outside marts/; only "
            "marts reach the lake, and partitioning a build-file table does "
            f"nothing; remove {key}, or move the model to marts/ "
            "(docs/standards/modeling.md, Incremental or full)",
            "dbt_rules.partition_outside_marts",
        )
    ]


PARTITION_MAPPING_RULE = "dbt_rules.partition_mapping"


def _partition_mapping_failures(
    node: Document, adapter: str | None, root: Path
) -> list[Failure]:
    """A cloud warehouse's `partition_by` is a mapping. dbt-duckdb takes names, and says
    so only when it builds the table: an incremental mart that is there already passes
    until its next full refresh."""
    config = node.get("config", {})
    # dbt-duckdb reads partition_by only where partitioned_by is empty.
    if (
        not lake_marts(adapter)
        or config.get("partitioned_by")
        or not isinstance(config.get("partition_by"), Mapping)
    ):
        return []
    return [
        Failure(
            (root / node["original_file_path"]).as_posix(),
            node["name"],
            f"{PARTITION_MAPPING_RULE}: partition_by is a mapping, which only a cloud "
            "warehouse takes; remove it, and on a large mart set `partitioned_by` to "
            "a list of columns or date parts (docs/standards/performance.md, Storage)",
            PARTITION_MAPPING_RULE,
        )
    ]


PROFILE_SETTING_RULE = "dbt_rules.profile_setting"


def _profile_setting_failures(
    node: Document, tested: Mapping[str, str], root: Path
) -> list[Failure]:
    """The values a run can only leave out and report."""
    found = [
        (node["name"], problem) for problem in model_setting_problems(_settings(node))
    ]
    model_pii = (node.get("meta") or {}).get("pii") is True
    found += [
        (f"{node['name']}.{name}", problem)
        for name, column in node.get("columns", {}).items()
        for problem in column_profile(
            column, tested.get(name), model_pii=model_pii
        ).problems
    ]
    return [
        Failure(
            _file(node, root),
            subject,
            f"{PROFILE_SETTING_RULE}: meta.metrics_book.{problem.key} is "
            f"{problem.value}; it {problem.rule} (docs/standards/sql.md, "
            "Column profiles in the catalog)",
            PROFILE_SETTING_RULE,
        )
        for subject, problem in found
    ]


def _settings(declared: Document) -> Mapping[str, object]:
    settings = (declared.get("meta") or {}).get("metrics_book")
    return settings if isinstance(settings, dict) else {}


MART_MATERIALIZATION_RULE = "dbt_rules.mart_materialization"
MART_MATERIALIZATIONS = ("table", "incremental")


def _mart_materialization_failures(node: Document, root: Path) -> list[Failure]:
    """A served mart is a table of the lake, which publish serves as files: a
    view or an ephemeral model leaves nothing to serve, and `external` is gone
    (docs/specs/2026-12-09-ducklake-marts.md, D8 and D13). DuckDB serves every
    project, so this holds wherever dbt builds."""
    materialized = node.get("config", {}).get("materialized")
    if (
        materialized in MART_MATERIALIZATIONS
        or model_layer(node.get("fqn", [])) != "marts"
    ):
        return []
    return [
        Failure(
            (root / node["original_file_path"]).as_posix(),
            node["name"],
            f"{MART_MATERIALIZATION_RULE}: materialized is {materialized!r}; a "
            "served mart is a table of the lake, built as `table` or "
            "`incremental`; set `materialized: table` in its config, or move the "
            "model out of marts/ (docs/standards/modeling.md, Incremental or full)",
            MART_MATERIALIZATION_RULE,
        )
    ]


LAKE_OPTION_RULE = "dbt_rules.lake_option"
LAKE_OPTION = re.compile(
    r"\bset_option\b|\bducklake_\w+|\battach\b|\bdetach\b"
    r"|\balter\s+table\b[^;]*?\bset\s*\(",
    re.IGNORECASE | re.DOTALL,
)
HOOK_KEYS = ("pre-hook", "post-hook", "pre_hook", "post_hook")


def _hook_sql(value: object) -> Iterator[str]:
    if isinstance(value, str):
        yield value
    elif isinstance(value, Mapping):
        yield from _hook_sql(value.get("sql"))
    elif isinstance(value, Sequence):
        for item in value:
            yield from _hook_sql(item)


def _lake_option_failures(manifest: Document, root: Path) -> Iterator[Failure]:
    """Project SQL that sets a lake option: the core sets them all, and a project
    sets only `partitioned_by` and `sorted_by` per mart. This is hygiene that
    gives an agent a clear refusal early; a project can get past it (a macro
    that builds the SQL), and the boundary is publish, which refuses by
    allowlist (docs/specs/2026-12-09-ducklake-marts.md, D17)."""
    project = manifest["metadata"]["project_name"]
    sources: list[tuple[str, str, str]] = []
    for node in manifest["nodes"].values():
        if node.get("package_name") != project:
            continue
        file = node.get("original_file_path") or "dbt_project.yml"
        name = node.get("name", file)
        if node["resource_type"] in ("model", "operation"):
            sources.append((file, name, node.get("raw_code") or ""))
        if node["resource_type"] == "model":
            config = node.get("config", {})
            sources.extend(
                (file, name, sql)
                for key in HOOK_KEYS
                for sql in _hook_sql(config.get(key))
            )
    sources.extend(
        (macro.get("original_file_path", "dbt_project.yml"), name, macro["macro_sql"])
        for macro in manifest.get("macros", {}).values()
        if macro.get("package_name") == project
        and isinstance(macro.get("macro_sql"), str)
        for name in (macro.get("name", "macro"),)
    )
    for file, name, text in sources:
        found = LAKE_OPTION.search(COMMENTS.sub(" ", text))
        if found:
            yield Failure(
                (root / file).as_posix(),
                name,
                f"{LAKE_OPTION_RULE}: calls `{' '.join(found[0].split())[:60]}`; the "
                "core sets every lake option when it makes the lake. To lay a mart "
                "out, set `partitioned_by` or `sorted_by` in its config; any other "
                "option is the core's (docs/standards/performance.md, Storage)",
                LAKE_OPTION_RULE,
            )


def _final_select_is_ordered(code: str) -> bool:
    """Whether the model's final select orders its rows: an `order by` outside
    every parenthesis, after the last `select` outside every parenthesis. A CTE's
    or a window's order by sits inside one; quoted text never counts."""
    code = JINJA.sub(
        lambda block: " order by " if ORDER_MACRO.match(block[0]) else " _ ",
        COMMENTS.sub(" ", code),
    )
    depth, quote, outside = 0, "", []
    for char in code:
        kept = " "
        if quote:
            quote = "" if char == quote else quote
        elif char in "'\"":
            quote = char
        elif char == "(":
            depth += 1
        elif char == ")":
            depth = max(depth - 1, 0)
        elif depth == 0:
            kept = char
        outside.append(kept)
    text = "".join(outside)
    selects = list(FINAL_SELECT.finditer(text))
    return bool(selects) and bool(ORDERED_TAIL.search(text, selects[-1].end()))


def _relation_name_failures(node: Document, root: Path) -> list[Failure]:
    relation = node["alias"]
    if len(relation) <= MAX_RELATION_NAME:
        return []
    return [
        Failure(
            _file(node, root),
            node["name"],
            f"relation name {relation} is {len(relation)} characters, over "
            f"{MAX_RELATION_NAME}; rename the model's file to {MAX_RELATION_NAME} "
            "or fewer characters that keep the layer prefix and the package, in "
            "whole words, and set no `alias:` (docs/standards/sql.md, File names)",
        )
    ]


def _alias_failures(node: Document, root: Path) -> list[Failure]:
    """A model has one name: an alias gives it a second one the warehouse, AML
    and every query use while the catalog, lineage and mb check use the first."""
    name, alias = node["name"], node["alias"]
    if alias == name:
        return []
    rename = (
        f"rename the model to {alias}: its file to {alias}.sql, its yml entry and "
        "every ref() and `model:` key to match"
        if len(alias) <= MAX_RELATION_NAME and MODEL_NAME.fullmatch(alias)
        else f"rename the model to one short, precise name of {MAX_RELATION_NAME} "
        "or fewer characters"
    )
    return [
        Failure(
            _file(node, root),
            name,
            f"config.alias is {alias}, so the model has two names; {rename}, then "
            "delete the `alias:` (docs/standards/sql.md, File names)",
            rule_id=ALIAS_RULE,
        )
    ]


def _identifier_length_failures(manifest: Document, root: Path) -> Iterator[Failure]:
    """A name Postgres would cut or refuse: over 63 bytes of UTF-8."""
    project = manifest["metadata"]["project_name"]
    for node in own_models(manifest):
        file = _file(node, root)
        yield from _too_long(file, node["name"], "relation", node["alias"])
        for column in node["columns"].values():
            yield from _too_long(
                file, f"{node['name']}.{column['name']}", "column", column["name"]
            )
    for test in manifest["nodes"].values():
        if test["resource_type"] == "test" and test["package_name"] == project:
            file = (root / test["original_file_path"]).as_posix()
            yield from _too_long(file, test["name"], "data test", test["alias"])
    for unit_test in manifest["unit_tests"].values():
        if unit_test["package_name"] == project:
            file = (root / unit_test["original_file_path"]).as_posix()
            yield from _too_long(
                file, unit_test["name"], "unit test", unit_test["name"]
            )


def _too_long(file: str, subject: str, kind: str, name: str) -> Iterator[Failure]:
    size = len(name.encode("utf-8"))
    if size > MAX_IDENTIFIER_BYTES:
        yield Failure(
            file,
            subject,
            f"{kind} name {name} is {size} bytes, over {MAX_IDENTIFIER_BYTES}; "
            f"shorten to {MAX_IDENTIFIER_BYTES} bytes or fewer",
        )


# dbt omits configured model-paths from fqn, so layer checks use source folders.
def _model_folders(node: Document) -> tuple[str, list[str]]:
    parts = PurePosixPath(node["original_file_path"]).parts
    models, folders = (parts[0], list(parts[1:-1])) if len(parts) > 1 else (".", [])
    if folders[:1] == [TEMPLATES_FOLDER] and len(folders) > 1:
        models, folders = "/".join([models, *folders[:2]]), folders[2:]
    if folders[:1] in (["base_packages"], ["high_level_packages"]):
        models, folders = f"{models}/{folders[0]}", folders[1:]
    return models, folders


def _folder_layer(folders: list[str]) -> str | None:
    if folders == [MARTS_OUTSIDE_PACKAGES]:
        return MARTS_OUTSIDE_PACKAGES
    if len(folders) < 2 or folders[0] in LAYERS or folders[1] not in LAYERS:
        return None
    layer = folders[1]
    if folders[2:] and (
        layer != NUMBERED_SUBFOLDERS_IN
        or not all(any(c.isdigit() for c in folder) for folder in folders[2:])
    ):
        return None
    return layer


def _layout_failures(
    node: Document,
    root: Path,
    *,
    conventions: Conventions = DEFAULTS,
    excepted: bool = False,
) -> list[Failure]:
    """A model lives in <models>/<package>/<layer>/, named for both, or in the same
    folders below <models>/templates/<id>/ when a template put it there."""
    name = node["name"]
    file = (root / node["original_file_path"]).as_posix()
    if not node["original_file_path"].endswith(".sql"):
        return [Failure(file, name, "rename the file to end in lowercase .sql")]
    prefix = next(
        (prefix for prefix in conventions.prefix_layers if name.startswith(prefix)), ""
    )
    package, separator, _ = name.removeprefix(prefix).partition("__")
    raw_folders = PurePosixPath(node["original_file_path"]).parts[1:-1]
    if (
        len(raw_folders) > 1
        and raw_folders[0] == TEMPLATES_FOLDER
        and raw_folders[1] in LAYERS
    ):
        return [
            Failure(
                file,
                name,
                "a template id cannot be a layer name; rename the template folder",
            )
        ]
    models, folders = _model_folders(node)
    if excepted:
        return (
            []
            if _folder_layer(folders) is not None
            else [Failure(file, name, "use a package/layer folder or models/marts/")]
        )
    if len(folders) > 1 and package == folders[0] and package in LAYERS:
        return [
            Failure(
                file,
                name,
                f"package folder {folders[0]} is a layer name "
                f"({LAYOUT_RULE}); rename the package to orders_base "
                "and update its model names",
            )
        ]
    if not (prefix and separator and package):
        if folders == [MARTS_OUTSIDE_PACKAGES] and name.startswith(
            conventions.mart_prefixes
        ):
            return []
        *others, last = conventions.prefix_layers
        return [
            Failure(
                file,
                name,
                f"has a name that does not start with {', '.join(others)} or {last}, "
                "then its package and __, unless it is a mart in "
                f"{models}/{MARTS_OUTSIDE_PACKAGES}/, outside any package "
                f"({LAYOUT_RULE})",
                "models.prefixes",
            )
        ]
    layer = conventions.prefix_layers[prefix]
    subfolders = folders[2:]
    numbered = layer == NUMBERED_SUBFOLDERS_IN and all(
        any(char.isdigit() for char in folder) for folder in subfolders
    )
    if folders[:2] == [package, layer] and (numbered or not subfolders):
        return []
    belongs_in = f"{models}/{package}/{layer}/"
    if layer == NUMBERED_SUBFOLDERS_IN:
        belongs_in += ", or in a numbered subfolder of it"
    return [
        Failure(
            file,
            name,
            f"is in {'/'.join([models, *folders])}/, but belongs in {belongs_in} "
            f"({LAYOUT_RULE}); move the file, or rename the model for the folder "
            "it is in",
        )
    ]
