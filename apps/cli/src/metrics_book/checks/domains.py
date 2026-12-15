"""Refuse a domain a project does not declare, a dataset and metric that disagree on
one, a restricted domain exposed to another, a stale dbt `_groups.yml`, a project
whose own policies cannot enforce a restricted domain, and the retired
sensitivity tag (docs/specs/2026-11-29-access-by-domain.md, decisions 3 and 4).

A term's domain only says which folder the catalog lists it in. It is checked
here so that one list of names serves the metrics and the terms.

The groups check is its own check so the checks that run dbt parse can wait for
it: dbt's own error on an undefined group must never come first.

What only the manifest shows, a dataset exposing another domain's restricted
model, a dataset model that resolves to no node and a model reading a restricted
relation by name or through compiled SQL dbt records no edge for, is decided by
`project.domain_exposure`, which the api build runs too. The manifest comes from
an offline `dbt compile`, so each model carries the SQL it reads. When a
restricted domain is declared and dbt cannot compile the project, the check
fails with `domains.manifest_unavailable`; it never skips. The check is
required: `stack.yml` cannot turn it off.

Domain changes against the merge base are listed as `domains.changed` findings,
which never fail the check: each dataset and metric by name, each dbt node by its
effective domain from the manifest, folder `+group` included.
"""

import argparse
import json
import subprocess
import sys
import tempfile
from collections.abc import Mapping
from pathlib import Path

from metrics_book.checks.files import project_root
from metrics_book.checks.registry import Check, register
from metrics_book.checks.tools import words
from metrics_book.output import codes
from metrics_book.project import ProjectError
from metrics_book.project.domain_exposure import (
    Problem,
    exposure_problems,
    policies_problems,
    retired_tag_problems,
)
from metrics_book.project.domain_uses import (
    MISPLACED,
    Use,
    aml_blocks,
    aml_uses,
    dataset_domains,
    domain_uses,
    metric_datasets,
    term_uses,
)
from metrics_book.project.domains import (
    DBT_PROJECT,
    FILE,
    first_segment,
    load_domains,
    nearest_domain,
    read_groups,
    wanted_groups,
)
from metrics_book.project.model_domains import Manifest, effective_domains
from metrics_book.semantic_roots import TERMS_FOLDER
from metrics_book.semantic_rules.aml import AmlBlock, AmlReadError

GROUPS_CHECK = "domains_groups"
READS = ("semantic", "transform", "access", "terms")


class ManifestUnavailableError(Exception):
    """dbt could not parse the project, so the manifest checks cannot run."""


class ChangesUnavailableError(Exception):
    """The merge base's tree or an AML file could not be read, so domain changes
    cannot be listed; the check says so rather than list none."""


def _finding(
    root: Path,
    relative: str,
    code: str,
    field: str,
    value: object,
    rule: str,
    suggestion: str,
) -> dict[str, object]:
    return {
        "file": str(root / relative),
        "line": 0,
        "what": rule,
        "code": code,
        "field": field,
        "value": value,
        "rule": rule,
        "suggestion": suggestion,
    }


def suggestion_for(domain: str, declared: list[str]) -> str:
    """The nearest declared domain, or the domains.yml entry that would declare it."""
    if near := nearest_domain(domain, declared):
        return f"Use {near}, the nearest declared domain."
    return (
        f"Declare it in {FILE}: domains: {{{first_segment(domain)}: {{owner: "
        "<email>}}, or use a declared domain."
    )


def _invalid(root: Path, error: ProjectError) -> dict[str, object]:
    return _finding(
        root,
        FILE,
        codes.DOMAINS_INVALID,
        error.field or FILE,
        error.value,
        str(error),
        error.suggestion or "Give each domain an owner under domains:.",
    )


def groups_findings(root: Path) -> list[dict[str, object]]:
    """The `_groups.yml` beside the models differs from what domains.yml declares.

    A project with no dbt project, or with no domain and no groups, has nothing
    to compare (`wanted_groups`, which `mb domains sync` decides by too)."""
    try:
        domains = load_domains(root)
    except ProjectError as error:
        return [_invalid(root, error)]
    if not (root / DBT_PROJECT).is_file():
        return []
    relative, found, problem = read_groups(root)
    if problem is not None:
        return [
            _finding(
                root,
                relative,
                codes.DOMAINS_GROUPS_STALE,
                relative,
                problem,
                f"{relative} must be a plain file inside transform/, not a "
                "symbolic link or a path that leaves it",
                "Delete it, keep model-paths inside transform/, and run "
                "mb domains sync to write it.",
            )
        ]
    wanted = wanted_groups(domains, found)
    if wanted is None or found == wanted:
        return []
    return [
        _finding(
            root,
            relative,
            codes.DOMAINS_GROUPS_STALE,
            relative,
            "missing" if found is None else "differs",
            f"{relative} holds one dbt group per domain in {FILE}, with its owner",
            "Run mb domains sync to write it.",
        )
    ]


def _problem(root: Path, problem: Problem) -> dict[str, object]:
    return _finding(
        root,
        problem.file,
        problem.code,
        problem.field,
        problem.value,
        problem.rule,
        problem.suggestion,
    )


def check_root(root: Path, manifest: Manifest | None = None) -> list[dict[str, object]]:
    """Every domain refusal for the project at root. The manifest is dbt's, for the
    checks only it can decide; `main` always passes one when a restricted domain
    is declared, and fails the check when it cannot."""
    try:
        domains = load_domains(root)
    except ProjectError as error:
        return [_invalid(root, error)]
    names = sorted(domains)
    findings = [
        _problem(root, each)
        for each in policies_problems(
            root, [name for name in names if domains[name].restricted]
        )
    ]
    try:
        blocks = aml_blocks(root)
    except AmlReadError:
        # The semantic check reports a file that does not read.
        blocks = ()
    findings.extend(
        _problem(root, each) for each in retired_tag_problems(root, blocks, domains)
    )
    for use in domain_uses(root, blocks):
        if use.kind == MISPLACED:
            findings.append(_misplaced(root, use))
        elif _declared_part(use) not in domains:
            findings.append(_undeclared(root, use, names))
    try:
        terms = term_uses(root, blocks)
    except AmlReadError as error:
        # Reported here: a changed link to a folder does not select the semantic check.
        terms = []
        findings.append(_linked_terms(root, error))
    findings.extend(
        _undeclared(root, use, names)
        for use in terms
        if first_segment(use.domain) not in domains
    )
    declared = dataset_domains(blocks)
    for dataset, tags in declared.items():
        if len(tags) != 1:
            findings.append(
                _finding(
                    root,
                    _file_of(blocks, dataset),
                    codes.DOMAINS_DATASET_MISSING,
                    f"dataset {dataset}:tags",
                    tags,
                    f"dataset {dataset} needs exactly one domain: tag; it has "
                    f"{len(tags)}",
                    _dataset_suggestion(dataset, tags, names),
                )
            )
    findings.extend(_mismatches(root, blocks, declared))
    if manifest is not None:
        restricted = {name for name, each in domains.items() if each.restricted}
        findings.extend(
            _problem(root, each)
            for each in exposure_problems(manifest, restricted, blocks, root)
        )
    return findings


def _declared_part(use: Use) -> str:
    """What must be declared: a metric's first segment; anything else in full, so
    a dataset's `domain:people.hr` is not taken for `people`."""
    return first_segment(use.domain) if use.kind == "metric" else use.domain


def _dataset_suggestion(dataset: str, tags: list[str], names: list[str]) -> str:
    near = next(
        (found for tag in tags if (found := nearest_domain(tag, names))), None
    ) or (names[0] if len(names) == 1 else None)
    if near is not None:
        return (
            f"Give dataset {dataset} the one tag @tag('domain:{near}') and remove "
            "any other domain: tag."
        )
    if names:
        return (
            f"Give dataset {dataset} one tag @tag('domain:<name>'), with <name> one "
            f"of {', '.join(names)}."
        )
    return (
        f"Declare a domain in {FILE}: domains: {{{dataset}: {{owner: <email>}}}}, "
        f"then give dataset {dataset} the tag @tag('domain:{dataset}')."
    )


def _file_of(blocks: tuple[AmlBlock, ...], dataset: str) -> str:
    return next(
        (
            block.path.as_posix()
            for block in blocks
            if block.kind == "dataset" and block.name == dataset
        ),
        FILE,
    )


def _undeclared(root: Path, use: Use, names: list[str]) -> dict[str, object]:
    return _finding(
        root,
        use.file,
        codes.DOMAINS_UNDECLARED,
        f"{use.file}:{use.field}",
        use.domain,
        f"{use.kind} {use.name} names the domain {use.domain}, which {FILE} does "
        "not declare",
        suggestion_for(use.domain, names),
    )


def _linked_terms(root: Path, error: AmlReadError) -> dict[str, object]:
    found = _finding(
        root,
        TERMS_FOLDER,
        codes.SEMANTIC_FILE_LINKED,
        TERMS_FOLDER,
        str(error),
        f"Every folder in {TERMS_FOLDER}/ is a real folder: nothing reads the terms "
        "behind a link",
        "Replace the linked folder with a real one that holds its term files.",
    )
    # The text output shows `what` and no value, so `what` names the folder.
    return found | {"what": str(error)}


def _misplaced(root: Path, use: Use) -> dict[str, object]:
    return _finding(
        root,
        use.file,
        codes.DOMAINS_MISPLACED,
        f"{use.file}:{use.field}",
        use.domain,
        f"{use.name} names a domain in meta; a model, seed or snapshot takes its "
        "domain from its dbt group alone, and only a source or its tables use "
        "meta: {domain: ...}",
        f"Remove meta.domain from {use.name} and set +group: {use.domain} on its "
        "folder in transform/dbt_project.yml, or config(group=...) in the model.",
    )


def _mismatches(
    root: Path, blocks: tuple[AmlBlock, ...], declared: Mapping[str, list[str]]
) -> list[dict[str, object]]:
    findings = []
    served = metric_datasets(blocks)
    for use in aml_uses(root, blocks):
        if use.kind != "metric":
            continue
        for dataset in served.get(use.name, []):
            tags = declared.get(dataset, [])
            if len(tags) == 1 and first_segment(use.domain) != tags[0]:
                rest = use.domain.partition(".")[2]
                suggested = tags[0] + (f".{rest}" if rest else "")
                findings.append(
                    _finding(
                        root,
                        use.file,
                        codes.DOMAINS_METRIC_MISMATCH,
                        f"{use.file}:{use.name}:tags",
                        use.domain,
                        f"metric {use.name} is in {first_segment(use.domain)}, but "
                        f"the dataset {dataset} that serves it is in {tags[0]}",
                        f"Tag the metric domain:{suggested}, or serve it from a "
                        f"dataset in {first_segment(use.domain)}.",
                    )
                )
    return findings


def dbt_manifest(project: Path, *, compiled: bool = True) -> Manifest:
    """dbt's manifest for the dbt project at `project`, from an offline
    `dbt compile` of the project's own models, so each carries the SQL it reads
    (`compiled_code`); with `compiled` False, from `dbt parse`. Raises
    ManifestUnavailableError with the reason when dbt cannot compile it."""
    from metrics_book.dbt_rules.dialect import compile_project
    from metrics_book.dbt_rules.harness import HarnessError, dev_harness

    try:
        with dev_harness(project) as harness:
            if compiled:
                manifest = compile_project(harness)
            else:
                harness.dbt("parse")
                manifest = json.loads((harness.target / "manifest.json").read_text())
    except (HarnessError, OSError, ValueError) as error:
        reason = str(error)[-500:] or type(error).__name__
        raise ManifestUnavailableError(reason) from error
    if not isinstance(manifest, dict):
        raise ManifestUnavailableError("manifest.json is not a JSON object")
    return manifest


def parsed_manifest(root: Path) -> Manifest | None:
    """dbt's manifest for the project, an empty one when it has no dbt project, or
    None when it declares no restricted domain (nothing can be exposed). Raises
    ManifestUnavailableError when dbt cannot parse it."""
    if not any(each.restricted for each in load_domains(root).values()):
        return None
    if not (root / DBT_PROJECT).is_file():
        return {}
    return dbt_manifest(root / "transform")


def _unavailable(root: Path, reason: str) -> dict[str, object]:
    return _finding(
        root,
        DBT_PROJECT,
        codes.DOMAINS_MANIFEST_UNAVAILABLE,
        DBT_PROJECT,
        reason,
        f"{FILE} declares a restricted domain, so the check needs dbt's manifest "
        "to find a dataset that exposes one, and dbt compile failed",
        "Run mb check --only dbt_rules to see dbt's error, fix it, and run "
        "mb check again.",
    )


def _git(root: Path, *arguments: str) -> str | None:
    try:
        done = subprocess.run(
            ["git", "-C", str(root), *arguments],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            check=True,
            timeout=60,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return done.stdout


def _merge_base(root: Path) -> str | None:
    # A project made here and pushed has no origin/HEAD, and a local branch can
    # be behind the one fetched from origin, so origin's is tried first.
    for branch in ("origin/HEAD", "origin/main", "main", "origin/master", "master"):
        if base := (_git(root, "merge-base", "HEAD", branch) or "").strip():
            return base
    return None


def _transform_changed(root: Path, base: str) -> bool:
    """Whether transform/ differs from base, in commits, the working tree or new
    files: only then can a dbt node's domain have changed."""
    if not (root / "transform").is_dir():
        return False
    diff = _git(root, "diff", "--name-only", base, "--", "transform")
    new = _git(root, "ls-files", "--others", "--exclude-standard", "--", "transform")
    return diff is None or new is None or bool(diff.strip() or new.strip())


def _aml_domains(root: Path) -> dict[tuple[str, str], str]:
    found: dict[tuple[str, str], set[str]] = {}
    for use in aml_uses(root, aml_blocks(root)):
        found.setdefault((use.kind, use.name), set()).add(use.domain)
    return {key: ",".join(sorted(names)) for key, names in found.items()}


def _node_domains(root: Path, manifest: Manifest | None) -> dict[tuple[str, str], str]:
    if not (root / DBT_PROJECT).is_file():
        return {}
    found = manifest if manifest else dbt_manifest(root / "transform", compiled=False)
    return {
        ("model" if node.startswith("dbt_model:") else "raw table", node): domain
        for node, domain in effective_domains(found).items()
    }


def changes_against_base(
    root: Path, manifest: Manifest | None = None
) -> list[dict[str, object]]:
    """Every dataset, metric, dbt model and raw table whose domain differs from the
    merge base with the project's default branch, by name, each as a dict of
    kind, name, before and after (None for no domain). dbt nodes are compared by
    the domain dbt resolves, folder `+group` included, and only when transform/
    changed. A project that is not a git checkout, or has no default branch, has
    none. Raises ManifestUnavailableError when dbt cannot parse either tree, and
    ChangesUnavailableError when the archive of the base, its extraction or an
    AML file fails."""
    base = _merge_base(root)
    if base is None:
        return []
    held = (_git(root, "ls-tree", "--name-only", base) or "").split()
    paths = [each for each in READS if each in held]
    if not paths:
        return []
    with tempfile.TemporaryDirectory(prefix="mb-domains-") as directory:
        old = Path(directory)
        archive = subprocess.run(
            ["git", "-C", str(root), "archive", base, *paths],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            check=False,
            timeout=120,
        )
        if archive.returncode != 0:
            raise ChangesUnavailableError(
                f"the archive of {base[:12]} exited {archive.returncode}: "
                f"{archive.stderr.decode(errors='replace').strip()[-300:]}"
            )
        extracted = subprocess.run(
            ["tar", "-x", "-C", str(old)],
            input=archive.stdout,
            capture_output=True,
            check=False,
        )
        if extracted.returncode != 0:
            raise ChangesUnavailableError(
                f"tar exited {extracted.returncode}: "
                f"{extracted.stderr.decode(errors='replace').strip()[-300:]}"
            )
        try:
            before = _aml_domains(old)
        except AmlReadError as error:
            raise ChangesUnavailableError(
                f"an AML file at the merge base does not read: {error}"
            ) from error
        try:
            after = _aml_domains(root)
        except AmlReadError as error:
            raise ChangesUnavailableError(
                f"an AML file does not read: {error}"
            ) from error
        if _transform_changed(root, base):
            before |= _node_domains(old, None)
            after |= _node_domains(root, manifest)
    return [
        {
            "kind": kind,
            "name": name,
            "before": before.get((kind, name)),
            "after": after.get((kind, name)),
        }
        for kind, name in sorted(before.keys() | after.keys())
        if before.get((kind, name)) != after.get((kind, name))
    ]


def _changed(root: Path, change: Mapping[str, object]) -> dict[str, object]:
    before = change["before"] or "none"
    after = change["after"] or "none"
    return _finding(
        root,
        FILE,
        codes.DOMAINS_CHANGED,
        f"{change['kind']} {change['name']}",
        {"before": change["before"], "after": change["after"]},
        f"{change['kind']} {change['name']}: domain {before} -> {after} since the "
        "merge base; a reviewer should confirm it, and this never fails the check",
        "",
    )


def is_domain_input(path: Path) -> bool:
    root = project_root(path)
    if root is None or path == root:
        return False
    return path.relative_to(root).parts[0] in READS


def domain_findings(
    root: Path,
) -> tuple[list[dict[str, object]], list[dict[str, object]]]:
    """The refusals and the non-failing change findings for the project at root."""
    manifest: Manifest | None = None
    refusals: list[dict[str, object]] = []
    try:
        manifest = parsed_manifest(root)
    except ProjectError as error:
        return [_invalid(root, error)], []
    except ManifestUnavailableError as error:
        refusals.append(_unavailable(root, str(error)))
    refusals.extend(check_root(root, manifest))
    try:
        changes = [
            _changed(root, each) for each in changes_against_base(root, manifest)
        ]
    except ManifestUnavailableError as error:
        changes = [
            _finding(
                root,
                DBT_PROJECT,
                codes.DOMAINS_CHANGED,
                "transform",
                None,
                f"domain changes of dbt models and raw tables could not be listed: "
                f"{error}",
                "",
            )
        ]
    except ChangesUnavailableError as error:
        changes = [
            _finding(
                root,
                FILE,
                codes.DOMAINS_CHANGED,
                "merge base",
                None,
                f"domain changes since the merge base could not be listed: {error}",
                "",
            )
        ]
    return refusals, changes


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--groups", action="store_true")
    parser.add_argument("paths", nargs="+", type=Path)
    arguments = parser.parse_args(argv)
    roots = dict.fromkeys(
        root
        for path in arguments.paths
        if (root := project_root(path.absolute())) is not None
    )
    refusals: list[dict[str, object]] = []
    notes: list[dict[str, object]] = []
    for root in roots:
        if arguments.groups:
            refusals.extend(groups_findings(root))
        else:
            found, changes = domain_findings(root)
            refusals.extend(found)
            notes.extend(changes)
    for finding in [*refusals, *notes]:
        print(json.dumps(finding))
    return int(bool(refusals))


register(
    Check(
        GROUPS_CHECK,
        "project",
        words("{python} -m metrics_book.checks.domains --groups {files}"),
        is_domain_input,
    )
)
register(
    Check(
        "domains",
        "project",
        words("{python} -m metrics_book.checks.domains {files}"),
        is_domain_input,
        # dbt parse installs packages the other dbt checks read.
        resources=frozenset({"dbt-packages"}),
        after=frozenset({GROUPS_CHECK}),
        # It guards a security boundary: stack.yml cannot turn it off.
        required=True,
    )
)


if __name__ == "__main__":
    sys.exit(main())
