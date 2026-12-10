import re
import unicodedata
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field, replace
from difflib import get_close_matches
from itertools import count
from pathlib import Path
from types import MappingProxyType
from typing import Any

from markdown_it import MarkdownIt

from metrics_book.brand.assets import ensure_inside, read_regular_text
from metrics_book.conventions.model import (
    DEFAULTS,
    EXCEPTION_NAME_PATTERN,
    FIXED_RULES,
    MAX_PROJECT_PATH_LENGTH,
    PROJECT_PATH_PATTERN,
    RULES,
    VALUE_FORMATS,
    Conventions,
    Rule,
    ValueKind,
    fact_prefixes,
)
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError
from metrics_book.project import ProjectError, parse_yaml
from metrics_book.quality.templates import Documentation, parse_documentation

RULE_BY_ID = {rule.id: rule for rule in RULES}
FIXED_BY_ID = {rule.id: rule for rule in FIXED_RULES}
RULE_BY_ATTRIBUTE = {rule.attribute: rule for rule in RULES}
STANDARD_KEYS = ("sql", "modeling", "naming", "pipelines")
_INVALID = object()


@dataclass(frozen=True)
class ExceptionRecord:
    rule: str
    reason: str
    name: str | None = None
    path: str | None = None


@dataclass(frozen=True)
class Loaded:
    conventions: Conventions
    set_rules: frozenset[str]
    off: tuple[str, ...]
    exceptions: tuple[ExceptionRecord, ...]
    standards: Mapping[str, str]
    documentation: Documentation = field(default_factory=Documentation)
    # What passes but an agent should know: the check prints these and exits 0.
    notes: tuple[Refusal, ...] = ()


def load_conventions(root: Path, *, text: str | None = None) -> Loaded | None:
    """Load optional project style, raising RefusalError with every problem found."""
    problems: list[Refusal] = []

    def problem(
        field: str,
        value: object,
        rule: str,
        suggestion: str = "Remove this entry.",
        code: str = codes.CONVENTIONS_INVALID,
    ) -> None:
        field = f"conventions.yml:{field}"
        if isinstance(value, (list, dict)):
            value = "mapping" if isinstance(value, dict) else "list"
        raw = str(value) if value is not None else ""
        shown = (
            value
            if value is None or (isinstance(value, int) and len(raw) <= 200)
            else _shown(raw)
        )
        problems.append(Refusal(code, _shown(field), shown, rule, suggestion))

    def failure() -> RefusalError:
        return RefusalError(problems)

    def inside(path: Path, field: str) -> bool:
        try:
            ensure_inside(root, path)
        except RefusalError as error:
            for refusal in error.refusals:
                problem(
                    field,
                    path.relative_to(root).as_posix(),
                    refusal.rule,
                    "Use a plain file inside the project.",
                )
            return False
        return True

    for source in root.iterdir():
        if (
            source.name.casefold() == "conventions.yml"
            and source.name != "conventions.yml"
        ):
            problems.append(
                Refusal(
                    codes.CONVENTIONS_INVALID,
                    "conventions.yml",
                    source.name,
                    "The filename is exactly conventions.yml.",
                    "Rename the file to conventions.yml.",
                )
            )
    if problems:
        raise failure()
    path = root / "conventions.yml"
    if not inside(path, ""):
        raise failure()
    try:
        raw_document = parse_yaml(
            path.name, read_regular_text(path, path.name) if text is None else text
        )
    except FileNotFoundError:
        return None
    except (OSError, UnicodeError, ProjectError, RefusalError) as error:
        problem(
            "",
            str(error),
            "A readable UTF-8 YAML file.",
            "Save valid YAML with format: 1.",
        )
        raise failure() from error

    def mapping(value: object, field: str) -> dict[str, object]:
        if not isinstance(value, dict):
            problem(field, value, "A mapping.", "Use a mapping or omit this section.")
            return {}
        return dict(value)

    def unknown(field: str, value: object, choices: list[str]) -> None:
        closest = get_close_matches(str(value), choices, n=1, cutoff=0)
        problem(
            field,
            value,
            "A known convention id or key.",
            f"Use {closest[0]} or remove this entry.",
            codes.CONVENTIONS_UNKNOWN,
        )

    def known(rule_id: object, field: str) -> Rule | None:
        if not isinstance(rule_id, str):
            problem(field, rule_id, "A rule id string.")
        elif rule_id in FIXED_BY_ID:
            problem(
                field,
                rule_id,
                FIXED_BY_ID[rule_id].reason,
                code=codes.CONVENTIONS_FIXED,
            )
        elif rule_id not in RULE_BY_ID:
            unknown(
                field,
                rule_id,
                [
                    key
                    for key, rule in RULE_BY_ID.items()
                    if rule.can_be_off or not field.startswith("off[")
                ],
            )
        else:
            return RULE_BY_ID[rule_id]
        return None

    def literal(value: object, kind: ValueKind, field: str) -> bool:
        form = VALUE_FORMATS[kind]
        valid = isinstance(value, str) and len(value) <= form.max_length
        if valid and isinstance(value, str):
            valid = (
                bool(re.fullmatch(form.pattern, value))
                if form.pattern
                else (
                    len(value) == 1
                    and not value.isascii()
                    and value.isalpha()
                    and value.islower()
                )
            )
        if not valid:
            problem(
                field,
                value,
                f"{form.pattern or form.description}; "
                f"at most {form.max_length} characters.",
            )
        return valid

    def value_for(rule: Rule, value: object, field: str) -> object:
        if rule.shape in ("layers", "map"):
            entries = mapping(value, field)
            result = dict(rule.default) if isinstance(rule.default, Mapping) else {}
            for key, item in entries.items():
                valid_key = True
                if rule.allowed_keys and key not in rule.allowed_keys:
                    unknown(f"{field}.{key}", key, list(rule.allowed_keys))
                    valid_key = False
                if rule.key_kind:
                    valid_key = literal(key, rule.key_kind, f"{field}.{key}")
                child = replace(
                    rule, shape="list" if rule.shape == "layers" else "scalar"
                )
                parsed = value_for(child, item, f"{field}.{key}")
                if valid_key and parsed is not _INVALID:
                    result[key] = parsed
            return result
        if rule.shape == "list":
            if not isinstance(value, list):
                problem(field, value, "A list of literal values.")
                return _INVALID
            if not rule.allowed_keys and len(value) < (rule.min_items or 0):
                problem(
                    field,
                    value,
                    "At least one value.",
                    code=codes.CONVENTIONS_INVALID,
                )
            items = [
                value_for(replace(rule, shape="scalar"), item, f"{field}[{index}]")
                for index, item in enumerate(value)
            ]
            return tuple(item for item in items if item is not _INVALID)
        if rule.kind == "integer":
            if type(value) is not int or not (
                rule.minimum <= value <= rule.maximum
                if rule.minimum is not None and rule.maximum is not None
                else False
            ):
                problem(
                    field,
                    value,
                    f"An integer from {rule.minimum} to {rule.maximum}.",
                    f"Use an integer from {rule.minimum} to {rule.maximum}; "
                    f"the default is {rule.default}.",
                )
                return _INVALID
        elif rule.kind == "enum" or rule.kind == "off_only":
            if value not in rule.allowed_values:
                problem(
                    field,
                    value,
                    f"Allowed values: {', '.join(rule.allowed_values) or 'none'}; "
                    "use off for off-only rules.",
                )
                return _INVALID
        elif not literal(value, rule.kind, field):
            return _INVALID
        return value

    document = mapping(raw_document, "")
    if problems:
        raise failure()
    if type(document.get("format")) is not int or document["format"] != 1:
        problem("format", document.get("format"), "format is 1.", "Set format: 1.")
    values: dict[str, Any] = {}
    set_rules: set[str] = set()
    sections = {rule_id.split(".")[0] for rule_id in (*RULE_BY_ID, *FIXED_BY_ID)}
    for key, value in document.items():
        if key in ("format", "off", "exceptions", "standards", "documentation"):
            continue
        if key in FIXED_BY_ID:
            known(key, key)
        elif key in sections:
            for name, item in mapping(value, key).items():
                rule_id = f"{key}.{name}"
                if rule := known(rule_id, rule_id):
                    set_rules.add(rule.id)
                    parsed = value_for(rule, item, rule_id)
                    if parsed is not _INVALID:
                        values[rule.attribute] = parsed
        else:
            unknown(
                key,
                key,
                sorted(
                    sections
                    | {"format", "off", "exceptions", "standards", "documentation"}
                ),
            )

    def sequence(key: str) -> list[object]:
        value = document.get(key, [])
        if not isinstance(value, list):
            problem(key, value, "A list.")
            return []
        return list(value)

    off: list[str] = []
    for index, off_id in enumerate(sequence("off")):
        if rule := known(off_id, f"off[{index}]"):
            if not rule.can_be_off:
                problem(
                    f"off[{index}]",
                    off_id,
                    "This rule is required and cannot be off.",
                    code=codes.CONVENTIONS_FIXED,
                )
            elif rule.id in off:
                problem(f"off[{index}]", off_id, "An off entry may appear only once.")
            else:
                off.append(rule.id)
                if rule.id in set_rules:
                    problem(
                        rule.id,
                        values.get(rule.attribute),
                        "A rule with a value cannot also be off.",
                        f"Remove {rule.id} from off.",
                        codes.CONVENTIONS_CONFLICT,
                    )
    exceptions: list[ExceptionRecord] = []
    targets: set[tuple[str, str, str]] = set()
    for index, entry in enumerate(sequence("exceptions")):
        field = f"exceptions[{index}]"
        item = mapping(entry, field)
        for key in sorted(item.keys() - {"rule", "name", "path", "reason"}):
            unknown(f"{field}.{key}", key, ["rule", "name", "path", "reason"])
        rule = known(item.get("rule"), f"{field}.rule")
        reason = item.get("reason")
        if not plain_reason(reason):
            problem(
                f"{field}.reason",
                reason,
                "One plain-text line of 1 to 200 characters.",
                "State why this exact target must keep its name.",
            )
        target_key = "path" if rule and rule.exception_targets == ("path",) else "name"
        target = item.get(
            target_key, item.get("name" if target_key == "path" else "path")
        )
        if rule and (
            not _valid_target(rule, target_key, target)
            or ({"name", "path"} & item.keys()) != {target_key}
        ):
            problem(
                field,
                target,
                f"One exact target: {', '.join(rule.exception_targets)}.",
                "Use a relative source path or lowercase dotted name for this rule.",
                codes.CONVENTIONS_EXCEPTION_INVALID,
            )
        if rule and isinstance(target, str):
            identity = (rule.id, target_key, target)
            if identity in targets:
                problem(
                    field,
                    target,
                    "An exception target may appear only once per rule.",
                    "Remove this duplicate exception.",
                    codes.CONVENTIONS_CONFLICT,
                )
            targets.add(identity)
            if rule.id in off:
                problem(
                    field,
                    target,
                    "An exception cannot target a rule that is off.",
                    f"Remove {rule.id} from off.",
                    codes.CONVENTIONS_CONFLICT,
                )
        if rule and isinstance(reason, str) and isinstance(target, str):
            exceptions.append(
                ExceptionRecord(
                    rule.id,
                    reason,
                    name=target if target_key == "name" else None,
                    path=target if target_key == "path" else None,
                )
            )
    standards: dict[str, str] = {}
    for key, target in mapping(document.get("standards", {}), "standards").items():
        field = f"standards.{key}"
        if key not in STANDARD_KEYS:
            unknown(field, key, list(STANDARD_KEYS))
        if (
            not _canonical_path(target)
            or not isinstance(target, str)
            or not target.startswith("standards/")
            or Path(target).suffix != ".md"
        ):
            problem(
                field,
                target,
                "A .md file under standards/ at the project root.",
                "Use standards/sql.md.",
            )
        elif inside(root / target, field):
            if not (root / target).is_file():
                problem(
                    field,
                    target,
                    "An existing regular file.",
                    "Create the standards file.",
                )
            standards[key] = target
    documentation = (
        parse_documentation(document["documentation"], problem, mapping)
        if "documentation" in document
        else Documentation()
    )
    values["metric_labels"] = documentation.metric_labels
    effective = replace(DEFAULTS, **values, off=frozenset(off))
    _conflicts(effective, problem, frozenset(set_rules))
    if problems:
        raise failure()
    effective, notes = _date_ordered_default(effective, frozenset(set_rules))
    return Loaded(
        effective,
        frozenset(set_rules),
        tuple(off),
        tuple(exceptions),
        MappingProxyType(standards),
        documentation,
        notes,
    )


def _date_ordered_default(
    value: Conventions, set_rules: frozenset[str]
) -> tuple[Conventions, tuple[Refusal, ...]]:
    """Unset, models.date_ordered_prefixes follows the project's fact-mart prefix,
    so a project that renamed fct_ is held without another line. Where no fact
    prefix can be told apart, the rule holds no model, and a note says so."""
    rule = "models.date_ordered_prefixes"
    if rule in set_rules or rule in value.off:
        return value, ()
    marts = value.model_prefixes.get("marts", ())
    derived = fact_prefixes(marts)
    if derived:
        return replace(value, date_ordered_prefixes=derived), ()
    note = Refusal(
        codes.CONVENTIONS_FACT_PREFIX_UNKNOWN,
        f"conventions.yml:{rule}",
        ", ".join(marts),
        "Fact marts are stored in date order; which of models.prefixes.marts "
        "names them cannot be told, so the rule holds no mart",
        f"Set {rule} to the fact-mart prefixes, for example [{marts[0]}], or "
        f"add {rule} to off",
    )
    return replace(value, date_ordered_prefixes=()), (note,)


def _conflicts(
    value: Conventions,
    problem: Callable[[str, object, str, str, str], None],
    set_rules: frozenset[str],
) -> None:
    conflict = codes.CONVENTIONS_CONFLICT
    prefixes = RULE_BY_ATTRIBUTE["model_prefixes"]
    used = (
        set(value.prefix_layers)
        | set(DEFAULTS.prefix_layers)
        | set(prefixes.reserved_values)
    )
    example = next(f"house{i}_" for i in count(1) if f"house{i}_" not in used)
    seen: set[str] = set()
    for layer, entries in value.model_prefixes.items():
        field = f"{prefixes.id}.{layer}"
        if not entries:
            problem(
                field,
                "[]",
                "A layer needs at least one model prefix.",
                f"Set {field} to [{example}].",
                conflict,
            )
        for index, prefix in enumerate(entries):
            target = f"{field}[{index}]"
            suggestion = f"Set {target} to {example}."
            if prefix in seen:
                problem(
                    target,
                    prefix,
                    "A model prefix may not be used twice.",
                    suggestion,
                    conflict,
                )
            if (
                prefix in DEFAULTS.prefix_layers
                and DEFAULTS.prefix_layers[prefix] != layer
            ):
                problem(
                    target,
                    prefix,
                    "A model prefix may not be a default prefix of a different layer.",
                    suggestion,
                    conflict,
                )
            if prefix in prefixes.reserved_values:
                problem(
                    target,
                    prefix,
                    "A model prefix may not be reserved by dbt_project_evaluator.",
                    suggestion,
                    conflict,
                )
            seen.add(prefix)
    marts = value.model_prefixes.get("marts", ())
    # Only prefixes the file names: a project that renames its marts prefixes
    # and leaves this rule alone is not refused for the default. An empty marts
    # layer is refused above.
    if (
        marts
        and "models.date_ordered_prefixes" in set_rules
        and "models.date_ordered_prefixes" not in value.off
    ):
        for index, prefix in enumerate(value.date_ordered_prefixes):
            if prefix not in marts:
                problem(
                    f"models.date_ordered_prefixes[{index}]",
                    prefix,
                    "A date-ordered prefix is one of models.prefixes.marts, or "
                    "the rule holds no model.",
                    f"Set models.date_ordered_prefixes[{index}] to {marts[0]}.",
                    conflict,
                )
    rate, ratio = value.rate_suffix, value.ratio_suffix
    if rate.endswith(ratio) or ratio.endswith(rate) or rate + "_" in ratio:
        field = RULE_BY_ATTRIBUTE["ratio_suffix"].id
        example = next(
            f"_fraction{i}"
            for i in count(1)
            if not rate.endswith(f"_fraction{i}")
            and not f"_fraction{i}".endswith(rate)
            and rate + "_" not in f"_fraction{i}"
            and not any(e.endswith(f"_fraction{i}") for e in value.money_endings)
        )
        problem(
            field,
            ratio,
            "Rate and ratio suffixes cannot overlap unit tags.",
            f"Set {field} to {example}.",
            conflict,
        )
    for index, ending in enumerate(value.money_endings):
        if ending.endswith((rate, ratio)) or rate + "_" in ending:
            field = f"{RULE_BY_ATTRIBUTE['money_endings'].id}[{index}]"
            example = next(
                f"_money{i}"
                for i in count(1)
                if not f"_money{i}".endswith((rate, ratio))
                and rate + "_" not in f"_money{i}"
                and f"_money{i}" not in value.money_endings
            )
            problem(
                field,
                ending,
                "A money ending cannot overlap rate or ratio unit tags.",
                f"Set {field} to {example}.",
                conflict,
            )
    if value.latest_prefix.startswith(
        value.opening_prefix
    ) or value.opening_prefix.startswith(value.latest_prefix):
        field = RULE_BY_ATTRIBUTE["opening_prefix"].id
        example = next(
            f"house{i}_"
            for i in count(1)
            if not f"house{i}_".startswith(value.latest_prefix)
            and not value.latest_prefix.startswith(f"house{i}_")
        )
        problem(
            field,
            value.opening_prefix,
            "Latest and opening prefixes cannot overlap rollup tags.",
            f"Set {field} to {example}.",
            conflict,
        )
    tags = RULE_BY_ATTRIBUTE["required_tags"]
    for index, key in enumerate(value.required_tags):
        if key in tags.reserved_values:
            field = f"{tags.id}[{index}]"
            example = next(
                f"owner{i}" for i in count(1) if f"owner{i}" not in value.required_tags
            )
            problem(
                field,
                key,
                "A required tag key may not have its own built-in rule.",
                f"Set {field} to {example}.",
                conflict,
            )


def _valid_target(rule: Rule, key: str, target: object) -> bool:
    if not rule.exception_targets or not isinstance(target, str):
        return False
    if key == "path":
        return _canonical_path(target)
    parts = target.split(".")
    return len(parts) in {t.count(".") + 1 for t in rule.exception_targets} and all(
        EXCEPTION_NAME_PATTERN.fullmatch(part) and len(part.encode("utf-8")) <= 63
        for part in parts
    )


def _canonical_path(value: object) -> bool:
    if not isinstance(value, str) or len(value) > MAX_PROJECT_PATH_LENGTH:
        return False
    return PROJECT_PATH_PATTERN.fullmatch(value) is not None


def plain_reason(value: object) -> bool:
    if not isinstance(value, str) or not value.strip() or len(value) > 200:
        return False
    if any(
        (
            char != " "
            and unicodedata.category(char)
            in {"Cc", "Cf", "Zs", "Zl", "Zp", "Co", "Cs", "Cn"}
        )
        or char in "\u034f\u115f\u1160\u17b4\u17b5\u3164\uffa0\u2800\ufffc"
        or char in "\U00016fe4\U0001d159"
        or "\u180b" <= char <= "\u180f"
        or "\ufe00" <= char <= "\ufe0f"
        or "\U000e0100" <= char <= "\U000e01ef"
        for char in value
    ):
        return False
    if any(link in value.casefold() for link in ("://", "www.", "@", "mailto:")):
        return False
    tokens = MarkdownIt("commonmark").parse(value)
    return [token.type for token in tokens] == [
        "paragraph_open",
        "inline",
        "paragraph_close",
    ] and all(child.type == "text" for child in (tokens[1].children or []))


def _shown(value: str) -> str:
    parts: list[str] = []
    length = 0
    for char in value:
        part = char if char.isprintable() and char != "\\" else ascii(char)[1:-1]
        if length + len(part) > 200:
            suffix = f"...[{len(value)} characters]"
            while length + len(suffix) > 200:
                length -= len(parts.pop())
            return "".join(parts) + suffix
        parts.append(part)
        length += len(part)
    return "".join(parts)
