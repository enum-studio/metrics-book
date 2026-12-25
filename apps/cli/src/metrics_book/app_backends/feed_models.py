"""`mb apps feed`: the dbt and semantic files that make metrics of an app's feeds,
written once from their declaration for somebody to shape.

A feed says what its columns are and not what they mean together, so the one
metric written counts the rows. A sum of a column nobody explained would be a
governed number that may be wrong: a price and a share do not add up.

The files are laid out as docs/standards/sql.md says. A file that is there is never
changed: a feed declared later gets files of its own beside the first ones."""

import json
import re
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml
from sqlfmt.api import format_string
from sqlfmt.mode import Mode
from sqlglot.dialects.bigquery import BigQuery

from metrics_book.brand.assets import safe_write
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.dbt_rules.rules import MAX_RELATION_NAME, NO_LOGIC_TAG
from metrics_book.output import codes
from metrics_book.output.dry_run import atomic_applied, compare
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.project import STACK_FILE, ProjectError, parse_stack
from metrics_book.project.app_files import FOLDER, AppFile, app_file_problems
from metrics_book.project.domains import load_domains, model_path, nearest_domain
from metrics_book.semantic_rules.aml import AmlReadError, read_repo
from metrics_book.semantic_rules.rules import label_words

# A column's type in the raw table, in dbt and in the semantic layer.
RAW = {
    "text": "string",
    "integer": "bigint",
    "decimal": "decimal(38, 9)",
    "bool": "boolean",
    "date": "date",
    "timestamp": "timestamp with time zone",
}
MODEL = {**RAW, "timestamp": "timestamp"}
# BigQuery's own words for them, where it has others.
BIGQUERY = {
    "bigint": "int64",
    "decimal(38, 9)": "numeric",
    "boolean": "bool",
    "timestamp": "datetime",
    "timestamp with time zone": "timestamp",
}
SEMANTIC = {
    "text": "text",
    "integer": "number",
    "decimal": "number",
    "bool": "truefalse",
    "date": "date",
    "timestamp": "datetime",
}
UPPER = frozenset({"id", "vat", "utm", "sku", "url", "eur", "usd", "gbp", "dkk", "sek"})
# The endings a source gives a moment, which our own replace.
MOMENT = re.compile(r"_(?:at|on|date|time|timestamp)$")
# dbt renders a description, and AML ends a text at three quotes.
UNWRITABLE = re.compile(r"\{\{|\{%|\{#|'''|[\x00-\x1f\x7f-\x9f\u2028\u2029]")
# Words that DuckDB or standard SQL keeps for itself, never read as a column's or a
# table's name without quotes. The models write names without, so one of these would
# stop the build and with it every table of the project.
RESERVED = frozenset(
    """
    all analyse analyze and anti any array as asc asof asymmetric at authorization
    binary both by case cast check collate collation column concurrently constraint
    create cross current_catalog current_date current_role current_schema
    current_time current_timestamp current_user default deferrable desc describe
    distinct do else end except false fetch for foreign freeze from full glob grant
    group having ilike in initially inner intersect into is isnull join lambda
    lateral leading left like limit localtime localtimestamp natural not notnull
    null offset on only or order outer overlaps pivot pivot_longer pivot_wider
    placing positional primary qualify references returning right select semi
    session_user show similar some summarize symmetric system_user table tablesample
    then to trailing true union unique unpack unpivot user using variadic verbose
    when where window with
    """.split()  # noqa: SIM905
)
# What BigQuery keeps besides those. A project on DuckDB may use them.
RESERVED_IN_BIGQUERY = frozenset(BigQuery.Generator.RESERVED_KEYWORDS)
FRESHNESS = """\
    # Fresh is what dlt's own record of its loads says. The feeds job reads the app
    # each hour, and one it cannot read keeps the last good table: a day is slack.
    config:
      loaded_at_query: >
        select max(inserted_at)
        from {{ this.incorporate(path={'identifier': '_dlt_loads'}) }}
        where status = 0
      freshness:
        warn_after: { count: 26, period: hour }
        error_after: { count: 50, period: hour }
"""


@dataclass(frozen=True)
class Column:
    source: str
    name: str
    kind: str  # as the feed declares it; the key is text whatever that is
    raw_kind: str
    description: str
    tags: tuple[str, ...]
    key: bool


@dataclass(frozen=True)
class FeedModels:
    app: str
    app_label: str
    feed: str
    columns: tuple[Column, ...]
    staging: str
    mart: str
    ordered_by: str | None

    @property
    def package(self) -> str:
        return f"{self.app}_base"

    @property
    def dataset(self) -> str:
        return f"{self.app}_{self.feed}"

    @property
    def key(self) -> Column:
        return next(column for column in self.columns if column.key)

    @property
    def grain(self) -> str:
        return f"One row for each {in_words(self.key.name)} in {self.app_label}"


def in_words(name: str) -> str:
    return " ".join(word.upper() if word in UPPER else word for word in name.split("_"))


def label(name: str) -> str:
    """A name in words, in sentence case with acronyms in upper case."""
    text = in_words(name)
    return text[:1].upper() + text[1:]


def _column_name(name: str, kind: str, style: Conventions) -> str:
    if kind == "bool" and not name.startswith(style.boolean_prefixes):
        return f"{style.boolean_prefixes[0]}{name}"
    suffix = {"date": style.date_suffix, "timestamp": style.timestamp_suffix}.get(kind)
    if suffix is None or name.endswith(suffix):
        return name
    return MOMENT.sub("", name) + suffix


def _not_reserved(name: str, where: str, what: str, words: frozenset[str]) -> None:
    if name.lower() in words:
        raise refuse(
            codes.APPS_INVALID,
            f"{name} is a word of SQL, so no model can use it as a {what}'s name",
            field=where,
            value=name,
            suggestion=f"Rename the {what} in the app and in its file, such as to "
            f"{name}_{what}.",
        )


def _columns(
    app: AppFile,
    name: str,
    feed: Mapping[str, Any],
    style: Conventions,
    words: frozenset[str],
) -> tuple[Column, ...]:
    columns: dict[str, Column] = {}
    for source, spec in feed["columns"].items():
        where = f"{FOLDER}/{app.name}.yml: feeds.{name}.columns.{source}"
        _not_reserved(source, where, "column", words)
        options = [str(each) for each in spec.get("options", ())]
        said = [str(spec["description"]).strip()]
        if options:
            said.append("Values: " + ", ".join(f"'{each}'" for each in options) + ".")
        description = " ".join(
            text if text.endswith((".", "!", "?")) else f"{text}." for text in said
        )
        if found := UNWRITABLE.search(description):
            raise refuse(
                codes.APPS_INVALID,
                "A feed column's description goes into dbt and the semantic layer, so "
                "it is one line without {{, {%, {# or three quotes",
                field=f"{where}.description",
                value=ascii(found[0])[1:-1],
                suggestion="Say it in plain words.",
            )
        key = source == feed["key"]
        kind = "text" if key else spec["type"]
        column = Column(
            source,
            source if key else _column_name(source, kind, style),
            kind,
            spec["type"],
            description,
            tuple(spec.get("policy_tags", ())),
            key,
        )
        if (other := columns.get(column.name)) is not None:
            raise refuse(
                codes.APPS_INVALID,
                f"{other.source} and {source} would both be the model's column "
                f"{column.name}",
                field=where,
                value=source,
                suggestion="Give one of them another name in the app and its file.",
            )
        columns[column.name] = column
    return tuple(columns.values())


def _model_name(app: AppFile, feed: str, *names: str) -> str:
    """The first of the names that is short enough for a dbt unit test."""
    for name in names:
        if len(name) <= MAX_RELATION_NAME:
            return name
    raise refuse(
        codes.APPS_INVALID,
        f"A model's name holds at most {MAX_RELATION_NAME} characters, and is made of "
        "the app's name and the feed's",
        field=f"{FOLDER}/{app.name}.yml: feeds.{feed}",
        value=names[-1],
        suggestion="Give the feed a shorter name.",
    )


def _models(
    app: AppFile, feed: str, style: Conventions, words: frozenset[str]
) -> FeedModels:
    _not_reserved(feed, f"{FOLDER}/{app.name}.yml: feeds.{feed}", "feed", words)
    declared = app.document["feeds"][feed]
    columns = _columns(app, feed, declared, style, words)
    moments = [
        column.name
        for kind in ("date", "timestamp")
        for column in columns
        if column.kind == kind
    ]
    staging = style.model_prefixes["staging"][0]
    # An event has a day it belongs to; what has none describes a thing.
    fact, dimension = (*style.model_prefixes["marts"], "")[:2]
    prefix = fact if moments or not dimension else dimension
    package = f"{app.name}_base"
    return FeedModels(
        app.name,
        str(app.document["label"]),
        feed,
        columns,
        _model_name(
            app,
            feed,
            f"{staging}{package}__{app.name}_{feed}",
            f"{staging}{package}__{feed}",
        ),
        _model_name(app, feed, f"{prefix}{package}__{feed}"),
        moments[0] if moments else None,
    )


def scalar(text: str) -> str:
    """The text as YAML, plain where it reads back as the same text."""
    try:
        if yaml.safe_load(f"a: {text}") == {"a": text} and text == text.strip():
            return text
    except yaml.YAMLError:
        pass
    return json.dumps(text, ensure_ascii=False)


def aml(text: str) -> str:
    return "'''" + re.sub(r"([\\$])", r"\\\1", text) + "'''"


def on_either(bigquery: str, other: str) -> str:
    """dbt's words for one of two, by where the project builds."""
    return f"{{{{ {bigquery} if target.type == 'bigquery' else {other} }}}}"


def _column_lines(column: Column, data_type: str, name: str) -> Iterator[str]:
    yield f"      - name: {name}"
    in_bigquery = BIGQUERY.get(data_type)
    if in_bigquery is not None:
        data_type = f'"{on_either(repr(in_bigquery), repr(data_type))}"'
    yield f"        data_type: {data_type}"
    yield f"        description: {scalar(column.description)}"
    if column.tags:
        yield f"        meta: {{ policy_tags: [{', '.join(column.tags)}] }}"
    if column.key:
        yield "        data_tests: [unique, not_null]"


def _source(feeds: Sequence[FeedModels], domain: str) -> str:
    first = feeds[0]
    lines = [
        "sources:",
        f"  - name: {first.app}",
        f"    schema: raw_{first.app}",
        "    description: "
        + scalar(
            f"What the app {first.app_label} gives back, as {FOLDER}/{first.app}.yml "
            "declares it under feeds."
        ),
        FRESHNESS.rstrip("\n"),
        f"      meta: {{ domain: {domain} }}",
        "    tables:",
    ]
    for feed in feeds:
        lines += [
            f"      - name: {feed.feed}",
            f"        description: {scalar(f'{feed.grain}, as the app last gave it.')}",
            "        columns:",
        ]
        for column in feed.columns:
            lines += [
                f"    {line}"
                for line in _column_lines(column, RAW[column.raw_kind], column.source)
            ]
    return "\n".join(lines) + "\n"


def _layer(materialized: str, domain: str) -> list[str]:
    return [
        "# The layer's config, merged into each model below.",
        "anchors:",
        "  - &layer",
        f"    materialized: {materialized}",
        f"    group: {domain}",
        "",
        "models:",
    ]


def _staging_yml(feeds: Sequence[FeedModels], domain: str) -> str:
    lines = _layer("view", domain)
    for feed in feeds:
        lines += [
            f"  - name: {feed.staging}",
            "    description: "
            + scalar(
                f"{feed.grain}, from its feed {feed.feed}, with our own names and "
                "types and every time in UTC."
            ),
            "    config:",
            "      <<: *layer",
            "      contract: { enforced: true }",
            "    columns:",
        ]
        for column in feed.columns:
            lines += _column_lines(column, MODEL[column.kind], column.name)
    return "\n".join(lines) + "\n"


def _marts_yml(feeds: Sequence[FeedModels], domain: str) -> str:
    lines = _layer("table", domain)
    for feed in feeds:
        lines += [
            f"  - name: {feed.mart}",
            "    description: |",
            f"      {feed.grain}.",
            "",
            "      **Purpose:** Makes what happens in the app count beside the "
            "project's other numbers.",
            "",
            "      **How it is worked out:**",
            "",
            "      1. Each row is shown as the app last gave it, at most an hour and "
            "one build behind.",
            "",
            "      **Leaves out:** Rows the app has deleted.",
            "    config:",
            "      <<: *layer",
            "      contract: { enforced: true }",
            f"      tags: [{NO_LOGIC_TAG}]",
        ]
        if feed.ordered_by is not None:
            # The day a page filters by.
            lines.append(f"      sorted_by: {feed.ordered_by}")
        lines.append("    columns:")
        for column in feed.columns:
            lines += _column_lines(column, MODEL[column.kind], column.name)
    return "\n".join(lines) + "\n"


def _staging_sql(feed: FeedModels) -> str:
    def read(column: Column) -> str:
        if column.key and column.raw_kind != "text":
            value = f"cast({column.source} as {{{{ dbt.type_string() }}}})"
        elif column.kind == "timestamp":
            name = column.source
            value = on_either(
                f"\"datetime({name}, 'UTC')\"", f"\"{name} at time zone 'UTC'\""
            )
        elif column.source == column.name:
            return column.name
        else:
            value = column.source
        return f"{value} as {column.name}"

    columns = ", ".join(read(column) for column in feed.columns)
    return (
        "with\n\nsource as (select * from "
        f'{{{{ source("{feed.app}", "{feed.feed}") }}}}),'
        f"\n\nrenamed as (select {columns} from source),"
        "\n\nfinal as (select * from renamed)\n\nselect * from final"
    )


def _mart_sql(feed: FeedModels) -> str:
    # The feed's own word for its rows, unless the last step has that name.
    rows = "rows_of_feed" if feed.feed == "final" else feed.feed
    columns = ", ".join(column.name for column in feed.columns)
    return (
        f'with\n\n{rows} as (select * from {{{{ ref("{feed.staging}") }}}}),'
        f"\n\nfinal as (select {columns} from {rows})"
        "\n\nselect * from final"
    )


def _model_aml(feed: FeedModels) -> str:
    lines = [
        f"Model {feed.mart} {{",
        "  type: 'table'",
        f"  label: '{label(feed.feed)}'",
        f"  description: {aml(f'{feed.grain}, as the app last gave it.')}",
        "  data_source_name: 'serve'",
        f"  table_name: 'marts.{feed.mart}'",
        "",
    ]
    for column in feed.columns:
        lines += [
            f"  dimension {column.name} {{",
            f"    label: '{label(column.name)}'",
            f"    type: '{SEMANTIC[column.kind]}'",
            *(["    primary_key: true"] if column.key else []),
            f"    description: {aml(column.description)}",
            f"    definition: @sql {{{{ #SOURCE.{column.name} }}}};;",
            "  }",
        ]
    return "\n".join([*lines, "}"]) + "\n"


def _dataset_aml(
    feed: FeedModels, domain: str, metric: str, look_alike: str | None
) -> str:
    name = f"{feed.mart}.{feed.key.name}"
    things = in_words(feed.feed)
    use = f"To count {things} in {feed.app_label}."
    if look_alike is not None:
        use += f" It is not [[{look_alike}]]."
    text = [
        f"**Definition:** The {things} {feed.app_label} holds.",
        f"**When to use:** {use}",
        f"**Formula:** Count the rows, one for each {in_words(feed.key.name)}. "
        "Rows the app has deleted are left out.",
    ]
    described = "\n\n".join(re.sub(r"([\\$])", r"\\\1", each) for each in text)
    described = "\n".join(
        f"      {line}" if line else "" for line in described.split("\n")
    )
    about = f"What the app {feed.app_label} knows of its {things}."
    return f"""@tag('domain:{domain}')
Dataset {feed.dataset} {{
  label: '{label(feed.dataset)}'
  description: {aml(about)}
  data_source_name: 'serve'
  models: [
    {feed.mart},
  ]
  relationships: []

  @tag('domain:{domain}')
  @tag('unit:count')
  @tag('tier:diagnostic')
  @tag('direction:neutral')
  @tag('rollup:sum')
  @tag('importance:medium')
  metric {metric} {{
    label: '{label(metric)}'
    type: 'number'
    format: '#,##0'
    description: '''
{described}
    '''
    definition: @aql count({name}) ;;
  }}
}}
"""


def _readmes(feeds: Sequence[FeedModels]) -> dict[str, str]:
    first = feeds[0]
    return {
        "README.md": f"# {first.package}\n\nWhat the app {first.app_label} gives back, "
        "from its feeds to finished tables.\n",
        "staging/README.md": "# staging\n\nOne `stg_` model for each feed of the app, "
        "with our own names and types.\n",
        "marts/README.md": "# marts\n\nThe finished tables of the app, one for each "
        "feed.\n",
    }


def _checked_domain(root: Path, domain: str | None) -> str:
    """Who may read the numbers is a person's choice, so none is guessed."""
    try:
        declared = sorted(load_domains(root))
    except ProjectError as error:
        raise refuse(
            codes.DOMAINS_INVALID,
            str(error),
            field=error.field or "access/domains.yml",
            value=error.value,
            suggestion=error.suggestion or "Fix the file, then run mb check.",
        ) from error
    if domain is not None and domain in declared:
        return domain
    near = nearest_domain(domain, declared) if domain is not None else None
    raise refuse(
        codes.DOMAINS_UNDECLARED,
        "A dataset is in one domain of access/domains.yml, which decides who reads it",
        field="--domain",
        value=domain,
        suggestion=f"--domain {near}"
        if near
        else f"Choose one with --domain: {', '.join(declared)}."
        if declared
        else "Declare one in access/domains.yml, run mb domains sync, then name it "
        "with --domain.",
        exit_code=1 if domain is not None else 2,
    )


def _warehouse(root: Path) -> str:
    try:
        stack = parse_stack(
            (root / STACK_FILE).read_text(),
            allow_missing_search=(root / "access/anonymous.yml").exists(),
        )
    except ProjectError as error:
        raise refuse(
            codes.PROJECT_UNUSABLE,
            str(error),
            field=error.field or STACK_FILE,
            value=error.value,
            suggestion=error.suggestion or "Fix the file, then run mb check.",
        ) from error
    return stack.warehouse.type


def _chosen(root: Path, app: AppFile, names: Sequence[str]) -> list[str]:
    declared = list(app.document.get("feeds", {}))
    file = f"{FOLDER}/{app.name}.yml"
    refusals = [
        Refusal(
            each.code, f"{file}: {each.field}", each.value, each.rule, each.suggestion
        )
        for each in app_file_problems(root, [app], ())
        if each.severity == "error" and (each.field or "").startswith("feeds")
    ]
    if refusals:
        raise RefusalError(refusals)
    if UNWRITABLE.search(str(app.document["label"])):
        raise refuse(
            codes.APPS_INVALID,
            "The app's label goes into dbt and the semantic layer, so it is one line "
            "without {{, {%, {# or three quotes",
            field=f"{file}: label",
            suggestion="Give the app a plain label.",
        )
    if not declared:
        raise refuse(
            codes.APPS_INVALID,
            f"{file} declares no feed",
            field="feeds",
            suggestion="Declare one under feeds; mb help apps has an example.",
        )
    for name in names:
        if name not in declared:
            raise refuse(
                codes.APPS_NOT_FOUND,
                f"{file} declares no feed called {name}",
                field="--feed",
                value=name,
                suggestion=f"Use one of: {', '.join(declared)}.",
            )
    return [name for name in declared if not names or name in names]


def _metric_names(
    root: Path, feeds: Sequence[FeedModels], style: Conventions
) -> list[tuple[str, str | None]]:
    """The name of each feed's metric, and of the one it is easily taken for, which
    mb check asks its description to name: the one that shares most of its words."""
    semantic = root / "semantic"
    try:
        blocks = read_repo(semantic) if semantic.is_dir() else ()
    except AmlReadError as error:
        raise refuse(
            codes.PROJECT_UNUSABLE,
            f"A file under semantic/ cannot be read: {error}",
            field="semantic",
            suggestion="Fix it, as mb check says, then run this again.",
        ) from error
    labels = {
        field.name: label_words(field.label, conventions=style)
        for block in blocks
        for field in block.fields
        if field.kind == "metric"
    }
    names: list[str] = []
    for feed in feeds:
        options = [
            f"{style.count_prefix}{feed.feed}",
            f"{style.count_prefix}{feed.app}_{feed.feed}",
        ]
        name = next((each for each in options if each not in labels), None)
        if name is None:
            raise refuse(
                codes.APPS_EXISTS,
                "A metric's name is its own in the whole project",
                field=f"{FOLDER}/{feed.app}.yml: feeds.{feed.feed}",
                value=options[-1],
                suggestion="Write this feed's models by hand, with another name.",
            )
        labels[name] = label_words(label(name), conventions=style)
        names.append(name)

    def alike(name: str) -> str | None:
        mine = labels[name]
        found = [
            (len(mine ^ words), other)
            for other, words in labels.items()
            if other != name and mine & words
        ]
        return min(found)[1] if found else None

    return [(name, alike(name)) for name in names]


def feed_files(
    root: Path, app: AppFile, *, names: Sequence[str], domain: str | None
) -> dict[str, bytes]:
    """The files by their path in the project."""
    chosen = _chosen(root, app, names)
    in_domain = _checked_domain(root, domain)
    loaded = load_conventions(root)
    style = loaded.conventions if loaded else DEFAULTS
    words = RESERVED
    if _warehouse(root) == "bigquery":
        words |= RESERVED_IN_BIGQUERY
    feeds = [_models(app, name, style, words) for name in chosen]
    first = feeds[0]
    models = model_path(root)
    package = f"{models}/{first.package}"

    def free(folder: str, name: str) -> str:
        """The layer's own file, or one of the feed's beside the one there is."""
        path = f"{folder}/{name}.yml"
        return path if not (root / path).exists() else f"{folder}/{first.feed}.yml"

    files = {
        free(f"{models}/sources/{app.name}", "sources"): _source(feeds, in_domain),
        free(f"{package}/staging", "staging"): _staging_yml(feeds, in_domain),
        free(f"{package}/marts", "marts"): _marts_yml(feeds, in_domain),
    }
    mode = Mode(line_length=style.line_length)
    for feed, (metric, look_alike) in zip(
        feeds, _metric_names(root, feeds, style), strict=True
    ):
        files |= {
            f"{package}/staging/{feed.staging}.sql": format_string(
                _staging_sql(feed), mode
            ),
            f"{package}/marts/{feed.mart}.sql": format_string(_mart_sql(feed), mode),
            f"semantic/models/{feed.package}/{feed.mart}.model.aml": _model_aml(feed),
            f"semantic/datasets/{app.name}/{feed.dataset}.dataset.aml": _dataset_aml(
                feed,
                in_domain,
                metric,
                look_alike,
            ),
        }
    for path in files:
        if (root / path).exists() or (root / path).is_symlink():
            written = root / f"semantic/datasets/{app.name}"
            left = [
                name
                for name in app.document["feeds"]
                if not (written / f"{app.name}_{name}.dataset.aml").exists()
            ]
            raise refuse(
                codes.APPS_EXISTS,
                "This command writes a feed's files once, and never over one that is "
                "there",
                field="--feed",
                value=path,
                suggestion=f"Change {path} by hand, or name the feeds that have no "
                "files yet with --feed"
                + (f", such as --feed {left[0]}." if left else "."),
            )
    for name, text in _readmes(feeds).items():
        if not (root / package / name).exists():
            files[f"{package}/{name}"] = text
    return {path: text.encode() for path, text in files.items()}


def write_feed(
    root: Path, files: Mapping[str, bytes], *, dry_run: bool
) -> tuple[tuple[str, ...], str]:
    """The files that are new, and their diff. All of them are written, or none."""
    changed, diff = compare({}, dict(files))

    def write(base: Path) -> None:
        for name, data in files.items():
            safe_write(base, base / name, data)

    if not dry_run:
        atomic_applied(root, write)
    return changed, diff
