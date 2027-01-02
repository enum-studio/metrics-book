"""References in the shell and built-in page blocks, using the shared AML read."""

import json
import re
from collections import Counter
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass, replace
from difflib import get_close_matches
from functools import cache
from math import isfinite
from pathlib import Path
from typing import Any
from urllib.parse import unquote

import yaml
from jsonschema import Draft202012Validator

from metrics_book import reading_time
from metrics_book.assets import ASSETS
from metrics_book.brand.check import check_brand
from metrics_book.brand.look import unsafe_text
from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.layouts import fills
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.page_plan import (
    MAX_PAGE_QUERIES,
    STATEMENT_MAX_LINES,
    WARN_PAGE_QUERIES,
    MetricRef,
    blocks_to_move,
    plan_page,
)
from metrics_book.palettes.resolve import PaletteError, resolve_project
from metrics_book.palettes.resolve import resolve as resolve_palette
from metrics_book.project import (
    DEFAULT_PALETTE,
    STACK_FILE,
    ProjectError,
    parse_yaml,
)
from metrics_book.project.entity_keys import names_entity
from metrics_book.project.inputs import definition_inputs
from metrics_book.project.layouts import (
    layout_files,
    layout_problems,
    page_layout,
    page_problems,
)
from metrics_book.project.live_columns import take_live
from metrics_book.project.map_places import (
    MAX_TILES,
    Bounds,
    place_problems,
    too_many_tiles,
)
from metrics_book.project.metric_values import (
    SCHEMA,
    breakdown_field,
    metric_date,
    read_metric_values,
    resolve,
)
from metrics_book.project.pages import (
    COMPARISONS,
    HOME_METRICS,
    PERIODS,
    block_catalog,
    entity_label,
    entity_parameter,
    load_shell,
    menu_entries,
    page_filters,
    page_parameter,
    pages_of,
    parent_page,
    reserved_path,
)
from metrics_book.project.parts import part_problems
from metrics_book.project.scripts import (
    SCRIPT_NAME,
    folder_file_findings,
    oversize,
    script_text,
    shell_scripts,
)
from metrics_book.project.styles import FILE as STYLESHEET
from metrics_book.project.styles import (
    check_styles,
    class_notes,
    class_problems,
    layout_uses,
    page_uses,
)
from metrics_book.project.styles import refusal as style_refusal
from metrics_book.project.table_splits import split_tables, table_splits
from metrics_book.project.tile_links import Where, tile_link
from metrics_book.project.ui import ui_problems
from metrics_book.semantic_rules.aml import AmlBlock
from metrics_book.semantic_rules.apps import (
    ReportHead,
    app_actions,
    entity_record_types,
    fill_actions,
    row_actions,
)
from metrics_book.semantic_rules.guides import guide_problems
from metrics_book.semantic_rules.links import BRACKET_LINK, METRIC_LINK
from metrics_book.semantic_rules.live_columns import (
    drop_live_sort,
    key_problem,
    live_apps,
    live_problems,
    open_problems,
    row_action_problem,
    view_problems,
    written_elsewhere,
)
from metrics_book.semantic_rules.menu_folders import (
    folder_shape_problems,
    menu_problems,
)
from metrics_book.semantic_rules.row_fill import Columns, fill_problems, names_of
from metrics_book.semantic_rules.rules import (
    CATALOG_PREFIXES,
    PAGE_PREFIX,
    Problem,
    bracket_links,
    markdown_safety_sentences,
    markdown_tokens,
    metric_addresses,
    metric_short_name,
    page_link_spelling,
    page_links,
)
from metrics_book.semantic_rules.shell_scripts import shell_script_problems
from metrics_book.semantic_rules.table_breakdowns import FAN_OUT, TableBreakdowns
from metrics_book.semantic_rules.tagged_fields import TaggedFields
from metrics_book.semantic_rules.terms import Document, invalid_yaml, read_document
from metrics_book.templates.library import MANIFEST

COLUMN_LABEL_MAX = 60
HINT_MAX = 400


def free_path(leaf: str, taken: Iterable[str]) -> str:
    """guides/<leaf>, or the first of guides/<leaf>-2, -3 ... no page uses."""
    taken = set(taken)
    path = f"guides/{leaf}"
    n = 2
    while path in taken:
        path = f"guides/{leaf}-{n}"
        n += 1
    return path


def where_values(value: Any) -> list[Any]:
    """The values a figure's `where` keeps of one field: one, or any of a list."""
    return value if isinstance(value, list) else [value]


def name_in_words(name: str) -> str:
    """A field's name as a reader would say it: `partner_status`, Partner status."""
    words = name.rsplit(".", 1)[-1].replace("_", " ")
    return words[:1].upper() + words[1:]


def _fits(value: object, kind: str | None) -> bool:
    """Whether a `where` value is one a dimension of this type holds."""
    if kind == "truefalse":
        return isinstance(value, bool)
    if kind == "number":
        return (
            isinstance(value, (int, float))
            and not isinstance(value, bool)
            and isfinite(value)
        )
    # anfra reads a line or paragraph separator as the end of the line.
    return (
        isinstance(value, str)
        and not unsafe_text(value)
        and not {"\u2028", "\u2029"} & set(value)
    )


# What to write for a value that does not fit, by the dimension's type.
WHERE_FIX = {
    "truefalse": "Write true or false, without quotes",
    "number": "Write a number, without quotes",
    "text": "Write the text the field holds, in quotes when YAML would read it as "
    'something else, such as "no" or "2026"',
}


def datasets_holding(blocks: Sequence[AmlBlock], dimension: str) -> set[str]:
    """The datasets whose models include the dimension's model, or which are
    named by it."""
    owner = dimension.split(".")[0]
    return {
        b.name
        for b in blocks
        if b.kind == "dataset" and (owner in b.models or b.name == owner)
    }


def narrows(blocks: Sequence[AmlBlock], parent: str, child: str) -> bool:
    """Whether a filter on parent can narrow child's list: parent is another
    dimension, and in some dataset that holds child's model its model is child's
    own, or one reached from it through active many-to-one or one-to-one
    joins, as the web app reads them."""
    model, above = child.partition(".")[0], parent.partition(".")[0]
    for block in blocks:
        if parent == child or block.kind != "dataset":
            continue
        if model not in block.models or above not in block.models:
            continue
        reached, queue = {model}, [model]
        for each in queue:
            for join in block.relationships:
                source, _, target, _, active, direction, operator = join
                if not active or operator == "many_to_many":
                    continue
                if source == each:
                    onward = target
                elif target == each and operator != ">" and direction == "two_way":
                    onward = source
                else:
                    continue
                if onward not in reached:
                    reached.add(onward)
                    queue.append(onward)
        if above in reached:
            return True
    return False


def header_dimensions(
    header: Mapping[str, Any],
) -> list[tuple[tuple[str | int, ...], str]]:
    """The dimensions a page's `header` shows, each with its place in it."""
    found: list[tuple[tuple[str | int, ...], str]] = [
        ((key,), header[key]) for key in ("status", "image") if key in header
    ]
    for at, fact in enumerate(header.get("facts", [])):
        if isinstance(fact, str):
            found.append((("facts", at), fact))
        elif "dimension" in fact:
            found.append((("facts", at, "dimension"), fact["dimension"]))
    return found


def header_datasets(
    header: Mapping[str, Any], entity: str, blocks: Sequence[AmlBlock]
) -> set[str]:
    """The datasets that answer every dimension of a page's `header` for the
    page's entity."""
    holding = datasets_holding(blocks, entity)
    for _, name in header_dimensions(header):
        holding &= datasets_holding(blocks, name)
    return holding


def header_dataset(
    header: Mapping[str, Any],
    entity: str,
    label: Mapping[str, Any] | None,
    blocks: Sequence[AmlBlock],
) -> str | None:
    """The one dataset the header reads: the one it names, else the one whose
    label names the entities, else the only one. None when that names none."""
    holding = header_datasets(header, entity, blocks)
    if "dataset" in header:
        return header["dataset"] if header["dataset"] in holding else None
    if label is not None and label["dataset"] in holding:
        return str(label["dataset"])
    if len(holding) == 1 or not header_dimensions(header):
        return min(holding, default=None)
    return None


def applied_tiles(document: Mapping[str, Any]) -> list[dict[str, Any]]:
    """The tiles of a page that say which entities they apply to."""
    return [
        entry
        for section in document.get("sections", [])
        for block in section.get("blocks", [])
        for entry in block.get("kpi_tiles", {}).get("metrics", [])
        if isinstance(entry, dict) and "applies_when" in entry
    ]


def table_metrics(
    inputs: Mapping[str, Any], metric_datasets: Mapping[str, Collection[str]]
) -> list[tuple[int, str, str]]:
    """A table's metric columns, each with its place, name and the one dataset
    that defines it. A name several datasets define is refused by the build."""
    found = []
    for at, column in enumerate(inputs.get("columns", [])):
        name = column if isinstance(column, str) else column.get("metric")
        holders = metric_datasets.get(name, ()) if isinstance(name, str) else ()
        if isinstance(name, str) and len(holders) == 1:
            found.append((at, name, next(iter(holders))))
    return found


def table_fields(
    inputs: Mapping[str, Any], metric_datasets: Mapping[str, Collection[str]]
) -> list[str]:
    """The `model.field` names a table reads from its main dataset beside its
    rows: its label, dimension columns, the keys their links open by, and segments.
    A bare name is a field of the rows' own model."""
    columns = [
        column if isinstance(column, str) else column.get("dimension")
        for column in inputs.get("columns", [])
    ]
    names = [
        inputs.get("label"),
        *(
            column.get("key")
            for column in inputs.get("columns", [])
            if isinstance(column, dict)
        ),
        *(name for name in columns if name not in metric_datasets),
        *(
            value if key == "mine" else key
            for key, value in inputs.get("segments", {}).items()
        ),
    ]
    return [name for name in names if isinstance(name, str) and "." in name]


def table_main(
    inputs: Mapping[str, Any],
    row_datasets: Collection[str],
    blocks: Sequence[AmlBlock],
    metric_datasets: Mapping[str, Collection[str]],
) -> str | None:
    """The dataset that decides a table's rows: the one it names, else the
    first in column order that answers a metric column and holds the rows,
    label, dimension columns and segments."""
    named = inputs.get("dataset")
    if isinstance(named, str):
        return named
    holding = set(row_datasets)
    for field in table_fields(inputs, metric_datasets):
        holding &= datasets_holding(blocks, field)
    return next(
        (
            dataset
            for _, _, dataset in table_metrics(inputs, metric_datasets)
            if dataset in holding
        ),
        None,
    )


# These built-in renderers do not use the period. A custom drawing always gets it.
PERIODLESS_BLOCKS = frozenset({"glossary", "naming", "prose", "records"})


def table_column_periods(
    inputs: Mapping[str, Any],
    metric_datasets: Mapping[str, Collection[str]],
    values: dict[str, Any],
) -> list[tuple[int, str, bool]]:
    """Each metric column's index, its dataset and whether the period narrows it:
    its metric has a date, and the table does not say `period: false`."""
    follows = inputs.get("period") is not False
    return [
        (at, dataset, follows and metric_date(values, dataset, name) is not None)
        for at, name, dataset in table_metrics(inputs, metric_datasets)
    ]


def table_dates(
    main: str | None, columns: Sequence[tuple[int, str, bool]]
) -> str | None:
    """What the period leaves alone, using the first metric in each dataset."""
    first: dict[str, bool] = {}
    for _, dataset, dated in columns:
        first.setdefault(dataset, dated)
    if not any(first.values()):
        return "all"
    return None if main is None or first.get(main) else "rows"


def shell_icons() -> list[str]:
    """The lucide icon names a shell page may name; the web draws the same."""
    names: list[str] = json.loads((ASSETS / "shell_icons.json").read_text())
    return names


def area_names(root: Path, blocks: Sequence[AmlBlock]) -> set[str]:
    areas = {p.stem for p in (root / "areas").rglob("*.yml")}
    return areas or {
        tag.removeprefix("domain:").split(".")[0]
        for block in blocks
        for field in block.fields
        if field.kind == "metric"
        for tag in field.tags
        if tag.startswith("domain:")
    }


def map_datasets(
    model: str, metric_names: Iterable[str], blocks: Sequence[AmlBlock]
) -> set[str]:
    """The datasets that hold a map's points' model and every one of its
    metrics; with no metrics, every dataset that holds the model."""
    holders = {
        b.name
        for b in blocks
        if b.kind == "dataset" and (model in b.models or b.name == model)
    }
    for name in metric_names:
        holders &= {
            b.name
            for b in blocks
            if b.kind == "dataset"
            and any(f.kind == "metric" and f.name == name for f in b.fields)
        }
    return holders


def check_pages(
    root: Path,
    blocks: Sequence[AmlBlock],
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> list[Problem]:
    home = root.parent
    paths = sorted(definition_inputs(home, "pages"))
    shell_path = home / "shell.yml"
    scripts, script_problems = block_scripts(home)
    used_scripts: set[str] = set()
    pages = {p.relative_to(home / "pages").with_suffix("").as_posix() for p in paths}
    metrics = {f.name for b in blocks for f in b.fields if f.kind == "metric"}
    addresses = metric_addresses(root, blocks, conventions)
    table_breakdowns = TableBreakdowns(blocks)
    metric_datasets: dict[str, set[str]] = {}
    for block in blocks:
        if block.kind == "dataset":
            for field in block.fields:
                if field.kind == "metric":
                    metric_datasets.setdefault(field.name, set()).add(block.name)
    dimensions = [f for b in blocks for f in b.fields if f.kind == "dimension"]
    qualified = {f"{f.owner}.{f.name}" for f in dimensions}
    dimension_fields = {f"{f.owner}.{f.name}": f for f in dimensions}
    dimension_names = {f.name for f in dimensions}
    rows_named: dict[str, list[str]] = {}
    for f in dimensions:
        rows_named.setdefault(f.name, []).append(f"{f.owner}.{f.name}")
    named_fields = {b.name: {f"{b.name}.{f.name}" for f in b.fields} for b in blocks}
    areas = area_names(root, blocks)

    @cache
    def view_facts() -> TaggedFields:
        # app_files reads pages' rules, so it is imported when first asked.
        from metrics_book.project.app_files import field_tags
        from metrics_book.project.policy_tags import load_policy_tags

        return field_tags(home, set(load_policy_tags(home)), blocks)

    def view_tags(dimension: str) -> set[str]:
        return view_facts().dimension_tags(dimension)

    def metric_tags(dataset: str, metric: str) -> set[str]:
        facts = view_facts()
        return {
            tag
            for field, block in facts.metrics(metric)
            if block.name == dataset
            for read in facts.reads(field, block)
            for tag in read.tags
        }

    def operation_unmask(app: str, operation: str) -> list[str]:
        written = (live_apps(home) or {}).get(app, {}).get("operations", {})
        return list(written.get(operation, {}).get("unmask", []))

    def operation_unbound(app: str, operation: str) -> bool:
        written = (live_apps(home) or {}).get(app, {}).get("operations", {})
        return operation in written and "entity" not in written[operation]

    files = {
        kind: {p.stem for p in definition_inputs(home, kind)}
        for kind in ("records", "actions", "alerts")
    }
    entity_records = set(entity_record_types(home))
    for_apps = app_actions(home)
    fillable = fill_actions(home)
    fill_columns = Columns(
        names_of(blocks),
        {
            (block.name, field.name): field.type
            for block in blocks
            if block.kind == "dataset"
            for field in block.fields
            if field.kind == "metric"
        },
        {name: field.type for name, field in dimension_fields.items()},
        table_breakdowns.one_per_row,
        view_tags,
        metric_tags,
        operation_unmask,
        operation_unbound,
    )
    on_a_row = row_actions(home)
    tree_roots = set()
    edge_parents: dict[str, set[str]] = {"sum": set(), "product": set()}
    # Each sum edge's signed children, the first edge per parent, to prove a
    # profit and loss statement adds up.
    sum_edges: dict[str, list[tuple[str, int]]] = {}
    for path in root.rglob("metric_tree.yml"):
        tree = parse_yaml(path.relative_to(home).as_posix(), path.read_text())
        tree_roots.update(tree["roots"])
        for edge in tree.get("edges", []):
            if edge.get("operator") in edge_parents:
                edge_parents[edge["operator"]].add(edge["parent"])
            if edge.get("operator") == "sum":
                sum_edges.setdefault(
                    edge["parent"],
                    [
                        (child["metric"], -1 if child.get("sign") == -1 else 1)
                        for child in edge.get("children", [])
                    ],
                )
    found: list[Problem] = [*script_problems, *shell_script_problems(home)]
    where: tuple[str | int, ...]
    terms = {p.stem for p in (home / "terms").rglob("*.md")}
    project_places_seen: set[Bounds] = set()

    def refuse_at(
        document: Document,
        where: Sequence[str | int],
        code: str,
        value: object,
        rule: str,
        suggestion: str,
    ) -> None:
        found.append(
            replace(
                document.problem(where, rule),
                code=code,
                value=value,
                rule=rule,
                suggestion=suggestion,
            )
        )

    def reference(
        document: Document,
        where: Sequence[str | int],
        value: object,
        choices: Iterable[str],
        code: str,
        rule: str = "",
    ) -> None:
        choices = sorted(set(choices))
        if value not in choices:
            nearest = get_close_matches(str(value), choices, n=1, cutoff=0)
            refuse_at(
                document,
                where,
                code,
                value,
                rule or "Names must exist in the project",
                nearest[0] if nearest else "Declare a matching name in the project",
            )

    def dimension(
        document: Document,
        where: Sequence[str | int],
        value: str,
        model: str | None = None,
    ) -> None:
        choices = (
            qualified
            if "." in value
            else {f.name for f in dimensions if model is None or f.owner == model}
        )
        reference(document, where, value, choices, codes.PAGES_UNKNOWN_DIMENSION)

    default_paths = {(home / path).absolute() for path in default_style}

    def style_of(document: Document) -> Conventions:
        return DEFAULTS if document.path.absolute() in default_paths else conventions

    def check_markdown(
        document: Document,
        where: tuple[str | int, ...],
        text: str,
        noun: str,
        prefixes: tuple[str, ...] = CATALOG_PREFIXES,
    ) -> None:
        """A page's Markdown: safe to draw, and every link names something."""
        for sentence in markdown_safety_sentences(text, relative_prefixes=prefixes):
            refuse_at(
                document,
                where,
                "semantic_rule",
                text,
                f"{noun} must follow the metric Markdown safety rules",
                sentence,
            )
        for fault in addresses.problems(text):
            refuse_at(
                document,
                where,
                codes.PAGES_LINK_SPELLING
                if fault.spelling
                else codes.PAGES_UNKNOWN_METRIC,
                fault.value,
                fault.rule,
                fault.suggestion,
            )
        for token in markdown_tokens(text):
            if token.type != "link_open":
                continue
            href = token.attrGet("href")
            target = unquote(href) if isinstance(href, str) else ""
            prefix = "/catalog/terms/"
            if target.startswith(prefix):
                key = target.removeprefix(prefix)
                if key.startswith("dimension:"):
                    dimension(document, where, key.removeprefix("dimension:"))
                else:
                    reference(
                        document,
                        where,
                        key.removeprefix("term:"),
                        terms,
                        "semantic_document",
                        "Links must name a term in the project",
                    )

    def app_action(
        document: Document,
        where: tuple[str | int, ...],
        name: object,
        block: str,
        inputs: Mapping[str, Any],
    ) -> bool:
        """Whether it is an action of an app; refused where this place, a block or the
        page itself, may not offer one."""
        action = for_apps.get(str(name))
        if action is None:
            return False
        problem = row_action_problem(
            str(name),
            action["target"],
            block,
            inputs,
            live_apps(home) or {},
            rows_named,
        )
        if problem is not None:
            refuse_at(document, where, codes.PAGES_APP_ACTION, name, *problem)
        return True

    def table_key(
        document: Document,
        where: tuple[str | int, ...],
        name: object,
        inputs: Mapping[str, Any],
    ) -> None:
        """Holds a table's action to a key that is the primary key of the entity's
        model: refused on a connection, which is sent the key, and warned of for a
        record action, which projects already list this way."""
        action = on_a_row.get(str(name), {})
        target, entity = action.get("target"), action.get("entity")
        if not isinstance(target, dict) or not isinstance(entity, str):
            return
        # A drawn table has no row buttons: its script passes the key it chooses.
        if "draw" in inputs:
            return
        if target.keys().isdisjoint(("connection", "connections", "records")):
            return
        if problem := key_problem(
            str(name), entity, inputs, rows_named, dimension_fields
        ):
            if "records" not in target:
                refuse_at(document, where, codes.PAGES_APP_ACTION, name, *problem)
                return
            # check_splits already refuses a table of several splits its row actions.
            if table_splits(inputs):
                return
            refuse_at(document, where, codes.PAGES_RECORD_KEY, name, *problem)
            found[-1] = replace(found[-1], severity="warning")

    def needs_row(
        document: Document,
        where: tuple[str | int, ...],
        name: object,
        record_type: str | None = None,
    ) -> None:
        """Refuses an action that starts on a row where there is none: under a page's
        own `actions`, or above the records of a records block."""
        action = on_a_row.get(str(name))
        if action is None:
            return
        target = action.get("target")
        entity = action.get("entity")
        if (
            record_type is not None
            and isinstance(target, dict)
            and target.get("records") == record_type
        ):
            instead = f"Remove {name}: the block offers it already"
        elif isinstance(entity, str):
            instead = (
                f"List {name} under actions of a table whose rows are {entity}, "
                "which offers it on each row"
            )
        else:
            instead = (
                f"Remove {name}, or give it does: create, or does: read without entity"
            )
        refuse_at(
            document,
            where,
            codes.PAGES_ACTION_NEEDS_ROW,
            name,
            f"{name} starts on a row, and "
            + ("a page has none" if record_type is None else "nothing here is one"),
            instead,
        )

    def check_page_actions(document: Document) -> None:
        for at, name in enumerate(document.value.get("actions", [])):
            if app_action(document, ("actions", at), name, "page", {}):
                continue
            reference(
                document,
                ("actions", at),
                name,
                files["actions"],
                codes.PAGES_UNKNOWN_ACTION,
                "Names must exist in the project",
            )
            needs_row(document, ("actions", at), name)

    def check_page_links(
        document: Document, where: tuple[str | int, ...], text: str
    ) -> None:
        """Every page a text links is one of the project that opens without a key."""
        if spelling := page_link_spelling(text):
            refuse_at(
                document,
                where,
                codes.PAGES_LINK_SPELLING,
                text,
                "A text links a page in one spelling",
                spelling,
            )
            return
        for link in sorted(set(page_links(text))):
            reference(
                document,
                where,
                link,
                [name for name in pages if page_parameter(name, pages) is None],
                codes.PAGES_UNKNOWN_PAGE,
                "A text links a page of the project that opens without a key",
            )

    def check_hint(document: Document, where: tuple[str | int, ...], hint: str) -> None:
        check_markdown(document, where, hint, "A hint")
        # The api decides who may see a hint by every metric it names, in code too.
        for name in sorted(set(BRACKET_LINK.findall(hint)) - bracket_links(hint)):
            reference(document, where, name, metrics, codes.PAGES_UNKNOWN_METRIC)
        # A reader sees a metric's words and not its address.
        length = len(METRIC_LINK.sub(lambda link: link["words"], hint))
        if length > HINT_MAX:
            refuse_at(
                document,
                where,
                codes.PAGES_HINT_TOO_LONG,
                f"{length} characters",
                f"A hint holds at most {HINT_MAX} characters",
                f"Shorten it by {length - HINT_MAX} characters, or move the "
                "explanation to a page of kind: guide and link to it",
            )

    def refuse_prose(
        document: Document,
        index: int,
        section: dict[str, Any],
        where: tuple[str | int, ...],
    ) -> None:
        """The project keeps text off its dashboards (pages.prose_blocks)."""
        path = document.path.relative_to(home).as_posix()
        rule_id = "pages.prose_blocks"
        if exceptions is not None and exceptions.waives(rule_id, path, path=True):
            return
        title = section.get("title")
        place = f'section "{title}"' if title else f"sections[{index}], untitled"
        refuse_at(
            document,
            where,
            codes.PAGES_PROSE_BLOCK,
            f"{path}: {place}",
            "Only a page of kind: guide holds a prose block "
            "(conventions.yml pages.prose_blocks)",
            (
                "Move the text to hint: on this section"
                if title
                else "Move the text to hint: on the page or on the block it explains"
            )
            + ", or remove it",
        )
        found[-1] = replace(found[-1], rule_id=rule_id, exception_path=path)

    def check_map_heat(
        document: Document,
        where: tuple[str | int, ...],
        inputs: dict[str, object],
        heat: dict[str, object],
    ) -> None:
        """A map's heat layer: its fields are dimensions, its metric exists, and
        one dataset holds every model its fields name and its metric
        (pages.map_heat_dataset). A map with heat shows its points over it, so
        it offers no heatmap of the points and no script draws it
        (pages.map_heat_views)."""
        at = (*where, "heat")
        views = inputs.get("views")
        if isinstance(views, list) and "heatmap" in views:
            refuse_at(
                document,
                (*where, "views", views.index("heatmap")),
                codes.PAGES_MAP_HEAT_VIEWS,
                "heatmap",
                "A map with a heat layer draws its points over the heat, "
                "so it offers no heatmap of the points",
                "Remove heatmap from views"
                + (
                    ""
                    if [v for v in views if v != "heatmap"]
                    else ", or leave views out"
                ),
            )
        if "draw" in inputs:
            refuse_at(
                document,
                at,
                codes.PAGES_MAP_HEAT_VIEWS,
                inputs["draw"],
                "A map drawn by a script draws its points alone, "
                "so it takes no heat layer",
                "Remove heat, or remove draw to show the heat under the points",
            )
        fields = {
            key: str(heat[key])
            for key in ("points", "latitude", "longitude", "label")
            if key in heat
        }
        known = True
        for key, field in fields.items():
            if field not in qualified:
                known = False
                reference(
                    document,
                    (*at, key),
                    field,
                    qualified,
                    codes.PAGES_UNKNOWN_DIMENSION,
                    f"A heat layer's {key} names a dimension, model.field",
                )
        raw = str(heat.get("metric", ""))
        named_dataset, dot, bare = raw.rpartition(".")
        if bare not in metrics:
            reference(
                document,
                (*at, "metric"),
                bare,
                metrics,
                codes.PAGES_UNKNOWN_METRIC,
                "A heat layer's metric must exist in the project",
            )
            return
        if not known:
            return
        models = {field.split(".")[0] for field in fields.values()}
        holding = {
            b.name
            for b in blocks
            if b.kind == "dataset"
            and all(model in b.models or model == b.name for model in models)
        }
        holders = holding & metric_datasets.get(bare, set())
        if dot:
            holders &= {named_dataset}
        chosen = heat.get("dataset")
        listed = ", ".join(sorted(models))
        if chosen is not None:
            if chosen not in holders:
                refuse_at(
                    document,
                    (*at, "dataset"),
                    codes.PAGES_MAP_HEAT_DATASET,
                    chosen,
                    "A heat layer's dataset holds every model its fields name "
                    "and its metric",
                    "Set dataset to " + " or ".join(sorted(holders))
                    if holders
                    else f"Name fields and a metric one dataset holds: {listed} "
                    f"and {bare}",
                )
        elif not holders:
            # Which half the project lacks: a dataset with every model, or
            # one of those with the metric.
            refuse_at(
                document,
                (*at, "metric") if holding else (*at, "points"),
                codes.PAGES_MAP_HEAT_DATASET,
                bare if holding else fields["points"],
                "One dataset must hold every model a heat layer's fields name "
                "and its metric",
                (
                    "Use a metric of "
                    + ", ".join(sorted(holding))
                    + f", or add {bare} to one of them"
                )
                if holding
                else f"Name the heat's fields from one dataset's models; no "
                f"dataset holds {listed}",
            )
        elif len(holders) > 1:
            refuse_at(
                document,
                (*at, "dataset"),
                codes.PAGES_MAP_HEAT_DATASET,
                ", ".join(sorted(holders)),
                "A heat layer whose places and metric several datasets hold "
                "names its dataset",
                "Set dataset to " + " or ".join(sorted(holders)),
            )

    def check_map_mix(
        document: Document,
        where: tuple[str | int, ...],
        inputs: dict[str, object],
        mix: dict[str, object],
        names: list[str],
    ) -> None:
        """A map's mix splits its first metric by a dimension of the map's
        dataset, and sets each point's parts against all points', so the metric
        adds up (pages.map_mix)."""
        by = str(mix.get("by", ""))
        first = names[0].rpartition(".")[2] if names else ""
        model = str(inputs["points"]).split(".")[0]
        holders = map_datasets(model, [first] if first in metrics else [], blocks)
        if "dataset" in inputs:
            holders &= {str(inputs["dataset"])}
        held = {
            each
            for b in blocks
            if b.kind == "dataset" and b.name in holders
            for each in (b.name, *b.models)
        }
        reference(
            document,
            (*where, "mix", "by"),
            by,
            {f"{f.owner}.{f.name}" for f in dimensions if f.owner in held} or qualified,
            codes.PAGES_UNKNOWN_DIMENSION,
            "A map's mix is split by a dimension of the map's dataset",
        )
        tags = {
            tag
            for b in blocks
            if b.kind == "dataset" and b.name in holders
            for f in b.fields
            if f.kind == "metric" and f.name == first
            for tag in f.tags
        }
        if first in metrics and holders and "rollup:sum" not in tags:
            refuse_at(
                document,
                (*where, "metrics", 0),
                codes.PAGES_MAP_MIX,
                names[0],
                "A map's mix compares shares of its first metric, so that metric "
                "adds up: it carries rollup:sum",
                "List a metric tagged rollup:sum first, or remove mix",
            )

    def check_map(
        document: Document, where: tuple[str | int, ...], inputs: dict[str, object]
    ) -> None:
        """A map's fields are dimensions of its points' model, and one dataset
        holds that model and every metric (pages.map_dataset). Its places are
        named once and sized as a place (pages.map_places)."""
        points = str(inputs["points"])
        model = points.split(".")[0]
        reference(
            document,
            (*where, "points"),
            points,
            qualified,
            codes.PAGES_UNKNOWN_DIMENSION,
            "A map's points name a dimension, model.field",
        )
        own = {f"{f.owner}.{f.name}" for f in dimensions if f.owner == model}
        for key in ("latitude", "longitude", "label", "category"):
            if key in inputs:
                reference(
                    document,
                    (*where, key),
                    inputs[key],
                    own or qualified,
                    codes.PAGES_UNKNOWN_DIMENSION,
                    f"A map's {key} must be a dimension of its points' model",
                )
        listed = inputs["metrics"]
        names = [str(m) for m in listed] if isinstance(listed, list) else []
        known = [m for m in names if m in metrics]
        if own and known:
            holders = map_datasets(model, known, blocks)
            if "image" in inputs:
                chosen_dataset = inputs.get("dataset")
                held = {
                    each
                    for b in blocks
                    if b.kind == "dataset"
                    and b.name in holders
                    and chosen_dataset in (None, b.name)
                    for each in (b.name, *b.models)
                }
                reference(
                    document,
                    (*where, "image"),
                    inputs["image"],
                    {f"{f.owner}.{f.name}" for f in dimensions if f.owner in held}
                    or qualified,
                    codes.PAGES_UNKNOWN_DIMENSION,
                    "A map's image must be a dimension of the map's dataset",
                )
            model_datasets = map_datasets(model, [], blocks)
            if "dataset" in inputs:
                chosen = inputs["dataset"]
                if chosen not in holders:
                    refuse_at(
                        document,
                        (*where, "dataset"),
                        codes.PAGES_MAP_DATASET,
                        chosen,
                        "A map's dataset holds its points' model and every metric",
                        "Set dataset to " + ", ".join(sorted(holders))
                        if holders
                        else f"Use metrics of a dataset that holds {model}: "
                        + ", ".join(sorted(model_datasets)),
                    )
            elif not holders:
                # The first metric no dataset of the model holds, else the
                # last, which splits the rest across datasets.
                stray = next(
                    (m for m in known if not metric_datasets[m] & model_datasets),
                    known[-1],
                )
                refuse_at(
                    document,
                    (*where, "metrics", names.index(stray)),
                    codes.PAGES_MAP_DATASET,
                    stray,
                    "One dataset must hold a map's points' model and every metric",
                    "Use metrics from "
                    + (", ".join(sorted(model_datasets)) or f"a dataset with {model}")
                    + ", or show this metric on its own map",
                )
            elif len(holders) > 1:
                refuse_at(
                    document,
                    (*where, "dataset"),
                    codes.PAGES_MAP_DATASET,
                    ", ".join(sorted(holders)),
                    "A map whose points and metrics several datasets hold "
                    "names its dataset",
                    "Set dataset to " + ", ".join(sorted(holders)),
                )
        mix = inputs.get("mix")
        if isinstance(mix, dict):
            check_map_mix(document, where, inputs, mix, names)
        count = inputs.get("count")
        if isinstance(count, dict) and count.get("metric") not in names:
            # The count is read, refused and masked as a metric of the map.
            refuse_at(
                document,
                (*where, "count", "metric"),
                codes.PAGES_MAP_COUNT,
                str(count.get("metric", "")),
                "A map's count is one of its own metrics",
                f"Add {count.get('metric', '')} to the map's metrics",
            )
        heat = inputs.get("heat")
        if isinstance(heat, dict):
            check_map_heat(document, where, inputs, heat)
        places = inputs.get("places")
        sized = True
        for place in place_problems(places if isinstance(places, list) else ()):
            sized = False
            refuse_at(
                document,
                (*where, "places", place.index, *place.field),
                codes.PAGES_MAP_PLACES,
                place.value,
                place.rule,
                place.suggestion,
            )
        if sized and isinstance(places, list) and places:
            # The job keeps one set for every page, so its cap is the project's.
            before = too_many_tiles(sorted(project_places_seen))
            project_places_seen.update(Bounds.read(p["bounds"]) for p in places)
            over = too_many_tiles(sorted(project_places_seen))
            if over is not None and before is None:
                refuse_at(
                    document,
                    (*where, "places"),
                    codes.PAGES_MAP_PLACES,
                    over[0],
                    f"The project's places together need at most {MAX_TILES} "
                    f"map tiles; these need {over[0]}",
                    over[1],
                )
        if "link" in inputs:
            link = inputs["link"]
            reference(document, (*where, "link"), link, pages, codes.PAGES_UNKNOWN_PAGE)
            parameter = entity_parameter(str(link))
            if (
                link in pages
                and parameter
                and not names_entity(points, parameter, planner_facts().values)
            ):
                refuse_at(
                    document,
                    (*where, "points"),
                    codes.PAGES_LINK_PARAMETER,
                    points,
                    "A linked entity parameter must match the map's points, or "
                    "points is declared its key under entity_keys in "
                    "semantic/metric_values.yml",
                    f"{model}.{parameter}",
                )

    def check_breakdowns(
        document: Document, where: tuple[str | int, ...], inputs: dict[str, Any]
    ) -> None:
        """A tile unfolds into a breakdown its metric offers in
        metric_values.yml, the one place a breakdown's field is named."""
        values = planner_facts().values
        for k, entry in enumerate(inputs["metrics"]):
            own = isinstance(entry, dict) and "breakdown" in entry
            name = entry["breakdown"] if own else inputs.get("breakdown")
            metric = entry["metric"] if isinstance(entry, dict) else entry
            dataset, _, bare = metric.rpartition(".")
            holders = metric_datasets.get(bare, set())
            if name in (None, "none") or (
                dataset not in holders if dataset else not holders
            ):
                continue
            # A bare name in several datasets is refused when the page is built.
            dataset = dataset or min(holders)
            if breakdown_field(values, dataset, bare, name) is not None:
                continue
            offered: Any = resolve(values, dataset, f"{dataset}.{bare}").values
            choices = ", ".join(sorted(offered["breakdowns"]))
            refuse_at(
                document,
                (*where, "metrics", k, "breakdown") if own else (*where, "metrics", k),
                codes.PAGES_BREAKDOWN_NOT_OFFERED,
                f"{metric} by {name}",
                "A tile unfolds into a breakdown its metric offers in "
                "semantic/metric_values.yml",
                (
                    f"Give {metric} a breakdown of its own: {choices}, none; or add "
                    if choices
                    else f"Give {metric} the breakdown none, or add "
                )
                + f"{name} under datasets.{dataset}.breakdowns and to "
                f"metrics.{dataset}.{bare}.breakdowns",
            )

    def check_tile_links(
        document: Document,
        where: tuple[str | int, ...],
        inputs: dict[str, Any],
        parameter: str | None,
    ) -> None:
        """A tile's number opens a page that shows the same group: what
        tile_links.py refuses, at the entry that says it."""
        values = planner_facts().values
        source = document.path.relative_to(home / "pages").with_suffix("").as_posix()
        owned = [f"{f.owner}.{f.name}" for f in dimensions if f.name == parameter]
        if parameter is not None and len(owned) != 1:
            return  # pages.entity_parameter already refuses the page.
        for k, entry in enumerate(inputs["metrics"]):
            if not isinstance(entry, dict) or "link" not in entry:
                continue
            metric = entry["metric"]
            dataset, _, bare = metric.rpartition(".")
            holders = metric_datasets.get(bare, set())
            if dataset not in holders if dataset else not holders:
                continue
            dataset = dataset or min(holders)
            limits = [
                Where(name, field, where_values(given))
                for name, given in entry.get("where", {}).items()
                if (field := breakdown_field(values, dataset, bare, name))
            ]
            found = tile_link(
                str(entry["link"]),
                source=source,
                pages=page_documents,
                shell_filters=declared_filters,
                where=limits,
                dated=metric_date(values, dataset, bare) is not None,
                every_date=inputs.get("period") is False,
                entity_field=owned[0] if owned else None,
                drawn="draw" in inputs,
            )
            for problem in found if isinstance(found, list) else []:
                refuse_at(
                    document,
                    (*where, "metrics", k, *problem.at),
                    problem.code,
                    problem.value,
                    problem.rule,
                    problem.suggestion,
                )

    def check_applies(
        document: Document,
        where: tuple[str | int, ...],
        inputs: dict[str, Any],
        parameter: str | None,
    ) -> None:
        """What a tile applies to is one field of the page's entity, read with
        its header (docs/decisions/pages.md, A tile that cannot apply)."""
        for k, entry in enumerate(inputs["metrics"]):
            if not isinstance(entry, dict) or "applies_when" not in entry:
                continue
            place = (*where, "metrics", k, "applies_when")
            ((field, kept),) = entry["applies_when"].items()

            def refuse_here(
                at: tuple[str | int, ...],
                value: object,
                rule: str,
                suggestion: str,
                place: tuple[str | int, ...] = place,
            ) -> None:
                refuse_at(
                    document,
                    (*place, *at),
                    codes.PAGES_APPLIES_WHEN,
                    value,
                    rule,
                    suggestion,
                )

            if "draw" in inputs:
                refuse_here(
                    (),
                    field,
                    "A drawn block's script decides what it shows, so its tiles "
                    "take no applies_when",
                    "Remove applies_when, or remove draw",
                )
                continue
            if parameter is None or document.value.get("kind") == "guide":
                refuse_here(
                    (),
                    field,
                    "applies_when asks a field of the page's entity, so it "
                    "stands on an entity page",
                    "Remove applies_when, or move the tile to a page named "
                    "after the entity's key: [product].yml",
                )
                continue
            reference(
                document,
                (*place, field),
                field,
                qualified,
                codes.PAGES_UNKNOWN_DIMENSION,
            )
            entity = next(
                (f"{f.owner}.{f.name}" for f in dimensions if f.name == parameter),
                None,
            )
            if field not in dimension_fields or entity is None:
                continue
            name = document.path.relative_to(home / "pages").with_suffix("").as_posix()
            dataset = header_dataset(
                header_of(document) or {}, entity, label_of(name), blocks
            )
            if dataset is None:
                continue  # pages.header already refuses the header.
            model = entity.partition(".")[0]
            if field != entity and not narrows(blocks, field, entity):
                refuse_here(
                    (field,),
                    field,
                    f"applies_when needs a field with one value for each {parameter}",
                    f"Name a field of {model}, or of a model it reaches by a "
                    "many-to-one relationship",
                )
                continue
            holding = datasets_holding(blocks, field)
            if dataset not in holding:
                both = sorted(holding & datasets_holding(blocks, entity))
                refuse_here(
                    (field,),
                    field,
                    "applies_when is read with the page's header, and its "
                    f"dataset {dataset} does not hold the field",
                    f"Name a field of {model}"
                    + (
                        f", or set header.dataset to {' or '.join(both)}"
                        if both
                        else ""
                    ),
                )
                continue
            kind = dimension_fields[field].type
            if kind not in WHERE_FIX:
                refuse_here(
                    (field,),
                    field,
                    "applies_when takes a text, number or true or false field; "
                    f"{field} is {kind or 'of no known type'}",
                    "Name another field, or add a true or false field that says "
                    "what the tile needs",
                )
                continue
            for n, value in enumerate(kept):
                if not _fits(value, kind):
                    refuse_here(
                        (field, n),
                        value,
                        f"{field} is a {kind} field, and applies_when lists "
                        "values of its type, with no control or invisible "
                        "characters",
                        WHERE_FIX[kind],
                    )
            if kind == "truefalse" and len(kept) > 1:
                refuse_here(
                    (field,),
                    "true, false",
                    "Both true and false together leave nothing out",
                    "Keep true or false, or remove applies_when",
                )

    def check_figure_label(
        document: Document, at: tuple[str | int, ...], key: str, heading: str, noun: str
    ) -> None:
        if not isinstance(heading, str) or not heading.strip() or unsafe_text(heading):
            refuse_at(
                document,
                (*at, key),
                codes.PAGES_COLUMN_LABEL_EMPTY,
                heading,
                f"A {noun} label needs 1 to 60 characters, "
                "with no control or invisible characters",
                "Write the heading, or remove label to keep the governed name",
            )
        elif len(heading) > COLUMN_LABEL_MAX:
            refuse_at(
                document,
                (*at, key),
                codes.PAGES_COLUMN_LABEL_LONG,
                f"{len(heading)} characters",
                f"A {noun} label needs 1 to 60 characters",
                heading[:COLUMN_LABEL_MAX].rstrip(),
            )

    def check_figure_where(
        document: Document,
        at: tuple[str | int, ...],
        entry: dict[str, Any],
        dataset: str,
        bare: str,
        noun: str,
        split: str | None = None,
    ) -> frozenset[tuple[str, frozenset[str]]]:
        values = planner_facts().values
        metric = entry["metric"]
        parts: set[tuple[str, frozenset[str]]] = set()
        for name, given in entry["where"].items():
            place = (*at, "where", name)
            field = breakdown_field(values, dataset, bare, name)
            kept = where_values(given)
            # 3 and 3.0 are one number, and true is none.
            same = (float(v) if type(v) is int else v for v in kept)
            parts.add((field or name, frozenset(map(json.dumps, same))))
            if field is None:
                offered: Any = resolve(values, dataset, f"{dataset}.{bare}").values
                choices = ", ".join(sorted(offered["breakdowns"]))
                refuse_at(
                    document,
                    place,
                    codes.PAGES_BREAKDOWN_NOT_OFFERED,
                    f"{metric} where {name}",
                    f"A {noun} is limited by a breakdown its metric offers in "
                    "semantic/metric_values.yml, which proves the field splits it",
                    (f"Use one of {choices}; or add " if choices else "Add ")
                    + f"{name} under datasets.{dataset}.breakdowns and to "
                    f"metrics.{dataset}.{bare}.breakdowns",
                )
                continue
            if (
                split not in (None, "none")
                and breakdown_field(values, dataset, bare, split) == field
            ):
                refuse_at(
                    document,
                    place,
                    codes.PAGES_WHERE_IS_BREAKDOWN,
                    name,
                    "A tile unfolds by another field than the one it is limited by",
                    "Set breakdown: none on this tile, or break it down by "
                    "another field",
                )
            # A field no model declares is refused in metric_values.yml.
            if field not in dimension_fields:
                continue
            kind = dimension_fields[field].type
            if kind not in WHERE_FIX:
                refuse_at(
                    document,
                    place,
                    codes.PAGES_WHERE_VALUE,
                    name,
                    "A where takes a text, number or true or false field; "
                    f"{field} is {kind or 'of no known type'}",
                    "Use the page's period, a trend's window or a filter for "
                    "dates, or another breakdown",
                )
                continue
            for n, value in enumerate(kept):
                if not _fits(value, kind):
                    refuse_at(
                        document,
                        (*place, n) if isinstance(given, list) else place,
                        codes.PAGES_WHERE_VALUE,
                        value,
                        f"{field} is a {kind} field, and a where gives values "
                        "of its type, with no control or invisible characters",
                        WHERE_FIX[kind],
                    )
            if kind == "number" and len(kept) > 1:
                below = [value for value in kept if _fits(value, kind) and value < 0]
                if below:
                    refuse_at(
                        document,
                        place,
                        codes.PAGES_WHERE_VALUE,
                        below[0],
                        "A where takes a number below zero only on its own: anfra "
                        "does not read one in a list",
                        f"Keep {below[0]} alone, or leave it out of the list",
                    )
            if kind == "truefalse" and len(kept) > 1:
                refuse_at(
                    document,
                    place,
                    codes.PAGES_WHERE_VALUE,
                    "true, false",
                    "A where on a true or false field keeps one of them: both "
                    "together limit nothing",
                    f"Keep true or false, or remove {name}",
                )
        return frozenset(parts)

    def check_roles(
        document: Document,
        where: tuple[str | int, ...],
        inputs: dict[str, Any],
    ) -> None:
        """A column's role says what it is to the script that draws the table:
        only a drawn table reads roles, each role is one column, and a range or
        healthy limits come as a pair, so the drawing never meets half of one."""
        taken: dict[str, int] = {}
        for k, entry in enumerate(inputs.get("columns", [])):
            if not isinstance(entry, dict) or "role" not in entry:
                continue
            role = str(entry["role"])
            at = (*where, "columns", k, "role")
            if "draw" not in inputs:
                refuse_at(
                    document,
                    at,
                    codes.PAGES_COLUMN_ROLE_NEEDS_DRAW,
                    role,
                    "A role tells a drawing what the column is: the built-in "
                    "table has no use for it",
                    "Add draw: <script> to the table, or remove the role",
                )
            elif role in taken:
                refuse_at(
                    document,
                    at,
                    codes.PAGES_COLUMN_ROLE_REPEATED,
                    role,
                    f"Column {taken[role]} already has the role {role}: "
                    "a drawing reads one column for each",
                    "Give this column another role, or remove it",
                )
            else:
                taken[role] = k
        if "draw" not in inputs:
            return
        for first, second in (("low", "high"), ("healthy_low", "healthy_high")):
            if (first in taken) != (second in taken):
                named = first if first in taken else second
                missing = second if named == first else first
                refuse_at(
                    document,
                    (*where, "columns", taken[named], "role"),
                    codes.PAGES_COLUMN_ROLE_PAIR,
                    named,
                    f"{first} and {second} are the two ends of one range: "
                    "a drawing cannot place a value against one end",
                    f"Add a column with the role {missing}, or remove this one",
                )

    def check_table_metrics(
        document: Document, where: tuple[str | int, ...], inputs: dict[str, Any]
    ) -> None:
        """The metrics a drawn table lists besides its columns: the figures its
        rows are, such as a row for each metric of a comparison. Each is a
        metric of any dataset, told of by its name and meaning only: the
        table's rows are never joined to it, and a reader who may not open
        its dataset is not told of it (the api leaves it out)."""
        listed = inputs.get("metrics")
        if not isinstance(listed, list):
            return
        if "draw" not in inputs:
            refuse_at(
                document,
                (*where, "metrics"),
                codes.PAGES_TABLE_METRICS_NEED_DRAW,
                "metrics",
                "The metrics a table lists are for a drawing to tell of: "
                "the built-in table shows its metric columns",
                "Add draw: <script> to the table, or remove metrics",
            )
            return
        dataset = inputs.get("dataset")
        if not isinstance(dataset, str):
            refuse_at(
                document,
                (*where, "metrics"),
                codes.PAGES_TABLE_METRICS_NEED_DATASET,
                "metrics",
                "A table that lists metrics names the dataset of its rows, which "
                "the page file must say: a table without it takes the dataset "
                "of its columns",
                "Add dataset: <the dataset of the rows> to the table",
            )
            return
        for k, entry in enumerate(listed):
            name = str(entry)
            of, _, metric_name = name.partition(".")
            if of not in metric_datasets.get(metric_name, set()):
                refuse_at(
                    document,
                    (*where, "metrics", k),
                    codes.PAGES_UNKNOWN_METRIC,
                    name,
                    "A table's listed metrics are written <dataset>.<metric>, "
                    "a metric the dataset has",
                    (
                        get_close_matches(
                            name,
                            sorted(
                                f"{each}.{metric}"
                                for metric, datasets in metric_datasets.items()
                                for each in datasets
                            ),
                            n=1,
                            cutoff=0,
                        )
                        or ["Name a metric of a dataset"]
                    )[0],
                )

    def check_figures(
        document: Document,
        where: tuple[str | int, ...],
        block: str,
        inputs: dict[str, Any],
    ) -> None:
        """Each entry's own label, and what limits it: breakdowns its metric
        offers in metric_values.yml, whose check proves that each one splits
        it. A field that does not reach a metric leaves its number whole."""
        key = "columns" if block == "table" else "metrics"
        noun = {"kpi_tiles": "tile", "trend": "line", "table": "column"}[block]
        entries = inputs.get(key, [])
        # A name several datasets declare keeps every label it has.
        labels: dict[str, set[str]] = {}
        for each in (f for b in blocks for f in b.fields):
            short = each.kind == "metric" and metric_short_name(
                each.description or "", conventions.metric_labels
            )
            labels.setdefault(each.name, set()).update(
                str(said) for said in (each.label, short) if said
            )

        def names(entry: Any) -> set[str]:
            """What a reader and a sort call an entry, compared without case."""
            own = entry if isinstance(entry, dict) else {}
            if "where" in own:
                return {str(own.get("label", "")).strip().casefold()}
            name = str(own.get("metric", own.get("dimension", entry)))
            bare = name.rsplit(".", 1)[-1]
            said = {name, name_in_words(name), *labels.get(bare, ())}
            said.add(str(own.get("label", name)))
            return {each.strip().casefold() for each in said}

        seen: set[tuple[str, frozenset[tuple[str, frozenset[str]]]]] = set()
        for k, entry in enumerate(entries):
            if not isinstance(entry, dict):
                continue
            at = (*where, key, k)
            if "label" in entry:
                check_figure_label(document, at, "label", entry["label"], noun)
            if "where" not in entry:
                continue
            metric = entry["metric"]
            example = f"{name_in_words(metric)}: " + ", ".join(
                name_in_words(name) if isinstance(value, bool) else str(value)
                for name, given in entry["where"].items()
                for value in where_values(given)
            )
            if "label" not in entry:
                refuse_at(
                    document,
                    at,
                    codes.PAGES_FIGURE_LABEL,
                    metric,
                    f"A {noun} with a where needs a label: without one it reads as "
                    "the whole metric",
                    "Add a label that says what it is limited to, such as "
                    + example[:COLUMN_LABEL_MAX],
                )
            dataset, _, bare = metric.rpartition(".")
            holders = metric_datasets.get(bare, set())
            if dataset not in holders if dataset else not holders:
                continue
            # A bare name in several datasets is refused when the page is built.
            dataset = dataset or min(holders)
            split = entry.get("breakdown", inputs.get("breakdown"))
            parts = check_figure_where(document, at, entry, dataset, bare, noun, split)
            figure = (f"{dataset}.{bare}", parts)
            if block == "table" and figure in seen:
                refuse_at(
                    document,
                    at,
                    codes.PAGES_FIGURE_REPEATED,
                    entry.get("label", metric),
                    "A table shows a metric with the same where in one column",
                    "Remove this column, or change what it is limited to",
                )
                continue
            seen.add(figure)
            others = [
                each
                for j, each in enumerate(entries)
                # Two limited entries that share a label are refused once.
                if j != k
                and (j < k or not isinstance(each, dict) or "where" not in each)
            ]
            taken = names(metric).union(*map(names, others))
            if block == "table":
                for table in split_tables(inputs):
                    taken |= names(table["rows"]) | names(table.get("label", ""))
            label = str(entry.get("label", "")).strip()
            if label and label.casefold() in taken:
                refuse_at(
                    document,
                    (*at, "label"),
                    codes.PAGES_FIGURE_LABEL,
                    label,
                    f"A {noun} with a where has a label no other {noun} and no whole "
                    "metric has: the two numbers would read as one",
                    "Say what it is limited to, such as " + example[:COLUMN_LABEL_MAX],
                )

    def check_table(
        document: Document,
        where: tuple[str | int, ...],
        inputs: dict[str, Any],
        scope: Sequence[str],
        period_listed: bool,
        listed: Sequence[str],
    ) -> None:
        """A table at each of its splits, as a table of that split alone, and
        the rules of the list. One fault of every split is said once."""
        check_changes(document, where, inputs)
        splits = check_splits(document, where, inputs)
        before = len(found)
        for k, table in enumerate(split_tables(inputs)):
            at: dict[str, tuple[str | int, ...]] = {
                key: (*where, key)
                for key in ("rows", "label", "link", "filter", "breakdown")
            }
            if splits:
                entry = (*where, "rows", k)
                named = isinstance(inputs["rows"][k], dict)
                at = {key: (*entry, key) for key in at}
                at["rows"] = (*entry, "dimension") if named else entry
            check_rows(document, where, table, at, scope, period_listed)
            check_click_filter(document, table, at, listed)
            check_breakdown(document, where, table, at["breakdown"])
            # Older plain tables retain their format. A selectable split or a
            # cross-period change needs every metric to group on its key.
            if splits or any(
                isinstance(c, dict) and "change" in c for c in table.get("columns", [])
            ):
                for index, metric, dataset in table_metrics(table, metric_datasets):
                    rows = table["rows"]
                    matches = [
                        name
                        for name in qualified
                        if rows in (name, name.rpartition(".")[2])
                        and dataset in datasets_holding(blocks, name)
                    ]
                    if not matches:
                        continue  # check_rows reports the unresolved field or dataset
                    stop = (
                        table_breakdowns.refusal(dataset, metric, matches[0])
                        if len(matches) == 1
                        else table_breakdowns.ambiguous(rows, matches)
                    )
                    if stop is not None:
                        # The value is the construct that stopped the proof: a
                        # function, a token or a join, never the whole metric.
                        refuse_at(
                            document,
                            (*where, "columns", index),
                            codes.PAGES_TABLE_DATASET,
                            stop.value,
                            f"{metric} must split by {rows} in {dataset}: "
                            f"{stop.reason}",
                            stop.suggestion,
                        )
                        continue
                    column = table["columns"][index]
                    date = planner_facts().date(MetricRef(dataset, metric))
                    if (
                        isinstance(column, dict)
                        and "change" in column
                        and date is not None
                        and table_breakdowns.calendars - {date.partition(".")[0]}
                    ):
                        # A balance on a calendar's last day is compared with
                        # the balance on the comparison period's last day. Only
                        # a period on that calendar moves the day it is read on.
                        calendar = sorted(table_breakdowns.calendars)[0]
                        refuse_at(
                            document,
                            (*where, "columns", index, "change"),
                            codes.PAGES_TABLE_CHANGE,
                            date,
                            f"{metric} is read on one day of {calendar}, which only "
                            f"a period on {calendar} moves, so its change needs the "
                            f"metric's date on {calendar}",
                            f"Set the date of {dataset}.{metric} in "
                            f"semantic/metric_values.yml to a date of {calendar}, or "
                            "remove change",
                        )
        once: list[Problem] = []
        for problem in found[before:]:
            if problem not in once:
                once.append(problem)
        found[before:] = once

    def check_breakdown(
        document: Document,
        where: tuple[str | int, ...],
        table: dict[str, Any],
        at: tuple[str | int, ...],
    ) -> None:
        """What a row folds out into: one finer dimension every metric column
        splits by, in a table of one dataset whose rows are plain groups."""
        part = table.get("breakdown")
        if part is None:
            return
        rows = table["rows"]
        if part in (rows, *(q for q in qualified if q.rpartition(".")[2] == rows)):
            refuse_at(
                document,
                at,
                codes.PAGES_TABLE_BREAKDOWN_SAME,
                part,
                "A row folds out into another dimension than its own",
                "Name a finer dimension, or remove breakdown",
            )
            return
        # A drawing keeps the table's open rows: they reach its script
        # (pages/blocks/table/index.tsx).
        for key in ("segments", "actions"):
            if key == "actions" and on_a_row.keys().isdisjoint(table.get(key, [])):
                continue
            if key in table:
                refuse_at(
                    document,
                    (*where, key),
                    codes.PAGES_TABLE_BREAKDOWN_UNSUPPORTED,
                    key,
                    f"A table whose rows fold out has no {key}: a part is no row "
                    "of its own to choose or act on",
                    f"Remove {key}, or leave breakdown out",
                )
        for k, column in enumerate(table.get("columns", [])):
            name = column if isinstance(column, str) else column.get("metric")
            if name is not None and (not isinstance(column, str) or name in metrics):
                continue
            refuse_at(
                document,
                (*where, "columns", k),
                codes.PAGES_TABLE_BREAKDOWN_UNSUPPORTED,
                name if isinstance(column, str) else next(iter(column.values())),
                "A table whose rows fold out has metric columns only: a part has "
                "no value of a row's own dimension or record",
                "Remove this column, or leave breakdown out",
            )
        dimension(document, at, part)
        if part not in qualified:
            return
        asked = [
            (index, metric, dataset)
            for index, metric, dataset in table_metrics(table, metric_datasets)
        ]
        # The dataset that decides the rows is the one a part is read from.
        main = table.get("dataset") or next((dataset for _, _, dataset in asked), None)
        if not asked:
            refuse_at(
                document,
                at,
                codes.PAGES_TABLE_BREAKDOWN_UNSUPPORTED,
                part,
                "A table whose rows fold out has a metric column: a part shows "
                "the same numbers as its row",
                "Add a metric to columns, or leave breakdown out",
            )
        kinds: set[str] = set()
        for index, metric, dataset in asked:
            column_at = (*where, "columns", index)
            if dataset != main:
                refuse_at(
                    document,
                    column_at,
                    codes.PAGES_TABLE_BREAKDOWN_UNSUPPORTED,
                    dataset,
                    "A table whose rows fold out reads one dataset, and "
                    f"{metric} is of {dataset}, not {main}",
                    f"Use a metric of {main}, or leave breakdown out",
                )
                continue
            matches = [q for q in qualified if rows in (q, q.rpartition(".")[2])]
            matches = [q for q in matches if dataset in datasets_holding(blocks, q)]
            if not matches:
                continue  # check_rows reports the unresolved rows
            column = table["columns"][index]
            # A name the metric does not offer is refused by check_figure_where.
            limits = {
                name: field
                for name in (column if isinstance(column, dict) else {}).get(
                    "where", {}
                )
                if (
                    field := breakdown_field(
                        planner_facts().values, dataset, metric, name
                    )
                )
                in dimension_fields
            }
            kind = (
                table_breakdowns.part_kind(dataset, metric, matches[0], part)
                if len(matches) == 1
                else table_breakdowns.ambiguous(rows, matches)
            )
            for name, field in limits.items() if isinstance(kind, str) else ():
                if field == part:
                    refuse_at(
                        document,
                        (*column_at, "where", name),
                        codes.PAGES_WHERE_IS_BREAKDOWN,
                        name,
                        "A row folds out into another field than the one a column "
                        "is limited by",
                        "Name another breakdown, or limit the column by another field",
                    )
                    continue
                limited = table_breakdowns.part_kind(
                    dataset, metric, matches[0], part, [field]
                )
                if not isinstance(limited, str):
                    refuse_at(
                        document,
                        (*column_at, "where", name),
                        codes.PAGES_TABLE_BREAKDOWN_DATASET,
                        name,
                        f"A part of {metric} limited by {field} must be proved too: "
                        + limited.reason,
                        f"Limit {metric} by a stored column that every model it reads "
                        "reaches through active many-to-one or one-to-one "
                        "relationships, or remove this where or the breakdown",
                    )
            if isinstance(kind, str):
                kinds.add(kind)
                continue
            refuse_at(
                document,
                column_at,
                codes.PAGES_TABLE_BREAKDOWN_FAN_OUT
                if kind.suggestion == FAN_OUT
                else codes.PAGES_TABLE_BREAKDOWN_DATASET,
                kind.value,
                f"{metric} must split by {rows} and {part} in {dataset}: {kind.reason}",
                kind.suggestion,
            )
        if len(kinds) > 1:
            refuse_at(
                document,
                at,
                codes.PAGES_TABLE_BREAKDOWN_DATASET,
                part,
                f"Each fact row has one {part} for some columns and several for "
                "others, so no one note is true of the parts",
                "Keep the columns of one kind, or split the table in two",
            )

    def check_splits(
        document: Document, where: tuple[str | int, ...], inputs: dict[str, Any]
    ) -> bool:
        """Whether a table lists its splits, and what such a table may hold: a
        column that belongs to one dimension would be wrong beside another."""
        splits = table_splits(inputs)
        if not splits:
            return False
        for k, split in enumerate(splits):
            for key, noun in (("rows", "dimension"), ("button", "button")):
                value = split.get(key)
                same = [each.get(key) for each in splits[:k]]
                if value is None or value not in same:
                    continue
                entry = inputs["rows"][k]
                refuse_at(
                    document,
                    (*where, "rows", k, *([noun] if isinstance(entry, dict) else [])),
                    codes.PAGES_TABLE_SPLITS,
                    value,
                    f"A table names each {noun} of its rows once",
                    f"Remove it, or name another {noun}",
                )
        for key, hint in (
            ("label", "Move label into the entry of rows it names"),
            ("link", "Move link into the entry of rows it opens"),
            ("filter", "Move filter into the entry of rows it narrows by"),
            ("breakdown", "Move breakdown into the entry of rows it opens"),
            ("segments", "Remove segments, or make each a page filter"),
            ("actions", "Remove actions, or give the table one dimension in rows"),
        ):
            # One that starts from nothing stands above the table, on no row of it.
            if key == "actions" and on_a_row.keys().isdisjoint(inputs.get(key, [])):
                continue
            if key in inputs:
                refuse_at(
                    document,
                    (*where, key),
                    codes.PAGES_TABLE_SPLITS,
                    key,
                    f"A table whose rows are a list has no {key} of its own: it "
                    "would belong to one of them",
                    hint,
                )
        for k, column in enumerate(inputs.get("columns", [])):
            name = column if isinstance(column, str) else column.get("metric")
            if isinstance(column, dict) and "metric" in column:
                continue
            if name in metrics:
                continue
            refuse_at(
                document,
                (*where, "columns", k),
                codes.PAGES_TABLE_SPLITS,
                column
                if isinstance(column, str)
                else column.get("dimension", column.get("record")),
                "A table whose rows are a list has metric columns only: any other "
                "column would belong to one of them",
                "Remove this column, or give the table one dimension in rows",
            )
        return True

    def check_click_filter(
        document: Document,
        inputs: dict[str, Any],
        at: dict[str, tuple[str | int, ...]],
        listed: Sequence[str],
    ) -> None:
        """A press on a row's name sets a filter the page lists, on the dimension
        the rows are, so the page narrows by the value the row is."""
        if "filter" not in inputs:
            return
        name: str = inputs["filter"]
        rows: str = inputs["rows"]
        if "link" in inputs:
            refuse_at(
                document,
                at["filter"],
                codes.PAGES_CLICK_FILTER_WITH_LINK,
                name,
                "A row's name opens a page or narrows this one, not both",
                "Remove link, or remove filter",
            )
        if name not in listed:
            nearest = get_close_matches(name, listed, n=1, cutoff=0)
            refuse_at(
                document,
                at["filter"],
                codes.PAGES_CLICK_FILTER_UNKNOWN,
                name,
                "A row narrows the page by a filter the page lists in its filters",
                f"List {name} in the page's filters"
                if name in filters
                else f"Use {nearest[0]}"
                if nearest
                else "List a filter on the rows' dimension in the page's filters",
            )
            return

        def same(field: str | None) -> bool:
            if field is None:
                return False
            if "." in rows and "." in field:
                return field == rows
            return field.rpartition(".")[2] == rows.rpartition(".")[2]

        if same(filter_dimensions.get(name)):
            return
        fitting = [each for each in listed if same(filter_dimensions.get(each))]
        refuse_at(
            document,
            at["filter"],
            codes.PAGES_CLICK_FILTER_DIMENSION,
            name,
            f"A row's name sets a filter to the row's own value, so {name} "
            f"must be a filter on {rows}",
            f"Use {fitting[0]}"
            if fitting
            else f"Declare a filter on {rows} in shell.yml and list it in the page",
        )

    def check_changes(
        document: Document, where: tuple[str | int, ...], inputs: dict[str, Any]
    ) -> None:
        """A column's change on the comparison period needs a date to compare
        by, and change_min a percent to leave out."""
        for k, column in enumerate(inputs.get("columns", [])):
            if not isinstance(column, dict):
                continue
            if "change_min" in column and column.get("change") != "percent":
                refuse_at(
                    document,
                    (*where, "columns", k, "change_min"),
                    codes.PAGES_TABLE_CHANGE,
                    column["change_min"],
                    "change_min says from which comparison value a column shows its "
                    "change in percent",
                    "Set change: percent on the column, or remove change_min",
                )
            if "change" not in column:
                continue
            if inputs.get("period") is False:
                refuse_at(
                    document,
                    (*where, "columns", k, "change"),
                    codes.PAGES_TABLE_CHANGE,
                    column["change"],
                    "A change compares two periods, and a table with period: false "
                    "reads every date",
                    "Remove change, or remove period: false",
                )
                continue
            metric = planner_facts().ref(column.get("metric"))
            # A metric the project does not have is refused where it is named.
            if metric is None or planner_facts().date(metric) is not None:
                continue
            refuse_at(
                document,
                (*where, "columns", k, "change"),
                codes.PAGES_TABLE_CHANGE,
                column["metric"],
                "A change compares two periods, so its metric has a date in "
                "semantic/metric_values.yml",
                f"Give {metric.dataset}.{metric.metric} a date there, or remove change",
            )

    def check_link_key(
        document: Document,
        at: tuple[str | int, ...],
        link: str,
        key: str,
        rule: str,
        choose: str,
    ) -> None:
        """An entity page opens by its key: the field that holds it is named like
        the page's parameter, or metric_values.yml declares it one."""
        linked = page_parameter(link, pages)
        if (
            link not in pages
            or not linked
            or names_entity(key, linked, planner_facts().values)
        ):
            return
        nearest = sorted(f"{f.owner}.{f.name}" for f in dimensions if f.name == linked)
        refuse_at(
            document,
            at,
            codes.PAGES_LINK_PARAMETER,
            key,
            rule,
            nearest[0] if nearest else choose,
        )

    def check_column_link(
        document: Document,
        at: tuple[str | int, ...],
        column: Mapping[str, Any],
        inputs: Mapping[str, Any],
        model: str | None,
    ) -> None:
        """A column of what the row names, such as a contract's customer, opens
        that entity's page, by the rules a row's own link has."""
        if "link" not in column:
            return
        link = column["link"]
        reference(document, (*at, "link"), link, pages, codes.PAGES_UNKNOWN_PAGE)
        if "draw" in inputs:
            refuse_at(
                document,
                (*at, "link"),
                codes.PAGES_LINK_DRAW,
                link,
                "A drawing shows its own names, so a column of a drawn table "
                "opens no page",
                "Remove link, or remove draw",
            )
        place = (*at, "key" if "key" in column else "dimension")
        key = str(column.get("key", column["dimension"]))
        if "key" in column:
            dimension(document, place, key, model)
        full = key if "." in key or model is None else f"{model}.{key}"
        if any(f.hidden for f in dimensions if f"{f.owner}.{f.name}" == full):
            refuse_at(
                document,
                place,
                codes.PAGES_HIDDEN_DIMENSION,
                key,
                "A column opens a page by a dimension a page can read, and a page "
                "reads no dimension marked hidden: true",
                f"Remove hidden: true from {full}, or name another dimension",
            )
        if link in pages and page_parameter(link, pages) is None:
            refuse_at(
                document,
                (*at, "link"),
                codes.PAGES_LINK_PARAMETER,
                link,
                "A column's link opens an entity page, one page for each value",
                "Name an entity page, such as customers/[customer]",
            )
        check_link_key(
            document,
            place,
            link,
            full,
            "A column's key must be named like the linked page's parameter, or be "
            "declared its key under entity_keys in semantic/metric_values.yml",
            "Choose a page whose key the table can read",
        )

    def check_rows(
        document: Document,
        where: tuple[str | int, ...],
        inputs: dict[str, Any],
        at: dict[str, tuple[str | int, ...]],
        scope: Sequence[str],
        period_listed: bool,
    ) -> None:
        """A table of one dimension; `at` is where the page writes it."""
        rows = inputs["rows"]
        dimension(document, at["rows"], rows)
        # A page reads the catalog's shown dimensions, and it shows no hidden one.
        named = [f for f in dimensions if rows in (f.name, f"{f.owner}.{f.name}")]
        if named and all(f.hidden for f in named):
            field = f"{named[0].owner}.{named[0].name}"
            refuse_at(
                document,
                at["rows"],
                codes.PAGES_HIDDEN_DIMENSION,
                rows,
                "A table's rows name a dimension a page can read, and a page "
                "reads no dimension marked hidden: true",
                f"Remove hidden: true from {field}, or name another dimension in rows",
            )
        owners = {
            f.owner for f in dimensions if rows in (f.name, f"{f.owner}.{f.name}")
        }
        model = next(iter(owners)) if len(owners) == 1 else None
        row_datasets = {
            block.name
            for block in blocks
            if block.kind == "dataset"
            and (owners.intersection(block.models) or block.name in owners)
        }
        for k, column in enumerate(inputs.get("columns", [])):
            location = (*where, "columns", k)
            if isinstance(column, str):
                if column not in metrics:
                    dimension(document, location, column, model)
            elif "metric" in column:
                reference(
                    document,
                    (*location, "metric"),
                    column["metric"],
                    metrics,
                    codes.PAGES_UNKNOWN_METRIC,
                )
            elif "dimension" in column:
                dimension(
                    document,
                    (*location, "dimension"),
                    column["dimension"],
                    model,
                )
                check_column_link(document, location, column, inputs, model)
            else:
                reference(
                    document,
                    (*location, "record"),
                    column["record"],
                    files["records"],
                    codes.PAGES_UNKNOWN_RECORD_TYPE,
                )
        for key, value in inputs.get("segments", {}).items():
            dimension(
                document,
                (*where, "segments", key),
                value if key == "mine" else key,
                model,
            )
        found.extend(
            table_problems(
                document,
                where,
                inputs,
                owners,
                row_datasets,
                blocks,
                dimensions,
                metric_datasets,
                scope,
                at,
            )
        )
        if inputs.get("period") is False:
            # check_splits already refuses another column beside a list of rows.
            if at["rows"] == (*where, "rows") or not inputs.get("columns"):
                found.extend(
                    table_undated_problems(
                        document, where, inputs, row_datasets, metric_datasets
                    )
                )
        elif period_listed and (dated_by := planner_facts().values):
            found.extend(
                table_period_problems(
                    document,
                    where,
                    inputs,
                    table_main(inputs, row_datasets, blocks, metric_datasets),
                    blocks,
                    metric_datasets,
                    dated_by,
                    rows_at=at["rows"] if at["rows"] != (*where, "rows") else None,
                )
            )
        if "link" in inputs:
            link = inputs["link"]
            reference(
                document,
                at["link"],
                link,
                pages,
                codes.PAGES_UNKNOWN_PAGE,
            )
            check_link_key(
                document,
                at["rows"],
                link,
                rows,
                "A linked entity parameter must match table rows, or rows is "
                "declared its key under entity_keys in "
                "semantic/metric_values.yml",
                "Choose a page with the rows parameter",
            )

    def check_waterfall(
        document: Document, at: tuple[str | int, ...], inputs: dict[str, Any]
    ) -> None:
        facts = planner_facts()
        metric_fields = {
            MetricRef(b.name, f.name): f
            for b in blocks
            if b.kind == "dataset"
            for f in b.fields
            if f.kind == "metric"
        }

        def dated(
            name: str, place: tuple[str | int, ...], balance: bool = False
        ) -> MetricRef | None:
            ref = facts.ref(name)
            if ref is None:
                choices = sorted(f"{r.dataset}.{r.metric}" for r in metric_fields)
                nearest = get_close_matches(name, choices, n=1, cutoff=0)
                refuse_at(
                    document,
                    place,
                    codes.PAGES_UNKNOWN_METRIC,
                    name,
                    "Each waterfall input names a metric in one dataset",
                    f"Name the dataset and metric, such as {nearest[0]}"
                    if nearest
                    else "Declare a dated metric for this input",
                )
                return None
            if facts.date(ref) is None:
                refuse_at(
                    document,
                    place,
                    codes.PAGES_WATERFALL_DATE,
                    name,
                    "Every waterfall input needs a date",
                    f"Set date for {ref.dataset}.{ref.metric} "
                    "in semantic/metric_values.yml",
                )
            if balance and "rollup:sum" in metric_fields[ref].tags:
                refuse_at(
                    document,
                    place,
                    codes.PAGES_WATERFALL_BALANCE,
                    name,
                    "A waterfall balance is measured on one day",
                    "Use a balance metric without the rollup:sum tag",
                )
            return ref

        for key in ("count", "start"):
            if key in inputs:
                dated(inputs[key], (*at, key), balance=True)
        for key in ("rest", "label"):
            if key in inputs:
                check_figure_label(document, at, key, inputs[key], "waterfall")

        seen = set()
        labels = {"opening balance", "closing balance"}
        rest = inputs.get("rest", "Other").strip().casefold()
        if rest in labels:
            refuse_at(
                document,
                (*at, "rest"),
                codes.PAGES_FIGURE_LABEL,
                inputs["rest"],
                "The residual has its own row label",
                "Use a label other than Opening balance or Closing balance",
            )
        labels.add(rest)
        for k, raw in enumerate(inputs["steps"]):
            place = (*at, "steps", k)
            step = raw if isinstance(raw, dict) else {"metric": raw}
            label = step.get("label")
            if label is not None:
                check_figure_label(document, place, "label", label, "step")
            if label is None and ("sum" in step or "where" in step):
                refuse_at(
                    document,
                    place,
                    codes.PAGES_FIGURE_LABEL,
                    None,
                    "A sum or filtered waterfall step needs a label",
                    "Name the movement with label",
                )
            terms = []
            whole_names: set[str] = set()
            for j, term in enumerate(step.get("sum", [raw])):
                entry = term if isinstance(term, dict) else {"metric": term}
                path = (*place, "sum", j) if "sum" in step else place
                ref = dated(
                    entry["metric"],
                    (*path, "metric") if isinstance(term, dict) else path,
                )
                if ref is None:
                    continue
                parts = (
                    check_figure_where(
                        document, path, entry, ref.dataset, ref.metric, "step"
                    )
                    if "where" in entry
                    else frozenset()
                )
                terms.append((ref, parts))
                whole_names.update(
                    (ref.metric.casefold(), name_in_words(ref.metric).casefold())
                )
                governed = metric_fields[ref].label or name_in_words(ref.metric)
                whole_names.add(governed.strip().casefold())
                if "where" not in step and "sum" not in step and label is None:
                    label = governed
            signature = frozenset(terms)
            if signature and (signature in seen or len(signature) != len(terms)):
                refuse_at(
                    document,
                    place,
                    codes.PAGES_FIGURE_REPEATED,
                    label,
                    "Each waterfall movement and each term in a sum appears once",
                    "Remove the repeated movement or change its filter",
                )
            seen.add(signature)
            if label:
                display = label.strip().casefold()
                if display in labels or (
                    ("where" in step or "sum" in step) and display in whole_names
                ):
                    refuse_at(
                        document,
                        place,
                        codes.PAGES_FIGURE_LABEL,
                        label,
                        "Each waterfall row needs a distinct label",
                        "Use a distinct label for this movement",
                    )
                labels.add(display)

    def check_pivot(
        document: Document, where: Sequence[str | int], inputs: dict[str, Any]
    ) -> None:
        """A pivot's two dimensions differ, and one dataset holds both and
        every metric. Unknown names are refused by the shared references, so
        the dataset rule speaks only once every name is known."""
        rows, columns = inputs["rows"], inputs["columns"]
        for key in ("rows", "columns"):
            dimension(document, (*where, key), inputs[key])
        if rows == columns:
            refuse_at(
                document,
                (*where, "columns"),
                codes.PAGES_PIVOT_SAME_DIMENSION,
                columns,
                "A pivot's rows and columns name two different dimensions",
                "Use a table with rows: " + rows + " for one dimension, or "
                "name another dimension of " + rows.split(".")[0] + " as columns",
            )
        listed = inputs["metrics"]
        if (
            rows not in qualified
            or columns not in qualified
            or any(metric not in metrics for metric in listed)
        ):
            return

        both = datasets_holding(blocks, rows) & datasets_holding(blocks, columns)
        answering = set(both)
        for metric in listed:
            answering &= metric_datasets.get(metric, set())
        chosen = inputs.get("dataset")
        if chosen is not None and chosen in answering:
            return
        if chosen is None and len(answering) == 1:
            return
        field: tuple[str | int, ...]
        if answering:
            # The pivot names no dataset, or one that cannot answer it.
            field = (*where, "dataset")
            value = chosen if chosen is not None else ", ".join(sorted(answering))
            suggestion = "Set dataset to " + " or ".join(sorted(answering))
        elif both:
            # The dimensions share a dataset; a metric lives elsewhere.
            field = (*where, "metrics")
            value = ", ".join(listed)
            suggestion = (
                "Use only metrics of "
                + " or ".join(sorted(both))
                + ", which hold both dimensions, or show the rest in another block"
            )
        else:
            field = (*where, "columns")
            value = columns
            suggestion = (
                "Name columns from a model of "
                + " or ".join(
                    sorted(datasets_holding(blocks, rows)) or ["the rows' dataset"]
                )
                + ", which hold "
                + rows
            )
        refuse_at(
            document,
            field,
            codes.PAGES_PIVOT_DATASET,
            value,
            "One dataset must hold a pivot's rows, columns and every metric, "
            "and a pivot names it when several do",
            suggestion,
        )

    def statement_terms(metric: str, sign: int, seen: frozenset[str]) -> Counter[str]:
        """A metric as the signed sum of the metrics its sum edges reach, all
        the way down: what two ways of writing one amount must agree on."""
        bare = metric.rsplit(".", 1)[-1]
        children = sum_edges.get(bare)
        if children is None or bare in seen:
            return Counter({bare: sign})
        terms: Counter[str] = Counter()
        for child, child_sign in children:
            terms.update(statement_terms(child, sign * child_sign, seen | {bare}))
        return terms

    def line_terms(line: Any, sign: int) -> Counter[str]:
        """A statement line's terms: its metric's, or its group's lines'."""
        if isinstance(line, str):
            return statement_terms(line, sign, frozenset())
        own = sign * (-1 if line.get("sign") == -1 else 1)
        if "metric" in line:
            return statement_terms(line["metric"], own, frozenset())
        terms: Counter[str] = Counter()
        for child in line.get("lines", []):
            terms.update(line_terms(child, own))
        return terms

    def same_terms(left: Counter[str], right: Counter[str]) -> bool:
        return {k: v for k, v in left.items() if v} == {
            k: v for k, v in right.items() if v
        }

    def tree_sum(metric: str) -> str:
        bare = metric.rsplit(".", 1)[-1]
        return ", ".join(
            ("-" if sign == -1 else "") + child for child, sign in sum_edges[bare]
        )

    def check_statement(
        document: Document, where: Sequence[str | int], inputs: dict[str, Any]
    ) -> None:
        """A profit and loss statement names known metrics, each once, at most
        one base line and 40 lines; and where metric_tree.yml defines a total
        or a group as a sum, the lines that make it up add up to the same
        metrics with the same signs. Rates and section bands add to nothing."""
        shown: set[str] = set()
        bases: list[tuple[str | int, ...]] = []
        count = 0

        def walk(lines: list[Any], at: tuple[str | int, ...]) -> None:
            nonlocal count
            running: list[tuple[Any, int]] = []
            for k, line in enumerate(lines):
                place = (*at, k)
                entry = line if isinstance(line, dict) else {"metric": line}
                if "section" in entry:
                    # A band holds no number: it neither counts nor adds.
                    continue
                count += 1
                metric = entry.get("metric")
                location = place if isinstance(line, str) else (*place, "metric")
                if isinstance(metric, str):
                    reference(
                        document,
                        location,
                        metric,
                        metrics
                        | {f"{d}.{m}" for m, ds in metric_datasets.items() for d in ds},
                        codes.PAGES_UNKNOWN_METRIC,
                    )
                    bare = metric.rsplit(".", 1)[-1]
                    if bare in shown:
                        refuse_at(
                            document,
                            location,
                            codes.PAGES_STATEMENT_REPEATED_LINE,
                            metric,
                            "A statement shows each metric on one line",
                            f"Remove the second {metric} line",
                        )
                    shown.add(bare)
                if entry.get("base") is True:
                    bases.append((*place, "base"))
                if "lines" in entry:
                    walk(entry["lines"], (*place, "lines"))
                    if (
                        isinstance(metric, str)
                        and metric.rsplit(".", 1)[-1] in sum_edges
                    ):
                        parts: Counter[str] = Counter()
                        for child in entry["lines"]:
                            parts.update(line_terms(child, 1))
                        if not same_terms(
                            parts, statement_terms(metric, 1, frozenset())
                        ):
                            refuse_at(
                                document,
                                (*place, "lines"),
                                codes.PAGES_STATEMENT_DOES_NOT_ADD_UP,
                                metric,
                                "A group's lines add up to its metric as "
                                "metric_tree.yml defines it",
                                f"metric_tree.yml makes {metric} of "
                                f"{tree_sum(metric)}: list those lines, with "
                                "-1 on the ones it takes off",
                            )
                if entry.get("ratio") is True:
                    # A rate is shown beside the amounts and added to nothing.
                    continue
                if entry.get("total") is True and isinstance(metric, str):
                    if metric.rsplit(".", 1)[-1] in sum_edges:
                        above: Counter[str] = Counter()
                        for each, sign in running:
                            above.update(line_terms(each, sign))
                        if not same_terms(
                            above, statement_terms(metric, 1, frozenset())
                        ):
                            refuse_at(
                                document,
                                location,
                                codes.PAGES_STATEMENT_DOES_NOT_ADD_UP,
                                metric,
                                "A total adds up the lines above it, from the "
                                "last total, as metric_tree.yml defines it",
                                f"metric_tree.yml makes {metric} of "
                                f"{tree_sum(metric)}: show those lines above it "
                                "since the last total, with sign: -1 on the ones "
                                "it takes off, or drop total: true",
                            )
                    running = [({"metric": metric}, 1)]
                else:
                    running.append((line, 1))

        walk(inputs.get("lines", []), (*where, "lines"))
        for extra in bases[1:]:
            refuse_at(
                document,
                extra,
                codes.PAGES_STATEMENT_BASE,
                True,
                "A statement has at most one base line",
                "Keep base: true on the one line the shares are of, such as net sales",
            )
        if count > STATEMENT_MAX_LINES:
            refuse_at(
                document,
                (*where, "lines"),
                codes.PAGES_STATEMENT_TOO_MANY_LINES,
                count,
                f"A statement shows at most {STATEMENT_MAX_LINES} lines, "
                "nested ones included",
                "Fold detail into group metrics, or split the statement "
                "over two blocks",
            )

    def check_fill_layout(document: Document) -> None:
        """A page whose block fills the window holds that block and nothing else
        (docs/decisions/pages.md, One block can fill the window)."""
        page = document.value
        guide = page.get("kind") == "guide"
        name, source = chosen_layout(document)
        if ("layout" not in page) if guide else not is_filled(document):
            return

        def refuse_here(
            where: tuple[str | int, ...], value: object, rule: str, suggestion: str
        ) -> None:
            refuse_at(document, where, codes.PAGES_FILL_LAYOUT, value, rule, suggestion)

        if guide:
            refuse_here(
                ("layout",),
                name,
                "A guide is read from top to bottom, so it takes no layout",
                "Remove layout, or remove kind: guide",
            )
            return
        remove = (
            f"remove layout: {name}"
            if source == "page"
            else "set layout: standard on this page"
        )
        # The blocks the screen draws from edge to edge.
        filling = ("custom", "map")
        sections = page["sections"]
        held = [
            (i, j, next(iter(block.items())))
            for i, section in enumerate(sections)
            for j, block in enumerate(section["blocks"])
        ]
        if len(sections) != 1 or len(held) != 1 or held[0][2][0] not in filling:
            names = ", ".join(name for _, _, (name, _) in held) or "no blocks"
            refuse_here(
                ("sections",),
                f"{len(sections)} sections: {names}",
                f"A page with layout: {name} holds one section with one block: "
                + " or ".join(filling),
                f"Keep that one block and move the rest to a sub page, or {remove}",
            )
            return
        for key in ("title", "hint"):
            if key in sections[0]:
                refuse_here(
                    ("sections", 0, key),
                    sections[0][key],
                    f"A page with layout: {name} has no place for a section's {key}",
                    "Remove it: the page's own title stands in the bar"
                    if key == "title"
                    else "Move it to the page's hint, which opens beside the title",
                )
        kind, inputs = held[0][2]
        where = ("sections", 0, "blocks", 0, kind)
        # A script that draws a map stands in a frame, as a custom block does.
        if kind == "map" and not {"places", "draw"} & inputs.keys():
            refuse_here(
                where,
                "no places",
                "Only a map with places or draw fills the window: places give it "
                "streets and a list of its points over them",
                f"Name the map's places, or {remove}",
            )
        if "hint" in inputs:
            refuse_here(
                (*where, "hint"),
                inputs["hint"],
                f"A page with layout: {name} has no place for a block's hint",
                "Move it to the page's hint, which opens beside the title",
            )
        if inputs.get("width", "full") != "full":
            refuse_here(
                (*where, "width"),
                inputs["width"],
                "A block that fills the window is as wide as the window",
                "Remove width",
            )

    def path_of(document: Document) -> str:
        return document.path.relative_to(home / "pages").with_suffix("").as_posix()

    def chosen_layout(document: Document) -> tuple[str, str]:
        path = path_of(document)
        return page_layout(
            path,
            document.value,
            parent_page(path, pages),
            shell.value if shell else {},
        )

    def is_filled(document: Document) -> bool:
        definition = definitions.get(chosen_layout(document)[0])
        return definition is not None and fills(definition)

    def label_of(name: str) -> dict[str, Any] | None:
        """What names the entities of the page, as the build reads it."""
        read = pages_of(
            {
                d.path.relative_to(home / "pages").with_suffix("").as_posix(): d.value
                for d in documents
                if d is not shell
            }
        )
        return entity_label(next(page for page in read if page.path == name), read)

    def header_of(document: Document) -> dict[str, Any] | None:
        """The header the page shows: its own, or for a tab its parent's."""
        name = document.path.relative_to(home / "pages").with_suffix("").as_posix()
        head = home / "pages" / f"{parent_page(name, pages) or name}.yml"
        return next((d.value.get("header") for d in documents if d.path == head), None)

    def top_metrics(
        document: Document, parameter: str | None
    ) -> Sequence[object] | None:
        """The metrics the top of an entity page reads: those of its header, its
        parent's for a tab, none where it reads only the entity's name or what
        its tiles apply to. None when it reads nothing there."""
        if parameter is None or document.value.get("kind") == "guide":
            return None
        name = document.path.relative_to(home / "pages").with_suffix("").as_posix()
        header = header_of(document)
        if header is not None:
            return [
                fact
                for fact in header.get("facts", [])
                if isinstance(fact, dict) and "metric" in fact
            ]
        label = label_of(name)
        named = label and datasets_holding(blocks, label["dimension"])
        return [] if named or applied_tiles(document.value) else None

    def check_header(document: Document, parameter: str | None) -> None:
        """An entity page's header names what one dataset answers for its entity
        (docs/decisions/pages.md, The top of a page is short)."""
        header = document.value.get("header")
        if header is None:
            return

        def refuse_here(
            where: tuple[str | int, ...], value: object, rule: str, suggestion: str
        ) -> None:
            refuse_at(
                document,
                ("header", *where),
                codes.PAGES_HEADER,
                value,
                rule,
                suggestion,
            )

        name = document.path.relative_to(home / "pages").with_suffix("").as_posix()
        parent = parent_page(name, pages)
        if parameter is None:
            refuse_here(
                (),
                ", ".join(header),
                "A header shows one entity, so it stands on an entity page",
                "Remove header, or name the file after the entity's key: [order].yml",
            )
            return
        if parent is not None:
            refuse_here(
                (),
                ", ".join(header),
                "A tab shows the header of the page it belongs to",
                f"Move header to pages/{parent}.yml",
            )
            return
        if document.value.get("kind") == "guide":
            refuse_here(
                (),
                ", ".join(header),
                "A guide opens with its title and its words, and draws no header",
                "Remove header, or remove kind: guide",
            )
            return
        named = header_dimensions(header)
        known = True
        for where, value in named:
            if value not in qualified:
                known = False
            reference(
                document,
                ("header", *where),
                value,
                qualified,
                codes.PAGES_UNKNOWN_DIMENSION,
            )
        entity = next(
            (f"{f.owner}.{f.name}" for f in dimensions if f.name == parameter), None
        )
        if entity is None:
            return
        holding = datasets_holding(blocks, entity)
        for at, fact in enumerate(header.get("facts", [])):
            if isinstance(fact, str) or "metric" not in fact:
                continue
            owner, _, metric = fact["metric"].rpartition(".")
            place = ("facts", at, "metric")
            reference(
                document,
                ("header", *place),
                metric,
                metrics,
                codes.PAGES_UNKNOWN_METRIC,
            )
            datasets = metric_datasets.get(metric, set())
            if datasets and not (({owner} if owner else datasets) & datasets & holding):
                refuse_here(
                    place,
                    fact["metric"],
                    f"A header's metric is read for one {parameter}, so its "
                    f"dataset must hold {entity}",
                    "Use a metric of " + " or ".join(sorted(holding)),
                )
        if not known:
            return
        answering = header_datasets(header, entity, blocks)
        if not answering:
            refuse_here(
                (),
                ", ".join(value for _, value in named),
                f"One dataset must hold {entity} and every dimension of the header",
                "Keep the dimensions of one dataset that holds "
                f"{entity}: " + ", ".join(sorted(holding)),
            )
        elif "dataset" in header:
            reference(
                document,
                ("header", "dataset"),
                header["dataset"],
                answering,
                codes.BLOCKS_UNKNOWN_DATASET,
                "The header's dataset must hold the entity and every dimension",
            )
        elif header_dataset(header, entity, label_of(name), blocks) is None:
            refuse_here(
                ("dataset",),
                None,
                "Several datasets hold the header's dimensions, so it names one",
                "Set dataset to " + " or ".join(sorted(answering)),
            )

    def check_subpages(document: Document) -> None:
        """P1: a page's sub pages are the files in the folder named after it,
        listed in its subpages, one level deep. A sub page of an entity page is
        read for its parent's entity and has no parameter of its own."""
        name = document.path.relative_to(home / "pages").with_suffix("").as_posix()
        relative = document.path.relative_to(home).as_posix()
        parent = parent_page(name, pages)
        listed = document.value.get("subpages", [])
        folder_path = name.rpartition("/")[0]
        segments = folder_path.split("/")
        entities = [i for i, s in enumerate(segments) if entity_parameter(s)]
        if parent is None and entities:
            entity = "/".join(segments[: entities[-1] + 1])
            if entity in pages:
                fix = f"Move {relative} to pages/{entity}/{Path(name).name}.yml"
            else:
                fix = (
                    f"Restore pages/{entity}.yml, or move {relative} out of "
                    f"pages/{folder_path}/"
                )
            refuse_at(
                document,
                (),
                codes.PAGES_SUBPAGE_ORPHAN,
                name,
                "A page in an entity page's folder is read for that entity, so "
                "the entity page must exist",
                fix,
            )
            return
        if entity_parameter(name) is not None and parent is not None:
            # A folder outside every family: a page there would be refused again.
            above = name.rpartition("/")[0]
            while above in pages:
                above = above.rpartition("/")[0]
            outside = "/".join(["pages", *filter(None, [above]), Path(name).name])
            refuse_at(
                document,
                (),
                codes.PAGES_SUBPAGE_ENTITY,
                name,
                "A sub page has no entity parameter of its own: a sub page of an "
                "entity page is read for its parent's entity",
                f"Move {relative} to {outside}.yml",
            )
            return
        if parent is not None and (listed or parent_page(parent, pages) is not None):
            top = parent_page(parent, pages) or parent
            refuse_at(
                document,
                ("subpages",) if listed else (),
                codes.PAGES_SUBPAGE_NESTED,
                name,
                "Sub pages have no sub pages of their own: one level only",
                f"Remove subpages from {relative}"
                if listed
                else f"Move {relative} to pages/{top}/{Path(name).name}.yml "
                f"and list it in pages/{top}.yml",
            )
            return
        folder = [p for p in pages if p.rpartition("/")[0] == name]
        for i, stem in enumerate(listed):
            if f"{name}/{stem}" not in pages:
                nearest = get_close_matches(
                    stem, [p.rpartition("/")[2] for p in folder], n=1, cutoff=0
                )
                refuse_at(
                    document,
                    ("subpages", i),
                    codes.PAGES_SUBPAGE_MISSING,
                    stem,
                    "Each listed sub page is a file in the folder named after "
                    "its parent",
                    f"Create pages/{name}/{stem}.yml or remove {stem} from "
                    f"subpages" + (f"; did you mean {nearest[0]}?" if nearest else ""),
                )
        if parent is not None:
            parent_document = next(
                (d for d in documents if d.path == home / "pages" / f"{parent}.yml"),
                None,
            )
            stem = Path(name).name
            if parent_document is not None and stem not in parent_document.value.get(
                "subpages", []
            ):
                refuse_at(
                    document,
                    (),
                    codes.PAGES_SUBPAGE_UNLISTED,
                    stem,
                    f"A file in pages/{parent}/ is a sub page of "
                    f"pages/{parent}.yml, which lists it in subpages",
                    f"Add {stem} to subpages in pages/{parent}.yml, or move "
                    f"{relative} out of pages/{parent}/",
                )

    documents = []
    if shell_path.exists():
        paths.insert(0, shell_path)
    for path in paths:
        try:
            document = read_document(path, path.read_text())
        except yaml.YAMLError as error:
            found.append(invalid_yaml(path, error, path.read_text(), "document"))
            continue
        supported = sorted(
            name
            for name, definition in block_catalog().items()
            if "draw" in definition["properties"]
        )
        sections = (
            document.value.get("sections", [])
            if isinstance(document.value, dict)
            else []
        )
        if isinstance(sections, list):
            for i, section in enumerate(sections):
                entries = section.get("blocks", []) if isinstance(section, dict) else []
                if not isinstance(entries, list):
                    continue
                for j, entry in enumerate(entries):
                    if not isinstance(entry, dict):
                        continue
                    for name, inputs in entry.items():
                        if (
                            isinstance(inputs, dict)
                            and "draw" in inputs
                            and name not in supported
                        ):
                            refuse_at(
                                document,
                                ("sections", i, "blocks", j, name, "draw"),
                                codes.BLOCKS_DRAW_UNSUPPORTED,
                                name,
                                "Draw requires the built-in block's shared data reader",
                                "Use draw on: " + ", ".join(supported),
                            )
        if path != shell_path:
            page_path = path.relative_to(home / "pages").with_suffix("").as_posix()
            if reserved_path(page_path):
                refuse_at(
                    document,
                    ("page",),
                    codes.PAGES_RESERVED_PATH,
                    page_path,
                    "The paths book, book/areas/<area>, guides and help/<guide> are "
                    "the app's own: the Metrics Book and Guides",
                    "Move the page to another folder, such as "
                    + free_path(page_path.rsplit("/", 1)[-1], pages),
                )
        elsewhere = (
            folder_shape_problems(document.value)
            if path == shell_path
            else written_elsewhere(document.value)
        )
        live, opening = [], []
        if path != shell_path:
            parameter = page_parameter(page_path, pages)
            entities = {
                f"{f.owner}.{f.name}" for f in dimensions if f.name == parameter
            }
            live = live_problems(document.value, home, metrics, rows_named, entities)
            opening = open_problems(document.value, home, rows_named)
        for wrong in (*elsewhere, *live, *opening):
            refuse_at(document, *wrong)
        # A from or a folder in the wrong place is said once, not as a schema
        # error too.
        problems = (
            []
            if elsewhere
            else document.schema_problems("shell" if path == shell_path else "page")
        )
        found.extend(problems)
        if not problems and not elsewhere:
            drop_live_sort(document.value, live)
            take_live(document.value)
            documents.append(document)
    shell = next((d for d in documents if d.path == shell_path), None)
    # The project's layout files, None for one that does not read.
    layout_documents: dict[str, Document] = {}
    layout_values: dict[str, Any] = {}
    for path in layout_files(home):
        relative = path.relative_to(home).as_posix()
        layout_values[relative] = None
        try:
            document = read_document(path, path.read_text())
        except yaml.YAMLError as error:
            found.append(invalid_yaml(path, error, path.read_text(), "document"))
            continue
        layout_documents[relative] = document
        wrong_shape = document.schema_problems("layout")
        found.extend(wrong_shape)
        if not wrong_shape:
            layout_values[relative] = document.value
    layout_findings, definitions = layout_problems(layout_values, conventions)
    page_values = {path_of(d): d.value for d in documents if d is not shell}
    declared_layouts = [
        Path(relative).stem for relative in layout_values if relative.count("/") == 1
    ]
    layout_findings += page_problems(
        page_values,
        shell.value if shell else {},
        declared_layouts,
        definitions,
        conventions,
    )
    named_documents = {
        **layout_documents,
        **{f"pages/{path_of(d)}.yml": d for d in documents if d is not shell},
        **({"shell.yml": shell} if shell else {}),
    }
    for finding in layout_findings:
        if finding.file not in named_documents:
            # The file does not read, so what is wrong with its name has no place
            # in it.
            found.append(
                Problem(
                    home / finding.file,
                    1,
                    f"{finding.rule}, not {finding.value}",
                    finding.code,
                    finding.file,
                    finding.value,
                    finding.rule,
                    finding.suggestion,
                    severity=finding.severity,
                )
            )
            continue
        refuse_at(
            named_documents[finding.file],
            finding.where,
            finding.code,
            finding.value,
            finding.rule,
            finding.suggestion,
        )
        found[-1] = replace(found[-1], severity=finding.severity)
    try:
        colours = resolve_project(home)[1]
    except (PaletteError, ProjectError):
        # The palette's own check refuses it; the stylesheet is still read.
        colours = resolve_palette(DEFAULT_PALETTE)
    sheet, style_problems = check_styles(home, colours, conventions)
    uses = [
        *(
            use
            for path, value in page_values.items()
            for use in page_uses(f"pages/{path}.yml", value)
        ),
        *(
            use
            for file, value in layout_values.items()
            if value is not None
            for use in layout_uses(file, value)
        ),
    ]
    for finding in class_problems(sheet, uses):
        refuse_at(
            named_documents[finding.file],
            finding.where,
            finding.code,
            finding.value,
            finding.rule,
            finding.suggestion,
        )
    if sheet is not None:
        style_problems = [*style_problems, *class_notes(sheet, uses)]
    for wrong_style in style_problems:
        refused_style = style_refusal(wrong_style)
        found.append(
            Problem(
                home / STYLESHEET,
                wrong_style.line,
                f"{refused_style.field}: {wrong_style.rule}, not {wrong_style.value}",
                wrong_style.code,
                refused_style.field,
                wrong_style.value,
                wrong_style.rule,
                wrong_style.suggestion,
                severity=wrong_style.severity,
            )
        )
    # The pages a tile's link may open, as their files say.
    page_documents = {
        d.path.relative_to(home / "pages").with_suffix("").as_posix(): d.value
        for d in documents
        if d.path != shell_path
    }
    declared_filters = list(shell.value.get("filters", [])) if shell else []
    if (home / MANIFEST).is_file() and not (home / STACK_FILE).is_file():
        # A template contribution is checked in the project mb init supplies.
        declared_filters.extend(load_shell(ASSETS / "project")["filters"])
    filters = {entry["name"] for entry in declared_filters}
    single_filters = {e["name"] for e in declared_filters if e.get("pick") == "one"}
    period_filters = {e["name"] for e in declared_filters if e.get("kind") == "period"}
    filter_dimensions = {
        entry["name"]: entry["dimension"]
        for entry in declared_filters
        if "dimension" in entry
    }
    if shell:
        for wrong_place, severity in menu_problems(shell.value):
            refuse_at(shell, *wrong_place)
            found[-1] = replace(found[-1], severity=severity)

        def menu_icon(where: tuple[str | int, ...], icon: str, whose: str) -> None:
            icons = shell_icons()
            if icon in icons:
                return
            near = get_close_matches(icon, icons, n=3, cutoff=0.4)
            refuse_at(
                shell,
                where,
                codes.PAGES_UNKNOWN_ICON,
                icon,
                f"{whose} icon is one of the lucide icon names the "
                "sidebar draws, in kebab-case as lucide.dev writes it",
                "Use "
                + (", ".join(near) if near else icons[0])
                + " or another name from "
                "metrics_book/assets/shell_icons.json",
            )

        for i, group in enumerate(shell.value.get("groups", [])):
            for j, folder in enumerate(group["pages"]):
                if isinstance(folder, dict) and "folder" in folder and "icon" in folder:
                    menu_icon(
                        ("groups", i, "pages", j, "icon"), folder["icon"], "A folder's"
                    )
            for place, entry, _ in menu_entries(group):
                if isinstance(entry, dict) and "app" in entry:
                    continue
                where = ("groups", i, *place)
                name = entry if isinstance(entry, str) else entry["page"]
                reference(
                    shell,
                    where if isinstance(entry, str) else (*where, "page"),
                    name,
                    pages,
                    codes.PAGES_UNKNOWN_PAGE,
                )
                parent = parent_page(name, pages)
                if parent is not None:
                    refuse_at(
                        shell,
                        where if isinstance(entry, str) else (*where, "page"),
                        codes.PAGES_SUBPAGE_IN_SHELL,
                        name,
                        "A sub page shows as a tab of its parent and under it in "
                        "the sidebar, so a shell group lists only the parent",
                        f"Remove {name} from shell.yml and list {parent} in a "
                        "group instead",
                    )
                if isinstance(entry, dict) and isinstance(entry.get("icon"), str):
                    menu_icon((*where, "icon"), entry["icon"], "A page's")
                if isinstance(entry, dict) and "badge" in entry:
                    reference(
                        shell,
                        (*where, "badge"),
                        entry["badge"],
                        metrics,
                        codes.PAGES_UNKNOWN_METRIC,
                    )
        under = {e["name"]: e["under"] for e in declared_filters if "under" in e}
        for i, entry in enumerate(shell.value.get("filters", [])):
            where = ("filters", i)
            if "under" in entry:
                name, parent = entry["name"], entry["under"]
                reference(
                    shell,
                    (*where, "under"),
                    parent,
                    filter_dimensions,
                    codes.PAGES_UNKNOWN_FILTER,
                    "under names a dimension filter of shell.yml",
                )
                above, seen = parent, set()
                while above is not None and above != name and above not in seen:
                    seen.add(above)
                    above = under.get(above)
                if above == name:
                    refuse_at(
                        shell,
                        (*where, "under"),
                        codes.PAGES_FILTER_CONFLICT,
                        parent,
                        "A filter is never under itself, directly or through others",
                        f"Remove under from {name} or from a filter above it",
                    )
                elif parent in filter_dimensions and name in filter_dimensions:
                    child, over = filter_dimensions[name], filter_dimensions[parent]
                    known = qualified | dimension_names
                    if (
                        child in known
                        and over in known
                        and not narrows(blocks, over, child)
                    ):
                        refuse_at(
                            shell,
                            (*where, "under"),
                            codes.PAGES_FILTER_CONFLICT,
                            parent,
                            f"{over} cannot narrow {child}: it is no attribute of "
                            "its rows, on its model or one reached many to one",
                            f"Remove under from {name}, or join the two models in "
                            "a dataset",
                        )
            kind = "dimension" if "dimension" in entry else entry["kind"]
            if kind == "dimension":
                dimension(shell, (*where, "dimension"), entry["dimension"])
            elif "default" in entry:
                value = entry["default"]
                if kind == "currency":
                    # Brand owns both the active ISO list and currency suggestions.
                    if isinstance(value, str):
                        check = check_brand({"currency": value}, {})[0]
                        if not check.passed:
                            refuse_at(
                                shell,
                                (*where, "default"),
                                codes.SHELL_UNKNOWN_DEFAULT,
                                value,
                                check.rule,
                                check.suggestion or "EUR",
                            )
                    else:
                        refuse_at(
                            shell,
                            (*where, "default"),
                            codes.SHELL_UNKNOWN_DEFAULT,
                            value,
                            "A currency default is an ISO 4217 code",
                            "EUR",
                        )
                else:
                    reference(
                        shell,
                        (*where, "default"),
                        value,
                        PERIODS if kind == "period" else COMPARISONS,
                        codes.SHELL_UNKNOWN_DEFAULT,
                        "The default must be supported by this filter kind",
                    )

        for part in part_problems(
            shell.value,
            {name: page_documents.get(name) for name in pages},
            shell_scripts(home),
        ):
            refuse_at(
                shell, part.where, part.code, part.value, part.rule, part.suggestion
            )
            found[-1] = replace(found[-1], severity=part.severity)

        for problem in ui_problems(shell.value):
            refuse_at(
                shell,
                problem.where,
                problem.code,
                problem.value,
                problem.rule,
                problem.suggestion,
            )

        # The catalog lists no hidden metric, so the home names none.
        catalogued = {
            f"{block.name}.{field.name}"
            for block in blocks
            if block.kind == "dataset"
            for field in block.fields
            if field.kind == "metric" and not field.hidden
        }

        def key_numbers(where: tuple[str | int, ...], listed: list[Any]) -> None:
            if len(listed) > HOME_METRICS:
                refuse_at(
                    shell,
                    where,
                    codes.SHELL_HOME_METRICS_TOO_MANY,
                    len(listed),
                    f"The home shows at most {HOME_METRICS} key numbers",
                    f"Keep the first {HOME_METRICS} and remove "
                    + ", ".join(listed[HOME_METRICS:]),
                )
            for i, name in enumerate(listed):
                if name in listed[:i]:
                    refuse_at(
                        shell,
                        (*where, i),
                        codes.SHELL_HOME_METRIC_REPEATED,
                        name,
                        "A key number shows once on the home",
                        f"Remove the second {name}",
                    )
                else:
                    reference(
                        shell,
                        (*where, i),
                        name,
                        catalogued,
                        codes.SHELL_HOME_METRIC_UNKNOWN,
                        "A key number is a dataset.metric the catalog lists",
                    )

        shell_home = shell.value.get("home", {})
        key_numbers(("home", "metrics"), shell_home.get("metrics", []))
        # A team's own key numbers: a team is a role on teams: of a group.
        declared = list(
            dict.fromkeys(
                team
                for group in shell.value.get("groups", [])
                for team in group.get("teams", [])
            )
        )
        listed_teams: list[str] = []
        for i, entry in enumerate(shell_home.get("teams", [])):
            team = entry.get("team", "")
            if team in listed_teams:
                refuse_at(
                    shell,
                    ("home", "teams", i, "team"),
                    codes.SHELL_HOME_TEAM_REPEATED,
                    team,
                    "A team lists its key numbers once",
                    f"Merge the two {team} entries into one",
                )
            elif team not in declared:
                nearest = get_close_matches(team, declared, n=1)
                refuse_at(
                    shell,
                    ("home", "teams", i, "team"),
                    codes.SHELL_HOME_TEAM_UNKNOWN,
                    team,
                    "A team with its own key numbers is named on teams: of a "
                    "group in shell.yml",
                    f"Use {nearest[0]}"
                    if nearest
                    else f"Add teams: [{team}] to a group in shell.yml",
                )
            listed_teams.append(team)
            key_numbers(("home", "teams", i, "metrics"), entry.get("metrics", []))

    facts: PlannerFacts | None = None

    def planner_facts() -> PlannerFacts:
        nonlocal facts
        if facts is None:
            facts = PlannerFacts.read(
                root, home, shell.value if shell else None, metric_datasets, blocks
            )
        return facts

    for document in documents:
        if document is shell:
            continue
        check_page_actions(document)
        own = entity_parameter(document.path.stem)
        # A sub page of an entity page is read for its parent's parameter,
        # which the parent's own check names.
        parameter = page_parameter(
            document.path.relative_to(home / "pages").with_suffix("").as_posix(),
            pages,
        )
        if own and sum(f.name == own for f in dimensions) != 1:
            matches = sorted(f"{f.owner}.{f.name}" for f in dimensions if f.name == own)
            nearest = get_close_matches(own, sorted(dimension_names), n=1, cutoff=0)
            suggestion = (
                "Rename one of "
                + ", ".join(matches)
                + " so the parameter names exactly one dimension"
                if matches
                else nearest[0]
                if nearest
                else "Declare one dimension for the entity parameter"
            )
            refuse_at(
                document,
                (),
                codes.PAGES_ENTITY_PARAMETER,
                own,
                "An entity parameter must match exactly one semantic dimension",
                suggestion,
            )
        check_subpages(document)
        check_fill_layout(document)
        check_header(document, parameter)
        listed = document.value.get("filters", [])
        shown, _ = page_filters(document.value, filter_dimensions)
        for i, entry in enumerate(listed):
            plain = isinstance(entry, str)
            name = shown[i]
            named = ("filters", i) if plain else ("filters", i, "name")
            reference(document, named, name, filters, codes.PAGES_UNKNOWN_FILTER)
            if shown.index(name) != i and not (
                plain and isinstance(listed[shown.index(name)], str)
            ):
                refuse_at(
                    document,
                    named,
                    codes.PAGES_FILTER_REPEATED,
                    name,
                    "A page lists each filter once, so it says one thing about it",
                    f"Remove one of the two {name} entries",
                )
            if plain or name not in filters:
                continue
            option = next((key for key in ("needed", "show") if key in entry), None)
            if option is None:
                continue
            if name not in filter_dimensions:
                refuse_at(
                    document,
                    (*named[:-1], option),
                    codes.PAGES_FILTER_CONFLICT,
                    entry[option],
                    f"{name} is not a dimension filter: it is on the bar and has a "
                    "value on every page that lists it",
                    f"Write the plain name: {name}",
                )
            elif "needed" in entry and "show" in entry:
                refuse_at(
                    document,
                    (*named[:-1], "show"),
                    codes.PAGES_FILTER_CONFLICT,
                    entry["show"],
                    "A needed filter is always shown, so it takes no show",
                    f"Use {{name: {name}, needed: {entry['needed']}}}",
                )
            elif (
                "needed" in entry
                and filter_dimensions[name].rpartition(".")[2] == parameter
            ):
                refuse_at(
                    document,
                    (*named[:-1], "needed"),
                    codes.PAGES_FILTER_CONFLICT,
                    entry["needed"],
                    f"The page is read for one {parameter}, which its address "
                    "already names",
                    f"Remove {name} from filters",
                )
            elif entry.get("needed") == "several" and name in single_filters:
                refuse_at(
                    document,
                    (*named[:-1], "needed"),
                    codes.PAGES_FILTER_CONFLICT,
                    entry["needed"],
                    f"shell.yml lets a reader pick one value of {name}, so a "
                    "page cannot take several",
                    f"Use {{name: {name}, needed: one}}, or remove pick: one from "
                    f"{name} in shell.yml",
                )
        for wrong in view_problems(
            document.value,
            home,
            {
                f"{each.owner}.{each.name}"
                for each in dimensions
                if each.name == parameter
            },
            {
                name: filter_dimensions[name]
                for name in shown
                if name in filter_dimensions
            },
            view_tags,
        ):
            refuse_at(document, *wrong)
        # What narrows every query of the page: its filters and its entity.
        scope = [filter_dimensions[name] for name in shown if name in filter_dimensions]
        if parameter is not None:
            scope.append(parameter)
        page_exports = document.value.get(
            "exports",
            shell.value.get("exports", ["present", "markdown", "pdf", "pptx", "png"])
            if shell
            else ["present", "markdown", "pdf", "pptx", "png"],
        )
        found.extend(
            plan_problems(
                document,
                parameter is not None,
                planner_facts(),
                top_metrics(document, parameter),
                # A page that fills the window shows no picture.
                image="image" in (header_of(document) or {})
                and not is_filled(document),
            )
        )
        if "hint" in document.value:
            check_hint(document, ("hint",), document.value["hint"])
        guides_only = (
            style_of(document).prose_blocks == "guides_only"
            and document.value.get("kind", "dashboard") != "guide"
        )
        for i, section in enumerate(document.value["sections"]):
            if "hint" in section:
                check_hint(document, ("sections", i, "hint"), section["hint"])
                if "title" not in section:
                    refuse_at(
                        document,
                        ("sections", i, "hint"),
                        codes.PAGES_HINT_NEEDS_TITLE,
                        f"sections[{i}] has no title",
                        "A section's hint opens beside its title",
                        "Give the section a title, or move the hint to one of its "
                        "blocks or to the page",
                    )
            for j, entry in enumerate(section["blocks"]):
                name, inputs = next(iter(entry.items()))
                where = ("sections", i, "blocks", j, name)
                if any(
                    value not in page_exports for value in inputs.get("exports", [])
                ):
                    refuse_at(
                        document,
                        (*where, "exports"),
                        codes.PAGES_BLOCK_EXPORT_OFF,
                        inputs["exports"],
                        "A block cannot enable a format disabled on its page",
                        yaml.safe_dump(page_exports, default_flow_style=True).strip(),
                    )
                reference(
                    document, where, name, block_catalog(), codes.PAGES_UNKNOWN_BLOCK
                )
                if name not in block_catalog():
                    continue
                script_key = "draw" if "draw" in inputs else "script"
                if script_key in inputs:
                    script = inputs[script_key]
                    used_scripts.add(script)
                    reference(
                        document,
                        (*where, script_key),
                        script,
                        scripts,
                        codes.BLOCKS_UNKNOWN_SCRIPT,
                    )
                if name == "custom":
                    for k, dataset in enumerate(inputs["datasets"]):
                        reference(
                            document,
                            (*where, "datasets", k),
                            dataset,
                            {b.name for b in blocks if b.kind == "dataset"},
                            codes.BLOCKS_UNKNOWN_DATASET,
                        )
                    if "link" in inputs:
                        reference(
                            document,
                            (*where, "link"),
                            inputs["link"],
                            # The script names a key, so the page must take one.
                            [name for name in pages if page_parameter(name, pages)],
                            codes.PAGES_UNKNOWN_PAGE,
                            "A custom block's link is an entity page of the project",
                        )
                    for k, other in enumerate(inputs.get("links", [])):
                        reference(
                            document,
                            (*where, "links", k),
                            other,
                            [name for name in pages if page_parameter(name, pages)],
                            codes.PAGES_UNKNOWN_PAGE,
                            "A custom block's links are entity pages of the project",
                        )
                    # The metrics the script is told of, as dataset.metric: each
                    # must be one the project has, in the dataset it names, and
                    # a bare name must be held by one dataset alone.
                    named_metrics = sorted(
                        f"{dataset}.{metric}"
                        for metric, datasets in metric_datasets.items()
                        for dataset in datasets
                    )
                    listed_datasets = {str(each) for each in inputs["datasets"]}
                    taken: dict[str, int] = {}
                    for k, metric_name in enumerate(inputs.get("metrics", [])):
                        held = metric_datasets.get(metric_name, set())
                        if "." not in str(metric_name) and len(held) == 1:
                            full = f"{next(iter(held))}.{metric_name}"
                        elif metric_name in named_metrics:
                            full = str(metric_name)
                        else:
                            refuse_at(
                                document,
                                (*where, "metrics", k),
                                codes.PAGES_UNKNOWN_METRIC,
                                metric_name,
                                "A custom block's metrics are metrics of the project, "
                                "written dataset.metric"
                                if held == set() or "." in str(metric_name)
                                else f"{metric_name} is in more than one dataset",
                                (
                                    get_close_matches(
                                        str(metric_name), named_metrics, n=1, cutoff=0
                                    )
                                    or ["Name a metric of the project"]
                                )[0],
                            )
                            continue
                        dataset_of = full.split(".", 1)[0]
                        # A reader who may not open a listed dataset is not shown
                        # the block; a metric of a dataset it does not list would
                        # be described to a reader who may not open that one.
                        if dataset_of not in listed_datasets:
                            refuse_at(
                                document,
                                (*where, "metrics", k),
                                codes.PAGES_UNKNOWN_METRIC,
                                metric_name,
                                f"A custom block's metric is one of the datasets it "
                                f"lists, and {dataset_of} is not listed",
                                f"Add {dataset_of} to the block's datasets, or name "
                                "a metric of a dataset it lists",
                            )
                        elif full in taken:
                            refuse_at(
                                document,
                                (*where, "metrics", k),
                                codes.PAGES_FIGURE_REPEATED,
                                metric_name,
                                f"{full} is already named at metrics[{taken[full]}]; "
                                "a bare name and its dataset.metric are one metric",
                                "Name each metric once",
                            )
                        else:
                            taken[full] = k
                    for key, setting in inputs.get("settings", {}).items():
                        listed = isinstance(setting, list)
                        for k, value in enumerate(setting if listed else [setting]):
                            at = (*where, "settings", key, *((k,) if listed else ()))
                            # YAML's .nan passes every bound, and JSON has none.
                            if isinstance(value, float) and not isfinite(value):
                                refuse_at(
                                    document,
                                    at,
                                    codes.BLOCKS_SETTING_VALUE,
                                    str(value),
                                    "A setting is text, a number, true or false",
                                    "Write a number such as 0, or leave the key out",
                                )
                            owner, dot, _ = str(value).partition(".")
                            # Text that names no model or dataset is only text.
                            if not dot or owner not in named_fields:
                                continue
                            reference(
                                document,
                                at,
                                value,
                                named_fields[owner],
                                codes.BLOCKS_UNKNOWN_FIELD,
                                "A setting written as a model or dataset, a dot and "
                                "a name must name a field or metric it has",
                            )
                references = {
                    "metric": (metrics, codes.PAGES_UNKNOWN_METRIC),
                    "metrics": (metrics, codes.PAGES_UNKNOWN_METRIC),
                    "type": (files["records"], codes.PAGES_UNKNOWN_RECORD_TYPE),
                    "rules": (files["alerts"], codes.PAGES_UNKNOWN_ALERT_RULE),
                    "area": (areas, codes.PAGES_UNKNOWN_AREA),
                    "areas": (areas, codes.PAGES_UNKNOWN_AREA),
                    "actions": (files["actions"], codes.PAGES_UNKNOWN_ACTION),
                    # A custom block reads records by keys or lists them by filter.
                    "records": (entity_records, codes.PAGES_UNKNOWN_RECORD_TYPE),
                }
                for key, (choices, code) in references.items():
                    # A custom block's or a drawn table's `metrics` were checked
                    # above, with their dataset.
                    if key not in inputs or (
                        name in ("custom", "table") and key == "metrics"
                    ):
                        continue
                    raw = inputs[key]
                    values = raw if isinstance(raw, list) else [raw]
                    for k, entered in enumerate(values):
                        value = entered
                        location: tuple[str | int, ...] = (
                            (*where, key, k) if isinstance(raw, list) else (*where, key)
                        )
                        if key == "metrics" and isinstance(value, dict):
                            location, value = (*location, "metric"), value["metric"]
                        equation = name == "equation" and key == "metric"
                        operator = {"bridge": "sum", "drivers": "product"}.get(name)
                        bare = str(value).rsplit(".", 1)[-1]
                        if (
                            operator
                            and key == "metric"
                            and bare in metrics
                            and bare not in edge_parents[operator]
                        ):
                            nearest = get_close_matches(
                                bare, sorted(edge_parents[operator]), n=1, cutoff=0
                            )
                            refuse_at(
                                document,
                                location,
                                codes.PAGES_BRIDGE_NEEDS_SUM
                                if operator == "sum"
                                else codes.PAGES_DRIVERS_NEEDS_PRODUCT,
                                value,
                                f"A {name} metric needs a {operator} edge "
                                "in a metric_tree.yml",
                                nearest[0]
                                if nearest
                                else f"Add a {operator} edge for {bare} "
                                "to metric_tree.yml",
                            )
                        if key == "actions" and app_action(
                            document, location, value, name, inputs
                        ):
                            continue
                        if key == "actions" and name == "records":
                            needs_row(document, location, value, inputs["type"])
                        if key == "actions" and name == "table":
                            table_key(document, location, value, inputs)
                        reference(
                            document,
                            location,
                            value,
                            choices & tree_roots if equation else choices,
                            code,
                            "Equation metrics must be roots of a metric_tree.yml"
                            if equation
                            # A type on a metric exists and is still not one.
                            else "A block reads record types of the project "
                            "on an entity"
                            if key == "records"
                            else "Names must exist in the project",
                        )
                if name == "table":
                    for place, value, rule, hint in fill_problems(
                        inputs, fillable, fill_columns
                    ):
                        refuse_at(
                            document,
                            (*where, "fill", *place),
                            codes.PAGES_APP_ACTION,
                            value,
                            rule,
                            hint,
                        )
                if name == "prose":
                    text = inputs["text"]
                    check_markdown(
                        document,
                        (*where, "text"),
                        text,
                        "Prose",
                        (*CATALOG_PREFIXES, PAGE_PREFIX),
                    )
                    check_page_links(document, (*where, "text"), text)
                    if guides_only:
                        refuse_prose(document, i, section, where)
                if "hint" in inputs:
                    check_hint(document, (*where, "hint"), inputs["hint"])
                if name == "notice" and "{value}" not in inputs["text"]:
                    refuse_at(
                        document,
                        (*where, "text"),
                        codes.PAGES_NOTICE_VALUE,
                        inputs["text"],
                        "Notice text must contain {value}",
                        inputs["text"] + " {value}",
                    )
                if name == "statement" and "label" in inputs:
                    label_owner = inputs["label"].split(".")[0]
                    label_datasets = {
                        b.name
                        for b in blocks
                        if b.kind == "dataset"
                        and (label_owner in b.models or b.name == label_owner)
                    }
                    if "dataset" in inputs:
                        reference(
                            document,
                            (*where, "dataset"),
                            inputs["dataset"],
                            label_datasets,
                            codes.BLOCKS_UNKNOWN_DATASET,
                            "The statement dataset must contain its label dimension",
                        )
                    elif len(label_datasets) > 1:
                        refuse_at(
                            document,
                            (*where, "dataset"),
                            codes.PAGES_ENTITY_PARAMETER,
                            inputs["label"],
                            "A statement label shared by datasets "
                            "requires an explicit dataset",
                            "Set dataset to " + ", ".join(sorted(label_datasets)),
                        )
                    entity_owners = {f.owner for f in dimensions if f.name == parameter}
                    if parameter is None:
                        refuse_at(
                            document,
                            (*where, "label"),
                            codes.PAGES_ENTITY_PARAMETER,
                            inputs["label"],
                            "A statement label requires an entity page",
                            "Remove label or move the statement to an entity page",
                        )
                    else:
                        reference(
                            document,
                            (*where, "label"),
                            inputs["label"],
                            {
                                f"{f.owner}.{f.name}"
                                for f in dimensions
                                if f.owner in entity_owners
                            },
                            codes.PAGES_UNKNOWN_DIMENSION,
                            "The statement label must be a dimension "
                            "of the page's entity model",
                        )
                if name == "statement" and "facts" in inputs:
                    label_model = str(inputs.get("label", "")).split(".")[0]
                    fact_owners = {label_model}
                    if parameter is None or "label" not in inputs:
                        refuse_at(
                            document,
                            (*where, "facts"),
                            codes.PAGES_STATEMENT_FACT,
                            inputs["facts"],
                            "Statement facts need an entity page and a label",
                            "Add label and dataset, or remove facts",
                        )
                    else:
                        for k, fact in enumerate(inputs["facts"]):
                            reference(
                                document,
                                (*where, "facts", k),
                                fact,
                                {
                                    f"{f.owner}.{f.name}"
                                    for f in dimensions
                                    if f.owner in fact_owners
                                },
                                codes.PAGES_UNKNOWN_DIMENSION,
                                "A statement fact must be a dimension "
                                "of the label's model",
                            )
                if name == "kpi_tiles":
                    check_breakdowns(document, where, inputs)
                    check_tile_links(document, where, inputs, parameter)
                    check_applies(document, where, inputs, parameter)
                    if inputs.get("period") is False and inputs.get("sparkline"):
                        refuse_at(
                            document,
                            (*where, "sparkline"),
                            codes.PAGES_TILES_PERIOD,
                            True,
                            "Tiles with period: false read every date, and a "
                            "sparkline draws the weeks of the page's period",
                            "Remove sparkline, or remove period: false",
                        )
                if name in ("kpi_tiles", "trend", "table"):
                    check_figures(document, where, name, inputs)
                if name == "table":
                    check_roles(document, where, inputs)
                    check_table_metrics(document, where, inputs)
                if name == "waterfall":
                    check_waterfall(document, where, inputs)
                if name == "map":
                    check_map(document, where, inputs)
                if name == "pivot":
                    check_pivot(document, where, inputs)
                if name == "profit_and_loss":
                    check_statement(document, where, inputs)
                if name == "table":
                    check_table(
                        document,
                        where,
                        inputs,
                        scope,
                        bool(period_filters.intersection(shown)),
                        shown,
                    )
    if shell:
        found.extend(book_problems(root, shell, documents, blocks))
        found.extend(
            guide_problems(
                shell,
                documents,
                lambda area: reading_time.metrics_in_area(blocks, area),
            )
        )
    found.extend(area_problems(root, blocks))
    for name, path in scripts.items():
        if name not in used_scripts:
            found.append(
                Problem(
                    path,
                    1,
                    "Script is unused",
                    codes.BLOCKS_UNUSED_SCRIPT,
                    "script",
                    name,
                    "Every block script is used by a page",
                    "Use the script in a page or remove it",
                )
            )
    return found


@dataclass(frozen=True)
class PlannerFacts:
    """What counting a page's planned queries needs from the project."""

    metric_datasets: dict[str, set[str]]
    values: dict[str, Any]
    compare: str
    period: str
    row_models: frozenset[str]
    keyed_rows: frozenset[str]
    ruled: frozenset[str]

    @classmethod
    def read(
        cls,
        root: Path,
        home: Path,
        shell: dict[str, Any] | None,
        metric_datasets: dict[str, set[str]],
        blocks: Sequence[AmlBlock],
    ) -> "PlannerFacts":
        try:
            values = read_metric_values(root)
        except ProjectError:
            values = {}
        # A file the metric_values check refuses has no dates for the planner,
        # which would otherwise resolve a value the schema never allowed.
        if not Draft202012Validator(json.loads(SCHEMA.read_text())).is_valid(values):
            values = {}

        # The read's own defaults when the shell names none or an unknown one
        # (packages/charts/src/page-filters.ts, pageFilters).
        def default(kind: str, allowed: tuple[str, ...], otherwise: str) -> str:
            for entry in (shell or {}).get("filters", []):
                if isinstance(entry, dict) and entry.get("kind") == kind:
                    value = entry.get("default")
                    return value if value in allowed else otherwise
            return otherwise

        keyed: set[str] = set()
        for path in definition_inputs(home, "records"):
            try:
                record = parse_yaml(path.name, path.read_text())
            except ProjectError:
                continue
            if isinstance(record, dict) and isinstance(record.get("entity"), str):
                keyed.add(record["entity"])
        return cls(
            metric_datasets,
            values,
            default("compare", COMPARISONS, "prior_period"),
            default("period", PERIODS, "month_to_date"),
            frozenset(
                name
                for block in blocks
                if block.kind == "dataset"
                for name in (*block.models, block.name)
            ),
            frozenset(keyed),
            frozenset(block.name for block in blocks if block.row_rules),
        )

    def ref(self, value: object) -> MetricRef | None:
        if isinstance(value, dict):
            name, dataset = value.get("metric"), value.get("dataset")
        else:
            name, dataset = value, None
        if not isinstance(name, str):
            return None
        if dataset is None and "." in name:
            dataset, name = name.split(".", 1)
        datasets = self.metric_datasets.get(name, set())
        if isinstance(dataset, str):
            return MetricRef(dataset, name) if dataset in datasets else None
        return MetricRef(next(iter(datasets)), name) if len(datasets) == 1 else None

    def date(self, metric: MetricRef) -> str | None:
        key = f"{metric.dataset}.{metric.metric}"
        try:
            field = resolve(self.values, metric.dataset, key).values.get("date")
        except (AttributeError, TypeError):
            return None
        return field if isinstance(field, str) else None

    def table_planned(self, inputs: Mapping[str, Any]) -> bool:
        """Whether the read plans this table, at one split of its own."""
        rows = inputs.get("rows")
        if not isinstance(rows, str) or rows in self.keyed_rows:
            return False
        return rows.split(".")[0] in self.row_models if "." in rows else True


def plan_problems(
    document: Document,
    entity: bool,
    facts: PlannerFacts,
    header: Sequence[object] | None,
    image: bool,
) -> list[Problem]:
    """page.too_many_queries when the queries the API's read is sure to plan
    pass its bound (`metrics_book.page_plan`), and page.many_queries, a
    warning, when they come so near it that what the count leaves out can."""
    sections = document.value.get("sections", [])
    planned = plan_page(
        sections if isinstance(sections, list) else [],
        ref=facts.ref,
        date=facts.date,
        table_planned=facts.table_planned,
        compare=facts.compare,
        entity=entity,
        header=header,
        image=image,
        ruled=facts.ruled,
        period=facts.period,
    )
    if len(planned) < WARN_PAGE_QUERIES:
        return []
    if len(planned) <= MAX_PAGE_QUERIES:
        path = document.path.with_suffix("").as_posix().rpartition("pages/")[2]
        rule = (
            f"This page needs at least {len(planned)} queries, and a page read "
            f"runs at most {MAX_PAGE_QUERIES}. Some are not counted here: a guide "
            "block's figures, and one more on some days for a weekly or monthly "
            "trend with a comparison"
        )
        return [
            replace(
                document.problem(("sections",), rule),
                code=codes.PAGE_MANY_QUERIES,
                value=len(planned),
                rule=rule,
                suggestion=f"Run mb pages plan '{path}' against a running stack for "
                "the exact number, before you deploy",
                severity="warning",
            )
        ]
    names = []
    for block in blocks_to_move(planned):
        i, j = (int(part) for part in block.split("."))
        entry = sections[i]["blocks"][j]
        names.append(f"sections.{i}.blocks.{j} ({next(iter(entry))})")
    rule = (
        f"A page read runs at most {MAX_PAGE_QUERIES} queries; this page "
        f"needs at least {len(planned)}"
    )
    return [
        replace(
            document.problem(("sections",), rule),
            code=codes.PAGE_TOO_MANY_QUERIES,
            value=len(planned),
            rule=rule,
            suggestion="Move these blocks to a sub page: " + ", ".join(names),
        )
    ]


def table_problems(
    document: Document,
    where: tuple[str | int, ...],
    inputs: dict[str, Any],
    owners: set[str],
    row_datasets: set[str],
    blocks: Sequence[AmlBlock],
    dimensions: Sequence[Any],
    metric_datasets: dict[str, set[str]],
    scope: Sequence[str],
    at_split: Mapping[str, tuple[str | int, ...]],
) -> list[Problem]:
    """A table's label, declared sort, totals and datasets. Its main dataset
    holds its rows, label, dimension columns and segments; a dataset that adds
    metric columns holds its rows and what narrows the page (`scope`)."""
    found: list[Problem] = []

    def flag(
        at: tuple[str | int, ...], code: str, value: object, rule: str, hint: str
    ) -> None:
        found.append(
            replace(
                document.problem(at, rule),
                code=code,
                value=value,
                rule=rule,
                suggestion=hint,
            )
        )

    rows = inputs["rows"]
    label = inputs.get("label")
    model_fields = {f"{f.owner}.{f.name}" for f in dimensions if f.owner in owners}
    if label is not None and owners and label not in model_fields:
        nearest = get_close_matches(label, sorted(model_fields), n=1, cutoff=0)
        flag(
            at_split["label"],
            codes.PAGES_UNKNOWN_DIMENSION,
            label,
            "A table label is a dimension of its rows' model",
            nearest[0] if nearest else f"Declare a name dimension beside {rows}",
        )
    columns: list[str] = []
    metric_names: list[str] = []
    # A limited column's label by its metric: what a sort calls it.
    limited: dict[str, list[str]] = {}
    changing: list[str] = []
    for column in inputs.get("columns", []):
        name = (
            column
            if isinstance(column, str)
            else column.get("metric", column.get("dimension"))
        )
        if not isinstance(name, str):
            continue
        if isinstance(column, dict) and "where" in column:
            limited.setdefault(name, []).append(str(column.get("label", name)).strip())
        else:
            columns.append(name)
        if isinstance(column, dict) and "change" in column:
            own = str(column.get("label", name)).strip() if "where" in column else name
            changing.append(f"{own}.change")
        if (isinstance(column, str) and name in metric_datasets) or (
            isinstance(column, dict) and "metric" in column
        ):
            metric_names.append(name)
    sortable = [
        rows,
        *([label] if isinstance(label, str) else []),
        *columns,
        *(each for labels in limited.values() for each in labels),
        *changing,
    ]
    sort = inputs.get("sort")
    if sort is not None and sort not in sortable:
        nearest = get_close_matches(str(sort), sortable, n=1, cutoff=0)
        nearest = limited.get(str(sort), nearest)[:1]
        flag(
            (*where, "sort"),
            codes.PAGES_TABLE_SORT,
            sort,
            "A table sorts by its rows, its label or one of its columns, "
            "as written in the table, by a column with a where by its label, and "
            "by a column's change with .change after its name",
            nearest[0] if nearest else rows,
        )
    if inputs.get("totals") in (True, "rows") and inputs.get("segments"):
        flag(
            (*where, "totals"),
            codes.PAGES_TABLE_TOTALS,
            ", ".join(inputs["segments"]),
            "A table with segments has no Total row: a segment narrows the rows "
            "a reader sees, and the total would still cover every row",
            "Remove totals, or remove segments and make each a page filter",
        )
    if not owners:
        return found
    datasets = {b.name: b for b in blocks if b.kind == "dataset"}
    metric_columns = table_metrics(inputs, metric_datasets)
    main = table_main(inputs, row_datasets, blocks, metric_datasets)
    declared = inputs.get("dataset")
    joins = len({d for _, _, d in metric_columns} | ({declared} - {None})) > 1

    def flag_column(at: int, name: str, dataset: str, missing: str, hint: str) -> None:
        column = inputs["columns"][at]
        flag(
            (*where, "columns", at, *([] if isinstance(column, str) else ["metric"])),
            codes.PAGES_TABLE_DATASET,
            name,
            f"Every dataset a table reads holds its rows and the page's filters; "
            f"{name} comes from {dataset}, which does not hold {missing}",
            hint,
        )

    def unfiltered(dataset: str) -> str | None:
        """The first filter of the page a dataset holds no field for. A name
        no model declares is refused where the filter names it."""
        models = {*datasets[dataset].models, dataset}
        for field in scope:
            fields = [
                f"{f.owner}.{f.name}"
                for f in dimensions
                if field in (f.name, f"{f.owner}.{f.name}")
            ]
            if fields and not any(each.split(".")[0] in models for each in fields):
                return fields[0]
        return None

    for at, name, dataset in metric_columns:
        if dataset not in row_datasets:
            flag_column(
                at,
                name,
                dataset,
                rows,
                "Use metrics from "
                + (", ".join(sorted(row_datasets)) or f"a dataset containing {rows}")
                + ", or move this metric to a separate table or custom block",
            )
            continue
        missing = unfiltered(dataset) if joins else None
        if missing is not None:
            flag_column(
                at,
                name,
                dataset,
                missing,
                f"Move {name} to a page that is not filtered by {missing}, "
                f"or add {missing.split('.')[0]} and its join to {dataset}",
            )
    # A main dataset that only decides the rows has no column to name.
    if joins and main in datasets and main not in {d for _, _, d in metric_columns}:
        missing = unfiltered(main)
        if missing is not None:
            flag(
                (*where, "dataset"),
                codes.PAGES_TABLE_DATASET,
                main,
                "Every dataset a table reads holds its rows and the page's "
                f"filters; {main} does not hold {missing}",
                f"Add {missing.split('.')[0]} and its join to {main}, or move "
                f"the table to a page that is not filtered by {missing}",
            )
    # The datasets that could be the main one. One dataset's segments are
    # checked where they are named, and it answers every metric.
    read = inputs if joins else {**inputs, "segments": {}}
    holding = set(row_datasets)
    for field in table_fields(read, metric_datasets):
        holding &= datasets_holding(blocks, field)
    if not joins:
        for name in metric_names:
            holding &= metric_datasets.get(name, set())
    if declared is not None and declared not in holding:
        flag(
            (*where, "dataset"),
            codes.PAGES_TABLE_DATASET,
            declared,
            "A table's dataset holds its rows, label, dimension columns and segments",
            "Set dataset to " + ", ".join(sorted(holding))
            if holding
            else "Remove dataset, or split the table so one dataset holds each part",
        )
    # An unknown metric, or one no row dataset holds, is refused at its column.
    elif (
        declared is None
        and row_datasets
        and all(
            metric_datasets.get(name, set()) & row_datasets for name in metric_names
        )
        and not (main if joins else holding)
    ):
        flag(
            at_split["rows"],
            codes.PAGES_TABLE_DATASET,
            rows,
            "One dataset must hold a table's rows, label, dimension columns and "
            "segments, and answer one of its metric columns",
            "Set dataset to " + ", ".join(sorted(holding))
            if joins and holding
            else "Move the columns another dataset holds to a separate table, "
            "or declare them in " + ", ".join(sorted(row_datasets)),
        )
    return found


def table_undated_problems(
    document: Document,
    where: tuple[str | int, ...],
    inputs: dict[str, Any],
    row_datasets: Collection[str],
    metric_datasets: Mapping[str, Collection[str]],
) -> list[Problem]:
    """A `period: false` table that does not say which dataset it reads. An
    export leaves the period off by dataset, so it would keep it on this one
    wherever another block of the page has a date."""
    if (
        "dataset" in inputs
        or len(row_datasets) < 2
        or table_metrics(inputs, metric_datasets)
    ):
        return []
    rule = (
        "A table with period: false and no metric names its dataset when several "
        f"hold {inputs['rows']}, so an export reads every date too"
    )
    return [
        replace(
            document.problem((*where, "period"), rule),
            code=codes.PAGES_TABLE_PERIOD,
            value="false",
            rule=rule,
            suggestion="Set dataset to one of " + ", ".join(sorted(row_datasets)),
            severity="warning",
        )
    ]


def table_period_problems(
    document: Document,
    where: tuple[str | int, ...],
    inputs: dict[str, Any],
    main: str | None,
    blocks: Sequence[AmlBlock],
    metric_datasets: Mapping[str, Collection[str]],
    values: dict[str, Any],
    *,
    rows_at: tuple[str | int, ...] | None = None,
) -> list[Problem]:
    """A table on a page with a Period filter that its rows do not follow,
    without the `period: false` that says it is meant to."""
    if table_dates(main, table_column_periods(inputs, metric_datasets, values)) is None:
        return []
    rule = (
        "A table's rows follow the page's period through the first metric of "
        f"its main dataset; this table lists {inputs['rows']} of every date"
    )
    dated = next(
        (
            field.name
            for block in blocks
            if block.kind == "dataset" and block.name == main
            for field in block.fields
            if field.kind == "metric"
            and not field.hidden
            and metric_date(values, block.name, field.name) is not None
        ),
        None,
    )
    suggestion = (
        (
            f"Add a metric of {main} to columns before its other metrics, "
            f"such as {dated}"
            if dated is not None
            else f"Set datasets.{main}.date in semantic/metric_values.yml and "
            f"add a metric of {main} to columns"
            if main is not None
            else "Add a metric to columns from a dataset that holds the rows"
        )
        + ", take period out of the page's filters, or write period: false "
        "on a table meant to list every date"
    )
    return [
        replace(
            document.problem(rows_at or where, rule),
            code=codes.PAGES_TABLE_PERIOD,
            value=main or str(inputs["rows"]),
            rule=rule,
            suggestion=suggestion,
            severity="warning",
        )
    ]


def book_problems(
    root: Path,
    shell: Document,
    documents: Sequence[Document],
    blocks: Sequence[AmlBlock],
) -> list[Problem]:
    """The book group's budget and each area page's: reading time, computed."""
    found: list[Problem] = []
    home = root.parent
    by_page = {
        d.path.relative_to(home / "pages").with_suffix("").as_posix(): d
        for d in documents
        if d.path != shell.path
    }
    book = [
        (i, group)
        for i, group in enumerate(shell.value.get("groups", []))
        if group.get("book")
    ]
    for i, group in book[1:]:
        found.append(
            replace(
                shell.problem(("groups", i, "book"), "Only one group is the book"),
                code=codes.PAGES_BOOK_GROUP_REPEATED,
                field=f"groups.{i}.book",
                value=group["name"],
                rule="At most one shell group may set book: true",
                suggestion=f"Remove book: true from {group['name']}, or from "
                f"{book[0][1]['name']}",
            )
        )
    if book:
        i, group = book[0]
        tenths: dict[str, int] = {}
        for listed in menu_entries(group):
            name = listed.page
            if name is None:
                continue
            document = by_page.get(name)
            if document is not None and document.value.get("kind") == "guide":
                tenths[name] = reading_time.guide_tenths(
                    document.value,
                    lambda area: reading_time.metrics_in_area(blocks, area),
                )
        total = sum(tenths.values())
        limit = reading_time.BOOK_LIMIT_MINUTES
        if total > 600 * limit:
            guides = {
                name: reading_time.tenths_to_minutes(each)
                for name, each in tenths.items()
            }
            longest = max(tenths, key=lambda name: tenths[name])
            # Round the cut up, so 4 s over the budget asks for 0.1 minutes,
            # never 0.
            cut = -(-(total - 600 * limit) // 60) / 10
            found.append(
                replace(
                    shell.problem(("groups", i, "pages"), "The book is too long"),
                    code=codes.PAGES_BOOK_TOO_LONG,
                    field=f"groups.{i}.pages",
                    value={
                        "total_minutes": reading_time.tenths_to_minutes(total),
                        "guides": guides,
                    },
                    rule="The guides of the book group add up to at most "
                    f"{limit} minutes",
                    suggestion=f"Cut {_minutes_text(cut)}: "
                    f"{longest} takes {_minutes_text(guides[longest])}, so remove "
                    "a block or "
                    "shorten its prose",
                )
            )
    return found


def _minutes_text(value: float) -> str:
    """`1 minute`, `1.4 minutes`."""
    return "1 minute" if value == 1 else f"{value:g} minutes"


def area_problems(root: Path, blocks: Sequence[AmlBlock]) -> list[Problem]:
    """Each area page's reading time against its budget."""
    found: list[Problem] = []
    for path in sorted((root / "areas").glob("*.yml")):
        cards = reading_time.area_cards(blocks, path.stem)
        spent = reading_time.area_minutes(cards)
        if spent > reading_time.AREA_LIMIT_MINUTES:
            fits = max(
                n
                for n in range(cards + 1)
                if reading_time.area_minutes(n) <= reading_time.AREA_LIMIT_MINUTES
            )
            found.append(
                Problem(
                    path,
                    1,
                    f"area {path.stem} takes {spent} minutes to read",
                    codes.PAGES_AREA_TOO_LONG,
                    "metrics",
                    {path.stem: spent},
                    "An area page takes at most "
                    f"{reading_time.AREA_LIMIT_MINUTES} minutes",
                    f"Show {fits} {'card' if fits == 1 else 'cards'} in the "
                    f"{path.stem} area instead of {cards}",
                )
            )
    return found


def block_scripts(root: Path) -> tuple[dict[str, Path], list[Problem]]:
    directory = root / "blocks"
    found = [
        Problem(
            Path(str(p["file"])),
            0,
            str(p["what"]),
            str(p["code"]),
            str(p["field"]),
            p["value"],
            str(p["rule"]),
            str(p["suggestion"]),
        )
        for p in folder_file_findings(root, "blocks")
    ]
    if found or not directory.exists():
        return {}, found
    scripts = {}
    for path in sorted(directory.iterdir()):
        if not path.is_file() or not re.fullmatch(SCRIPT_NAME, path.name):
            found.append(
                Problem(
                    path,
                    1,
                    "Unsupported block file",
                    codes.BLOCKS_INVALID_FILE,
                    "blocks",
                    path.name,
                    "Only blocks/<snake_case>.js files ship",
                    "Move this entry outside blocks/",
                )
            )
            continue
        scripts[path.stem] = path
        if (size := oversize(path)) is not None:
            found.append(
                Problem(
                    path,
                    1,
                    "Block script is too large",
                    codes.BLOCKS_TOO_LARGE,
                    "size_bytes",
                    size,
                    "Block scripts are at most 262144 bytes",
                    "Reduce the script to at most 262144 bytes",
                )
            )
            continue
        try:
            text = read_block_script(path)
        except RefusalError as error:
            refusal = error.refusals[0]
            found.append(
                Problem(
                    path,
                    1,
                    refusal.rule,
                    refusal.code,
                    refusal.field,
                    refusal.value,
                    refusal.rule,
                    refusal.suggestion or "Save this script as UTF-8",
                )
            )
            continue
        for line in ReportHead(text).unpinned_scripts:
            found.append(
                Problem(
                    path,
                    line,
                    "External script needs integrity",
                    codes.BLOCKS_INTEGRITY_MISSING,
                    "integrity",
                    None,
                    "Every external script has integrity",
                    "Add the script's SHA-384 integrity attribute",
                )
            )
        # Browsers cannot enforce SRI on module imports. Use pinned script tags.
        for match in re.finditer(
            r"\b(?:import|export)\s*(?:[^;\n]*?\bfrom\s*|\(\s*)?['\"]((?:https?:)?//[^'\"]+)['\"]",
            text,
        ):
            found.append(
                Problem(
                    path,
                    text.count("\n", 0, match.start()) + 1,
                    "External import has no enforceable integrity",
                    codes.BLOCKS_INTEGRITY_MISSING,
                    "integrity",
                    match[1],
                    "Every external dependency has browser-enforced integrity",
                    "Load the library with a script element and SHA-384 integrity",
                )
            )
    return scripts, found


def read_block_script(path: Path) -> str:
    if (text := script_text(path)) is None:
        raise refuse(
            codes.BLOCKS_INVALID_ENCODING,
            "Block scripts must be UTF-8",
            field="encoding",
            value="invalid UTF-8",
            suggestion="Save this script as UTF-8",
        )
    return text
