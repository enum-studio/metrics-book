"""What an exit code leaves out: a run can read nothing and still exit 0.

A check that did not look at what it was asked to look at is a skipped check,
and a skipped check fails.
"""

import json
import re
from collections.abc import Sequence
from pathlib import Path

from metrics_book.checks.changes import _git
from metrics_book.checks.registry import Outcome

PYTEST_NO_TESTS_COLLECTED = 5
COMMITS_SCANNED = re.compile(r"\b(\d+) commits? scanned")
DOCKERFILE_NAME = (
    r"(?:Dockerfile|Containerfile)(?:\.[^.]*)?|.*\.(?:Dockerfile|Containerfile)"
)
DOCKERFILE = re.compile(DOCKERFILE_NAME, re.I | re.S)
TRIVY_PARSE_ERROR = re.compile(
    r"[^\n]*\bERROR\b[^\n]*(?:\bparser\b|Failed to parse file)[^\n]*"
)


def trivy_refusal(
    code: str, field: str, value: object, rule: str, suggestion: str, stderr: str
) -> Outcome:
    finding = dict(
        code=code, field=field, value=value, rule=rule, suggestion=suggestion
    )
    finding.update(file=field, line=0, what=f"{code}: {rule}")
    return Outcome(1, json.dumps(finding), stderr)


def trivy_report(
    output: str,
    stderr: str,
    exit_code: int,
    root: Path,
) -> Outcome:
    expected = {
        path.as_posix()
        for path in map(
            Path, filter(None, _git(root, "ls-files", "--cached", "-z").split("\0"))
        )
        if not path.name.lower().endswith(".dockerignore")
        and DOCKERFILE.fullmatch(path.name)
    }
    code, field = "trivy_report_invalid", "report"
    value: object = None
    logs, marker, evidence = stderr.partition("MB_TRIVY_CANARY\n")
    try:
        report = json.loads(output)
        if report["SchemaVersion"] != 2 or report["ArtifactType"] not in {
            "filesystem",
            "repository",
        }:
            raise ValueError("expected a Trivy config report, schema 2")
        # Trivy omits Results when it recognizes no files.
        results = report.get("Results", [])
        scanned = {
            entry["Target"]
            for entry in results
            if entry["Class"] == "config" and entry["Type"] == "dockerfile"
        }
        findings = [
            json.dumps(
                {
                    "code": "trivy_finding",
                    "file": entry["Target"],
                    "line": hit["CauseMetadata"].get("StartLine", 0),
                    "rule": hit["ID"],
                    "severity": hit["Severity"],
                    "what": f"{hit['ID']}: {hit['Title']}",
                    "suggestion": hit["Resolution"],
                }
            )
            for entry in results
            for hit in entry.get("Misconfigurations", [])
            if hit["Status"] == "FAIL"
        ]
        code, field = "trivy_canary_failed", "canary"
        value = {"state": "invalid" if marker else "missing"}
        canary = json.loads(evidence)
        failed = {
            hit["ID"]
            for target in canary["Results"]
            if target["Class"] == "config" and target["Target"] == "Dockerfile"
            for hit in target["Misconfigurations"]
            if hit["Status"] == "FAIL"
        }
        valid = (
            marker and canary["ArtifactName"] == "/mb/canary" and "DS-0002" in failed
        )
        value = {"artifact": canary["ArtifactName"], "failed_rules": sorted(failed)}
        if not valid:
            raise ValueError("canary did not fail DS-0002")
    except (ValueError, TypeError, KeyError, AttributeError, RecursionError):
        return trivy_refusal(
            code,
            field,
            value,
            "Trivy needs a schema 2 report and a shipped canary failing DS-0002",
            "Run the registered Trivy check with its shipped canary and JSON output",
            # Without a report, Trivy's own log says why; the canary's comes after.
            logs if code == "trivy_report_invalid" else stderr,
        )
    stderr = logs
    unread_modules = re.findall(
        r"[^\n]*\[terraform evaluator\] Failed to load module[^\n]*", stderr
    )
    if unread_modules:
        return trivy_refusal(
            "trivy_module_unread",
            "modules",
            unread_modules,
            "Trivy must load every referenced Terraform module",
            "Vendor the module into the repository and use a local source path",
            stderr,
        )
    missing = sorted(expected - scanned)
    if missing:
        suggestions = []
        for name in missing:
            path = Path(name)
            if path.parts[0] in {"dev", "proc", "sys"}:
                action = (
                    "Move the file outside the top-level dev, proc and sys directories"
                )
            elif (root / path).is_symlink():
                action = "Use a regular file instead of a symlink"
            elif not (root / path).exists():
                action = "Restore the tracked file or stage its deletion"
            elif any(
                f"file_path={json.dumps(name, ensure_ascii=False)}" in line
                for line in TRIVY_PARSE_ERROR.findall(stderr)
            ):
                action = "Fix the content as a Dockerfile or rename the template"
            elif not re.fullmatch(DOCKERFILE_NAME, path.name, re.S):
                action = "Rename the file to Dockerfile or Containerfile"
            else:
                action = "Remove scan exclusions and scan the repository root"
            suggestions.append(f"{name}: {action}")
        return trivy_refusal(
            "trivy_scan_incomplete",
            "scanned_files",
            {
                "expected": len(expected),
                "scanned": len(expected & scanned),
                "missing": missing,
            },
            "Every tracked Dockerfile must have a config target of type dockerfile",
            "; ".join(suggestions),
            stderr,
        )
    summary = f"Trivy scanned {len(expected)}/{len(expected)} tracked Dockerfiles"
    if not expected:
        summary += "; no tracked Dockerfiles in the project"
    return Outcome(
        exit_code or int(bool(findings)), "\n".join([summary, *findings]), stderr
    )


def failure_reason(argv: Sequence[str], exit_code: int, output: str) -> str | None:
    """Why argv's run failed beyond its exit code, or None if the code says it all."""
    if "pytest" in argv and exit_code == PYTEST_NO_TESTS_COLLECTED:
        return "pytest collected no tests: every package must have tests, so add one."
    if tuple(argv[:2]) == ("trivy", "config"):
        errors = re.findall(r"[^\n]*\bERROR\b[^\n]*\bparser\b[^\n]*", output)
        if errors:
            return (
                "trivy_parse_failed: Fix files named in parser errors:\n"
                + "\n".join(errors)
            )
    if exit_code == 0 and tuple(argv[:2]) == ("gitleaks", "git"):
        found = COMMITS_SCANNED.search(output)
        if found is None:
            return (
                "gitleaks did not report how many commits it scanned, "
                "so the history scan cannot be trusted."
            )
        if int(found[1]) == 0:
            return "gitleaks scanned 0 commits, so the history scan read nothing."
    return None
