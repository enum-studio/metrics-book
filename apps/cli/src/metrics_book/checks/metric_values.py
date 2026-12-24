"""Check Values controls and compile every offered metric/field combination."""

import argparse
import json
import sys
import tempfile
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from difflib import get_close_matches
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator

from metrics_book.anfra_check.check import anfra_image, stage
from metrics_book.anfra_check.container import (
    AnfraCheckError,
    require_image,
    run_anfra,
    serving,
    stop_on_sigterm,
)
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.output import codes
from metrics_book.project import ProjectError, parse_yaml
from metrics_book.project.metric_values import (
    FILE,
    SCHEMA,
    read_metric_values,
    resolve,
)
from metrics_book.project.row_columns import (
    Chosen,
    Join,
    Reads,
    Unsure,
    chosen_by_metric,
    counted_joins,
    every_choice,
    key_of,
    left_out_of_metrics,
    reads_of,
    related,
    rows_of_metric,
    way_from_counted,
    way_to,
)
from metrics_book.project.value_names import split_names
from metrics_book.semantic_roots import semantic_root_of
from metrics_book.semantic_rules.aml import AmlBlock, AmlField, AmlReadError, read_repo
from metrics_book.semantic_rules.rules import same_name


@dataclass(frozen=True)
class Finding:
    code: str
    field: str
    value: object
    rule: str
    suggestion: str
    file: str


def check_root(root: Path) -> list[Finding]:
    path = root / FILE
    if not path.is_file():
        return []
    document: dict[str, Any] = parse_yaml(str(path), path.read_text())
    errors = list(
        Draft202012Validator(json.loads(SCHEMA.read_text())).iter_errors(document)
    )
    if errors:
        return [
            Finding(
                "metric_values.schema",
                ".".join(map(str, e.absolute_path)),
                e.instance,
                e.message,
                "Use the metric_values schema",
                str(path),
            )
            for e in errors
        ]
    blocks = read_repo(root)
    datasets = [block for block in blocks if block.kind == "dataset"]
    fields_by_name = {
        f"{block.name}.{field.name}": field
        for block in blocks
        for field in block.fields
    }
    known = {
        f"{dataset.name}.{field.name}"
        for dataset in datasets
        for field in dataset.fields
        if field.kind == "metric"
    }
    findings: dict[tuple[str, str, str], Finding] = {}

    def refuse(code: str, field: str, value: str, rule: str, suggestion: str) -> None:
        findings.setdefault(
            (code, field, value),
            Finding(f"metric_values.{code}", field, value, rule, suggestion, str(path)),
        )

    for section, names, kind in (
        ("datasets", {dataset.name for dataset in datasets}, "dataset"),
        ("metrics", known, "metric"),
    ):
        for key in sorted(document.get(section, {}).keys() - names):
            refuse(
                f"unknown_{kind}",
                f"{section}.{key}",
                key,
                f"The key must name an existing {kind}",
                ", ".join(get_close_matches(key, sorted(names), n=3))
                or f"run `mb catalog {section}`",
            )
    bound = {
        field if "." in field else f"{name}.{field}"
        for name, settings in document.get("datasets", {}).items()
        for field in settings.get("breakdowns", {}).values()
    }
    for field in sorted(document.get("value_order", {}).keys() - bound):
        refuse(
            "unknown_breakdown",
            f"value_order.{field}",
            field,
            "An order is for a field a dataset's breakdowns name",
            ", ".join(get_close_matches(field, sorted(bound), n=3))
            or f"Remove value_order.{field}",
        )
    described = {
        key: field for key, field in fields_by_name.items() if field.kind == "dimension"
    }
    for field, names in sorted(document.get("value_names", {}).items()):
        setting = f"value_names.{field}"
        if field not in described:
            refuse(
                "unknown_field",
                setting,
                field,
                "Names are for the values of an existing dimension, as model.field",
                ", ".join(get_close_matches(field, sorted(described), n=3))
                or f"Remove {setting}",
            )
            continue
        flag = described[field].type == "truefalse"
        if flag and (unknown := sorted(names.keys() - {"true", "false"})):
            refuse(
                "value_names_not_text",
                f"{setting}.{unknown[0]}",
                unknown[0],
                "A true/false dimension holds only the values true and false",
                f"Name true and false under {setting}",
            )
        if described[field].type not in ("text", "truefalse"):
            refuse(
                "value_names_not_text",
                setting,
                field,
                "Only the values of a text or true/false dimension have names",
                f"Remove {setting}; a number or a date is shown as it is",
            )
        named: dict[str, list[str]] = {}
        read = split_names(names)[0]
        for value, name in read.items():
            named.setdefault(same_name(name), []).append(value)
        for values in named.values():
            if len(values) > 1:
                refuse(
                    "value_name_shared",
                    f"{setting}.{values[1]}",
                    read[values[1]],
                    "Two values of one field need two names: "
                    f"{' and '.join(values)} would read the same",
                    f"Give {' or '.join(values)} another name",
                )
    for field, tones in sorted(document.get("value_tones", {}).items()):
        setting = f"value_tones.{field}"
        if field not in described:
            refuse(
                "unknown_field",
                setting,
                field,
                "Tones are for the values of an existing dimension, as model.field",
                ", ".join(get_close_matches(field, sorted(described), n=3))
                or f"Remove {setting}",
            )
        elif described[field].type not in ("text", "truefalse"):
            refuse(
                "value_tones_not_text",
                setting,
                field,
                "Only the values of a text or true/false dimension have tones",
                f"Remove {setting}; a number or a date has no states",
            )
        elif described[field].type == "truefalse" and (
            unknown := sorted(tones.keys() - {"true", "false"})
        ):
            refuse(
                "value_tones_not_text",
                f"{setting}.{unknown[0]}",
                unknown[0],
                "A true/false dimension holds only the values true and false",
                f"Give true and false a tone under {setting}",
            )
    probes: list[tuple[str, str, list[tuple[str, str, str]]]] = []
    freshness_probes: set[tuple[str, str, str, str]] = set()
    for dataset in datasets:
        for metric in (field for field in dataset.fields if field.kind == "metric"):
            key = f"{dataset.name}.{metric.name}"
            resolved = resolve(document, dataset.name, key)
            for finding in resolved.findings:
                refuse(
                    finding.code,
                    finding.field,
                    finding.value,
                    finding.rule,
                    finding.suggestion,
                )
            freshness = resolved.values.get("freshness_date")
            if isinstance(freshness, str):
                qualified = (
                    freshness if "." in freshness else f"{dataset.name}.{freshness}"
                )
                freshness_field = fields_by_name.get(qualified)
                if freshness_field is None or freshness_field.type != "date":
                    refuse(
                        "freshness_not_date",
                        resolved.freshness_field[0]
                        if resolved.freshness_field
                        else "freshness_date",
                        freshness,
                        "Freshness bounds require a declared date field",
                        "Name the actual fact date or a date dimension "
                        "limited to actual history",
                    )
                    continue
                if resolved.freshness_field:
                    for member in [
                        "",
                        *(value for _, value, name in resolved.fields if name),
                    ]:
                        freshness_probes.add(
                            (
                                dataset.name,
                                resolved.freshness_field[0],
                                freshness,
                                member,
                            )
                        )
            if resolved.fields:
                probes.append((dataset.name, metric.name, list(resolved.fields)))
    # Several choices may ask for one list, which is compiled once.
    row_probes: dict[tuple[str, str, tuple[str, ...]], list[str]] = {}
    for setting, dataset_name, key, columns in _row_findings(
        document, blocks, described, known, refuse
    ):
        asked = (dataset_name, key, tuple(columns))
        row_probes.setdefault(asked, []).append(setting)
    if probes or freshness_probes or row_probes:
        unreachable: dict[tuple[str, str, str, str], dict[str, list[str]]] = {}
        image = anfra_image(root)
        require_image(image)
        with tempfile.TemporaryDirectory(prefix="metric-values-") as folder:
            repo = Path(folder) / "repo"
            stage(root, repo)
            with serving(image, repo) as container:
                # Metadata aggregates actual dates, independently of the metric.
                # Requiring this date to slice a plan would reject shared facts.
                for dataset_name, field, value, member in sorted(freshness_probes):
                    dimensions = f"dimensions {{ {member} }} " if member else ""
                    answer = run_anfra(
                        container,
                        "query",
                        "compile",
                        "--dataset",
                        dataset_name,
                        f"explore {{ {dimensions}measures {{ through: max({value}), "
                        f"since: min({value}) }} }}",
                    )
                    refused = "valid: false" in answer.stderr
                    if answer.returncode and not refused:
                        raise AnfraCheckError(
                            f"anfra compile exited {answer.returncode}: {answer.stderr}"
                        )
                    if refused or "[WARN: NO_SLICE]" in answer.stdout:
                        refuse(
                            "unreachable_freshness",
                            field,
                            value,
                            "Actual date bounds must compile with each offered member",
                            "Use an actual date related to the shared breakdowns",
                        )
                for dataset_name, metric_name, fields in probes:
                    passed = []
                    failed = []
                    for field, value, name in fields:
                        aql = (
                            f"explore {{ dimensions {{ {value} }} "
                            f"measures {{ {metric_name} }} }}"
                        )
                        answer = run_anfra(
                            container,
                            "query",
                            "compile",
                            "--dataset",
                            dataset_name,
                            aql,
                        )
                        # A refusal carries `valid: false`. Any other failure is
                        # anfra's, such as a sidecar that died, not the field's.
                        refused = "valid: false" in answer.stderr
                        if answer.returncode and not refused:
                            raise AnfraCheckError(
                                f"anfra compile exited {answer.returncode}: "
                                f"{answer.stderr}"
                            )
                        if refused or "[WARN: NO_SLICE]" in answer.stdout:
                            failed.append((field, value, name))
                        elif name:
                            passed.append(name)
                    for field, value, name in failed:
                        unreachable.setdefault((dataset_name, field, value, name), {})[
                            metric_name
                        ] = passed
                for (dataset_name, key, joined), settings in row_probes.items():
                    if _lists(container, dataset_name, key, joined):
                        continue
                    for column in joined:
                        if _lists(container, dataset_name, key, [column]):
                            continue
                        model = key.partition(".")[0]
                        for setting in settings:
                            refuse(
                                "unreachable_field",
                                setting,
                                column,
                                f"A list by {key} must compile with this column "
                                f"in {dataset_name}",
                                f"Remove {column}, or leave one way from {model} to "
                                f"{column.partition('.')[0]} in {dataset_name}",
                            )
        for (dataset_name, field, value, name), failures in unreachable.items():
            total = sum(key.startswith(f"{dataset_name}.") for key in known)
            suggestion = f"Remove {field}"
            if name and len(failures) < total:
                suggestion = "\n".join(
                    f"metrics.{dataset_name}.{metric}.breakdowns: [{', '.join(passed)}]"
                    for metric, passed in failures.items()
                )
            refuse(
                "unreachable_field",
                field,
                value,
                "The metric must compile by this field without NO_SLICE",
                suggestion,
            )
    return list(findings.values())


def _lists(container: str, dataset: str, key: str, columns: Sequence[str]) -> bool:
    """Whether anfra compiles a list of rows with these columns."""
    answer = run_anfra(
        container,
        "query",
        "compile",
        "--dataset",
        dataset,
        f"explore {{ dimensions {{ {', '.join([key, *columns])} }} "
        f"measures {{ listed: count({key}) }} }}",
    )
    refused = "valid: false" in answer.stderr
    if answer.returncode and not refused:
        raise AnfraCheckError(
            f"anfra compile exited {answer.returncode}: {answer.stderr}"
        )
    return not refused and "[WARN: NO_SLICE]" not in answer.stdout


def _row_findings(
    document: dict[str, Any],
    blocks: Sequence[AmlBlock],
    described: Mapping[str, AmlField],
    known: Collection[str],
    refuse: Callable[[str, str, str, str, str], None],
) -> Iterator[tuple[str, str, str, list[str]]]:
    """Refuses a choice of columns no list can show, and gives what anfra has to
    compile: the setting, each dataset, the field that names its rows and the
    columns joined to them. A distinct count names the model's rows by the field
    it counts, so its list is one more to compile."""
    models = {block.name: block for block in blocks if block.kind == "model"}
    for choice in every_choice(document):
        if choice.metric is not None and choice.metric not in known:
            continue
        setting, name = choice.setting, choice.model
        datasets = choice.datasets(blocks)
        if name not in models or not datasets:
            held = {
                model
                for model in models
                if replace(choice, model=model).datasets(blocks)
            }
            refuse(
                "rows_unknown_model",
                setting,
                name,
                "Rows are those of a model that "
                + (f"{choice.dataset} holds" if choice.metric else "a dataset holds"),
                ", ".join(get_close_matches(name, sorted(held), n=3))
                or f"Remove {setting}",
            )
            continue
        key = key_of(models[name])
        if key is None:
            refuse(
                "rows_no_key",
                setting,
                name,
                "A row is named by the model's one primary_key dimension",
                f"Set primary_key: true on the dimension that names a row of {name}, "
                f"or remove {setting}",
            )
            continue
        joined: dict[tuple[str, str], list[str]] = {}
        for column in choice.columns:
            owner = column.partition(".")[0]
            if column not in described or owner not in models:
                refuse(
                    "unknown_field",
                    setting,
                    column,
                    "A column is an existing dimension of a model, as model.field",
                    ", ".join(
                        get_close_matches(
                            column,
                            sorted(
                                each
                                for each in described
                                if each.partition(".")[0] in models
                            ),
                            n=3,
                        )
                    )
                    or f"Remove {column} from {setting}",
                )
                continue
            rows = f"{name}.{key.name}"
            reached = [each for each in datasets if way_to(each, name, owner)]
            for dataset in reached:
                way = way_to(dataset, name, owner)
                if way is None or not way.only:
                    joins = way.joins if way else ()
                    refuse(
                        "unreachable_field",
                        setting,
                        column,
                        f"One way alone may lead from {name} to {owner}. In "
                        f"{dataset.name} several do, over "
                        + ", ".join(map(str, joins)),
                        _one_way(joins, dataset.name, several=bool(way and way.several))
                        + f", or remove {column}; metrics.<dataset>.<metric>.rows."
                        f"{name} can keep it for a metric of another dataset",
                    )
                    continue
                # No list takes it there, which row_notes says.
                if reads_of(blocks, dataset, described[column]).unsure:
                    continue
                if owner != name:
                    joined.setdefault((dataset.name, rows), []).append(column)
                for join in counted_joins(blocks, dataset, models[name]):
                    if column != rows and way_from_counted(dataset, join, owner):
                        counted = f"{join.source}.{join.source_field}"
                        joined.setdefault((dataset.name, counted), []).append(column)
            if reached:
                continue
            repeats = [each.name for each in datasets if related(each, name, owner)]
            if repeats:
                refuse(
                    "rows_repeat",
                    setting,
                    column,
                    f"A row of {name} may find several rows of {owner}, so it would "
                    "be listed more than once. Each join on the way must be "
                    "many-to-one or one-to-one",
                    f"Choose a column of {name} or of a model it points at; "
                    f"mb metric columns {name} lists them",
                )
            else:
                refuse(
                    "rows_unreachable",
                    setting,
                    column,
                    f"A dataset must join {name} to {owner} with an active "
                    "relationship",
                    f"Add relationship({name}.<id> > {owner}.<key>, true, 'one_way') "
                    f"to a dataset, or remove {column}",
                )
        for (dataset_name, named_by), taken in joined.items():
            yield setting, dataset_name, named_by, taken


def _worked_out(column: str, unsure: Unsure, dataset: str) -> tuple[str, str]:
    """What keeps a column that is worked out from elsewhere out of a dataset's
    lists, and what would let them take it."""
    if unsure.absent:
        return (
            f"it is worked out from {unsure.read}, and {dataset} does not hold "
            f"{unsure.absent}",
            f"To show it there, add {unsure.absent} to {dataset} with a relationship. "
            "To choose it only where it can be shown, move it to "
            "metrics.<dataset>.<metric>.rows",
        )
    if unsure.way is None:
        return (
            f"it is worked out from {unsure.read}, and a list is sure only of a "
            "dimension and of a measure of the definition's own model"
            if unsure.read
            else "its definition holds something that a list cannot read for certain",
            "To show it, define it over dimensions as model.field, or over measures of "
            "its own model, without with_relationships",
        )
    joins = unsure.way.joins
    return (
        f"it is worked out from {unsure.read}, so one way alone may lead there from "
        f"{unsure.start}, and "
        + (f"several do, over {', '.join(map(str, joins))}" if joins else "none does"),
        "To show it there: "
        + (
            _one_way(joins, dataset, several=unsure.way.several)
            if joins
            else f"join {unsure.start} to {unsure.read} in {dataset} with an active "
            "relationship"
        ),
    )


def _unsure_notes(
    choice: Chosen,
    described: Mapping[str, AmlField],
    blocks: Sequence[AmlBlock],
    path: Path,
) -> Iterator[Finding]:
    """A chosen column that the lists of a dataset leave out, as what it is worked
    out from is not certain there."""
    for column in choice.columns:
        for dataset in choice.datasets(blocks):
            way = way_to(dataset, choice.model, column.partition(".")[0])
            if column not in described or way is None or not way.only:
                continue
            for each in reads_of(blocks, dataset, described[column]).unsure:
                why, steps = _worked_out(column, each, dataset.name)
                yield Finding(
                    codes.METRIC_VALUES_ROWS_UNUSED,
                    choice.setting,
                    column,
                    f"The lists of {dataset.name} leave {column} out: {why}. A note: "
                    "it does not fail the check",
                    f"Nothing has to change. {steps}",
                    str(path),
                )


def _one_way(joins: Sequence[Join], dataset: str, *, several: bool) -> str:
    """What leaves one of these joins' ways to a model."""
    others = dict.fromkeys(join.other for join in joins if join.other)
    beside = dict.fromkeys(join.interval for join in joins if join.interval)
    steps = []
    if others:
        steps.append(
            f"Write {' and '.join(others)} with > or -, as it counts even where it is "
            "inactive"
        )
    if beside:
        steps.append(
            f"Make {' and '.join(beside)} inactive in {dataset}, as anfra may take an "
            "interval join in place of the join between the same two models"
        )
    if several:
        rest = "the others" if beside else "these relationships"
        steps.append(f"Make all but one of {rest} inactive in {dataset}")
    return ". ".join(steps)


def _unused_notes(
    choice: Chosen,
    own: Collection[str],
    blocks: Sequence[AmlBlock],
    path: Path,
) -> Iterator[Finding]:
    """A choice no list, or not every list, can show. The metrics of `own` choose
    for themselves."""
    if choice.metric is not None:
        possible = rows_of_metric(blocks, choice.metric)
        if possible and choice.model not in possible:
            yield Finding(
                codes.METRIC_VALUES_ROWS_UNUSED,
                choice.setting,
                choice.model,
                f"No list of {choice.metric} is of rows of {choice.model}, so these "
                "columns are never shown. A note: it does not fail the check",
                f"Choose columns for {' or '.join(sorted(possible))}, or remove "
                f"{choice.setting}",
                str(path),
            )
            return
    model = next(b for b in blocks if b.kind == "model" and b.name == choice.model)
    for dataset in choice.datasets(blocks):
        for join in counted_joins(blocks, dataset, model):
            counted = f"{join.source}.{join.source_field}"
            for column in choice.columns:
                owner = column.partition(".")[0]
                if owner != choice.model and not way_to(dataset, choice.model, owner):
                    continue
                if way_from_counted(dataset, join, owner):
                    continue
                yield Finding(
                    codes.METRIC_VALUES_ROWS_UNUSED,
                    choice.setting,
                    column,
                    f"In {dataset.name} a list of what {counted} counts leaves "
                    f"{column} out, as {join.source} also has it without "
                    f"{counted} and so it might not be that of {choice.model}. A "
                    "note: it does not fail the check",
                    f"Nothing has to change. To show it there too, leave {counted} as "
                    f"the one active way from {join.source} to {owner} in "
                    f"{dataset.name}",
                    str(path),
                )
        for column in choice.columns:
            owner = column.partition(".")[0]
            left = [
                metric
                for metric in left_out_of_metrics(blocks, dataset, model, owner)
                if metric == choice.metric
                or (choice.metric is None and metric not in own)
            ]
            if not left:
                continue
            yield Finding(
                codes.METRIC_VALUES_ROWS_UNUSED,
                choice.setting,
                column,
                f"The lists of {', '.join(left)} leave {column} out: "
                "with_relationships sets a join there that may lead to another row of "
                f"{owner} than {dataset.name} does. A note: it does not fail the check",
                f"Nothing has to change. To show {column} there too, take "
                "with_relationships out of the metric, or remove the column",
                str(path),
            )


def row_notes(root: Path) -> list[Finding]:
    """What is worth knowing of the chosen columns and fails nothing: a join that
    can take rows out of a list, which is then made again without the column, and
    a choice that some list does not show."""
    path = root / FILE
    document = read_metric_values(root)
    if not every_choice(document):
        return []
    blocks = read_repo(root)
    described = {
        f"{field.model or block.name}.{field.name}": field
        for block in blocks
        for field in block.fields
        if field.kind == "dimension"
    }
    found: list[Finding] = []
    for choice in every_choice(document):
        name = choice.model
        own = chosen_by_metric(document, name)
        found += _unused_notes(choice, own, blocks, path)
        found += _unsure_notes(choice, described, blocks, path)
        for column in choice.columns:
            owner = column.partition(".")[0]
            field = described.get(column)
            losing = {}
            for dataset in choice.datasets(blocks):
                way = way_to(dataset, name, owner)
                if way is None:
                    continue
                read = reads_of(blocks, dataset, field) if field else Reads()
                if read.unsure:
                    continue
                taken = dict.fromkeys((*way.joins, *read.joins))
                if lossy := [str(join) for join in taken if not join.keeps_rows]:
                    losing[dataset.name] = lossy
            if not losing:
                continue
            [joins, *_] = losing.values()
            found.append(
                Finding(
                    codes.METRIC_VALUES_ROWS_TWO_WAY,
                    choice.setting,
                    column,
                    f"{column} is joined two ways in {', '.join(losing)} "
                    f"({'; '.join(joins)}), which drops a row that finds nothing. "
                    "Such a list is made again without this column. A note: it "
                    "does not fail the check",
                    "Check that dbt's not_null and relationships tests pass on the "
                    "left-hand column: then no row is lost and nothing has to "
                    "change. Where rows do find nothing, write 'one_way' on that "
                    "relationship, after checking that no metric counts on the "
                    "join to leave them out",
                    str(path),
                )
            )
    return found


def is_metric_values_input(path: Path) -> bool:
    return path.name == FILE or path.suffix == ".aml"


register(
    Check(
        "metric_values",
        "semantic",
        words("{python} -m metrics_book.checks.metric_values {files}"),
        is_metric_values_input,
        needs_docker=True,
    )
)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("paths", nargs="+", type=Path)
    paths = parser.parse_args().paths
    stop_on_sigterm()
    roots = dict.fromkeys(root for path in paths if (root := semantic_root_of(path)))
    try:
        findings = [finding for root in roots for finding in check_root(root)]
    except (AnfraCheckError, AmlReadError, ProjectError, OSError) as error:
        print(error)
        return 1
    for finding in findings:
        print(json.dumps(asdict(finding) | {"line": None, "what": finding.rule}))
    if not findings:
        for note in (note for root in roots for note in row_notes(root)):
            document = asdict(note) | {"line": None, "what": note.rule}
            print(json.dumps(document | {"severity": "warning"}))
    return int(bool(findings))


if __name__ == "__main__":
    sys.exit(main())
