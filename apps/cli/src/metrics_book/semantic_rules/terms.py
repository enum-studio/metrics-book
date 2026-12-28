"""The rules on term files, the glossary entries that have no dimension behind them
(docs/decisions/semantic.md, Terms), that term.schema.json cannot say: the file's
name, the body, the name against the dimensions of the root, and what `related`
points at. The schema says the rest, and those rules run once the frontmatter keeps it.

Also the reading of YAML with line numbers that the `_meta.yaml` rules share.
"""

from collections.abc import Iterator, Sequence
from dataclasses import dataclass, replace
from difflib import get_close_matches
from pathlib import Path
from typing import Any, NamedTuple

import yaml

from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.model import DEFAULTS, Conventions
from metrics_book.output import codes
from metrics_book.project import ProjectLoader, describe, schema_errors
from metrics_book.semantic_roots import TERM_SUFFIX, terms_folder_of
from metrics_book.semantic_rules.aml import AmlBlock, AmlField, files_under
from metrics_book.semantic_rules.rules import (
    MetricAddresses,
    Problem,
    dimension_aliases,
    metric_addresses,
    starts_with_sentence,
    template_key_problem,
    template_tag_of,
    words_of,
)

DELIMITER = "---"
FRONTMATTER = f"needs frontmatter between {DELIMITER} lines, with name, aliases, "
FRONTMATTER += "related and owner"
FULL_STOP = "the body must start with a sentence that ends in a full stop"


@dataclass(frozen=True)
class Document:
    """The YAML of a file: its value as load_project reads it, and the node that
    holds the lines. The first line of the text read is line 1 of the file."""

    path: Path
    value: Any
    node: yaml.Node | None

    def problem(self, where: Sequence[str | int], sentence: str) -> Problem:
        """sentence as a problem on the line of the key or item at where, or of the
        nearest one above it that is there; line 1 is the document."""
        line, node = 1, self.node
        value = self.value
        for part in where:
            if isinstance(node, yaml.MappingNode):
                entry = next(
                    ((k, v) for k, v in node.value if k.value == str(part)), None
                )
                if entry is None:
                    value = None
                    break
                key, node = entry
                line = key.start_mark.line + 1
                value = value[part]
            elif isinstance(node, yaml.SequenceNode) and isinstance(part, int):
                node = node.value[part]
                line = node.start_mark.line + 1
                value = value[part]
            else:
                break
        return Problem(
            self.path,
            line,
            sentence,
            "semantic_document",
            ".".join(map(str, where)) if where else "document",
            value,
            "Fields must follow the semantic standard",
            sentence,
        )

    def schema_problems(self, schema: str) -> list[Problem]:
        """Every way the value breaks the schema, each on the line of the key it
        names."""
        found = []
        for error in schema_errors(self.value, schema):
            where = tuple(error.absolute_path)
            if error.validator == "additionalProperties":
                known = error.schema["properties"]
                where += (next(key for key in error.instance if key not in known),)
            elif "propertyNames" in error.relative_schema_path:
                where += (error.instance,)
            problem = self.problem(where, describe(error))
            suggestion = error.schema.get("suggestion", problem.suggestion)
            if error.validator == "enum" and "code" in error.schema:
                # A closed list names its nearest member.
                nearest = get_close_matches(
                    str(error.instance), error.validator_value, 1, 0
                )
                suggestion = nearest[0] if nearest else suggestion
            found.append(
                replace(
                    problem,
                    code=error.schema.get("code", problem.code),
                    rule=error.schema.get("patternErrorMessage", problem.rule),
                    suggestion=suggestion,
                )
            )
        return found


class Spelling(NamedTuple):
    """A dimension spelling, normalized to words when used for comparisons."""

    text: str
    how: str
    dimension: AmlField


def read_document(path: Path, text: str) -> Document:
    """Raises yaml.YAMLError."""
    node = yaml.compose(text, Loader=ProjectLoader)
    value = ProjectLoader("").construct_document(node) if node else None
    return Document(path, value, node)


def yaml_problem(error: yaml.YAMLError) -> tuple[int, str]:
    """The line and the sentence for YAML that could not be read."""
    if isinstance(error, yaml.MarkedYAMLError) and error.problem_mark:
        return error.problem_mark.line + 1, f"is not valid YAML: {error.problem}"
    return 1, f"is not valid YAML: {error}"


def invalid_yaml(path: Path, error: yaml.YAMLError, text: str, field: str) -> Problem:
    line, sentence = yaml_problem(error)
    what = f"the frontmatter {sentence}" if field == "frontmatter" else sentence
    return Problem(
        path,
        line,
        what,
        "invalid_yaml",
        field,
        text,
        "YAML must be valid",
        "Fix the YAML syntax: " + sentence,
    )


def check_terms(
    root: Path,
    blocks: Sequence[AmlBlock],
    *,
    conventions: Conventions = DEFAULTS,
    default_style: frozenset[str] = frozenset(),
    house_style: bool = False,
    exceptions: Exceptions | None = None,
) -> list[Problem]:
    """Every problem in the term files beside root, in file and line order."""
    folder = terms_folder_of(root)
    raw_spellings = [
        spelling
        for block in blocks
        for field in block.fields
        if field.kind == "dimension"
        for spelling in spellings_of(field)
    ]
    styles = (
        {False: conventions, True: DEFAULTS} if default_style else {False: conventions}
    )
    spellings = {
        use_defaults: [
            spelling._replace(text=" ".join(words_of(spelling.text, conventions=style)))
            for spelling in raw_spellings
        ]
        for use_defaults, style in styles.items()
    }
    relatable = relatable_names(blocks)
    addresses = metric_addresses(root, blocks, conventions)
    template_tag = template_tag_of(root, folder)
    found: list[Problem] = []
    for path in files_under(folder, missing_ok=True):
        if path.suffix == TERM_SUFFIX:
            tag = template_tag(path)
            use_defaults = bool(default_style) and (
                path.relative_to(folder.parent).as_posix() in default_style
            )
            found += term_problems(
                path,
                spellings[use_defaults],
                relatable,
                tag,
                conventions=styles[use_defaults],
                house_style=house_style,
                addresses=addresses,
            )
    return sorted(found, key=lambda problem: (problem.path, problem.line))


def spellings_of(dimension: AmlField) -> Iterator[Spelling]:
    yield Spelling(dimension.name, "the name in words", dimension)
    if dimension.label:
        yield Spelling(dimension.label, "the label", dimension)
    for alias in dimension_aliases(dimension.description or ""):
        yield Spelling(alias, "an alias", dimension)


def relatable_names(blocks: Sequence[AmlBlock]) -> dict[str, set[str]]:
    """For each dataset, the names a term may be related to: its metrics and the
    dimensions of its models."""
    models = {block.name: block for block in blocks if block.kind == "model"}
    return {
        dataset.name: {field.name for field in dataset.fields if field.kind == "metric"}
        | {
            field.name
            for model in dataset.models
            if model in models
            for field in models[model].fields
            if field.kind == "dimension"
        }
        for dataset in blocks
        if dataset.kind == "dataset"
    }


def term_problems(
    path: Path,
    spellings: Sequence[Spelling],
    relatable: dict[str, set[str]],
    tag: str | None,
    *,
    conventions: Conventions = DEFAULTS,
    house_style: bool = False,
    addresses: MetricAddresses | None = None,
) -> list[Problem]:
    """The problems in one term file; those of its links to metrics only with the
    addresses of the project the file is in."""
    lines = path.read_text().splitlines()
    closing = next((i for i in range(1, len(lines)) if lines[i] == DELIMITER), None)
    if lines[:1] != [DELIMITER] or closing is None:
        return [
            Problem(
                path,
                1,
                FRONTMATTER,
                "term_frontmatter",
                "frontmatter",
                path.read_text(),
                "Terms need YAML frontmatter",
                FRONTMATTER,
            )
        ]
    try:
        # The opening --- stays as an empty line, so a line is its line in the file.
        term = read_document(path, "\n" + "\n".join(lines[1:closing]))
    except yaml.YAMLError as error:
        return [invalid_yaml(path, error, "\n".join(lines[1:closing]), "frontmatter")]

    found = term.schema_problems("term") or list(
        meaning_problems(
            term,
            spellings,
            relatable,
            tag,
            conventions=conventions,
            house_style=house_style,
        )
    )
    body = "\n".join(lines[closing + 1 :])
    for fault in addresses.problems(body) if addresses else ():
        above = body[: max(body.find(fault.value), 0)].count("\n")
        found.append(
            Problem(
                path,
                closing + 2 + above,
                f"{fault.rule}; use {fault.suggestion}",
                codes.SEMANTIC_METRIC_LINK_SPELLING
                if fault.spelling
                else "unknown_metric_link",
                "body",
                fault.value,
                fault.rule,
                fault.suggestion,
            )
        )
    if not starts_with_sentence(body):
        found.append(
            Problem(
                path,
                closing + 2,
                FULL_STOP,
                "term_definition",
                "body",
                body,
                "Terms start with a complete sentence",
                FULL_STOP,
            )
        )
    return found


def meaning_problems(
    term: Document,
    spellings: Sequence[Spelling],
    relatable: dict[str, set[str]],
    tag: str | None,
    *,
    conventions: Conventions = DEFAULTS,
    house_style: bool = False,
) -> Iterator[Problem]:
    """The problems in a frontmatter that keeps the schema."""
    name = term.value["name"]
    folded_name = conventions.fold(name.lower())
    folded = folded_name != name.lower()
    rule_id = "semantic.label_folds" if folded else "names.snake_case"
    snake_case = "_".join(words_of(name, conventions=conventions))
    if term.path.stem != snake_case:
        file_name = f"the file name must be {snake_case}.md, the name in snake_case"
        yield replace(
            term.problem(("name",), file_name),
            rule_id=rule_id if house_style else None,
        )
    if folded and name not in term.value["aliases"]:
        yield replace(
            term.problem(
                ("aliases",),
                f"the name changes under label_folds; add '{name}' to aliases",
            ),
            rule="Names changed by label_folds must be listed in aliases",
            suggestion=f"Add '{name}' to aliases",
            rule_id="semantic.label_folds" if house_style else None,
        )
    spelled = [("name", ("name",), name)] + [
        ("alias", ("aliases", i), alias)
        for i, alias in enumerate(term.value["aliases"])
    ]
    for what, where, text in spelled:
        if clash := clash_sentence(what, text, spellings, conventions=conventions):
            yield term.problem(where, clash)
    for i, related in enumerate(term.value["related"]):
        dataset, field = related.split(".")
        if dataset not in relatable:
            missing = f"there is no dataset {dataset}"
        elif field not in relatable[dataset]:
            missing = f"dataset {dataset} has no metric or dimension {field}"
        else:
            continue
        yield term.problem(("related", i), f"related {related}: {missing}")
    if wrong := template_key_problem(tag, term.value.get("template")):
        yield term.problem(("template",), wrong)


def clash_sentence(
    what: str,
    text: str,
    spellings: Sequence[Spelling],
    *,
    conventions: Conventions = DEFAULTS,
) -> str | None:
    """The sentence for a spelling of a term that is a dimension's, if it is."""
    wanted = " ".join(words_of(text, conventions=conventions))
    for spelling in spellings:
        if wanted and spelling.text == wanted:
            dimension = spelling.dimension
            at = f"{dimension.path}:{dimension.start_line}"
            return (
                f"{what} '{text}' matches {spelling.how} of dimension "
                f"{dimension.name} ({at}); define it on the dimension instead"
            )
    return None
