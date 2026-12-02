"""What `mb check` and the api build both refuse from a dbt manifest: a dataset
that exposes another domain's restricted model, a dataset model that resolves
to no node, and a model that reads a restricted relation by its literal name
(docs/specs/2026-11-29-access-by-domain.md, decisions 3 and 5).

With a restricted domain declared, it also refuses a relation a model's compiled
SQL reads that is no node, and every AML `@sql` fragment of a served model or
dataset that reads another domain's restricted relation or a relation that is no
node (`domains.unresolved_relation`). anfra runs the fragment inside the
dataset's queries, so the dataset serves what it reads.

Both also refuse what would open a restricted dataset without the check: own
policies that cannot enforce a restricted domain and a retired sensitivity tag.

The build also refuses what only the manifest shows: a domain a package or a
rendered config names that `access/domains.yml` does not declare, and a model
whose domain is in `meta` rather than `group`. `mb check` reads those from the
files (`project.domain_uses`).

One function decides each, so the build fails on exactly what `mb check`
refuses, even when `mb check` was skipped.
"""

import re
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

from metrics_book.output import codes
from metrics_book.project import ProjectError, parse_yaml
from metrics_book.project.domain_uses import dataset_domains, dataset_marts
from metrics_book.project.domains import Domain, tag_domains
from metrics_book.project.labels import is_label_tag
from metrics_book.project.model_domains import (
    Exposure,
    Manifest,
    declared_domains,
    literal_restricted_reads,
    manifest_dialect,
    misplaced_domains,
    resolve_table,
    restricted_by_node,
    restricted_exposed,
    restricted_names,
    unresolved_reads,
    without_jinja,
)
from metrics_book.project.sql_reads import (
    HARMLESS_TABLE_FUNCTIONS,
    READS_PATH,
    RUNS_SQL,
    SqlRead,
    sql_reads,
)
from metrics_book.semantic_rules.aml import AmlBlock, tokenize
from metrics_book.semantic_rules.rules import is_sensitivity_tag

DOMAINS_FILE = "access/domains.yml"
POLICIES = "access/policies"
READERS = "dataset_readers.yaml"
DOMAIN_POLICY = "domain.yaml"
POLICIES_SUGGESTION = (
    "Run mb access policies sync --dry-run to see the core's current policies "
    "against this project's and the shipped files it would replace, carry any "
    "rule of the project's own into a file of its own, then run mb access "
    "policies sync with --overwrite <file> for each replaced file; domain.yaml "
    "is where a project widens who opens a domain."
)
# What each shipped reader rule's condition must test before a restricted domain
# closes anything: a project's own copy that lacks one keeps reading tags.
READER_CONDITIONS = {
    "open_reader": ("R.attr.declared == true", "R.attr.restricted == false"),
    "domain_reader": ("R.attr.declared == true",),
}


@dataclass(frozen=True)
class Problem:
    code: str
    file: str
    field: str
    value: object
    rule: str
    suggestion: str


def _file_of(blocks: tuple[AmlBlock, ...], kind: str, name: str) -> str | None:
    return next(
        (
            block.path.as_posix()
            for block in blocks
            if block.kind == kind and block.name == name
        ),
        None,
    )


def _exposed(each: Exposure, blocks: tuple[AmlBlock, ...]) -> Problem:
    other = ", ".join(each.restricted)
    if len(each.restricted) == 1:
        suggestion = (
            f"Move dataset {each.dataset} into {other}: give it "
            f"@tag('domain:{other}'), or remove the dependency of {each.model} on "
            f"{other}."
        )
    else:
        suggestion = (
            f"No single domain passes for dataset {each.dataset}: {each.model} is "
            f"built on {other}. Remove its dependency on all but one of them, then "
            "move the dataset into that one."
        )
    return Problem(
        codes.DOMAINS_RESTRICTED_EXPOSED,
        _file_of(blocks, "dataset", each.dataset) or DOMAINS_FILE,
        f"dataset {each.dataset}:models",
        each.model,
        f"dataset {each.dataset} exposes {each.model}, which is built on the "
        f"restricted domain {other}",
        suggestion,
    )


def _unresolved(each: Exposure, blocks: tuple[AmlBlock, ...]) -> Problem:
    model_file = _file_of(blocks, "model", each.model)
    if model_file is None:
        what = "names no model a semantic/ file declares"
        suggestion = (
            f"Declare Model {each.model} in semantic/ with a table_name, or remove "
            f"it from dataset {each.dataset}'s models."
        )
    elif each.table_name is None:
        what = "has no table_name, so what it reads cannot be resolved"
        suggestion = (
            f"Build model {each.model}'s query as a dbt model in a marts/ folder "
            f"and set table_name: 'marts.<that model>' on Model {each.model}."
        )
    else:
        what = (
            f"has the table_name {each.table_name!r}, which names no dbt model or "
            "dbt source table"
        )
        suggestion = (
            f"Set Model {each.model}'s table_name to 'marts.<dbt model or alias>', "
            "or to '<schema>.<table>' of a table its dbt source declares."
        )
    return Problem(
        codes.DOMAINS_UNRESOLVED_MODEL,
        model_file or _file_of(blocks, "dataset", each.dataset) or DOMAINS_FILE,
        f"dataset {each.dataset}:models:{each.model}",
        each.table_name,
        f"model {each.model} in dataset {each.dataset} {what}; it counts as built "
        f"on every restricted domain ({', '.join(each.restricted)})",
        suggestion,
    )


def exposure_problems(
    manifest: Manifest,
    restricted: set[str],
    blocks: tuple[AmlBlock, ...],
    root: Path | None = None,
) -> list[Problem]:
    """The exposures, unresolved dataset models and literal restricted reads."""
    nodes = restricted_by_node(manifest, restricted)
    marts = dataset_marts(blocks)
    datasets = {
        dataset: (tags[0] if len(tags) == 1 else None, marts.get(dataset, []))
        for dataset, tags in dataset_domains(blocks).items()
    }
    found = [
        _exposed(each, blocks) if each.resolved else _unresolved(each, blocks)
        for each in restricted_exposed(datasets, manifest, nodes)
    ]
    for read in literal_restricted_reads(manifest, nodes):
        found.append(
            Problem(
                codes.DOMAINS_LITERAL_RESTRICTED_READ,
                f"transform/{read.file}" if read.file else DOMAINS_FILE,
                read.reader,
                read.relation,
                f"{read.reader} reads {read.relation} by name, which dbt records "
                f"no dependency for, so the restricted domain "
                f"{', '.join(read.restricted)} of {read.target} would not travel to it",
                f"Read it through {read.reference} instead of its literal name.",
            )
        )
    if restricted:
        found.extend(_unresolved_compiled(manifest))
        found.extend(_fragment_problems(manifest, nodes, blocks, datasets, root))
    return found


_HARMLESS = ", ".join(sorted(HARMLESS_TABLE_FUNCTIONS))


def _why(refused: str) -> str:
    """Why a function is refused, for a refusal's rule."""
    if refused == RUNS_SQL:
        return "runs SQL or reads a table named in a string"
    if refused == READS_PATH:
        return "reads a file by its path"
    return f"is a table function other than {_HARMLESS}"


def _unresolved_compiled(manifest: Manifest) -> list[Problem]:
    """A project model's compiled SQL reads a relation that is no node: what it
    carries cannot be known, so it is refused rather than counted open."""
    found = []
    for read in unresolved_reads(manifest):
        file = f"transform/{read.file}" if read.file else DOMAINS_FILE
        if read.relation is None:
            found.append(
                Problem(
                    codes.DOMAINS_UNRESOLVED_RELATION,
                    file,
                    f"{read.node}:compiled_code",
                    "unparsed",
                    f"{read.node}'s compiled SQL does not parse, so the relations "
                    "it reads and their restricted domains cannot be known",
                    f"Rewrite {read.node} in plain SQL of the project's warehouse "
                    "that reads each relation through ref() or source().",
                )
            )
            continue
        if read.refused is not None:
            found.append(
                Problem(
                    codes.DOMAINS_UNRESOLVED_RELATION,
                    file,
                    f"{read.node}:compiled_code",
                    read.relation,
                    f"{read.node}'s compiled SQL calls {read.relation}, which "
                    f"{_why(read.refused)}, so the relations it reads and their "
                    "restricted domains cannot be known",
                    f"Remove {read.relation} from {read.node}: read each relation "
                    "through {{ ref('<model>') }} or {{ source('<source>', "
                    f"'<table>') }}}}; {_HARMLESS} read no relation.",
                )
            )
            continue
        found.append(
            Problem(
                codes.DOMAINS_UNRESOLVED_RELATION,
                file,
                f"{read.node}:compiled_code",
                read.relation,
                f"{read.node}'s compiled SQL reads {read.relation}, which is no dbt "
                "model, seed, snapshot or source table, so its restricted domains "
                "cannot be known",
                f"Read {read.relation} in {read.node} through {{{{ ref('<model>') }}}}"
                " or {{ source('<source>', '<table>') }}, declaring the table in a "
                "dbt source if it is raw.",
            )
        )
    return found


# What anfra substitutes into an @sql fragment: a column of the model's own
# source or another field, never a relation.
PLACEHOLDER = re.compile(r"\{\{.*?\}\}", re.S)
FIELD = "__mb_field"


def _fragments(block: AmlBlock) -> list[str]:
    """The body of every `@sql` heredoc inside a block, in file order."""
    text = block.path.read_text()
    return [
        token.text
        for token in tokenize(text, block.path)
        if token.kind == "heredoc"
        and block.start_line <= token.line <= block.end_line
        and text.startswith("@sql", token.offset)
    ]


def fragment_reads(body: str, dialect: str | None) -> list[SqlRead] | None:
    """What an `@sql` fragment reads, as `sql_reads` gives it, or None when it
    parses neither as an expression nor as a query."""
    sql = PLACEHOLDER.sub(f" {FIELD} ", body)
    for candidate in (f"SELECT {sql}", sql):
        found = sql_reads(candidate, dialect)
        if found is not None:
            return [each for each in found if each.name != FIELD]
    return None


def _fragment_problems(
    manifest: Manifest,
    nodes: Mapping[str, Sequence[str]],
    blocks: tuple[AmlBlock, ...],
    datasets: Mapping[str, tuple[str | None, object]],
    root: Path | None,
) -> list[Problem]:
    """Every `@sql` fragment of a dataset, or of a model a dataset exposes, that
    reads another domain's restricted model or table (`restricted_exposed`), or
    a relation that is no node (`unresolved_relation`). anfra runs the fragment
    inside the dataset's queries, so it serves what it reads."""
    dialect = manifest_dialect(manifest)
    names = restricted_names(manifest, nodes, served=True)
    found = []
    for block in blocks:
        served = _served_by(blocks, block)
        if not served:
            continue
        relative = _relative(root, block.path) if root else block.path.as_posix()
        field = f"{relative}:{block.kind} {block.name}:@sql"
        for body in _fragments(block):
            relations = fragment_reads(body, dialect)
            if relations is None:
                found.append(
                    Problem(
                        codes.DOMAINS_UNRESOLVED_RELATION,
                        relative,
                        field,
                        body.strip()[:200],
                        f"an @sql fragment of {block.kind} {block.name} does not "
                        "parse, so what it reads cannot be known",
                        "Write the fragment as a SQL expression over "
                        "{{ #SOURCE.<column> }} and fields, or build the query as "
                        "a dbt model and point a Model's table_name at it.",
                    )
                )
                continue
            text = without_jinja(PLACEHOLDER.sub(" ", body))
            literal = [
                (match.group(0), each.restricted)
                for each in names
                if (match := each.pattern.search(text))
            ]
            exposed: list[tuple[str, str, list[str]]] = []
            for read in relations:
                if read.function is not None:
                    if read.refused is not None:
                        found.append(
                            Problem(
                                codes.DOMAINS_UNRESOLVED_RELATION,
                                relative,
                                field,
                                read.spelling,
                                f"an @sql fragment of {block.kind} {block.name} "
                                f"calls {read.spelling}, which {_why(read.refused)}, "
                                "so what it reads cannot be known",
                                f"Remove {read.spelling} from the fragment: read only "
                                "{{ #SOURCE.<column> }} and fields, or build the "
                                "query as a dbt model and point a Model's "
                                "table_name at it.",
                            )
                        )
                    continue
                spelling, schema, name = read.spelling, read.schema, read.name
                targets = resolve_table(manifest, f"{schema}.{name}") if schema else []
                if not targets:
                    found.append(
                        Problem(
                            codes.DOMAINS_UNRESOLVED_RELATION,
                            relative,
                            field,
                            spelling,
                            f"an @sql fragment of {block.kind} {block.name} reads "
                            f"{spelling}, which is no dbt model, seed, snapshot or "
                            "source table, so its restricted domains cannot be known",
                            f"Remove {spelling} from the fragment: read only "
                            "{{ #SOURCE.<column> }} and fields, or build the query "
                            "as a dbt model and point a Model's table_name at it.",
                        )
                    )
                    continue
                carried = sorted({e for key in targets for e in nodes.get(key, ())})
                exposed.append((spelling, "reads", carried))
            # A restricted name anywhere in the text, a string literal included:
            # a function the parser cannot follow may read it.
            exposed.extend(
                (spelling, "names", list(each)) for spelling, each in literal
            )
            flagged: set[str] = set()
            for spelling, verb, carried in exposed:
                for dataset in served:
                    domain = datasets.get(dataset.name, (None, ()))[0]
                    other = [each for each in carried if each != domain]
                    if not other or (verb == "names" and dataset.name in flagged):
                        continue
                    flagged.add(dataset.name)
                    found.append(
                        Problem(
                            codes.DOMAINS_RESTRICTED_EXPOSED,
                            relative,
                            field,
                            spelling,
                            f"dataset {dataset.name} serves an @sql fragment of "
                            f"{block.kind} {block.name} that {verb} {spelling}, "
                            f"which is built on the restricted domain "
                            f"{', '.join(other)}",
                            f"Remove {spelling} from the fragment, or move dataset "
                            f"{dataset.name} into {other[0]}: give it "
                            f"@tag('domain:{other[0]}').",
                        )
                    )
    return list(dict.fromkeys(found))


def declaration_problems(
    manifest: Manifest, declared: Mapping[str, object]
) -> list[Problem]:
    """A node's domain no domains.yml declares, and a model's `meta` domain."""
    found = [
        Problem(
            codes.DOMAINS_UNDECLARED,
            DOMAINS_FILE,
            f"{node}:{where}",
            domain,
            f"{node} names the domain {domain}, which {DOMAINS_FILE} does not declare",
            f"Declare {domain} in {DOMAINS_FILE}, or name a declared domain.",
        )
        for node, domain, where in declared_domains(manifest)
        if domain not in declared
    ]
    found.extend(
        Problem(
            codes.DOMAINS_MISPLACED,
            DOMAINS_FILE,
            f"{node}:meta.domain",
            domain,
            f"{node} names a domain in meta; a model, seed or snapshot takes its "
            "domain from its dbt group alone",
            f"Remove meta.domain and set +group: {domain} on its folder in "
            "dbt_project.yml.",
        )
        for node, domain in misplaced_domains(manifest)
    )
    return found


def _expressions(condition: object) -> Iterator[str]:
    """Every `expr` string in a Cerbos condition, at any depth, spaces collapsed."""
    if isinstance(condition, Mapping):
        for key, value in condition.items():
            if key == "expr" and isinstance(value, str):
                yield " ".join(value.split())
            else:
                yield from _expressions(value)
    elif isinstance(condition, list):
        for each in condition:
            yield from _expressions(each)


def _read_policy(path: Path, relative: str) -> object:
    if path.is_symlink() or not path.is_file():
        return None
    try:
        return parse_yaml(relative, path.read_text(newline=""))
    except (ProjectError, OSError, UnicodeDecodeError):
        return None


def _reader_gaps(document: object) -> list[str]:
    roles = document.get("derivedRoles") if isinstance(document, Mapping) else None
    found = roles.get("definitions") if isinstance(roles, Mapping) else None
    rules = {
        each.get("name"): list(_expressions(each.get("condition")))
        for each in (found if isinstance(found, list) else [])
        if isinstance(each, Mapping)
    }
    return [
        f"{READERS} {name}: {wanted}"
        for name, conditions in READER_CONDITIONS.items()
        for wanted in conditions
        if not any(wanted in expression for expression in rules.get(name, []))
    ]


def _domain_policy_gaps(document: object) -> list[str]:
    policy = document.get("resourcePolicy") if isinstance(document, Mapping) else None
    rules = policy.get("rules") if isinstance(policy, Mapping) else None
    opens = (
        isinstance(policy, Mapping)
        and policy.get("resource") == "domain"
        and any(
            isinstance(rule, Mapping)
            and isinstance(rule.get("actions"), list)
            and "open" in rule["actions"]
            for rule in (rules if isinstance(rules, list) else [])
        )
    )
    return [] if opens else [f"{DOMAIN_POLICY} resource domain: open"]


def policies_problems(root: Path, restricted: Sequence[str]) -> list[Problem]:
    """A restricted domain the project's own copy of the policies cannot enforce.

    `mb init` copies the policies and the project owns them, so an older project
    keeps reader rules that ignore `restricted`. The YAML is parsed, and each
    reader rule's condition must test `declared` and `restricted`: text in a
    comment or another rule does not count. `mb check` and the api build both
    refuse it, so a skipped check cannot open a restricted domain."""
    if not restricted:
        return []
    folder = root / POLICIES
    missing = [
        *_reader_gaps(_read_policy(folder / READERS, f"{POLICIES}/{READERS}")),
        *_domain_policy_gaps(
            _read_policy(folder / DOMAIN_POLICY, f"{POLICIES}/{DOMAIN_POLICY}")
        ),
    ]
    if not missing:
        return []
    return [
        Problem(
            codes.DOMAINS_POLICIES_OUTDATED,
            POLICIES,
            POLICIES,
            missing,
            f"{DOMAINS_FILE} declares {', '.join(restricted)} restricted, but "
            f"{POLICIES} lacks the domain resource or the reader rules on declared "
            "and restricted, so nothing would close it",
            POLICIES_SUGGESTION,
        )
    ]


def _served_by(blocks: tuple[AmlBlock, ...], block: AmlBlock) -> list[AmlBlock]:
    """The datasets a block's tags reach: itself, or each dataset exposing it."""
    if block.kind == "dataset":
        return [block]
    return [
        each for each in blocks if each.kind == "dataset" and block.name in each.models
    ]


def _retired_suggestion(
    tag: str,
    datasets: list[AmlBlock],
    domains: Mapping[str, Domain],
    enforced: bool,
) -> str:
    steps = [f"Remove @tag('{tag}')."]
    before = len(steps)
    for dataset in datasets:
        found = tag_domains(dataset.tags)
        if len(found) != 1 or found[0] not in domains:
            steps.append(
                f"To keep dataset {dataset.name} from viewer, give it one "
                f"@tag('domain:<name>') naming a domain {DOMAINS_FILE} declares "
                "with restricted: true."
            )
        elif not domains[found[0]].restricted:
            steps.append(
                f"To keep dataset {dataset.name} from viewer, also set "
                f"restricted: true on {found[0]} in {DOMAINS_FILE}."
            )
    if len(steps) > before and not enforced:
        steps.append(
            "Then run mb access policies sync, since this project's policies "
            "cannot enforce a restricted domain yet."
        )
    return " ".join(steps)


def _relative(root: Path, path: Path) -> str:
    return (
        path.relative_to(root).as_posix()
        if path.is_relative_to(root)
        else path.as_posix()
    )


def retired_tag_problems(
    root: Path, blocks: tuple[AmlBlock, ...], domains: Mapping[str, Domain]
) -> list[Problem]:
    """Every sensitivity tag on a block or field: access by domain retired them,
    and a restricted domain closes a dataset instead. The old policies closed on
    the tag and the current ones ignore it, so `mb check` and the api build both
    refuse it: a dataset never opens silently once the policies are synced."""
    found = []
    enforced = not policies_problems(root, ["any"])
    for block in blocks:
        relative = _relative(root, block.path)
        items: list[tuple[str, str, tuple[str, ...]]] = [
            (block.kind, block.name, block.tags)
        ]
        items += [(field.kind, field.name, field.tags) for field in block.fields]
        for kind, name, tags in items:
            for tag in tags:
                if is_label_tag(tag) or not is_sensitivity_tag(tag):
                    continue
                found.append(
                    Problem(
                        codes.ACCESS_SENSITIVITY_TAG_RETIRED,
                        relative,
                        f"{relative}:{kind} {name}:tags",
                        tag,
                        f"{kind} {name} has the tag {tag!r}; sensitivity tags "
                        "decide nothing since access is decided by domain",
                        _retired_suggestion(
                            tag, _served_by(blocks, block), domains, enforced
                        ),
                    )
                )
    return found
