import difflib
import json
import os
import re
import subprocess
from collections.abc import Callable, Mapping, Sequence
from contextlib import chdir
from dataclasses import asdict, replace
from pathlib import Path

import yaml

from metrics_book.brand.assets import ensure_inside, safe_remove, safe_write
from metrics_book.checks import registry
from metrics_book.checks.changes import ChangesError, all_files
from metrics_book.checks.runner import CheckResult, run_checks, subprocess_runner
from metrics_book.commands import project_unusable
from metrics_book.conventions import GENERATED
from metrics_book.conventions.exceptions import Exceptions
from metrics_book.conventions.groups import default_style_paths
from metrics_book.conventions.load import (
    FIXED_BY_ID,
    RULE_BY_ID,
    Loaded,
    load_conventions,
    plain_reason,
)
from metrics_book.conventions.model import DEFAULTS, FIXED_RULES, RULES, VALUE_FORMATS
from metrics_book.conventions.render import render
from metrics_book.output import codes
from metrics_book.output.dry_run import atomic_applied, preview
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Check, Result
from metrics_book.project import ProjectError, parse_yaml
from metrics_book.templates import TemplateError


def plain(value: object) -> object:
    if isinstance(value, Mapping):
        return {key: plain(item) for key, item in value.items()}
    if isinstance(value, (tuple, frozenset)):
        return [plain(item) for item in value]
    return value


def show(root: Path) -> Result:
    loaded = load_conventions(root) or Loaded(DEFAULTS, frozenset(), (), (), {})
    rows = []
    for rule in RULES:
        allowed = {
            key: value
            for key, value in vars(rule).items()
            if key
            in (
                "kind",
                "shape",
                "minimum",
                "maximum",
                "min_items",
                "allowed_keys",
                "reserved_values",
                "key_kind",
            )
        }
        for kind, value_format in VALUE_FORMATS.items():
            if rule.kind == kind:
                allowed.update(asdict(value_format))
        rows.append(
            dict(
                id=rule.id,
                value=plain(
                    rule.default
                    if rule.kind == "off_only"
                    else getattr(loaded.conventions, rule.attribute)
                ),
                source="project"
                if rule.id in loaded.set_rules or rule.id in loaded.off
                else "default",
                allowed_values=list(rule.allowed_values)
                if rule.allowed_values
                else allowed,
                off=rule.id in loaded.off,
                exceptions=sum(item.rule == rule.id for item in loaded.exceptions),
            )
        )
    return Result(
        details={"rules": rows, "fixed_rules": [asdict(rule) for rule in FIXED_RULES]}
    )


def _head(root: Path) -> Loaded:
    environment = {
        key: value
        for key, value in os.environ.items()
        if key
        not in {
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_COMMON_DIR",
        }
    }
    command = ["git", "-C", str(root)]

    def git(*arguments: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [*command, *arguments],
            capture_output=True,
            stdin=subprocess.DEVNULL,
            text=True,
            env=environment,
            check=False,
        )

    if git("cat-file", "-e", "HEAD:./conventions.yml").returncode != 0:
        return Loaded(DEFAULTS, frozenset(), (), (), {})
    result = git("show", "HEAD:./conventions.yml")
    if result.returncode != 0:
        raise ChangesError(result.stderr)
    document = parse_yaml("conventions.yml", result.stdout)
    if not isinstance(document, dict):
        raise refuse(
            codes.CONVENTIONS_INVALID,
            "HEAD conventions.yml must be a mapping.",
            field="conventions.yml",
            suggestion="Restore a mapping with format: 1 in HEAD before applying.",
        )
    document.pop("standards", None)
    loaded = load_conventions(root, text=yaml.safe_dump(document))
    assert loaded is not None
    return loaded


def _state(loaded: Loaded, rule_id: str) -> object:
    rule = RULE_BY_ID[rule_id]
    return (
        rule.default
        if rule.kind == "off_only"
        else getattr(loaded.conventions, rule.attribute),
        rule_id in loaded.off,
        frozenset(item for item in loaded.exceptions if item.rule == rule_id),
    )


def apply(
    root: Path, *, dry_run: bool, baseline: bool = False, reason: str | None = None
) -> Result:
    if reason is not None and not baseline:
        raise refuse(
            codes.USAGE,
            "--reason requires --baseline.",
            field="--reason",
            suggestion="Add --baseline or omit --reason.",
            exit_code=2,
        )
    if baseline and not plain_reason(reason):
        raise refuse(
            codes.USAGE if reason is None else codes.CONVENTIONS_INVALID,
            "Baseline needs one plain-text reason of 1 to 200 characters.",
            field="--reason",
            suggestion="Pass --reason with why these exact targets must stay.",
            exit_code=2 if reason is None else 1,
        )
    loaded = load_conventions(root)
    if loaded is None:
        raise refuse(
            codes.CONVENTIONS_INVALID,
            "Apply needs conventions.yml.",
            field="conventions.yml",
            suggestion="Create conventions.yml with format: 1.",
        )
    try:
        paths = [root / path for path in all_files(root)]
        previous = _head(root)
        changed = sorted(
            rule.id
            for rule in RULES
            if _state(loaded, rule.id) != _state(previous, rule.id)
        )
    except ChangesError as error:
        raise refuse(
            codes.REPOSITORY_NOT_FOUND,
            str(error),
            field="repository",
            suggestion="Run inside a Git project.",
        ) from error
    ensure_inside(root, root / GENERATED)
    names = {name for rule_id in changed for name in RULE_BY_ID[rule_id].checks}
    try:
        with chdir(root):
            selected = registry.checks_for(paths, all=True)
            enabled = {check.name for check in selected}
            skipped = sorted(
                check.name
                for check in registry.checks_for(paths, all=True, include_disabled=True)
                if check.name in names and check.name not in enabled
            )
            planned = [
                invocation
                for check in selected
                if check.name in names
                for invocation in registry.invocations(check, paths)
            ]
            baseline_planned = (
                [
                    invocation
                    for check in selected
                    if check.name
                    in {"dbt_rules", "dbt_catalog", "sqlfluff_lint", "semantic_rules"}
                    for invocation in registry.invocations(check, paths)
                ]
                if baseline and changed
                else []
            )
    except ProjectError as error:
        raise project_unusable(error) from error
    try:
        default_files = (
            {os.path.abspath(root / path) for path in default_style_paths(root)}
            if baseline
            else set()
        )
    except TemplateError as error:
        raise refuse(
            codes.CHECK_RUN,
            str(error),
            field="templates.lock.yml",
            suggestion="Restore templates.lock.yml from Git or reinstall the template.",
        ) from error
    after = {}
    if baseline:
        original = (root / "conventions.yml").read_text(newline="")
        document = parse_yaml("conventions.yml", original)
        exceptions = document.setdefault("exceptions", [])
        previous_count = len(exceptions)
        targets = {(e.rule, e.name or e.path) for e in loaded.exceptions}
        for invocation in baseline_planned:
            result, outcome = _run(
                replace(
                    invocation,
                    argv=registry.with_option(invocation.argv, "--no-exceptions"),
                ),
                root,
            )
            for record in _records(result, outcome):
                source = record.get("file", record.get("path", ""))
                if os.path.abspath(root / str(source)) in default_files:
                    continue
                rule_id = record.get("rule_id")
                if rule_id not in changed or rule_id == "sql.line_length":
                    continue
                rule = RULE_BY_ID[str(rule_id)]
                key = "path" if rule.exception_targets == ("path",) else "name"
                target = record.get(key)
                if not isinstance(target, str):
                    raise refuse(
                        codes.CHECK_RUN,
                        "A baseline finding needs an exact target.",
                        field=invocation.name,
                        suggestion="Fix the rule tool output and retry.",
                    )
                if (rule_id, target) not in targets:
                    exceptions.append({"rule": rule_id, key: target, "reason": reason})
                    targets.add((rule_id, target))
        after["conventions.yml"] = (
            original
            if len(exceptions) == previous_count
            else yaml.safe_dump(document, sort_keys=False, allow_unicode=True)
        )
        loaded = load_conventions(root, text=after["conventions.yml"])
        assert loaded is not None
    counts = dict.fromkeys(changed, 0)
    reformats = 0
    checked = []

    def affected() -> None:
        nonlocal reformats
        projected = Exceptions(loaded.exceptions if baseline and dry_run else ())
        for invocation in planned:
            result, outcome = _run(invocation, root)
            records = _records(result, outcome)
            output = "\n".join(filter(None, (outcome.output, outcome.stderr)))
            if result.name == "sqlfmt":
                reformats += sum(
                    map(
                        int, re.findall(r"(\d+) files? failed formatting check", output)
                    )
                )
            checked.append(
                Check(
                    codes.CHECK_RUN,
                    result.name,
                    result.duration_ms,
                    "Affected check passes (duration in milliseconds).",
                    result.passed,
                )
            )
            for record in records:
                rule_id = record.get("rule_id")
                if isinstance(rule_id, str) and rule_id in counts:
                    target = record.get("name", record.get("path"))
                    source = record.get("file", record.get("path", ""))
                    default = os.path.abspath(root / str(source)) in default_files
                    if default or not projected.waives(
                        rule_id, str(target), path="path" in record
                    ):
                        counts[rule_id] += 1

    after[GENERATED] = render(loaded)
    if dry_run or not baseline:
        affected()
    written = _write(
        root,
        after,
        dry_run=dry_run,
        verify=affected if baseline and not dry_run else None,
    )
    return Result(
        changed=written.changed,
        checks=tuple(checked),
        details={
            **written.details,
            "changed_rules": changed,
            "now_failing": counts,
            "reformat_needed": reformats,
            "skipped": skipped,
        },
    )


def rule_records(
    name: str, outcome: registry.Outcome
) -> tuple[list[dict[str, object]], bool]:
    output = "\n".join(filter(None, (outcome.output, outcome.stderr)))
    records: list[dict[str, object]] = []
    could_not_run = (
        outcome.exit_code not in (0, 1)
        or not outcome.started
        or outcome.deadline_exceeded
    )
    for line in output.splitlines():
        if not line.strip():
            continue
        try:
            record = json.loads(line)
        except json.JSONDecodeError:
            # sqlfmt is a formatter with a text summary, not a rule tool.
            could_not_run |= name != "sqlfmt"
            continue
        if not isinstance(record, dict) or "could_not_run" in record:
            could_not_run = True
        else:
            records.append(record)
    if name == "sqlfmt":
        could_not_run |= (
            outcome.exit_code != 0
            and not re.search(r"\d+ files? failed formatting check", output)
        ) or bool(re.search(r"\d+ files? had errors while formatting", output))
    return records, could_not_run


def _records(result: CheckResult, outcome: registry.Outcome) -> list[dict[str, object]]:
    records, could_not_run = rule_records(result.name, outcome)
    if could_not_run or any(
        item.get("code") == codes.CHECK_DEADLINE for item in result.findings
    ):
        raise refuse(
            codes.CHECK_RUN,
            "A conventions check could not run.",
            field=result.name,
            value=result.output_tail,
            suggestion="Fix the check's reported problem and retry.",
        )
    return records


def _run(
    invocation: registry.Invocation, root: Path
) -> tuple[CheckResult, registry.Outcome]:
    outcomes = []

    def capture(argv: Sequence[str], cwd: Path) -> registry.Outcome:
        outcome = subprocess_runner(argv, cwd)
        outcomes.append(outcome)
        return outcome

    (result,) = run_checks([invocation], capture, root)
    return result, outcomes[0]


def reset(root: Path, rule_id: str | None, *, dry_run: bool) -> Result:
    if rule_id is not None and rule_id not in RULE_BY_ID:
        fixed = FIXED_BY_ID.get(rule_id)
        raise refuse(
            codes.CONVENTIONS_FIXED if fixed else codes.CONVENTIONS_UNKNOWN,
            fixed.reason if fixed else "Reset needs a known rule id.",
            field="rule",
            value=rule_id,
            suggestion="Run mb conventions show --json.",
            exit_code=2,
        )
    loaded = load_conventions(root)
    if loaded is None:
        return _write(root, {GENERATED: None}, dry_run=dry_run)
    original = (root / "conventions.yml").read_text(newline="")
    document = parse_yaml("conventions.yml", original)
    before = parse_yaml("conventions.yml", original)
    for rule in RULES:
        if rule_id is not None and rule.id != rule_id:
            continue
        section, name = rule.id.split(".")
        if section in document:
            document[section].pop(name, None)
            if not document[section]:
                document.pop(section)
    for key in ("off", "exceptions"):
        kept = [
            item
            for item in document.get(key, [])
            if rule_id is not None
            and (item if key == "off" else item["rule"]) != rule_id
        ]
        if kept:
            document[key] = kept
        else:
            document.pop(key, None)
    if not document.get("standards"):
        document.pop("standards", None)
    text = (
        yaml.safe_dump(document, sort_keys=False, allow_unicode=True)
        if set(document) != {"format"}
        else None
    )
    if text is not None and document == before:
        text = original
    updated = load_conventions(root, text=text) if text is not None else None
    return _write(
        root,
        {"conventions.yml": text, GENERATED: render(updated) if updated else None},
        dry_run=dry_run,
    )


def _write(
    root: Path,
    after: Mapping[str, str | None],
    *,
    dry_run: bool,
    verify: Callable[[], None] | None = None,
) -> Result:
    before: dict[str, str | None] = {}
    for name in after:
        path = root / name
        ensure_inside(root, path)
        before[name] = path.read_text(newline="") if path.exists() else None
    changed = tuple(name for name in after if before[name] != after[name])
    diff = "".join(
        line
        for name in changed
        for line in difflib.unified_diff(
            (before[name] or "").splitlines(True),
            (after[name] or "").splitlines(True),
            fromfile=name,
            tofile=name,
        )
    )

    def land(base: Path, values: Mapping[str, str | None]) -> None:
        for name in changed:
            value = values[name]
            if value is None:
                safe_remove(base, base / name)
            else:
                safe_write(base, base / name, value.encode())

    # All of it or none, under the project lock. A dry run writes a copy.
    if dry_run:
        preview(root, lambda base: land(base, after))
        return Result(changed=changed, details={"dry_run": True, "diff": diff})
    atomic_applied(root, lambda base: land(base, after))
    if verify is not None:
        # The checks need the real project (a dbt project is found by its
        # stack.yml, its packages are not copied), so they run after landing,
        # and a failure puts every file back the same way.
        try:
            verify()
        except BaseException:
            try:
                atomic_applied(root, lambda base: land(base, before))
            except (OSError, RefusalError) as rollback:
                raise refuse(
                    codes.TRANSACTION_ROLLBACK_FAILED,
                    "Could not restore conventions files.",
                    field=",".join(changed),
                    suggestion="Restore these files from Git before retrying.",
                ) from rollback
            raise
    return Result(changed=changed, details={"dry_run": dry_run, "diff": diff})
