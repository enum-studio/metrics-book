"""Resolve row restrictions on shared physical sources."""

import re
from collections import defaultdict
from collections.abc import Iterable
from pathlib import Path

from metrics_book.project.model_domains import parse_relation
from metrics_book.semantic_rules.aml import (
    AmlBlock,
    AmlFormUnsupportedError,
    AmlReadError,
)
from metrics_book.templates.generated import GENERATED


class RowGuardModelUnreadError(AmlFormUnsupportedError):
    """A join end or a dataset model the guard cannot tie to one table: it names
    no Model the reader read, names one declared twice, or has no table_name the
    guard can read. The guard cannot say which tables such a name reaches, so it
    refuses instead of skipping it: a skipped name could expose a row-ruled table
    with no rule."""

    code = "row_guard_model_unread"
    rule = (
        "A row permission reaches every table a join ties to it, so every join end "
        "and dataset model must name one Model the reader read, spelled as its "
        "Model block spells it, with a table_name of the form schema.name; the "
        "guard cannot check a model it did not read or a table it cannot name"
    )

    def __init__(
        self,
        path: Path,
        line: int,
        field: str,
        name: str,
        models: Iterable[str],
        problem: str | None = None,
    ) -> None:
        close = next(
            (m for m in sorted(models) if m.casefold() == name.casefold()), None
        )
        if problem == "twice":
            self.suggestion = f"Declare Model {name} once and rename the other"
        elif problem == "pair":
            self.suggestion = (
                f"Use only the join's own two models in an on {{ }} pair; {name} "
                "is not one of them"
            )
        elif problem == "table":
            self.suggestion = (
                f"Give Model {name} a table_name of the form schema.name, or "
                "remove it from the dataset"
            )
        elif close:
            self.suggestion = f"Write {close} exactly as its Model block spells it"
        else:
            self.suggestion = (
                f"Declare Model {name} in a .aml file outside the folders the "
                f"reader skips ({', '.join(sorted(GENERATED))}), or remove it "
                f"from the {'dataset' if field == 'models' else 'joins'}"
            )
        AmlReadError.__init__(
            self,
            f"{path}:{line}: {self.code}: {field}: {name}: {self.rule}; "
            f"{self.suggestion}",
        )
        self.path, self.line, self.field, self.form = path, line, field, name


def table_key(block: AmlBlock | None) -> str | None:
    """The one name a Model's table goes by, so a quoted or upper-case spelling
    of marts.orders is the same table as marts.orders. A database prefix drops,
    which only widens what the guard treats as one table."""
    relation = parse_relation(block.table_name) if block and block.table_name else None
    return ".".join(relation) if relation else None


def physical_field(
    models: dict[str, AmlBlock], model: str, field: str
) -> tuple[str, str] | None:
    block = models.get(model)
    table = table_key(block)
    if (
        not block
        or not block.table_name
        or not table
        or not re.fullmatch(
            r"[a-z][a-z0-9_]{0,62}\.[a-z][a-z0-9_]{0,62}", block.table_name
        )
    ):
        return None
    entry = next(
        (
            item
            for item in block.fields
            if item.name == field and item.kind == "dimension"
        ),
        None,
    )
    if entry is None:
        return None
    if entry.definition is None:
        return table, field
    column = re.fullmatch(
        r"\s*\{\{\s*#SOURCE\.([a-z][a-z0-9_]{0,62})\s*\}\}\s*", entry.definition
    )
    return (table, column[1]) if column else None


def validate_row_policy_sources(blocks: tuple[AmlBlock, ...]) -> None:
    datasets = [block for block in blocks if block.kind == "dataset"]
    if not any(dataset.row_rules for dataset in datasets):
        return
    models: dict[str, AmlBlock] = {}
    for block in blocks:
        if block.kind == "model":
            if block.name in models:
                raise RowGuardModelUnreadError(
                    block.path, block.start_line, "models", block.name, models, "twice"
                )
            models[block.name] = block
    # Fail closed: a name the reader did not read could be a Model in a folder it
    # skips, or one anfra matches in another case, and the guard cannot say what
    # it reaches. Each dataset's join ends and models must be models it read, and
    # a model a dataset lists must name a table the guard can compare.
    for dataset in datasets:
        ends = [
            name
            for source, _, target, *_ in dataset.relationships
            for name in (source, target)
        ]
        for name in ends:
            if name not in models:
                raise RowGuardModelUnreadError(
                    dataset.path, dataset.start_line, "relationships", name, models
                )
            if table_key(models[name]) is None:
                raise RowGuardModelUnreadError(
                    dataset.path,
                    dataset.start_line,
                    "relationships",
                    name,
                    models,
                    "table",
                )
        # A composite key's extra pairs join the same two models.
        for detail in dataset.join_details:
            source, _, target, *_ = dataset.relationships[detail.index]
            for pair in detail.pairs:
                for name in (pair[0], pair[2]):
                    if name not in models:
                        raise RowGuardModelUnreadError(
                            dataset.path,
                            dataset.start_line,
                            "relationships",
                            name,
                            models,
                        )
                    if name not in (source, target):
                        raise RowGuardModelUnreadError(
                            dataset.path,
                            dataset.start_line,
                            "relationships",
                            name,
                            models,
                            "pair",
                        )
        for name in dataset.models:
            if name not in models:
                raise RowGuardModelUnreadError(
                    dataset.path, dataset.start_line, "models", name, models
                )
            if table_key(models[name]) is None:
                raise RowGuardModelUnreadError(
                    dataset.path, dataset.start_line, "models", name, models, "table"
                )
    # Alias names and inactive joins cannot create a second unprotected view
    # of a conformed dimension or its facts.
    shared_sources: dict[tuple[str, str], set[str]] = defaultdict(set)
    for dataset in datasets:
        for source, _, target, target_field, _, _, relation in dataset.relationships:
            dimension = physical_field(models, target, target_field)
            source_table = table_key(models.get(source))
            if relation == ">" and dimension and source_table:
                shared_sources[dimension].add(source_table)
    physical_parents: dict[str, set[str]] = defaultdict(set)
    for dataset in datasets:
        for source, _, target, _, _, direction, relation in dataset.relationships:
            source_table = table_key(models.get(source))
            target_table = table_key(models.get(target))
            if source_table and target_table:
                physical_parents[target_table].add(source_table)
                # Only > names a many side. anfra 0.24.0 reads every other inline
                # operator (-, <, =, ==, >=, <=, !=) as one_to_one, and a
                # many_to_many join fans out both ways, so each scopes both ways.
                # A > scopes both ways too unless it is one_way: its compiled SQL
                # restricts the one side by a filter on the many side only with
                # two_way, and drops that filter with one_way.
                if relation != ">" or direction == "two_way":
                    physical_parents[source_table].add(target_table)
    # Shared physical facts must enforce the same assignment.
    required: dict[str, set[tuple[str, str, str]]] = defaultdict(set)
    declarations: dict[str, set[tuple[str, str, str]]] = defaultdict(set)
    for dataset in datasets:
        if len(dataset.row_rules) > 16:
            raise AmlReadError(f"{dataset.path}: use at most 16 row permissions")
        for field, attribute in dataset.row_rules:
            model, rule_field = field.split(".")
            physical = physical_field(models, model, rule_field)
            if model not in dataset.models or not physical:
                raise AmlReadError(
                    f"{dataset.path}: row permission {field} needs a dataset model "
                    "dimension bound to a source column"
                )
            # A fact's foreign key cannot protect another fact's rows. Scope the
            # shared dimension so the API proves the same assignment on both.
            for (
                source,
                source_field,
                target,
                target_field,
                _active,
                _,
                relation,
            ) in dataset.relationships:
                if (
                    relation == ">"
                    and physical_field(models, source, source_field) == physical
                    and len(
                        shared_sources.get(
                            physical_field(models, target, target_field) or ("", ""),
                            set(),
                        )
                    )
                    > 1
                ):
                    raise AmlReadError(
                        f"{dataset.path}: row_permissions.shared_dimension: "
                        "row permission "
                        f"{field} leaves other facts unscoped; declare "
                        f"{target}.{target_field} with attribute {attribute} instead"
                    )
            rule = (*physical, attribute)
            declarations[dataset.name].add(rule)
            sources = {physical[0]}
            pending = [physical[0]]
            while pending:
                for source in physical_parents[pending.pop()] - sources:
                    sources.add(source)
                    pending.append(source)
            for source in sources:
                required[source].add(rule)
    for dataset in datasets:
        for model in dataset.models:
            exposed = models[model]
            if table := table_key(exposed):
                missing = required[table] - declarations[dataset.name]
                if missing:
                    needed, column, attribute = sorted(missing)[0]
                    raise AmlReadError(
                        f"{dataset.path}: {dataset.name} exposes {exposed.table_name}; "
                        f"declare the row permission for {needed}.{column} "
                        f"and attribute {attribute}"
                    )
