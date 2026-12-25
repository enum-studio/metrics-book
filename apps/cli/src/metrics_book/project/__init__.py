"""The project format: stack.yml as typed values, and every project file the
core reads, checked against its JSON Schema in metrics_book/schemas."""

import ipaddress
import json
import math
import os
import re
from collections.abc import Callable, Hashable, Iterable, Iterator, Mapping
from dataclasses import dataclass, field
from decimal import Decimal
from functools import cache
from importlib import resources
from pathlib import Path
from typing import TYPE_CHECKING, Any

import yaml
from jsonschema import Draft202012Validator, ValidationError, validators
from jsonschema.exceptions import best_match
from yaml.composer import ComposerError
from yaml.constructor import ConstructorError
from yaml.parser import ParserError

from metrics_book import __version__
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.project.not_built import say_not_built

if TYPE_CHECKING:
    from metrics_book.project.syncs import SyncDefinition

FORMAT = 4
DEFAULT_PALETTE = "bottle"
STACK_FILE = "stack.yml"
TERMS = "terms"
APPS = "semantic/apps"
META_FILE = "_meta.yaml"

# The files besides stack.yml that load_project checks when they are there,
# with the schema each follows. secrets.yml is metrics_book.secrets' to check.
ACCESS_SCHEMA_BY_FILE = {
    "access/anonymous.yml": "anonymous",
    "access/service_accounts.yml": "service_accounts",
    "access/apps.yml": "apps",
}
# The ones the api also reads, so it keeps copies of their schemas.
API_SCHEMA_BY_FILE = {"syncs.yml": "syncs", **ACCESS_SCHEMA_BY_FILE}
SCHEMA_BY_FILE = {"shell.yml": "shell", **API_SCHEMA_BY_FILE}

STR, SEQ, MAP, BOOL, INT, FLOAT, NULL, MERGE = (
    f"tag:yaml.org,2002:{name}"
    for name in ("str", "seq", "map", "bool", "int", "float", "null", "merge")
)
# YAML 1.2's core schema as the api's parser reads it: each scalar tag with the
# text it takes, the characters that text may start with, and its value.
CORE: dict[str, tuple[re.Pattern[str], str, Callable[[str], object]]] = {
    BOOL: (
        re.compile(r"(?:true|True|TRUE|false|False|FALSE)\Z"),
        "tTfF",
        lambda text: text.lower() == "true",
    ),
    INT: (
        re.compile(r"(?:[-+]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+)\Z"),
        "-+0123456789",
        lambda text: int(text, 0) if text[:2] in ("0o", "0x") else int(text),
    ),
    FLOAT: (
        re.compile(
            r"(?:[-+]?(?:(?:\.[0-9]+|[0-9]+\.[0-9]*)(?:[eE][-+]?[0-9]+)?"
            r"|[0-9]+[eE][-+]?[0-9]+|\.(?:inf|Inf|INF))|\.(?:nan|NaN|NAN))\Z"
        ),
        "-+.0123456789",
        lambda text: float(text.lower().replace(".inf", "inf").replace(".nan", "nan")),
    ),
    NULL: (re.compile(r"(?:~|null|Null|NULL|)\Z"), "~nN", lambda _text: None),
}
# The yaml package's default `maxAliasCount`, which the api's parser keeps.
ALIAS_LIMIT = 100
IDENTIFIER = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
# ECMA-262's reading of a pattern, the api's, where Python's differs: `.` stops at
# four line breaks, `$` only at the end, `\s` takes in U+FEFF but not U+001C to
# U+001F or U+0085, and `\d` and `\w` are ASCII.
SPACE = r"\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
OUTSIDE_A_CLASS = {
    ".": r"[^\n\r\u2028\u2029]",
    "$": r"\Z",
    r"\s": f"[{SPACE}]",
    r"\S": f"[^{SPACE}]",
    r"\d": "[0-9]",
    r"\D": "[^0-9]",
    r"\w": "[A-Za-z0-9_]",
    r"\W": "[^A-Za-z0-9_]",
}
INSIDE_A_CLASS = {r"\s": SPACE, r"\d": "0-9", r"\w": "A-Za-z0-9_"}
# What a value must be, for a type the schema names, in the file's terms.
KINDS = {
    "object": "a mapping",
    "array": "a list",
    "string": "text",
    "integer": "a whole number",
    "number": "a number",
    "boolean": "true or false",
    "null": "empty",
}


@cache
def _ecma(pattern: str) -> re.Pattern[str]:
    """pattern as the api reads it, written in Python's terms: `^[a-z]+$` would
    take `admin\\n` in Python's own reading."""
    written, in_class = [], False
    for token in re.findall(r"\\.|.", pattern, re.DOTALL):
        if in_class:
            written.append(INSIDE_A_CLASS.get(token, token))
            in_class = token != "]"
        else:
            written.append(OUTSIDE_A_CLASS.get(token, token))
            in_class = token == "["
    return re.compile("".join(written))


def _pattern(
    _validator: object, pattern: str, instance: object, _schema: object
) -> Iterator[ValidationError]:
    if isinstance(instance, str) and not _ecma(pattern).search(instance):
        yield ValidationError(f"does not match {pattern}")


# JSON Schema counts 1.0 as an integer, but a YAML 1.0 loads as a float, and
# every integer here is typed int, so the file has to write it as one.
_Validator = validators.extend(
    Draft202012Validator,
    validators={"pattern": _pattern},
    type_checker=Draft202012Validator.TYPE_CHECKER.redefine(
        "integer", lambda _checker, instance: type(instance) is int
    ),
)


def _finite_number(_checker: object, instance: object) -> bool:
    if not isinstance(instance, int | float | Decimal) or isinstance(instance, bool):
        return False
    try:
        return math.isfinite(instance)
    except OverflowError:  # A whole number no double can hold.
        return False


# A number assigned to a principal is the most it may do. A YAML .nan passes any
# minimum and maximum, and the api takes neither it nor .inf as a number. An action's
# test and its people go to the api as JSON, which has neither. Only these schemas:
# the other files refuse such a value in words of their own.
ASSIGNS_NUMBERS = {"service_accounts", "people", "action_test"}
_FiniteValidator = validators.extend(
    _Validator,
    type_checker=_Validator.TYPE_CHECKER.redefine("number", _finite_number),
)


class ProjectError(Exception):
    def __init__(
        self,
        message: str,
        *,
        field: str = "",
        value: str | float | None = None,
        suggestion: str | None = None,
    ) -> None:
        super().__init__(message)
        self.field, self.value, self.suggestion = field, value, suggestion


def as_refusal(
    error: Exception,
    field: str = "project",
    *,
    code: str = codes.PROJECT_UNUSABLE,
    exit_code: int = 2,
) -> RefusalError:
    if isinstance(error, RefusalError):
        return error
    inner = getattr(error, "refusal", None)
    if isinstance(inner, Refusal):
        return RefusalError([inner], exit_code=exit_code)
    return refuse(
        code,
        str(error) if isinstance(error, ProjectError) else "Invalid project input",
        field=(error.field or field) if isinstance(error, ProjectError) else field,
        value=error.value if isinstance(error, ProjectError) else type(error).__name__,
        suggestion=(error.suggestion if isinstance(error, ProjectError) else None)
        or f"Correct {field} using its project schema and rerun mb check.",
        exit_code=exit_code,
    )


@dataclass(frozen=True)
class WarehouseConfig:
    type: str
    settings: Mapping[str, object]


@dataclass(frozen=True)
class Schedule:
    job: str
    cron: str
    max_wait_seconds: int
    # The packages in pipelines/ this entry is for; empty means all of them.
    sources: tuple[str, ...] = ()


@dataclass(frozen=True)
class StackConfig:
    name: str
    format: int
    core: str
    warehouse: WarehouseConfig
    secrets_provider: str
    schedules: tuple[Schedule, ...]
    search_provider: str
    search_model: str
    checks_off: tuple[str, ...]
    # The keys stack.yml's brand: block sets, and only those: the defaults are
    # metrics_book.brand's, so a project with no block resolves to Metrics Book.
    brand: Mapping[str, object] = field(default_factory=dict)
    palette: str = DEFAULT_PALETTE
    report_previews: bool = True
    monitoring: Mapping[str, str] = field(default_factory=dict)
    notifications: Mapping[str, object] = field(default_factory=dict)
    source_repository: str | None = None
    publish_model_sql: bool = False
    publish_compiled_model_sql: bool = False
    publish_model_previews: bool = False
    model_previews: Mapping[str, tuple[str, ...]] = field(default_factory=dict)
    raw_previews: Mapping[str, tuple[str, ...]] = field(default_factory=dict)
    # stack.yml's sign_in.providers, in order; None when the block is absent,
    # and then every provider whose client is set is on.
    sign_in_providers: tuple[str, ...] | None = None
    sign_in_oidc_label: str | None = None
    # Chains people may start by hand in one UTC day, all of them together.
    manual_runs_per_day: int = 10
    # ask_in_search.provider, empty when the block is absent and Ask AI is off.
    ask_provider: str = ""


@dataclass(frozen=True)
class Project:
    root: Path
    stack: StackConfig
    syncs: tuple["SyncDefinition", ...] = ()


class ProjectLoader(yaml.SafeLoader):
    """YAML 1.2's core schema, as the api's parser reads it with the options in
    apps/api/src/access/project-access.ts.

    PyYAML follows YAML 1.1, where `off` is a boolean, `1_0` and `1:00` are
    numbers, and a date, a set and binary have tags of their own; here
    `off`, `1_0` and `1:00` are text and those tags are refused. Every key is
    the text it is written in, and is written once: PyYAML would keep the last
    of two. A merge key, which YAML 1.2 does not have, is refused, and so is an
    anchor defined twice, a %YAML directive past 1.1 and 1.2, and aliases that
    expand past the limit the api's parser has.
    """

    def __init__(self, stream: str) -> None:
        super().__init__(stream)
        self.children: dict[int, list[tuple[bool, yaml.Node]]] = {}
        self.uses: dict[int, list[int]] = {}

    def get_token(self) -> Any:
        scanner: Any = super()  # types-PyYAML leaves its parser methods untyped
        token = scanner.get_token()
        if (
            isinstance(token, yaml.tokens.DirectiveToken)
            and token.name == "YAML"
            and token.value not in ((1, 1), (1, 2))
        ):
            raise ParserError(
                problem="the %YAML directive names version 1.1 or 1.2",
                problem_mark=token.start_mark,
            )
        return token

    def compose_node(self, parent: yaml.Node | None, index: Any) -> yaml.Node | None:
        reader: Any = self
        event = reader.peek_event()
        is_alias = isinstance(event, yaml.events.AliasEvent)
        if not is_alias and event.anchor in self.anchors:
            raise ComposerError(
                problem="an anchor is defined once in a file, and this one is "
                "defined again",
                problem_mark=event.start_mark,
            )
        node = super().compose_node(parent, index)
        if node is not None and parent is not None:
            self.children.setdefault(id(parent), []).append((is_alias, node))
        if node is not None and is_alias:
            self._use(node, event.start_mark)
        return node

    def _use(self, node: yaml.Node, mark: yaml.Mark) -> None:
        """The api's count: each use of an anchor counts the values it holds, and
        its own definition counts as the first use, as the yaml package does."""
        used = self.uses.setdefault(id(node), [1, 0])
        used[0] += 1
        used[1] = used[1] or self._size(node)
        if used[0] * used[1] > ALIAS_LIMIT:
            raise ComposerError(
                problem=f"aliases stand for more than {ALIAS_LIMIT} values; "
                "write the repeated part out instead",
                problem_mark=mark,
            )

    def _size(self, node: yaml.Node) -> int:
        if not isinstance(node, yaml.CollectionNode):
            return 1
        return max(
            (
                self.uses[id(child)][0] * self.uses[id(child)][1]
                if is_alias
                else self._size(child)
                for is_alias, child in self.children.get(id(node), [])
            ),
            default=0,
        )

    def construct_mapping(
        self, node: yaml.MappingNode, deep: bool = False
    ) -> dict[Hashable, Any]:
        mapping: dict[Hashable, Any] = {}
        for key, value in node.value:
            problem = None
            if key.tag == MERGE:
                problem = "a merge key (<<) is not read; write the keys out instead"
            elif not isinstance(key, yaml.ScalarNode):
                problem = "a key is text, not a list or a mapping"
            elif key.value in mapping:
                problem = "a key is written once in a mapping, and this one is "
                problem += "written again"
            if problem:
                raise ConstructorError(problem=problem, problem_mark=key.start_mark)
            # Constructed, so a tag on a key is checked as one on a value is.
            self.construct_object(key)
            mapping[key.value] = self.construct_object(value, deep=deep)
        return mapping


def _core_scalar(
    rule: re.Pattern[str], read: Callable[[str], object]
) -> Callable[[ProjectLoader, yaml.ScalarNode], object]:
    """A constructor that refuses text its tag does not read, as in `!!int 1_0`."""

    def construct(loader: ProjectLoader, node: yaml.ScalarNode) -> object:
        text = loader.construct_scalar(node)
        if not rule.match(text):
            raise ConstructorError(
                problem=f"{node.tag} does not read this value",
                problem_mark=node.start_mark,
            )
        return read(text)

    return construct


ProjectLoader.yaml_implicit_resolvers = {}
ProjectLoader.yaml_constructors = {
    tag: yaml.SafeLoader.yaml_constructors[tag] for tag in (STR, SEQ, MAP, None)
}
for tag, (rule, first, read) in CORE.items():
    starts = [*first, ""] if tag == NULL else list(first)
    ProjectLoader.add_implicit_resolver(tag, rule, starts)
    ProjectLoader.add_constructor(tag, _core_scalar(rule, read))
ProjectLoader.add_implicit_resolver(MERGE, re.compile(r"<<\Z"), ["<"])


def load_database_project(start: Path | None = None) -> Project:
    root = find_root(start)
    refuse_retired_assignments(root)
    return load_project(root)


def refuse_retired_assignments(root: Path) -> None:
    from metrics_book.output import codes
    from metrics_book.output.refusal import refuse

    path = root / "access/assignments.yml"
    if path.exists() or path.is_symlink():
        raise refuse(
            codes.PROJECT_ASSIGNMENTS_RETIRED,
            "People's access is database state.",
            field="access/assignments.yml",
            value="present",
            suggestion=(
                "Delete access/assignments.yml and use mb access "
                "to manage people's access."
            ),
        )


def load_project(start: Path | None = None) -> Project:
    """Finds the project and checks every file of it the core reads.

    The project is the nearest directory upwards from start with a stack.yml.
    Without start it is PROJECT_ROOT when that is set (inside the images), and
    otherwise the nearest one upwards from the working directory. Each file is
    validated against its schema in the format stack.yml names; the first
    problem raises ProjectError naming the file, the key inside it and the
    problem.
    """
    root = find_root(start)
    from metrics_book.project.syncs import load_syncs

    syncs = load_syncs(root)
    stack = parse_stack(
        (root / STACK_FILE).read_text(newline=""),
        allow_missing_search=(root / "access/anonymous.yml").exists(),
    )
    for relative, schema in ACCESS_SCHEMA_BY_FILE.items():
        path = root / relative
        if path.is_file():
            document = parse_yaml(relative, path.read_text(newline=""))
            validate(relative, document, schema)
            if schema == "service_accounts":
                check_names_once(relative, [each["name"] for each in document])
                _check_ranges(relative, document)
    # Imported here: each of these modules imports this one.
    from metrics_book.project.policy_tags import load_policy_tags

    load_policy_tags(root)
    # Imported here: metrics_book.perf.budgets imports this module.
    from metrics_book.perf.budgets import load_budgets

    load_budgets(root)
    from metrics_book.project.warehouse_drops import load_drops

    load_drops(root)
    from metrics_book.project.writes import load_writes

    load_writes(root)
    from metrics_book.project.goals import load_goal_definitions

    load_goal_definitions(root)
    from metrics_book.project.pages import load_pages, load_shell

    load_shell(root)
    load_pages(root)
    from metrics_book.project.layouts import load_layouts

    load_layouts(root)
    from metrics_book.project.app_files import load_app_files

    load_app_files(root)
    from metrics_book.project.labels import load_labels

    load_labels(root)
    from metrics_book.project.domains import load_domains

    load_domains(root)
    for path in sorted((root / APPS).rglob(META_FILE)):
        relative = path.relative_to(root).as_posix()
        validate(
            relative, parse_yaml(relative, path.read_text(newline="")), "apps_meta"
        )
    for path in sorted((root / "semantic/areas").glob("*.yml")):
        relative = path.relative_to(root).as_posix()
        validate(relative, parse_yaml(relative, path.read_text(newline="")), "area")
    for path in sorted((root / TERMS).rglob("*.md")):
        relative = path.relative_to(root).as_posix()
        validate(relative, _frontmatter(relative, path.read_text()), "term")
    return Project(root, stack, syncs)


MAPPED = ipaddress.ip_network("::ffff:0:0/96")


def _check_ranges(relative: str, accounts: list[dict[str, Any]]) -> None:
    """What a schema cannot say: no range is inside or around ::ffff:0:0/96, which
    is all of IPv4 spelled in IPv6. The api's sentence, so mb and the api say it
    alike."""
    for index, account in enumerate(accounts):
        for entry, text in enumerate(account.get("source_cidrs", [])):
            network = ipaddress.ip_network(text, strict=False)
            if network.version == 6 and network.overlaps(MAPPED):
                raise ProjectError(
                    f"{relative}: [{index}].source_cidrs[{entry}]: "
                    "an IPv4-mapped IPv6 range (::ffff:) covers too much of the "
                    "internet; name the networks your caller uses, as IPv4 ranges",
                    field=f"{relative}:[{index}].source_cidrs[{entry}]",
                )


def check_names_once(
    relative: str,
    names: list[str],
    *,
    prefix: str = "",
    suggestion: str | None = None,
) -> None:
    """Refuse duplicate names at the list's schema location, given by prefix. For
    service accounts this is the api's sentence, so mb and the api say it alike."""
    for index, name in enumerate(names):
        if (first := names.index(name)) < index:
            fix = f"; {suggestion}" if suggestion else ""
            raise ProjectError(
                f"{relative}: {prefix}[{index}].name: "
                f"{prefix}[{first}] already declares this name{fix}",
                field=f"{relative}:{prefix}[{index}].name",
                value=names.count(name),
                suggestion=suggestion or "Give every item a distinct name.",
            )


def parse_stack(text: str, *, allow_missing_search: bool = False) -> StackConfig:
    """Reads the text of a stack.yml; raises ProjectError as load_project does."""
    document = parse_yaml(STACK_FILE, text)
    # The format decides which schemas apply, so it is read before them.
    found = document.get("format", FORMAT) if isinstance(document, dict) else FORMAT
    # bool is an int in Python, and 1.0 equals 1, so the type is asked for first.
    if type(found) is not int:
        raise ProjectError(
            f"{STACK_FILE}: format must be a whole number, like {FORMAT}",
            field=f"{STACK_FILE}:format",
        )
    if found != FORMAT:
        raise ProjectError(
            f"{STACK_FILE}: format is {json.dumps(found)}, and mb {__version__} "
            f"reads project format {FORMAT} only; "
            + (
                f"run mb upgrade {__version__}"
                if found < FORMAT
                else "install the mb release of the core version this project pins"
            ),
            field=f"{STACK_FILE}:format",
        )
    validate(STACK_FILE, document, "stack")
    warehouse = document["warehouse"]
    if "search" not in document and not allow_missing_search:
        raise ProjectError(
            "stack.yml: search is required unless access/anonymous.yml exists",
            field="stack.yml:search",
        )
    search = document.get("search", {"provider": "", "model": ""})
    sign_in = document.get("sign_in")
    if sign_in is not None and (
        "oidc_label" in sign_in and "oidc" not in sign_in["providers"]
    ):
        raise ProjectError(
            "stack.yml: sign_in.oidc_label names the OIDC button, but "
            "sign_in.providers does not declare oidc",
            field="stack.yml:sign_in.oidc_label",
            value=len(sign_in["oidc_label"]),
            suggestion="Add oidc to sign_in.providers, or remove sign_in.oidc_label.",
        )
    stack = StackConfig(
        name=document["name"],
        format=document["format"],
        core=document["core"],
        warehouse=WarehouseConfig(warehouse["type"], dict(warehouse["settings"])),
        secrets_provider=document["secrets"]["provider"],
        schedules=tuple(
            Schedule(
                entry["job"],
                entry["cron"],
                entry["max_wait_seconds"],
                tuple(entry.get("sources", ())),
            )
            for entry in document["schedules"]
        ),
        search_provider=search["provider"],
        search_model=search["model"],
        checks_off=tuple(document["checks"]["off"]),
        report_previews=document.get("reports", {}).get("previews", True),
        brand=dict(document.get("brand", {})),
        palette=document.get("palette", DEFAULT_PALETTE),
        monitoring=dict(document.get("monitoring", {})),
        notifications=dict(document.get("notifications", {})),
        source_repository=document.get("source_repository"),
        publish_model_sql=document.get("publish_model_sql", False),
        publish_compiled_model_sql=document.get("publish_compiled_model_sql", False),
        publish_model_previews=document.get("publish_model_previews", False),
        raw_previews={
            relation: tuple(columns)
            for relation, columns in document.get("raw_previews", {}).items()
        },
        model_previews={
            model: tuple(columns)
            for model, columns in document.get("model_previews", {}).items()
        },
        sign_in_providers=None if sign_in is None else tuple(sign_in["providers"]),
        sign_in_oidc_label=None if sign_in is None else sign_in.get("oidc_label"),
        manual_runs_per_day=document.get("manual_runs_per_day", 10),
        ask_provider=document.get("ask_in_search", {}).get("provider", ""),
    )

    from metrics_book.project.warehouse_spend import refuse_unbudgeted_schedule

    refuse_unbudgeted_schedule(stack)
    return stack


def validate(
    relative: str, document: object, schema: str, *, path: tuple[str, ...] = ()
) -> None:
    """Raises ProjectError for the most relevant way document breaks schema."""
    error = best_match(schema_errors(document, schema, path=path))
    if error is not None:
        instance = error.instance
        measured = instance if type(instance) is int else type(instance).__name__
        if isinstance(instance, str) and tuple(error.absolute_path) == (
            "monitoring",
            "external_check_url",
        ):
            measured = len(instance)
        raise ProjectError(
            describe(error, relative),
            field=f"{relative}:{_location(error.absolute_path)}",
            value=measured,
            suggestion=error.schema.get("suggestion")
            or "Use a value satisfying the reported schema rule.",
        )


def schema_errors(
    document: object, schema: str, *, path: tuple[str, ...] = ()
) -> list[ValidationError]:
    """Every way document breaks schema; `absolute_path` is the way into the
    document and `describe` the sentence."""
    validator = _validator(schema)
    definition = validator.schema
    for key in path:
        definition = definition[key]
    if path:
        validator = validator.evolve(schema=definition)
    return [say_not_built(schema, e) for e in validator.iter_errors(document)]


@cache
def _validator(schema: str) -> Draft202012Validator:
    path = resources.files("metrics_book") / "schemas" / f"{schema}.schema.json"
    kind = _FiniteValidator if schema in ASSIGNS_NUMBERS else _Validator
    return kind(json.loads(path.read_text()))


def describe(error: ValidationError, file: str = "") -> str:
    """One sentence: the file if given, the key inside it, and the rule broken.

    A schema may say the rule in words: `patternErrorMessage` when its
    pattern fails and `errorMessage` otherwise, the keywords VS Code's YAML
    and JSON support reads, so an editor shows the same sentence. A schema's
    `suggestion` supplies an action that fixes the refusal. Never a
    value from the file, which may be a person's address: jsonschema's own
    messages quote it, so every other rule is said in words of ours.
    """
    path = list(error.absolute_path)
    if error.validator == "additionalProperties":
        # A key named like one is shown; anything else may be a value in its place.
        known = error.schema.get("properties", {})
        key = next(key for key in error.instance if key not in known)
        path += [key] if isinstance(key, str) and IDENTIFIER.fullmatch(key) else []
    where = ": ".join(part for part in (file, _location(path)) if part)
    said = _sentence(error)
    if suggestion := error.schema.get("suggestion"):
        said += f"; {suggestion}"
    return f"{where}: {said}" if where else said


def _sentence(error: ValidationError) -> str:
    rule: Any = error.validator_value
    if error.validator == "pattern" and "patternErrorMessage" in error.schema:
        return str(error.schema["patternErrorMessage"])
    if "errorMessage" in error.schema:
        return str(error.schema["errorMessage"])
    match error.validator:
        # These two name only the schema's keys.
        case "required" | "dependentRequired":
            return str(error.message)
        case "additionalProperties":
            return "unknown key"
        case "type":
            kinds = [rule] if isinstance(rule, str) else rule
            return "must be " + " or ".join(KINDS[kind] for kind in kinds)
        case "enum":
            return "must be one of " + ", ".join(json.dumps(each) for each in rule)
        case "const":
            return f"must be {json.dumps(rule)}"
        case "minItems" | "minLength" if rule == 1:
            return "must not be empty"
        case "minItems":
            return f"must list {rule} items or more"
        case "minLength":
            return f"must be {rule} characters or more"
        case "minimum":
            return f"must be at least {rule}"
        case "maximum":
            return f"must be at most {rule}"
        case "maxProperties":
            return f"must have {rule} keys or fewer"
        case "uniqueItems":
            return "must list each item once"
        case "pattern":
            return f"must match {rule}"
    return f"breaks the schema's {error.validator} rule"


def _location(path: Iterable[object]) -> str:
    """A key path as it reads in the file's terms: `schedules[0].cron`."""
    location = ""
    for part in path:
        if isinstance(part, int):
            location += f"[{part}]"
        elif IDENTIFIER.fullmatch(str(part)):
            location += f".{part}" if location else str(part)
        else:
            location += f"[{json.dumps(part)}]"
    return location


def find_root(start: Path | None = None) -> Path:
    """Find the nearest project root, respecting PROJECT_ROOT without a start."""
    if start is None and (environment_root := os.environ.get("PROJECT_ROOT")):
        root = Path(environment_root).resolve()
        if not (root / STACK_FILE).is_file():
            raise ProjectError(f"PROJECT_ROOT is {root}, which has no {STACK_FILE}")
        return root
    origin = (start or Path.cwd()).resolve()
    for directory in (origin, *origin.parents):
        if (directory / STACK_FILE).is_file():
            return directory
    raise ProjectError(
        f"no {STACK_FILE} in {origin} or any folder above it; "
        "make a project with mb init"
    )


def parse_yaml(relative: str, text: str) -> Any:
    """text as the strict loader reads it. Read the file with newline="" so a lone
    CR is seen. A refusal is a ProjectError that names relative and a line."""
    if text.startswith("\ufeff"):
        raise ProjectError(
            f"{relative}: line 1: starts with a byte order mark; save the file "
            "as UTF-8 without one"
        )
    if lone := re.search(r"\r(?!\n)", text):
        raise ProjectError(
            f"{relative}: line {text.count(chr(10), 0, lone.start()) + 1}: a line "
            "ends with \\n or \\r\\n, never a lone \\r"
        )
    try:
        return yaml.load(text, Loader=ProjectLoader)
    except yaml.MarkedYAMLError as error:
        mark = error.problem_mark
        where = f"{relative}: line {mark.line + 1}" if mark else relative
        raise ProjectError(f"{where}: {error.problem}") from error
    except yaml.YAMLError as error:
        raise ProjectError(f"{relative}: {error}") from error
    except (RecursionError, ValueError) as error:
        raise ProjectError(f"{relative}: YAML exceeds parser limits") from error


def _frontmatter(relative: str, text: str) -> Any:
    lines = text.splitlines()
    if not lines or lines[0] != "---":
        raise ProjectError(
            f"{relative}: has no frontmatter; a term file starts with a line "
            "of ---, then its name and owner, then --- again"
        )
    try:
        end = lines.index("---", 1)
    except ValueError:
        raise ProjectError(f"{relative}: its frontmatter has no closing ---") from None
    # The opening --- stays as an empty line, so a YAML error names the line
    # it is on in the file.
    return parse_yaml(relative, "\n" + "\n".join(lines[1:end]))
