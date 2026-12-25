from dataclasses import replace
from pathlib import Path

from metrics_book.brand.assets import ensure_inside, read_regular_text
from metrics_book.checks.registry import Invocation, Outcome
from metrics_book.checks.runner import CheckResult
from metrics_book.conventions import GENERATED
from metrics_book.conventions.apply import rule_records
from metrics_book.conventions.load import RULE_BY_ID, Loaded, load_conventions
from metrics_book.conventions.nested import find_nested
from metrics_book.conventions.render import render
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.project.codeowners import (
    codeowners_files,
    move_first,
    parse_ownership,
)
from metrics_book.project.slack_channels import alert_channels
from metrics_book.secrets.stored import PLACEHOLDER_OWNERS


def check(root: Path) -> None:
    """Validate optional style and refuse missing, stale or unsafe generated text."""
    if source := find_nested(root):
        raise refuse(
            codes.CONVENTIONS_INVALID,
            "Conventions belong at the project root.",
            field=source.relative_to(root).as_posix(),
            suggestion="Move these conventions to the project root conventions.yml.",
        )
    loaded = load_conventions(root)
    path = root / GENERATED
    try:
        ensure_inside(root, path)
        actual = read_regular_text(path, GENERATED)
    except RefusalError as error:
        raise RefusalError(
            [
                replace(
                    refusal,
                    code=codes.CONVENTIONS_INVALID,
                    field=GENERATED,
                    value=GENERATED,
                    suggestion="Use a plain file inside the project.",
                )
                for refusal in error.refusals
            ]
        ) from error
    except FileNotFoundError:
        if loaded is None:
            return
        found = "missing"
    except (OSError, UnicodeError) as error:
        raise refuse(
            codes.CONVENTIONS_INVALID,
            "A readable UTF-8 regular file.",
            field=GENERATED,
            value=type(error).__name__,
            suggestion="Restore a readable UTF-8 file with mb conventions apply.",
        ) from error
    else:
        if loaded is not None and actual == render(loaded):
            return
        found = "no conventions.yml" if loaded is None else "differs"
    raise refuse(
        codes.CONVENTIONS_STALE,
        "The generated conventions must match conventions.yml.",
        field=GENERATED,
        value=found,
        suggestion="Run mb conventions apply, or remove the generated file "
        "when conventions.yml was removed.",
    )


def owner_warnings(root: Path) -> list[dict[str, object]]:
    path = root / ".github/CODEOWNERS"
    ensure_inside(root, path)
    ownership = parse_ownership(
        path.read_bytes() if path.exists() else b"", ".github/CODEOWNERS"
    )
    owners = (
        frozenset(owner for rule in ownership.rules for owner in rule.owners)
        - PLACEHOLDER_OWNERS
    )
    findings: list[dict[str, object]] = []
    conventions = "Project conventions need a review owner."
    targets = {"/conventions.yml": conventions, "/standards/": conventions}
    if alert_channels(root):
        # Nothing else decides who reads a channel: the reviewer answers for it.
        targets["/alerts/"] = (
            "An alert that posts numbers in a Slack channel needs a review owner."
        )
    for target, rule in targets.items():
        try:
            ownership.require_data_owners(owners, (target.removeprefix("/"),))
        except RefusalError:
            findings.append(
                dict(
                    code=codes.CODEOWNERS_COVERAGE,
                    field=".github/CODEOWNERS",
                    value=target,
                    rule=rule,
                    suggestion=f"{move_first(root)}Add '{target} @owner' to "
                    ".github/CODEOWNERS.",
                    file=".github/CODEOWNERS",
                    line=0,
                    what=f"No review owner for {target}.",
                    severity="warning",
                )
            )
    return findings + shadowed_warnings(root)


def shadowed_warnings(root: Path) -> list[dict[str, object]]:
    """A warning when the project has more than one CODEOWNERS file."""
    files = codeowners_files(root)
    if len(files) < 2:
        return []
    read, others = files[0], " and ".join(files[1:])
    return [
        dict(
            code=codes.CODEOWNERS_SHADOWED,
            field=read,
            value=others,
            rule="GitHub reads one CODEOWNERS file, so a project keeps one.",
            suggestion=f"Ask a person to move the lines that still count into {read}, "
            "above its own lines since the last match wins, and to remove "
            f"{others}.",
            file=read,
            line=0,
            what=f"GitHub reads {read}, so no owner named in {others} is asked.",
            severity="warning",
        )
    ]


def observe(
    invocation: Invocation, evidence: dict[str, list[dict[str, object]] | None]
) -> Invocation:
    def capture(output: str, stderr: str, status: int, root: Path) -> Outcome:
        outcome = (
            invocation.postprocess(output, stderr, status, root)
            if invocation.postprocess
            else Outcome(status, output, stderr)
        )
        records, unavailable = rule_records(invocation.name, outcome)
        records = [record for record in records if "exception_matched" in record]
        if unavailable:
            evidence[invocation.name] = None
        elif invocation.name not in evidence:
            evidence[invocation.name] = records
        elif (previous := evidence[invocation.name]) is not None:
            previous.extend(records)
        return outcome

    return replace(invocation, postprocess=capture)


def unused_exceptions(
    loaded: Loaded,
    evidence: dict[str, list[dict[str, object]] | None],
    results: list[CheckResult],
) -> list[dict[str, object]]:
    unavailable = {
        r.name
        for r in results
        if r.exit_code not in (0, 1)
        or any(f.get("code") == codes.CHECK_DEADLINE for f in r.findings)
    }
    judged = {
        name for name, records in evidence.items() if records is not None
    } - unavailable
    matches = [
        record.get("exception_matched")
        for records in evidence.values()
        if records is not None
        for record in records
    ]
    findings: list[dict[str, object]] = []
    for index, exception in enumerate(loaded.exceptions):
        target = (
            {"name": exception.name}
            if exception.name is not None
            else {"path": exception.path}
        )
        if (
            set(RULE_BY_ID[exception.rule].checks) <= judged
            and {"rule": exception.rule, **target} not in matches
        ):
            findings.append(
                dict(
                    code=codes.CONVENTIONS_EXCEPTION_UNUSED,
                    field=f"conventions.yml:exceptions[{index}]",
                    value=exception.name or exception.path,
                    rule="An exception must remove a current finding.",
                    suggestion="Remove this exception from conventions.yml.",
                    file="conventions.yml",
                    line=0,
                    what=f"Unused exception for {exception.rule}: "
                    f"{exception.name or exception.path}.",
                )
            )
    return findings
