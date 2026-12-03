"""Enforce Semgrep findings, errors and exact, reviewed core exceptions."""

import codecs
import io
import json
import re
import tokenize
from collections.abc import Callable, Sequence
from functools import cache
from pathlib import Path
from time import perf_counter
from typing import Any

import yaml

from metrics_book.assets import ASSETS
from metrics_book.checks import semgrep_rules
from metrics_book.checks.changes import ChangesError, all_files
from metrics_book.checks.registry import Outcome
from metrics_book.checks.tools import ToolUnavailableError
from metrics_book.dev.workspace import is_trusted_core

EXCEPTIONS = ".semgrep-exceptions.yml"
SENSITIVE = tuple(
    f"apps/api/src/{area}/" for area in ("auth", "mcp", "semantic", "services")
)


@cache
def _taint_rules(path: Path) -> frozenset[str]:
    return frozenset(
        rule["id"].removeprefix("mb.semgrep.")
        for rule in yaml.safe_load(path.read_text())["rules"]
        if rule.get("mode") == "taint" or "taint" in rule
    )


def refuse_source_bytes(root: Path) -> Outcome | None:
    try:
        for path in all_files(root):
            full = root / path
            if not full.is_file() or full.is_symlink():
                continue
            source = full.read_bytes()
            header = source.removeprefix(b"\xef\xbb\xbf").split(b"\n", 1)[0].lower()
            code = path.suffix.casefold() in {
                ".py",
                ".pyi",
                ".pyw",
                ".js",
                ".jsx",
                ".mjs",
                ".cjs",
                ".ts",
                ".tsx",
                ".mts",
                ".cts",
            } or header.startswith(b"#!")
            if code:
                try:
                    source.decode("utf-8")
                except UnicodeDecodeError as error:
                    return Outcome(
                        1,
                        f"semgrep_invalid_utf8: {path}: byte offset {error.start}; "
                        "save source as UTF-8",
                        started=False,
                    )
            if path.suffix.casefold() in {".py", ".pyi", ".pyw"} or (
                header.startswith(b"#!") and (b"python" in header or b"pypy" in header)
            ):
                try:
                    encoding = tokenize.detect_encoding(io.BytesIO(source).readline)[0]
                    utf8 = codecs.lookup(encoding).name in {"utf-8", "utf-8-sig"}
                except SyntaxError:
                    utf8 = False
                if not utf8:
                    return Outcome(
                        1,
                        f"semgrep_python_encoding: {path}: use UTF-8 source encoding",
                        started=False,
                    )
            if (code or b"\0" not in source) and (
                lone_cr := re.search(rb"\r(?!\n)", source)
            ):
                return Outcome(
                    1,
                    f"semgrep_lone_cr: {path}: byte offset {lone_cr.start()}; "
                    "replace lone CR with LF",
                    started=False,
                )
            if code and b"\0" in source:
                return Outcome(
                    1,
                    f"semgrep_nul: {path}: byte offset {source.index(b'\0')}; "
                    "remove NUL from source",
                    started=False,
                )
    except (ChangesError, OSError) as error:
        return Outcome(1, f"semgrep_source_failed: {error}", started=False)
    return None


def _source_path(name: str) -> str:
    return Path(name.removeprefix("/src/")).as_posix()


def _merge_reports(report: dict[str, Any], second: dict[str, Any]) -> None:
    for hit in [*report["results"], *second["results"]]:
        hit["path"] = _source_path(hit["path"])
    merged = {
        (
            hit["check_id"],
            hit["path"],
            json.dumps(hit["start"]),
            json.dumps(hit.get("end")),
        ): hit
        for hit in [*report["results"], *second["results"]]
    }
    added = len(merged) - len(report["results"])
    report["results"] = list(merged.values())
    report["errors"].extend(second["errors"])
    timeouts = second.get("time", {}).get("fixpoint_timeouts", [])
    report["time"]["retry"] = {
        "added_findings": added,
        "remaining_sensitive": sorted(
            {
                _source_path(entry["location"]["path"])
                for entry in timeouts
                if _source_path(entry["location"]["path"]).startswith(SENSITIVE)
            }
        ),
    }


def retry_dataflow(
    first: Outcome,
    argv: Sequence[str],
    root: Path,
    scan: Callable[[Sequence[str], Path], Outcome],
) -> Outcome:
    if first.deadline_exceeded:
        return first
    try:
        report = json.loads(first.output)
    except ValueError:
        return first
    retry = None
    try:
        timeouts = report.get("time", {}).get("fixpoint_timeouts", [])
        files = sorted({_source_path(entry["location"]["path"]) for entry in timeouts})
        if not files:
            return first
        # A separate single-worker scan gives only affected files the CPU.
        single = list(argv)
        if "--jobs" in single:
            del single[single.index("--jobs") : single.index("--jobs") + 2]
        started = perf_counter()
        retry = scan([*single, "--jobs=1", *("./" + name for name in files)], root)
        duration_ms = round((perf_counter() - started) * 1000)
        second = json.loads(retry.output)
        _merge_reports(report, second)
        report["time"]["retry"]["duration_ms"] = duration_ms
        return Outcome(
            first.exit_code
            if first.exit_code not in (0, 1)
            else retry.exit_code or first.exit_code,
            json.dumps(report),
            first.stderr + retry.stderr,
            deadline_exceeded=first.deadline_exceeded or retry.deadline_exceeded,
            cpu_ms=(
                first.cpu_ms + retry.cpu_ms
                if first.cpu_ms is not None and retry.cpu_ms is not None
                else None
            ),
        )
    except (ValueError, KeyError, TypeError, AttributeError) as error:
        return Outcome(
            2,
            first.output,
            f"{first.stderr}{retry.stderr if retry else ''}"
            f"{retry.output if retry and not retry.started else ''}"
            f"\nsemgrep_retry_failed: {error}",
            deadline_exceeded=bool(retry and retry.deadline_exceeded),
            cpu_ms=(
                first.cpu_ms
                if retry is None
                else (
                    first.cpu_ms + retry.cpu_ms
                    if first.cpu_ms is not None and retry.cpu_ms is not None
                    else None
                )
            ),
        )


PARSE_SUGGESTION = (
    "Rewrite the construct semgrep's parser rejects at this line, such as a "
    "typeof import() type argument (name it with a type alias) or a variable "
    "named using, so semgrep reads the whole file."
)
ERROR_CODES = {
    "PartialParsing": ("semgrep_partial_parse", PARSE_SUGGESTION),
    "ParseError": ("semgrep_parse_error", PARSE_SUGGESTION),
    "Syntax error": ("semgrep_parse_error", PARSE_SUGGESTION),
    "Lexical error": ("semgrep_parse_error", PARSE_SUGGESTION),
    "Other syntax error": ("semgrep_parse_error", PARSE_SUGGESTION),
    "Timeout": (
        "semgrep_timeout",
        "Split the function or file the rule timed out on; a timed-out rule "
        "did not scan the file.",
    ),
}


def _scan_error(error: dict[str, Any]) -> dict[str, object]:
    """A semgrep error as a finding: it fails the run, with what semgrep said."""
    kind = error["type"]
    locations = kind[1] if isinstance(kind, list) and len(kind) > 1 else []
    kind = kind[0] if isinstance(kind, list) else kind
    if not isinstance(kind, str):
        raise TypeError("error type must be a string")
    code, suggestion = ERROR_CODES.get(
        kind,
        ("semgrep_error", "Fix what semgrep names, then run the check again."),
    )
    start = locations[0].get("start", {}) if locations else {}
    message = " ".join(str(error.get("message") or "").split())
    return {
        "file": error.get("path") or ".",
        "line": start.get("line"),
        "what": f"Semgrep {kind}: {message}" if message else f"Semgrep {kind}",
        "code": code,
        "rule": error.get("rule_id") or "semgrep",
        "suggestion": suggestion,
    }


def process_report(output: str, stderr: str, exit_code: int, root: Path) -> Outcome:
    try:
        report = json.loads(output)
        findings = report["results"]
        if not isinstance(findings, list) or not isinstance(report["errors"], list):
            raise TypeError("results and errors must be lists")
        fixpoint_timeouts = report.get("time", {}).get("fixpoint_timeouts", [])
        partial_dataflow: dict[str, object] = {
            "count": len(fixpoint_timeouts),
            "files": sorted(
                {
                    entry["location"]["path"]
                    for entry in fixpoint_timeouts
                    if isinstance(entry.get("location", {}).get("path"), str)
                }
            ),
        }
        if "retry" in report.get("time", {}):
            partial_dataflow["retry"] = report["time"]["retry"]
        functions = sorted(
            {
                (entry["location"]["path"], entry["function"])
                for entry in fixpoint_timeouts
                if isinstance(entry.get("function"), str)
                and isinstance(entry.get("location", {}).get("path"), str)
            }
        )
        if functions:
            partial_dataflow["functions"] = [
                {"file": file, "function": function} for file, function in functions
            ]
        complete = exit_code in (0, 1)
        errors = [] if complete else [stderr]
        # Every error fails the run, as a finding of its own. Exceptions still
        # apply: they match direct syntax on lines semgrep did report, so a
        # file it could not read fully never hides a finding elsewhere.
        scan_errors = [_scan_error(error) for error in report["errors"]]
        errored = {error["file"] for error in scan_errors}
        partial_parsing = sum(
            error["code"] == "semgrep_partial_parse" for error in scan_errors
        )
        stale: list[dict[str, object]] = []
        path = root / EXCEPTIONS
        trusted = is_trusted_core(root)
        if trusted and path.is_symlink():
            raise ValueError(f"{EXCEPTIONS}: remove the symlink")
        if trusted and path.is_file():
            entries = yaml.safe_load(path.read_text())
            if not isinstance(entries, list):
                raise ValueError(f"{EXCEPTIONS}: expected a list")
            tainted = _taint_rules(semgrep_rules.prepare_rules(core=ASSETS / "semgrep"))
            for entry in entries:
                if (
                    not isinstance(entry, dict)
                    or set(entry) != {"rule", "file", "line", "reason"}
                    or any(
                        not isinstance(value, str) or not value or "\n" in value
                        for value in entry.values()
                    )
                    or Path(entry["file"]).is_absolute()
                    or ".." in Path(entry["file"]).parts
                ):
                    raise ValueError(
                        f"{EXCEPTIONS}: each entry needs rule, file, exact line "
                        "and one-line reason"
                    )
                if entry["rule"] in tainted:
                    raise ValueError(
                        f"{EXCEPTIONS}: taint rule {entry['rule']} "
                        "cannot have an exception"
                    )
                matches = [
                    hit
                    for hit in findings
                    if hit["check_id"].removeprefix("mb.semgrep.") == entry["rule"]
                    and hit["path"] == entry["file"]
                    and (root / hit["path"])
                    .read_bytes()
                    .split(b"\n")[hit["start"]["line"] - 1]
                    .removesuffix(b"\r")
                    .decode()
                    == entry["line"]
                ]
                if not matches and (not complete or entry["file"] in errored):
                    # Not stale: the scan did not finish or the file failed,
                    # and that failure is already a finding of this run.
                    continue
                if len(matches) != 1:
                    stale.append(
                        {
                            "file": EXCEPTIONS,
                            "line": None,
                            "what": f"Stale or ambiguous entry for {entry['rule']} "
                            f"in {entry['file']}; matched {len(matches)} findings",
                            "code": "semgrep_stale_exception",
                            "rule": "An exception matches exactly one finding",
                            "suggestion": "Remove the entry, or set its line to "
                            "the exact text of the one line it excepts.",
                        }
                    )
                    continue
                findings.remove(matches[0])
        lines = [
            json.dumps(
                {
                    "file": hit["path"],
                    "line": hit["start"]["line"],
                    # A finding without semgrep's extra still fails, by its rule.
                    "what": hit.get("extra", {}).get("message", hit["check_id"]),
                    "code": "semgrep_finding",
                    "rule": hit["check_id"],
                    "suggestion": hit.get("extra", {}).get(
                        "fix", "Fix the source to satisfy this rule."
                    ),
                }
            )
            for hit in findings
        ] + [json.dumps(problem) for problem in [*scan_errors, *stale]]
        failed = findings or scan_errors or stale or errors
        code = int(bool(failed)) if complete else exit_code
        if "retry" in partial_dataflow:
            errors.append(
                "Semgrep dataflow retry: " + json.dumps(partial_dataflow["retry"])
            )
        return Outcome(
            code,
            "\n".join([*lines, *errors]),
            partial_dataflow=partial_dataflow,
            partial_parsing=partial_parsing,
        )
    except (
        ValueError,
        OSError,
        KeyError,
        IndexError,
        TypeError,
        AttributeError,
        yaml.YAMLError,
        ToolUnavailableError,
    ) as error:
        return Outcome(1, f"semgrep_report_failed: {error}\n{stderr}")
