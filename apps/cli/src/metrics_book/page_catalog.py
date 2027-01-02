"""The deployed shell and page definitions, with resolved semantic metrics."""

import copy
import hashlib
import json
from collections.abc import Sequence
from itertools import zip_longest
from pathlib import Path
from typing import Any

from metrics_book import block_about, guide_tree, page_about, reading_time
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.model import DEFAULTS
from metrics_book.layouts import classes, fills
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project import ProjectError, parse_yaml
from metrics_book.project.action_kinds import (
    compiled_handler,
    compiled_kind,
)
from metrics_book.project.action_questions import for_everyone
from metrics_book.project.app_files import (
    app_file_problems,
    compiled_app,
    load_app_files,
)
from metrics_book.project.app_operations import (
    app_operation_entity,
    compiled_app_target,
)
from metrics_book.project.connection_operations import operation_digest
from metrics_book.project.connection_sign_in import refresh_token_problem
from metrics_book.project.entity_names import attached_records, entity_name, row_entity
from metrics_book.project.goals import GoalNode, load_goal_plans
from metrics_book.project.inputs import definition_inputs, require_project_files
from metrics_book.project.layouts import (
    LAYOUT_CODES,
    load_layouts,
    page_layout,
    resolved_layouts,
)
from metrics_book.project.metric_values import (
    breakdown_field,
    expected_range,
    finest_grain,
    metric_date,
    read_metric_values,
)
from metrics_book.project.owner_policies import owner_roles
from metrics_book.project.pages import (
    Page,
    compiled_entries,
    entity_label,
    load_pages,
    load_shell,
    page_filters,
)
from metrics_book.project.parts import PART_ERROR_CODES, compiled_parts
from metrics_book.project.row_columns import chosen_rows, metric_rows
from metrics_book.project.styles import STYLE_CODES
from metrics_book.project.table_splits import split_tables, table_splits
from metrics_book.project.tile_links import Where, tile_link
from metrics_book.project.ui import UI_CODES, default_ui
from metrics_book.project.value_names import split_names
from metrics_book.project.writes import WriteDefinition, load_writes
from metrics_book.quality.templates import Documentation
from metrics_book.semantic_rules.aml import AmlBlock, read_repo
from metrics_book.semantic_rules.from_row import build_refusals
from metrics_book.semantic_rules.live_columns import LIVE_CODES
from metrics_book.semantic_rules.pages import (
    PERIODLESS_BLOCKS,
    check_pages,
    datasets_holding,
    header_dataset,
    map_datasets,
    name_in_words,
    read_block_script,
    table_column_periods,
    table_dates,
    table_main,
    table_metrics,
    where_values,
)
from metrics_book.semantic_rules.rules import (
    hint_metrics,
    linked_metrics,
    metric_short_name,
)
from metrics_book.semantic_rules.table_breakdowns import TableBreakdowns
from metrics_book.semantic_rules.writes import target_metrics

EXPORTS = ["present", "markdown", "pdf", "pptx", "png"]
# The height a view opens at when its block names none (page.schema.json).
VIEW_HEIGHT = 400
# How long a browser tab shows an answer again without asking (shell.yml cache).
FRESH_SECONDS = 300


def bound_connection(document: dict[str, Any]) -> dict[str, Any]:
    """A connection with each operation's digest, where the API cannot make it.

    The API computes the one-credential form's itself. For `auth` or `headers`
    the runner's function is the only one, so the two cannot disagree.
    """
    if "auth" not in document and "headers" not in document:
        return document
    return {
        **document,
        "allow": [
            {**entry, "digest": operation_digest(document, entry)}
            for entry in document["allow"]
        ],
    }


def require_kept_token(name: str, document: dict[str, Any]) -> None:
    """Refuses to build a connection that would spend a refresh token it cannot
    replace, also one that no action uses yet."""
    if problem := refresh_token_problem(document.get("auth")):
        code = (
            codes.CONNECTIONS_AUTH_INCOMPLETE
            if problem.code == "auth_incomplete"
            else codes.CONNECTIONS_AUTH_INVALID
        )
        raise RefusalError(
            [
                Refusal(
                    code,
                    f"connections/{name}.yml:{problem.field}",
                    str(problem.value),
                    problem.rule,
                    problem.suggestion,
                )
            ]
        )


def place_maps(sections: Any, blocks: Sequence[AmlBlock]) -> Any:
    """The sections with each map's dataset set when exactly one dataset holds
    its points' model and every metric, and its metrics named in that
    dataset, so a metric that several datasets define resolves to the map's."""
    sections = copy.deepcopy(sections)
    for section in sections:
        for block in section["blocks"]:
            inputs = block.get("map")
            if not isinstance(inputs, dict):
                continue
            heat = inputs.get("heat")
            if isinstance(heat, dict):
                place_heat(heat, blocks)
            names = [str(name) for name in inputs["metrics"]]
            if "dataset" not in inputs:
                holders = map_datasets(
                    str(inputs["points"]).split(".")[0], names, blocks
                )
                if len(holders) != 1:
                    continue
                inputs["dataset"] = next(iter(holders))
            inputs["metrics"] = [
                name if "." in name else f"{inputs['dataset']}.{name}" for name in names
            ]
    return sections


def place_heat(heat: dict[str, Any], blocks: Sequence[AmlBlock]) -> None:
    """A heat layer with its dataset set when exactly one dataset holds every
    model its fields name and its metric, and its metric named in it."""
    metric = str(heat["metric"])
    if "dataset" not in heat:
        models = {
            str(heat[key]).split(".")[0]
            for key in ("points", "latitude", "longitude", "label")
            if key in heat
        }
        named, _, bare = metric.rpartition(".")
        holders = {
            b.name
            for b in blocks
            if b.kind == "dataset"
            and all(model in b.models or model == b.name for model in models)
            and any(f.kind == "metric" and f.name == bare for f in b.fields)
            and named in ("", b.name)
        }
        if len(holders) != 1:
            return
        heat["dataset"] = next(iter(holders))
    if "." not in metric:
        heat["metric"] = f"{heat['dataset']}.{metric}"


def list_classes(sections: Sequence[dict[str, Any]]) -> None:
    """Each section's and block's `class` as a list, however the file names it."""
    for section in sections:
        blocks = [inputs for block in section["blocks"] for inputs in block.values()]
        for holder in (section, *blocks):
            if "class" in holder:
                holder["class"] = classes(holder["class"])


def compiled_picks(
    fields: list[dict[str, Any]],
    writes: Sequence[WriteDefinition],
    blocks: Sequence[AmlBlock],
) -> list[dict[str, Any]]:
    """A row field with the datasets its rows are searched and checked in, and
    options_from with the columns it reads, so the api and the form guess neither."""
    found = []
    for declared in fields:
        field = declared
        if field["type"] == "list":
            # The api, Postgres and the form count the same two numbers.
            least = 1 if field.get("required") else 0
            most = min(len(field.get("options", ())) or 50, 50)
            field = {**field, "min": field.get("min", least)}
            field["max"] = field.get("max", most)
        if field["type"] == "row":
            field = {**field, "datasets": sorted(datasets_holding(blocks, field["of"]))}
        if "options_from" in field:
            given = field["options_from"]
            wanted = {"action": given} if isinstance(given, str) else given
            [read] = [
                each.document
                for each in writes
                if each.folder == "actions" and each.name == wanted["action"]
            ]
            [table] = [each for each in read["result"] if each["type"] == "table"]
            columns = [each["name"] for each in table["columns"]]
            value = wanted.get("value", columns[0])
            second = columns[1] if len(columns) > 1 else value
            field = {
                **field,
                "options_from": {
                    "action": wanted["action"],
                    "value": value,
                    "label": wanted.get("label", second),
                    # What the form needs to run the read and find the choices.
                    "table": table["name"],
                    "row": "entity" in read,
                },
            }
        found.append(field)
    return found


def page_catalog_json(project_root: Path) -> str:
    """Build an ASCII-safe snapshot using the project format's validated readers."""
    require_project_files(project_root)
    semantic = project_root / "semantic"
    blocks = read_repo(semantic) if semantic.is_dir() else ()
    loaded = load_conventions(project_root)
    conventions = loaded.conventions if loaded else DEFAULTS
    problems = [
        p
        for p in check_pages(semantic, blocks, conventions=conventions)
        if p.code.startswith("blocks.")
        or (p.code == codes.PAGES_UNKNOWN_METRIC and ".waterfall." in p.field)
        # A front screen that names no page would be left out without a word.
        or (p.code == codes.PAGES_UNKNOWN_PAGE and p.field.startswith("parts."))
        or p.code
        in (
            codes.PAGES_TABLE_BREAKDOWN_DATASET,
            codes.PAGES_TABLE_BREAKDOWN_FAN_OUT,
            codes.PAGES_TABLE_BREAKDOWN_SAME,
            codes.PAGES_TABLE_BREAKDOWN_UNSUPPORTED,
            codes.PAGES_TABLE_CHANGE,
            codes.PAGES_TABLE_DATASET,
            codes.PAGES_TABLE_SPLITS,
            codes.PAGES_TABLE_TOTALS,
            codes.PAGES_BREAKDOWN_NOT_OFFERED,
            codes.PAGES_WHERE_VALUE,
            codes.PAGES_WHERE_IS_BREAKDOWN,
            codes.PAGES_FIGURE_REPEATED,
            codes.PAGES_WATERFALL_DATE,
            codes.PAGES_WATERFALL_BALANCE,
            codes.PAGES_FIGURE_LABEL,
            codes.PAGES_COLUMN_LABEL_EMPTY,
            codes.PAGES_COLUMN_LABEL_LONG,
            codes.PAGES_HEADER,
            codes.PAGES_HINT_TOO_LONG,
            codes.PAGES_HINT_NEEDS_TITLE,
            codes.PAGES_MAP_DATASET,
            codes.PAGES_MAP_PLACES,
            codes.PAGES_MAP_HEAT_DATASET,
            codes.PAGES_MAP_HEAT_VIEWS,
            codes.PAGES_PIVOT_DATASET,
            codes.PAGES_PIVOT_SAME_DIMENSION,
            codes.PAGES_BOOK_GROUP_REPEATED,
            codes.PAGES_RESERVED_PATH,
            codes.PAGES_APP_GUIDE_TOO_LONG,
            codes.SHELL_GUIDE_NOT_GUIDE,
            codes.SHELL_GUIDE_UNKNOWN,
            codes.SHELL_GUIDE_REPLACED_TWICE,
            codes.SHELL_GUIDE_LISTED_TWICE,
            codes.SHELL_GUIDE_SECTION_UNKNOWN,
            codes.PAGES_BRIDGE_NEEDS_SUM,
            codes.PAGES_DRIVERS_NEEDS_PRODUCT,
            codes.SHELL_HOME_METRIC_UNKNOWN,
            codes.SHELL_HOME_METRIC_REPEATED,
            codes.SHELL_HOME_METRICS_TOO_MANY,
            codes.SHELL_HOME_TEAM_UNKNOWN,
            codes.SHELL_HOME_TEAM_REPEATED,
            *UI_CODES,
            *PART_ERROR_CODES,
            *LAYOUT_CODES,
            *STYLE_CODES,
            *LIVE_CODES,
        )
    ]
    if problems:
        raise RefusalError(
            [
                Refusal(
                    p.code,
                    # A layout's keys say nothing of which file holds them.
                    f"{p.path.relative_to(project_root)}:{p.field}"
                    if p.path.parent == project_root / "layouts"
                    else p.field,
                    p.value if isinstance(p.value, (str, int, float)) else None,
                    p.rule,
                    p.suggestion,
                )
                for p in problems
            ]
        )
    apps = load_app_files(project_root)
    if refused := [
        Refusal(p.code, f"{p.path.name}:{p.field}", p.value, p.rule, p.suggestion)
        for p in app_file_problems(project_root, apps, blocks)
        if p.severity == "error"
    ]:
        raise RefusalError(refused)
    metrics: dict[str, list[str]] = {}
    dimensions: dict[str, list[str]] = {}
    field_labels: dict[str, str] = {}
    short_names: set[tuple[str, str]] = set()
    figure_name_metrics: dict[str, list[str]] = {}
    for block in blocks:
        for field in block.fields:
            if block.kind == "dataset" and field.kind == "metric":
                metrics.setdefault(field.name, []).append(block.name)
                if metric_short_name(
                    field.description or "", conventions.metric_labels
                ):
                    short_names.add((block.name, field.name))
            if field.kind == "dimension":
                dimensions.setdefault(field.name, []).append(
                    f"{block.name}.{field.name}"
                )
                field_labels[f"{block.name}.{field.name}"] = (
                    field.label or name_in_words(field.name)
                )

    def metric(name: str) -> dict[str, str]:
        if "." in name:
            dataset, name = name.split(".", 1)
            if dataset in metrics.get(name, []):
                return {"metric": name, "dataset": dataset}
            raise ProjectError(
                f"{dataset}.{name}: the metric must exist in the dataset"
            )
        datasets = metrics.get(name, [])
        if len(datasets) != 1:
            raise ProjectError(f"{name}: a metric must name exactly one dataset")
        return {"metric": name, "dataset": datasets[0]}

    def collect_figure_names(inputs: dict[str, Any], needed: set[str]) -> None:
        """Keep references for the API to name under the reader's visibility.
        Only labels authored on the page belong in the compiled figures."""

        def give(figure: dict[str, Any], ref: dict[str, Any]) -> None:
            dataset, name = ref["dataset"], ref["metric"]
            if "label" not in figure and (dataset, name) in short_names:
                needed.add(f"{dataset}.{name}")

        def give_lines(lines: list[dict[str, Any]]) -> None:
            for line in lines:
                if "metric" in line:
                    give(line, line["metric"])
                give_lines(line.get("lines", []))

        if "text" not in inputs:
            for figure in inputs.get("metrics", []):
                give(figure, figure)
        for column in inputs.get("columns", []):
            if isinstance(column, dict) and "metric" in column:
                give(column, column)
        give_lines(inputs.get("lines", []))

    values = read_metric_values(semantic)

    def limits(entry: dict[str, Any], named: dict[str, str]) -> dict[str, Any]:
        """A figure's `where` with each breakdown name as the field
        metric_values.yml gives it, the field's label and its values."""
        found = []
        for name, value in entry.get("where", {}).items():
            field = breakdown_field(values, named["dataset"], named["metric"], name)
            if field not in field_labels:
                raise ProjectError(
                    f"{named['metric']}: where needs a breakdown of a declared "
                    f"dimension, and {name} is not one"
                )
            found.append(
                {
                    "field": field,
                    "label": field_labels[field],
                    "values": where_values(value),
                }
            )
        return {"where": found} if found else {}

    def tile(entry: Any, block: dict[str, Any]) -> dict[str, Any]:
        """A block's metric, with its own label, what limits it, and the field
        and the value order of the breakdown its tile unfolds into, as
        metric_values.yml names them."""
        own = isinstance(entry, dict)
        named: dict[str, Any] = metric(entry["metric"] if own else entry)
        if own:
            named |= limits(entry, named)
            if "label" in entry:
                named["label"] = entry["label"]
            # The page it names; link_tiles writes what it opens with.
            if "link" in entry:
                named["link"] = entry["link"]
            # Its source, the header's dataset, is written with the header.
            for field, kept in entry.get("applies_when", {}).items():
                named["applies_when"] = {"field": field, "values": kept}
        name = entry.get("breakdown") if own else None
        name = name or block.get("breakdown")
        field = (
            breakdown_field(values, named["dataset"], named["metric"], name)
            if isinstance(name, str)
            else None
        )
        if field is None:
            return dict(named)
        order = values.get("value_order", {}).get(field, [])
        return {**named, "breakdown": {"by": field, "order": order}}

    def waterfall_step(raw: Any) -> dict[str, Any]:
        step = raw if isinstance(raw, dict) else {"metric": raw}
        terms = []
        for term in step.get("sum", [step]):
            entry = term if isinstance(term, dict) else {"metric": term}
            named = metric(entry["metric"])
            terms.append({**named, **limits(entry, named)})
        return {
            "terms": terms,
            **{key: step[key] for key in ("label", "sign", "better") if key in step},
        }

    def header(
        value: dict[str, Any], entity: str, label: dict[str, Any] | None
    ) -> dict[str, Any]:
        """An entity page's header with the dataset that answers it, and each
        dimension's label as its field states it."""
        dataset = header_dataset(value, entity, label, blocks)
        if dataset is None:
            raise ProjectError(
                "header: one dataset must hold the entity and every dimension; "
                "set header.dataset"
            )
        facts = []
        for fact in value.get("facts", []):
            named = {"dimension": fact} if isinstance(fact, str) else fact
            if "metric" in named:
                facts.append({**named, **metric(named["metric"])})
            else:
                name = named["dimension"]
                facts.append({"label": field_labels[name], **named})
        return {
            "dataset": dataset,
            **{key: value[key] for key in ("status", "image") if key in value},
            "facts": facts,
        }

    def hint_of(value: dict[str, Any]) -> dict[str, Any]:
        """A hint, and the metrics it links: the api leaves the hint out for a
        reader who may not see one of them, and keeps what it explains."""
        if "hint" not in value:
            return {}
        links = sorted(hint_metrics(value["hint"]))
        return {
            "hint": value["hint"],
            **({"hint_metrics": [metric(name) for name in links]} if links else {}),
        }

    def resolve(value: Any) -> Any:
        if isinstance(value, list):
            return [resolve(item) for item in value]
        if not isinstance(value, dict):
            return value
        resolved: dict[str, Any] = {}
        for key, item in value.items():
            if isinstance(item, block_about.Served):
                resolved[key] = item
            elif key == "settings":
                # A script's own words, whatever they are called: as pairs, no
                # reader of the catalog takes one for a metric or a dataset.
                resolved[key] = [
                    {"name": name, "value": setting} for name, setting in item.items()
                ]
            elif key == "ignores" and isinstance(item, dict):
                # For the page_reach check alone. What misses a figure is asked
                # again for each reader, who may not see every metric named here.
                continue
            elif key in ("metric", "badge") and isinstance(item, str):
                resolved[key] = metric(item)
            elif key == "metrics" and isinstance(item, list):
                resolved[key] = [tile(entry, value) for entry in item]
            elif key == "waterfall" and isinstance(item, dict) and "steps" in item:
                resolved[key] = {
                    **resolve(
                        {
                            k: v
                            for k, v in item.items()
                            if k not in ("steps", "count", "start")
                        }
                    ),
                    **{k: metric(item[k]) for k in ("count", "start") if k in item},
                    "steps": [waterfall_step(step) for step in item["steps"]],
                }
            elif key == "trend" and isinstance(item, dict):
                resolved[key] = resolve(item)
                refs = resolved[key].get("metrics", [])
                grain = finest_grain(
                    values, [(ref["dataset"], ref["metric"]) for ref in refs]
                )
                if grain is not None:
                    resolved[key]["finest_grain"] = grain
            elif key == "breakdown" and "metrics" in value:
                # Each metric above carries its own.
                continue
            elif key == "fill":
                # Action, field and column names: a field may be called `text`
                # or `hint`, so nothing inside is read as a page key.
                resolved[key] = item
            elif key == "lines" and isinstance(item, list):
                # A profit and loss statement's lines, nested ones included.
                resolved[key] = [
                    {"metric": metric(line)} if isinstance(line, str) else resolve(line)
                    for line in item
                ]
            elif key == "split_by":
                resolved[key] = {
                    metric(name)["metric"]: dimensions
                    for name, dimensions in item.items()
                }
            elif key == "columns" and isinstance(item, list):
                resolved[key] = [
                    metric(column)
                    if isinstance(column, str) and column in metrics
                    else {
                        **metric(column["metric"]),
                        **{k: v for k, v in column.items() if k != "metric"},
                        **limits(column, metric(column["metric"])),
                    }
                    if isinstance(column, dict) and "metric" in column
                    else column
                    for column in item
                ]
            else:
                resolved[key] = resolve(item)
        if "text" in value and (links := sorted(linked_metrics(value["text"]))):
            resolved["metrics"] = [metric(name) for name in links]
        if isinstance(value.get("hint"), str):
            resolved |= hint_of(value)
        return resolved

    shell = {
        "groups": [],
        "filters": [],
        "exports": EXPORTS,
        "csv": True,
        **load_shell(project_root),
    }
    # Which layout each page gets is read here; the catalog carries the result
    # on the page, so shell.yml's layout keys are not passed on.
    menu = load_shell(project_root)
    shell.pop("layout", None)
    for group in shell["groups"]:
        group.pop("layout", None)
        group["pages"] = compiled_entries(group)
    layouts = resolved_layouts(load_layouts(project_root))
    # The ui block holds URL templates; resolve would read its keys as metrics.
    ui = default_ui(shell.pop("ui", None))
    parts = compiled_parts(shell.pop("parts", {}), project_root)
    # The guides key is read here and the catalog carries the tree it makes:
    # the core's guides are listed from the wheel, never copied into a project.
    guide_pages = guide_tree.resolve(shell.pop("guides", None))
    screens = {page.path: list(page.screens) for page in guide_pages}
    core_documents = [
        Page(
            page.path,
            page.core_guide.title,
            "guide",
            None,
            copy.deepcopy(dict(page.core_guide.document)),
        )
        for page in guide_pages
        if page.core_guide is not None
    ]
    shell["cache"] = {"fresh_seconds": FRESH_SECONDS, **shell.get("cache", {})}
    for entry in shell["filters"]:
        if "dimension" in entry:
            entry["kind"] = "dimension"
    narrows = {
        entry["name"]: entry["dimension"]
        for entry in shell["filters"]
        if "dimension" in entry
    }

    def rows_dataset(table: dict[str, Any]) -> str | None:
        """The dataset that decides a table's rows, when one alone can."""
        rows = table["rows"]
        matches = [rows] if "." in rows else dimensions.get(rows, [])
        owners = {name.split(".")[0] for name in matches}
        candidates = {
            b.name
            for b in blocks
            if b.kind == "dataset"
            and (owners.intersection(b.models) or b.name in owners)
        }
        main = table_main(table, candidates, blocks, metrics)
        if main is not None:
            return main
        answering = {dataset for _, _, dataset in table_metrics(table, metrics)}
        if answering:
            candidates &= answering
        return next(iter(candidates)) if len(candidates) == 1 else None

    def folded(path: str, table: dict[str, Any]) -> dict[str, str]:
        """What a table's rows fold out into, and whether each row of the facts
        has `one` value of it or the rows' model has `several`: the screen says
        which, so it is proved here and never guessed."""
        rows, part = table["rows"], table["breakdown"]
        matches = [rows] if "." in rows else dimensions.get(rows, [])
        proof = TableBreakdowns(blocks)
        kinds = {
            proof.part_kind(dataset, metric, held[0], part)
            for _, metric, dataset in table_metrics(table, metrics)
            if len(
                held := [q for q in matches if dataset in datasets_holding(blocks, q)]
            )
            == 1
        }
        kind = next(iter(kinds)) if len(kinds) == 1 else None
        if not isinstance(kind, str):
            raise ProjectError(
                f"{path}: every metric column must split by {rows} and {part}",
                field="breakdown",
                value=part,
                suggestion="Run mb check, which names the column that does not",
            )
        return {"by": part, "kind": kind}

    # The views a page's period reaches, so it keeps its date controls.
    dated_views = {
        f"{app.name}.{view}"
        for app in apps
        for view, entry in app.document.get("views", {}).items()
        if "period" in entry.get("takes", ())
    }
    pages = []
    project_pages = load_pages(project_root)
    page_documents = {each.path: each.document for each in project_pages}

    def link_tiles(path: str, sections: Any, entity: str | None) -> None:
        """Each tile's link as the page it opens, its title and the values
        of each filter there, so the browser writes the number's group."""
        for section in sections:
            for block in section["blocks"]:
                inputs = block.get("kpi_tiles")
                if not isinstance(inputs, dict):
                    continue
                for entry in inputs.get("metrics", []):
                    if not isinstance(entry.get("link"), str):
                        continue
                    found = tile_link(
                        entry["link"],
                        source=path,
                        pages=page_documents,
                        shell_filters=shell["filters"],
                        where=[
                            Where(each["field"], each["field"], each["values"])
                            for each in entry.get("where", [])
                        ],
                        dated=metric_date(values, entry["dataset"], entry["metric"])
                        is not None,
                        every_date=inputs.get("period") is False,
                        entity_field=entity,
                        drawn="draw" in inputs,
                    )
                    if isinstance(found, list):
                        raise ProjectError(
                            f"{path}: {found[0].rule}",
                            field="link",
                            value=entry["link"],
                            suggestion="Run mb check, which names the tile",
                        )
                    entry["link"] = found.compiled()

    documentation = loaded.documentation if loaded else Documentation()
    template = documentation.template("page")
    block_template = documentation.template("block")
    for page in [*project_pages, *core_documents]:
        document = page.document
        # A core guide's document need not say what it is, so its kind is given.
        layout, _ = page_layout(
            page.path, {**document, "kind": page.kind}, page.parent, menu
        )
        if layout not in layouts:
            raise ProjectError(
                f"{page.path}: no layout is named {layout}",
                field="layout",
                value=layout,
                suggestion="Run mb check, which names the layout",
            )
        drawn = layouts[layout]
        needed_names: set[str] = set()
        dimension = None
        if page.parameter:
            matches = dimensions.get(page.parameter, [])
            if len(matches) != 1:
                raise ProjectError(
                    f"{page.path}: the entity parameter must name exactly one dimension"
                )
            dimension = matches[0]
        written = block_about.compiled_sections(page, block_template)
        sections = resolve(scope_pivots(place_maps(written, blocks), blocks, metrics))
        list_classes(sections)
        link_tiles(page.path, sections, dimension)
        filters, options = page_filters(document, [f["name"] for f in shell["filters"]])
        dating = {
            f["name"] for f in shell["filters"] if f["kind"] in ("period", "compare")
        }
        # What each block reads of the period, where the page lists the filter.
        period_listed = any(
            f["kind"] == "period" and f["name"] in filters for f in shell["filters"]
        )
        follows = []
        csv = document.get("csv", shell["csv"])
        exports = document.get("exports", shell["exports"])
        for section in sections:
            for block in section["blocks"]:
                inputs = next(iter(block.values()))
                inputs.setdefault("exports", exports)
                collect_figure_names(inputs, needed_names)
                script = inputs.get("draw", inputs.get("script"))
                if script is not None:
                    text = read_block_script(project_root / "blocks" / f"{script}.js")
                    inputs["code"] = {
                        "text": text,
                        "sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
                    }
                if "table" in block:
                    table = block["table"]
                    table.setdefault("csv", csv)
                    periods = table_column_periods(table, metrics, values)
                    if period_listed:
                        for at, _, dated in periods:
                            if dated:
                                table["columns"][at]["follows_period"] = True
                    # A limited first metric may disappear for a reader. Keep
                    # declared controls until the API knows which metric leads.
                    follows.append(
                        any(dated for _, _, dated in periods)
                        or (script is not None and table.get("period") is not False)
                    )
                    splits = table_splits(table)
                    for split, own in zip_longest(splits, split_tables(table)):
                        target = table if split is None else split
                        main = rows_dataset(own)
                        if main is not None:
                            target["dataset"] = main
                        dates = table_dates(main, periods)
                        if dates is not None and period_listed:
                            target["dates"] = dates
                        if "breakdown" in own:
                            target["breakdown"] = folded(page.path, own)
                    if splits:
                        # The block reads as a table of its first split, and
                        # the reader's choice puts another in its place.
                        first = {k: v for k, v in splits[0].items() if k != "button"}
                        block["table"] = {**table, **first, "splits": splits}
                elif "app" in block:
                    block["app"].setdefault("height", VIEW_HEIGHT)
                    if block["app"]["view"] in dated_views:
                        follows.append(True)
                elif script is not None or PERIODLESS_BLOCKS.isdisjoint(block):
                    follows.append(inputs.get("period") is not False)
                if "statement" in block and "label" in inputs:
                    owner = inputs["label"].split(".")[0]
                    candidates = {
                        b.name
                        for b in blocks
                        if b.kind == "dataset"
                        and (owner in b.models or b.name == owner)
                    }
                    chosen = inputs.get("dataset")
                    if chosen is not None and chosen in candidates:
                        candidates = {chosen}
                    if len(candidates) != 1 or (
                        chosen is not None and chosen not in candidates
                    ):
                        raise ProjectError(
                            f"{page.path}: the statement label must belong to "
                            "exactly one dataset; set statement.dataset to "
                            + ", ".join(sorted(candidates))
                        )
                    inputs["dataset"] = next(iter(candidates))
        label = entity_label(page, project_pages)
        if label is not None:
            label["datasets"] = sorted(datasets_holding(blocks, label["dimension"]))
        # A tab shows the header of the page it belongs to. What a tile applies
        # to is read with it, so such a page has one that shows only the name.
        applied = [
            tile["applies_when"]
            for section in sections
            for block in section["blocks"]
            for tile in block.get("kpi_tiles", {}).get("metrics", [])
            if "applies_when" in tile
        ]
        head = next(
            (each for each in project_pages if each.path == page.parent), page
        ).document.get("header", {} if applied else None)
        resolved_header = (
            header(head, dimension, label)
            if head is not None and dimension is not None and page.kind != "guide"
            else None
        )
        if resolved_header is not None:
            for rule in applied:
                rule["source"] = resolved_header["dataset"]
            if fills(drawn):
                # Its slim bar has no room for a picture, so none is read.
                resolved_header.pop("image", None)
            for fact in resolved_header["facts"]:
                if "metric" in fact:
                    date = metric_date(values, fact["dataset"], fact["metric"])
                    fact["follows_period"] = date is not None
                    follows.append(date is not None)
        # A filter that would change nothing on the page is not offered.
        if follows and not any(follows):
            filters = [name for name in filters if name not in dating]
            options = {name: o for name, o in options.items() if name not in dating}
            for section in sections:
                for block in section["blocks"]:
                    if "custom" in block:
                        block["custom"]["dates"] = "own"
        filter_options: dict[str, dict[str, Any]] = {
            name: {
                **option,
                # Where a reader who must choose one finds the values.
                **(
                    {"datasets": sorted(datasets_holding(blocks, narrows[name]))}
                    if "needed" in option
                    else {}
                ),
            }
            for name, option in options.items()
        }
        pages.append(
            {
                "path": page.path,
                "title": page.title,
                "parent": page.parent,
                "subpages": list(page.subpages),
                "tab": document.get("tab", "Overview" if page.subpages else page.title),
                "subtitle": document.get("subtitle", ""),
                **(
                    {"about": about}
                    if (about := page_about.about_of(page, project_pages, template))
                    else {}
                ),
                **hint_of(document),
                "kind": page.kind,
                **({"layout": layout} if layout != "standard" else {}),
                "layout_definition": copy.deepcopy(drawn),
                **(
                    {"class": classes(document["class"])} if "class" in document else {}
                ),
                "parameter": page.parameter,
                "dimension": dimension,
                **(
                    {"entity_datasets": sorted(datasets_holding(blocks, dimension))}
                    if dimension is not None
                    else {}
                ),
                **({"entity_label": label} if label is not None else {}),
                **({"header": resolved_header} if resolved_header is not None else {}),
                **({"actions": document["actions"]} if "actions" in document else {}),
                "filters": filters,
                **({"filter_options": filter_options} if filter_options else {}),
                "exports": exports,
                "csv": csv,
                "audience": document.get("audience", "everyone"),
                **({"search": False} if document.get("search") is False else {}),
                "labels": document.get("labels", []),
                **({"screens": screens[page.path]} if page.path in screens else {}),
                "sections": sections,
                **(
                    {
                        "reading_minutes": reading_time.guide_minutes(
                            document,
                            lambda area: reading_time.metrics_in_area(blocks, area),
                        )
                    }
                    if page.kind == "guide"
                    else {}
                ),
            }
        )
        if needed_names:
            figure_name_metrics[page.path] = sorted(needed_names)
    value_names = named_fields(
        values, blocks, value_descriptions(project_root, values, blocks)
    )
    catalog: dict[str, Any] = {
        **({"value_names": value_names} if value_names else {}),
        **({"rows": rows} if (rows := chosen_rows(values)) else {}),
        **({"metric_rows": own} if (own := metric_rows(values)) else {}),
        **({"figure_name_metrics": figure_name_metrics} if figure_name_metrics else {}),
        "shell": {
            **resolve(shell),
            "ui": ui,
            **({"parts": parts} if parts else {}),
            "guides": guide_tree.tree(guide_pages),
        },
        "pages": pages,
        "actions": [],
        "record_types": [],
        "connections": [],
        "alert_rules": [],
    }
    keys = {
        "actions": "actions",
        "records": "record_types",
        "connections": "connections",
        "alerts": "alert_rules",
    }
    writes = load_writes(project_root)
    connections = {d.name: d.document for d in writes if d.folder == "connections"}
    attached = attached_records(writes)
    for definition in writes:
        document = definition.document
        if definition.folder == "connections":
            # Kept as written: a header's name is not a page's `metric` key.
            require_kept_token(definition.name, document)
            compiled = {"name": definition.name, **bound_connection(document)}
        elif definition.folder == "actions" and "totals" in document:
            # A total has a name of the project's own, which may be a page's key.
            rest = {key: item for key, item in document.items() if key != "totals"}
            compiled = {
                "name": definition.name,
                **resolve(rest),
                "totals": document["totals"],
            }
        else:
            compiled = {"name": definition.name, **resolve(document)}
        if definition.folder == "actions":
            compiled["fields"] = compiled_picks(compiled["fields"], writes, blocks)
            # Written only where it is not an update: absent means what it did
            # before actions had kinds.
            compiled.pop("does", None)
            compiled |= compiled_kind(document, connections)
            compiled |= compiled_handler(project_root, definition.name, document)
            if refused := build_refusals(
                project_root, blocks, definition.name, document
            ):
                raise RefusalError(refused)
            if "app" in document["target"]:
                # No role of its own: the api asks who holds the permission.
                compiled["roles"] = []
                declared = {app.name: app.document for app in apps}
                compiled["target"] = compiled_app_target(document["target"], declared)
                # The entity is the operation's word, and the api holds each press to
                # the person's rows by it, as any action on an entity.
                entity = app_operation_entity(document["target"], declared)
                if entity is not None:
                    compiled["entity"] = entity
            if (
                row := row_entity(document, compiled.get("entity"), attached)
            ) is not None:
                named = entity_name(row, project_pages).label
                if named is not None:
                    compiled["entity_label"] = {
                        "dimension": named,
                        "datasets": sorted(datasets_holding(blocks, named)),
                    }
        if (
            definition.folder == "records"
            and compiled["edit"] == "owner"
            and compiled["attach"]["metrics"] == "any"
        ):
            # Written out, so Postgres refuses a metric that does not exist and
            # the api finds the owner tags by the metric's dataset.
            compiled["attach"]["metrics"] = [
                {"metric": field.name, "dataset": block.name}
                for block, field in target_metrics(blocks)
            ]
        if (
            definition.folder == "alerts"
            and compiled["when"].get("outside") == "expected"
        ):
            ref = compiled["metric"]
            key = f"{ref['dataset']}.{ref['metric']}"
            bounds = expected_range(values, key)
            if bounds is None:
                raise RefusalError(
                    [
                        Refusal(
                            codes.ALERTS_EXPECTED_RANGE_UNDECLARED,
                            "when.outside",
                            "expected",
                            f"Set a valid metrics.{key}.expected range in "
                            "semantic/metric_values.yml",
                            "use above or below with a threshold",
                        )
                    ]
                )
            compiled["expected"] = bounds
        catalog[keys[definition.folder]].append(compiled)
    add_owner_roles(catalog["actions"], catalog["record_types"], blocks)
    if (semantic / "areas").is_dir():
        areas = []
        for path in sorted(definition_inputs(project_root, "semantic/areas")):
            document = parse_yaml(
                path.relative_to(project_root).as_posix(), path.read_text()
            )
            if not isinstance(document, dict):
                raise ProjectError(f"{path}: an area must be a mapping")
            areas.append(
                {
                    "name": path.stem,
                    **resolve(document),
                    "reading_minutes": reading_time.area_minutes(
                        reading_time.area_cards(blocks, path.stem)
                    ),
                }
            )
        catalog["areas"] = areas

    def goal_node(node: GoalNode) -> dict[str, Any]:
        ref = metric(node.metric)
        return {
            "metric": f"{ref['dataset']}.{ref['metric']}",
            "direction": node.direction,
            "target": {
                "kind": node.target.kind,
                "value": None
                if node.target.value is None
                else format(node.target.value, "f"),
            },
            "children": [goal_node(child) for child in node.children],
        }

    goals = []
    for plan in load_goal_plans(project_root):
        tree = goal_node(plan.tree)
        goals.append(
            {
                "year": plan.year,
                "team": plan.team,
                "title": plan.title,
                "objective": plan.objective,
                "root": tree["metric"],
                "file": f"goals/{plan.year}.yml"
                if plan.team is None
                else f"goals/{plan.year}/{plan.team}.yml",
                "target_gap": plan.target_gap,
                **({"split_sort": plan.split_sort} if plan.split_sort else {}),
                "tree": tree,
                "guardrails": [goal_node(node) for node in plan.guardrails],
                "status": {
                    "at_risk": format(plan.status.at_risk, "f"),
                    "off_track": format(plan.status.off_track, "f"),
                    "band": {
                        "on_track": format(plan.status.band_on_track, "f"),
                        "at_risk": format(plan.status.band_at_risk, "f"),
                    },
                },
            }
        )
    if goals:
        catalog["goals"] = goals
    # Kept as written, but for a read's metrics, which the api takes with
    # their datasets, as a block's metrics are compiled.
    if apps:
        catalog["apps"] = []
        for app in apps:
            compiled = compiled_app(app)
            if "reads" in compiled:
                compiled["reads"] = {
                    name: {**read, "metrics": [metric(e) for e in read["metrics"]]}
                    for name, read in compiled["reads"].items()
                }
            catalog["apps"].append(compiled)
    return json.dumps(catalog, ensure_ascii=True, separators=(",", ":"))


def value_descriptions(
    root: Path, values: dict[str, Any], blocks: Sequence[AmlBlock]
) -> dict[str, dict[str, str]]:
    """What each dimension's values mean, by `model.field`. Nothing when the
    project's policy tags or dbt YAML cannot be read: a description is left out
    rather than shown over a column that might carry a tag."""
    from metrics_book.checks.policy_tags import tagged_fields
    from metrics_book.project.policy_tags import dbt_columns, load_policy_tags
    from metrics_book.semantic_rules.value_descriptions import described_fields

    try:
        tags = load_policy_tags(root)
        columns = dbt_columns(root)[0]
    except ProjectError:
        return {}
    fields = tagged_fields(tags, columns, blocks, None)
    return {
        name: each.descriptions
        for name, each in described_fields(values, blocks, fields).items()
    }


def named_fields(
    values: dict[str, Any],
    blocks: Sequence[AmlBlock],
    descriptions: dict[str, dict[str, str]] | None = None,
) -> list[dict[str, Any]]:
    """The dimensions whose values the reader's side cannot name or order by
    itself: those metric_values.yml names, orders or tones, and text primary keys, whose
    values may be ids, shown as they are stored. So is a dimension that shows the
    key's column under another name, such as `order` over `order_id`. A key called
    `_id`, `_key`, `_sk` or `_sku` is left out: the reader's side knows it by its
    name. Each
    with the datasets that hold it, so the api can keep the values from a reader
    who may not see every one."""
    own = values.get("value_names", {})
    orders = values.get("value_order", {})
    tones = values.get("value_tones", {})
    described = descriptions or {}
    fields = {
        f"{block.name}.{field.name}": field
        for block in blocks
        for field in block.fields
        if field.kind == "dimension"
    }
    # A dimension a dataset writes is held by that dataset alone, even where a
    # model shares the dataset's name.
    written = {
        f"{block.name}.{field.name}"
        for block in blocks
        if block.kind == "dataset"
        for field in block.fields
        if field.kind == "dimension"
    }
    keys = {
        (block.name, field.definition)
        for block in blocks
        for field in block.fields
        if field.primary_key and field.definition is not None
    }
    named: list[dict[str, Any]] = []
    for name, field in sorted(fields.items()):
        key = field.type in ("text", "truefalse") and (
            field.primary_key or (name.split(".")[0], field.definition) in keys
        )
        if not (
            name in own
            or name in orders
            or name in tones
            or name in described
            or (key and not name.endswith(("_id", "_key", "_sk", "_sku")))
        ):
            continue
        named.append(
            {
                "field": name,
                "datasets": [name.split(".")[0]]
                if name in written
                else sorted(datasets_holding(blocks, name)),
                **({"key": True} if key else {}),
                **(_names_and_words(own[name]) if name in own else {}),
                **({"order": orders[name]} if name in orders else {}),
                **({"tones": tones[name]} if name in tones else {}),
                **({"descriptions": described[name]} if name in described else {}),
            }
        )
    return named


def _names_and_words(entries: dict[str, Any]) -> dict[str, Any]:
    names, also_called = split_names(entries)
    return {"names": names, **({"also_called": also_called} if also_called else {})}


def add_owner_roles(
    actions: list[dict[str, Any]],
    record_types: list[dict[str, Any]],
    blocks: Sequence[AmlBlock],
) -> None:
    """Writes out `owners: true` as the roles that own the type's records, so a
    tag and a role assignment are all a new owner needs. An action without it
    runs for the roles its file names and nobody else. Which metric each owner
    may write stays the record's own decision."""
    tags = {
        (block.name, field.name): field.tags
        for block in blocks
        if block.kind == "dataset"
        for field in block.fields
    }
    owners = {
        each["name"]: {
            role
            for metric in each["attach"]["metrics"]
            for tag in tags.get((metric["dataset"], metric["metric"]), [])
            for key in each["owners_from"]
            if tag.startswith(f"{key}:")
            for role in owner_roles(tag.removeprefix(f"{key}:"))
        }
        for each in record_types
        if each["edit"] == "owner"
    }
    for action in actions:
        # The api reads roles alone, so the key itself stays out of the catalog.
        # The word everyone takes no roles beside it; mb check refuses the two.
        if not action.pop("owners", False) or for_everyone(action):
            continue
        added = owners.get(action["target"].get("records"), set())
        action["roles"] = [
            *action["roles"],
            *sorted(added.difference(action["roles"])),
        ]


def scope_pivots(
    sections: list[Any], blocks: Sequence[AmlBlock], metrics: dict[str, list[str]]
) -> list[Any]:
    """Each pivot with the one dataset that holds its rows, its columns and
    every metric, and its metrics named in that dataset, so a metric that
    several datasets declare resolves to the pivot's own. `mb check` refuses a
    pivot with no such dataset (`pages.pivot_dataset`) before this runs."""

    scoped = copy.deepcopy(sections)
    for section in scoped:
        for block in section["blocks"]:
            pivot = block.get("pivot")
            if not isinstance(pivot, dict):
                continue
            names = [str(name).rsplit(".", 1)[-1] for name in pivot["metrics"]]
            answering = datasets_holding(blocks, pivot["rows"]) & datasets_holding(
                blocks, pivot["columns"]
            )
            for name in names:
                answering &= set(metrics.get(name, []))
            dataset = pivot.get("dataset")
            if dataset is None and len(answering) == 1:
                dataset = next(iter(answering))
            if dataset is None:
                continue
            pivot["dataset"] = dataset
            pivot["metrics"] = [f"{dataset}.{name}" for name in names]
    return scoped
