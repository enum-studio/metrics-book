import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from functools import cached_property
from types import MappingProxyType
from typing import Literal


@dataclass(frozen=True)
class Conventions:
    line_length: int = 88
    join_qualification: Literal["inner", "outer", "both"] = "inner"
    not_equal: Literal["c_style", "ansi", "consistent"] = "c_style"
    model_prefixes: Mapping[str, tuple[str, ...]] = field(
        default_factory=lambda: {
            "staging": ("stg_",),
            "intermediate": ("int_",),
            "marts": ("fct_", "dim_"),
        }
    )
    boolean_prefixes: tuple[str, ...] = ("is_", "has_")
    # Marts with these prefixes store their rows in date order
    # (docs/standards/performance.md, Storage).
    date_ordered_prefixes: tuple[str, ...] = ("fct_",)
    # A mart's lake files are its read cost (docs/standards/performance.md, Storage).
    max_files: int = 200
    min_median_file_bytes: int = 64 * 1024 * 1024
    small_file_count: int = 16
    date_suffix: str = "_date"
    timestamp_suffix: str = "_timestamp"
    money_endings: tuple[str, ...] = ("_excl_vat", "_incl_vat")
    period_words: tuple[str, ...] = (
        "ly",
        "last_year",
        "yoy",
        "mom",
        "wow",
        "ytd",
        "mtd",
        "qtd",
        "vs",
        "previous",
        "prior",
    )
    count_prefix: str = "number_of_"
    latest_prefix: str = "latest_"
    opening_prefix: str = "opening_"
    rate_suffix: str = "_rate"
    ratio_suffix: str = "_ratio"
    required_tags: tuple[str, ...] = ()
    label_folds: Mapping[str, str] = field(default_factory=dict)
    label_stop_words: tuple[str, ...] = ()
    # Where a page may hold a prose block (docs/standards/naming.md, Text on pages).
    prose_blocks: Literal["anywhere", "guides_only"] = "anywhere"
    # Page layouts (docs/specs/2026-12-18-page-layouts.md, L7).
    max_layouts: int = 20
    max_rows: int = 4
    max_columns: int = 3
    max_classes: int = 3
    # The project stylesheet, styles.css (the same spec, L3 and L7).
    max_bytes: int = 64 * 1024
    # Labels documentation: adds to the metric description sections.
    metric_labels: tuple[str, ...] = ()
    off: frozenset[str] = frozenset()

    def __post_init__(self) -> None:
        object.__setattr__(
            self, "model_prefixes", MappingProxyType(dict(self.model_prefixes))
        )
        object.__setattr__(
            self, "label_folds", MappingProxyType(dict(self.label_folds))
        )

    @property
    def prefix_layers(self) -> dict[str, str]:
        return {
            prefix: layer
            for layer, prefixes in self.model_prefixes.items()
            for prefix in prefixes
        }

    @property
    def unit_tested_prefixes(self) -> tuple[str, ...]:
        return self.model_prefixes["intermediate"] + self.mart_prefixes

    @property
    def mart_prefixes(self) -> tuple[str, ...]:
        return self.model_prefixes["marts"]

    @cached_property
    def naming_words(self) -> frozenset[str]:
        fixed = (
            "total average median percentile share to per in at after before "
            "a an the and or"
        )
        configured = (
            self.count_prefix,
            self.latest_prefix,
            self.opening_prefix,
            self.rate_suffix,
            self.ratio_suffix,
            *self.money_endings,
        )
        return (
            frozenset(fixed.split())
            | frozenset(
                word for value in configured for word in value.strip("_").split("_")
            )
            | frozenset(self.label_stop_words)
        )

    @cached_property
    def singular_naming_words(self) -> frozenset[str]:
        return frozenset(word.removesuffix("s") for word in self.naming_words)

    @property
    def money_ending(self) -> re.Pattern[str]:
        # A money ending, then a currency code (_eur) or _local, read with a
        # currency_code column (docs/standards/naming.md, Currency).
        return re.compile(
            r"(?:"
            + "|".join(map(re.escape, self.money_endings))
            + r")(?:_local|_[a-z]{3})?$"
        )

    @property
    def money_word(self) -> re.Pattern[str]:
        return re.compile(
            r"(?:" + "|".join(map(re.escape, self.money_endings)) + r")(?=_|$)"
        )

    @property
    def period_word(self) -> re.Pattern[str]:
        return re.compile(
            r"(?:^|_)(" + "|".join(map(re.escape, self.period_words)) + r")(?=_|$)"
        )

    @property
    def tag_of_name(self) -> tuple[tuple[re.Pattern[str], str, str, str], ...]:
        return (
            (
                re.compile(re.escape(self.rate_suffix) + r"(?:_|$)"),
                f"ending {self.rate_suffix} or holding {self.rate_suffix}_",
                "unit:rate",
                "metrics.rate_suffix",
            ),
            (
                re.compile(re.escape(self.ratio_suffix) + "$"),
                f"ending {self.ratio_suffix}",
                "unit:ratio",
                "metrics.ratio_suffix",
            ),
            (
                re.compile("^" + re.escape(self.count_prefix)),
                f"starting {self.count_prefix}",
                "unit:count",
                "metrics.count_prefix",
            ),
            (
                re.compile("^" + re.escape(self.latest_prefix)),
                f"starting {self.latest_prefix}",
                "rollup:last",
                "metrics.latest_prefix",
            ),
            (
                re.compile("^" + re.escape(self.opening_prefix)),
                f"starting {self.opening_prefix}",
                "rollup:first",
                "metrics.opening_prefix",
            ),
        )

    def fold(self, text: str) -> str:
        return "".join(self.label_folds.get(letter, letter) for letter in text)


DEFAULTS = Conventions()


def fact_prefixes(marts: tuple[str, ...]) -> tuple[str, ...]:
    """The fact-mart prefixes among a project's marts prefixes, which
    models.date_ordered_prefixes follows when conventions.yml does not set it.
    A prefix that replaced fct_ beside dim_ is the fact prefix; otherwise the
    ones that start with f (fact_, fakta_); none when neither tells them apart."""
    dimensions = tuple(
        prefix
        for prefix in DEFAULTS.model_prefixes["marts"]
        if prefix not in DEFAULTS.date_ordered_prefixes
    )
    candidates = tuple(prefix for prefix in marts if prefix not in dimensions)
    if len(candidates) == 1 and set(dimensions) <= set(marts):
        return candidates
    return tuple(prefix for prefix in candidates if prefix.startswith("f"))


@dataclass(frozen=True)
class ValueFormat:
    pattern: str | None
    max_length: int = 16
    description: str = ""


type ValueKind = Literal[
    "model_prefix",
    "metric_prefix",
    "suffix",
    "word",
    "tag_key",
    "fold_key",
    "fold_value",
]
VALUE_FORMATS: Mapping[ValueKind, ValueFormat] = {
    "model_prefix": ValueFormat("^[a-z][a-z0-9]*_$"),
    "metric_prefix": ValueFormat("^[a-z][a-z0-9]*(_[a-z0-9]+)*_$"),
    "suffix": ValueFormat("^(_[a-z0-9]+)+$"),
    "word": ValueFormat("^[a-z][a-z0-9]*(_[a-z0-9]+)*$"),
    "tag_key": ValueFormat("^[a-z][a-z0-9_]*$"),
    "fold_key": ValueFormat(None, 1, "one lowercase letter outside ASCII"),
    "fold_value": ValueFormat("^[a-z]{1,3}$", 3),
}
EXCEPTION_NAME_PATTERN = re.compile(r"^[a-z][a-z0-9_]*$")
PROJECT_PATH_PATTERN = re.compile(
    r"^[A-Za-z0-9_][A-Za-z0-9_.-]*(/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$"
)
MAX_PROJECT_PATH_LENGTH = 200

type ExceptionTarget = Literal[
    "<model>",
    "<model>.<column>",
    "<model>.<dimension>",
    "<model>.<measure>",
    "<dataset>.<metric>",
    "path",
]


@dataclass(frozen=True)
class Rule:
    id: str
    default: object
    kind: ValueKind | Literal["integer", "off_only", "enum"]
    can_be_off: bool = True
    checks: tuple[str, ...] = ("semantic_rules",)
    shape: Literal["scalar", "list", "layers", "map"] = "scalar"
    allowed_values: tuple[str, ...] = ()
    minimum: int | None = None
    maximum: int | None = None
    min_items: int | None = None
    allowed_keys: tuple[str, ...] = ()
    key_kind: Literal["fold_key"] | None = None
    tool_rule: str | None = None
    exception_targets: tuple[ExceptionTarget, ...] = ()
    overrides: tuple[tuple[str, str], ...] = ()
    reserved_values: tuple[str, ...] = ()
    off_guidance: tuple[str, ...] = ()

    @property
    def attribute(self) -> str:
        return "model_prefixes" if self.shape == "layers" else self.id.split(".")[1]


@dataclass(frozen=True)
class FixedRule:
    id: str
    rule: str
    reason: str


MART_FILES = (("performance.md", "Storage: file count is read cost"),)
SQL_STYLE = (("sql.md", "Writing the SQL"), ("sql.md", "Checks"))
PAGE_TEXT = (("naming.md", "Text on pages"),)
PAGE_LAYOUTS = (("naming.md", "Page layouts"),)
BLOCK_TEXT = (("naming.md", "What a block answers"),)
METRIC_NAMES = (("naming.md", "Metric names"),)
LABELS = (("naming.md", "Labels and descriptions"),)
COLUMN_NAMES = (("sql.md", "Columns"), ("naming.md", "Dimension names"))
MODEL_NAMES = (
    ("sql.md", "Packages"),
    ("sql.md", "Layers"),
    ("sql.md", "File names"),
    ("sql.md", "Tests"),
    ("modeling.md", "Which layer logic goes in"),
    ("modeling.md", "Money in more than one currency"),
    ("naming.md", "Staging names"),
)

SQL_RULES: tuple[tuple[str, str | bool, str, tuple[str, ...]], ...] = (
    ("sql.table_aliases", "explicit", "AL01", ()),
    ("sql.column_aliases", "explicit", "AL02", ()),
    (
        "sql.join_qualification",
        DEFAULTS.join_qualification,
        "AM05",
        ("inner", "outer", "both"),
    ),
    ("sql.not_equal", DEFAULTS.not_equal, "CV01", ("c_style", "ansi", "consistent")),
    ("sql.qualified_references", True, "RF02", ()),
)

METRIC_RULES: tuple[tuple[str, ValueKind, tuple[tuple[str, str], ...]], ...] = (
    ("count_prefix", "metric_prefix", METRIC_NAMES),
    ("latest_prefix", "metric_prefix", METRIC_NAMES + LABELS),
    ("opening_prefix", "metric_prefix", METRIC_NAMES + LABELS),
    ("rate_suffix", "suffix", METRIC_NAMES),
    ("ratio_suffix", "suffix", METRIC_NAMES),
)

RULES = (
    Rule(
        "metrics.importance",
        True,
        "off_only",
        overrides=LABELS,
        exception_targets=("<dataset>.<metric>",),
    ),
    Rule(
        "sql.line_length",
        DEFAULTS.line_length,
        "integer",
        can_be_off=False,
        checks=("sqlfmt",),
        minimum=60,
        maximum=200,
        overrides=(("sql.md", "Checks"),),
    ),
    *(
        Rule(
            rule_id,
            default,
            "enum" if allowed else "off_only",
            checks=("sqlfluff_lint",),
            allowed_values=allowed,
            tool_rule=tool_rule,
            exception_targets=("path",),
            overrides=SQL_STYLE,
        )
        for rule_id, default, tool_rule, allowed in SQL_RULES
    ),
    Rule(
        "models.prefixes",
        DEFAULTS.model_prefixes,
        "model_prefix",
        can_be_off=False,
        checks=("dbt_rules",),
        shape="layers",
        allowed_keys=("staging", "intermediate", "marts"),
        reserved_values=("base_", "rpt_"),
        min_items=1,
        exception_targets=("<model>",),
        overrides=MODEL_NAMES,
    ),
    Rule(
        "models.date_ordered_prefixes",
        DEFAULTS.date_ordered_prefixes,
        "model_prefix",
        checks=("dbt_rules",),
        shape="list",
        min_items=1,
        exception_targets=("<model>",),
        overrides=(
            ("performance.md", "Storage: lay marts out for the date filter"),
            ("sql.md", "CTEs"),
        ),
    ),
    *(
        Rule(
            f"layouts.{name}",
            getattr(DEFAULTS, name),
            "integer",
            can_be_off=False,
            minimum=1,
            maximum=highest,
            overrides=PAGE_LAYOUTS,
        )
        for name, highest in (
            ("max_layouts", 50),
            ("max_rows", 6),
            ("max_columns", 3),
            ("max_classes", 3),
        )
    ),
    Rule(
        "styles.max_bytes",
        DEFAULTS.max_bytes,
        "integer",
        can_be_off=False,
        minimum=8 * 1024,
        maximum=256 * 1024,
        overrides=PAGE_LAYOUTS,
    ),
    Rule(
        "marts.max_files",
        DEFAULTS.max_files,
        "integer",
        checks=("dbt_rules",),
        minimum=1,
        maximum=100000,
        exception_targets=("<model>",),
        overrides=MART_FILES,
    ),
    Rule(
        "marts.min_median_file_bytes",
        DEFAULTS.min_median_file_bytes,
        "integer",
        can_be_off=False,
        checks=("dbt_rules",),
        minimum=1048576,
        maximum=10737418240,
        exception_targets=("<model>",),
        overrides=MART_FILES,
    ),
    Rule(
        "marts.small_file_count",
        DEFAULTS.small_file_count,
        "integer",
        can_be_off=False,
        checks=("dbt_rules",),
        minimum=1,
        maximum=100000,
        exception_targets=("<model>",),
        overrides=MART_FILES,
    ),
    Rule(
        "columns.boolean_prefixes",
        DEFAULTS.boolean_prefixes,
        "model_prefix",
        checks=("dbt_rules", "dbt_catalog", "semantic_rules"),
        shape="list",
        min_items=1,
        exception_targets=("<model>.<column>", "<model>.<dimension>"),
        overrides=COLUMN_NAMES,
    ),
    Rule(
        "columns.date_suffix",
        DEFAULTS.date_suffix,
        "suffix",
        checks=("dbt_rules", "dbt_catalog", "semantic_rules"),
        exception_targets=("<model>.<column>", "<model>.<dimension>"),
        overrides=COLUMN_NAMES,
    ),
    Rule(
        "columns.timestamp_suffix",
        DEFAULTS.timestamp_suffix,
        "suffix",
        checks=("dbt_rules", "dbt_catalog", "semantic_rules"),
        exception_targets=("<model>.<column>", "<model>.<dimension>"),
        overrides=COLUMN_NAMES,
    ),
    Rule(
        "metrics.money_endings",
        DEFAULTS.money_endings,
        "suffix",
        shape="list",
        min_items=1,
        off_guidance=("State the tax basis in Definition for every money metric.",),
        exception_targets=("<dataset>.<metric>",),
        overrides=(
            *METRIC_NAMES,
            ("naming.md", "Qualifiers, in this order"),
            ("sql.md", "Columns"),
            ("sql.md", "Numbers"),
        ),
    ),
    Rule(
        "metrics.period_words",
        DEFAULTS.period_words,
        "word",
        shape="list",
        min_items=1,
        exception_targets=("<dataset>.<metric>",),
        overrides=(("naming.md", "Period comparisons are not metrics"),),
    ),
    *(
        Rule(
            f"metrics.{name}",
            getattr(DEFAULTS, name),
            kind,
            exception_targets=("<dataset>.<metric>",),
            overrides=sections,
        )
        for name, kind, sections in METRIC_RULES
    ),
    Rule(
        "metrics.required_tags",
        DEFAULTS.required_tags,
        "tag_key",
        can_be_off=False,
        shape="list",
        exception_targets=("<dataset>.<metric>",),
        overrides=LABELS,
        reserved_values=(
            "unit",
            "tier",
            "direction",
            "rollup",
            "domain",
            "template",
            "sensitivity",
            "term",
        ),
    ),
    Rule(
        "semantic.label_matches_name",
        True,
        "off_only",
        exception_targets=("<model>.<dimension>", "<dataset>.<metric>"),
        overrides=METRIC_NAMES + LABELS + (("naming.md", "Dimension names"),),
    ),
    Rule(
        "semantic.average_of_averages",
        True,
        "off_only",
        can_be_off=False,
        exception_targets=(
            "<model>.<dimension>",
            "<model>.<measure>",
            "<dataset>.<metric>",
        ),
        overrides=(("modeling.md", "Which layer logic goes in"),),
    ),
    Rule(
        "semantic.look_alike_links",
        True,
        "off_only",
        exception_targets=("<dataset>.<metric>",),
        overrides=LABELS,
    ),
    Rule(
        "semantic.label_folds",
        DEFAULTS.label_folds,
        "fold_value",
        can_be_off=False,
        shape="map",
        key_kind="fold_key",
        overrides=METRIC_NAMES
        + LABELS
        + (
            ("naming.md", "Dimension names"),
            ("naming.md", "Term files, only when no field exists"),
        ),
    ),
    Rule(
        "semantic.label_stop_words",
        DEFAULTS.label_stop_words,
        "word",
        can_be_off=False,
        shape="list",
        overrides=METRIC_NAMES + LABELS,
    ),
    Rule(
        "pages.prose_blocks",
        DEFAULTS.prose_blocks,
        "enum",
        can_be_off=False,
        allowed_values=("anywhere", "guides_only"),
        exception_targets=("path",),
        overrides=PAGE_TEXT,
    ),
    Rule(
        "pages.block_title_missing",
        True,
        "off_only",
        exception_targets=("path",),
        overrides=BLOCK_TEXT,
    ),
)

FIXED_RULES = (
    FixedRule(
        "models.layer_folders",
        "Folders `staging`, `intermediate`, `marts`",
        "`model_layer` decides what is published, the catalog's layer and "
        "the sync checks from them. `generate_schema_name.sql` builds "
        "schemas from them.",
    ),
    FixedRule(
        "models.layout",
        "`<models>/<package>/<layer>/` and the name `<prefix><package>__<name>`",
        "The layout rule takes the package from the name, and the web's "
        "table names read this shape.",
    ),
    FixedRule(
        "models.unit_tests",
        "Unit tests and enforced mart contracts",
        "They are correctness rules, not style.",
    ),
    FixedRule(
        "models.contracts",
        "Unit tests and enforced mart contracts",
        "They are correctness rules, not style.",
    ),
    FixedRule(
        "names.snake_case",
        "`snake_case` names",
        "Names reach JSON, URLs and metric ids.",
    ),
    FixedRule(
        "names.length",
        "Relation names up to 51 characters, identifiers up to 63 bytes",
        "Postgres truncates longer names.",
    ),
    FixedRule(
        "models.one_name",
        "A model's relation is its name: no `alias:`",
        "The catalog, lineage and `mb check` use the model's name; the "
        "warehouse, AML `table_name` and every query use its relation.",
    ),
    FixedRule(
        "tags.families",
        "`unit`, `tier`, `direction`, `rollup`, one domain tag, tag spelling",
        "The catalog tree, the metric page, the values page and domain "
        "viewer roles read them.",
    ),
    FixedRule(
        "tags.sensitivity",
        "Every `sensitivity:` tag is refused; a restricted domain closes a dataset",
        "Older policies closed on the tag and current ones ignore it.",
    ),
    FixedRule(
        "tags.template",
        "The template tag",
        "Rule 9 in `AGENTS.md` needs it.",
    ),
    FixedRule(
        "descriptions.lines",
        "`Definition`, `Question`, `Formula`, then optionally `Decision`, "
        "`Left out`, `Watch out`, `Use instead`, `When it moves`, `Short name`, "
        "`Also called`, `Read it by`",
        "The runner, the MCP tool `get_metric`, the CLI catalog and the "
        "web catalog parse them.",
    ),
    FixedRule(
        "descriptions.short_name",
        "`Short name`",
        "The page catalog, the runner and the home page read the `Short name` section.",
    ),
    FixedRule(
        "descriptions.aliases_phrase",
        "`Also called`",
        "The runner, search and the web dataset page read the `Also called` section.",
    ),
    FixedRule(
        "semantic.serving_table",
        "`data_source_name: 'serve'` and `table_name: '\"marts\".\"<mart>\"'`",
        "Catalog lineage reads `table_name`, and sync checks require the "
        "`serve` data source.",
    ),
    FixedRule(
        "semantic.metric_tree",
        "`metric_tree.yml`, its keys and operators",
        "The catalog's tree reader parses them.",
    ),
    FixedRule(
        "semantic.metric_values",
        "`semantic/metric_values.yml` and its schema",
        "`mb check` and the catalog job read it, and the API serves the "
        "resolved result.",
    ),
    FixedRule(
        "semantic.apps",
        "`semantic/apps/`, `_meta.yaml`, `.html`, `audience`, `owner`",
        "The report rules and the catalog's report reader parse them.",
    ),
    FixedRule(
        "terms.format",
        "`terms/`, the required frontmatter, `owner` as an email",
        "The term schema and the catalog's term reader enforce them.",
    ),
    FixedRule(
        "money.decimal",
        "Decimal currency for business amounts",
        "Rule 8 in `AGENTS.md`.",
    ),
    FixedRule(
        "checks.required",
        "Every required check",
        "They guard security boundaries. `checks.off` already refuses them.",
    ),
)
