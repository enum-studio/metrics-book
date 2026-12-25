"""What mb check refuses in a project's own navigation scripts, shell/*.js
(docs/specs/2026-12-23-parts-and-templates.md, D4, D6 and D9). The sandboxed frame
and its policy hold the boundary; these say early what the frame would stop, and
what would not follow the project's colours and sizes. Only shell/ is read."""

import hashlib
import re
from difflib import get_close_matches
from pathlib import Path
from typing import Final

from metrics_book.assets import ASSETS
from metrics_book.kit import block as kit_block
from metrics_book.kit.checks import check_text
from metrics_book.kit.compose import class_tokens
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError
from metrics_book.palettes.reports import script_colours
from metrics_book.project.codeowners import CODEOWNERS_PATHS, parse_ownership
from metrics_book.project.scripts import (
    SCRIPT_MAX_BYTES,
    folder_file_findings,
    oversize,
    script_text,
    shell_scripts,
)
from metrics_book.semantic_rules.rules import Problem

SHIPPED_SIDE: Final = "shell/side.js"
COPY_HEAD: Final = "// metrics-book: copy of side, sha256 "
_COPIED = re.compile(re.escape(COPY_HEAD) + r"([0-9a-f]{64})")
# A comment that starts its own line. One after code is read with the code.
_COMMENT = re.compile(
    r"^[ \t]*(?://[^\n]*|/\*(?:(?!\*/).)*\*/[ \t]*$)", re.MULTILINE | re.DOTALL
)
_NO_CALL = "Draw what Anfra.nav holds: the frame makes no call"
_NO_STORE = "Keep it in a variable, or use mb.fold and mb.compact: nothing is stored"
_UNSAFE: Final = (
    ("fetch", r"\bfetch\b", _NO_CALL),
    ("XMLHttpRequest", r"\bXMLHttpRequest\b", _NO_CALL),
    ("WebSocket", r"\bWebSocket\b", _NO_CALL),
    ("EventSource", r"\bEventSource\b", _NO_CALL),
    ("sendBeacon", r"\bsendBeacon\b", _NO_CALL),
    ("RTCPeerConnection", r"\b(?:webkit)?RTCPeerConnection\b", _NO_CALL),
    ("localStorage", r"\blocalStorage\b", _NO_STORE),
    ("sessionStorage", r"\bsessionStorage\b", _NO_STORE),
    ("indexedDB", r"\bindexedDB\b", _NO_STORE),
    (
        "document.cookie",
        r"\bdocument\s*\??\.\s*cookie\b|\[\s*[\"'`]cookie[\"'`]\s*\]",
        _NO_STORE,
    ),
    ("import", r"\bimport\b", "Write what the drawing needs in this one file"),
)
_CLASS = re.compile(r"mb-[a-z0-9]+(?:[-_]+[a-z0-9]+)*")


def shipped_side_sha256() -> str:
    return hashlib.sha256((ASSETS / SHIPPED_SIDE).read_bytes()).hexdigest()


def shell_script_problems(root: Path) -> list[Problem]:
    linked = [
        Problem(
            Path(str(found["file"])),
            0,
            str(found["what"]),
            codes.SHELL_TEMPLATE_MISSING,
            str(found["field"]),
            found["value"],
            str(found["rule"]),
            str(found["suggestion"]),
        )
        for found in folder_file_findings(root, "shell")
    ]
    if linked:
        return linked
    scripts = shell_scripts(root)
    found = [each for name in scripts for each in _script_problems(root, name)]
    return found + _owner_problems(root, scripts)


def _script_problems(root: Path, name: str) -> list[Problem]:
    path = root / name

    def problem(
        line: int,
        what: str,
        code: str,
        value: object,
        rule: str,
        suggestion: str,
        severity: str = "error",
    ) -> Problem:
        return Problem(
            path, line, what, code, name, value, rule, suggestion, severity=severity
        )

    missing = codes.SHELL_TEMPLATE_MISSING
    if (size := oversize(path)) is not None:
        rule = f"A navigation script is at most {SCRIPT_MAX_BYTES} bytes"
        fix = f"Reduce the script to at most {SCRIPT_MAX_BYTES} bytes"
        return [problem(1, "Navigation script is too large", missing, size, rule, fix)]
    if (text := script_text(path)) is None:
        rule = "A navigation script is UTF-8"
        fix = "Save this script as UTF-8"
        return [problem(1, rule, missing, "invalid UTF-8", rule, fix)]
    code = _COMMENT.sub(lambda comment: "\n" * comment.group().count("\n"), text)

    def line_of(offset: int) -> int:
        return code.count("\n", 0, offset) + 1

    found: list[Problem] = []
    for word, pattern, fix in _UNSAFE:
        if match := re.search(pattern, code):
            rule = "A navigation script makes no call, stores nothing and imports none"
            found.append(
                problem(
                    line_of(match.start()),
                    f"{word} in a navigation script",
                    codes.SHELL_TEMPLATE_UNSAFE,
                    word,
                    rule,
                    fix,
                )
            )
    for finding in check_text(code, name):
        refusal = finding.refusal
        if not refusal.code.startswith("kit.literal."):
            continue
        found.append(
            problem(
                finding.line or 1,
                finding.what,
                codes.SHELL_TEMPLATE_LITERAL,
                refusal.value,
                refusal.rule,
                refusal.suggestion or "Use a kit token (mb help kit)",
            )
        )
    for line, colour in script_colours(code):
        found.append(
            problem(
                line,
                f"colour {colour} is typed by hand",
                codes.SHELL_TEMPLATE_LITERAL,
                colour,
                "Colours come from the kit's tokens",
                "Use a token such as var(--mb-ink), var(--mb-surface) or "
                "var(--mb-accent) (mb help kit)",
            )
        )
    known = sorted(set(re.findall(r"\.(mb-[a-z0-9_-]+)", kit_block.css())))
    unknown: dict[str, int] = {}
    for line, token in class_tokens(code):
        if _CLASS.fullmatch(token) and token not in known:
            unknown.setdefault(token, line)
    found += [
        problem(
            line,
            f"class {token} is not the kit's",
            codes.SHELL_TEMPLATE_CLASS,
            token,
            "An mb- class is one of the kit's; your own names have no mb- prefix",
            get_close_matches(token, known, 1, 0)[0],
        )
        for token, line in unknown.items()
    ]
    head = _COPIED.match(text)
    if head and (ASSETS / SHIPPED_SIDE).is_file():
        shipped = shipped_side_sha256()
        if head.group(1) != shipped:
            found.append(
                problem(
                    1,
                    "Our side navigation changed since this copy",
                    codes.SHELL_TEMPLATE_BEHIND,
                    head.group(1),
                    f"The shipped copy of side has sha256 {shipped}",
                    "Compare with mb shell template copy side --dry-run --json, "
                    "take what you want and set the first line's sha256 to the "
                    "shipped one",
                    "warning",
                )
            )
    return found


def _owner_problems(root: Path, scripts: list[str]) -> list[Problem]:
    """A warning when nobody is named to review the scripts."""
    if not scripts:
        return []
    location = next(
        (each for each in CODEOWNERS_PATHS if (root / each).is_file()), None
    )
    if location is not None:
        try:
            ownership = parse_ownership((root / location).read_bytes(), location)
            if all(ownership.owners_for(name) for name in scripts):
                return []
        except RefusalError:
            return []  # the CODEOWNERS checks say what is wrong with the file
    rule = "A navigation script runs for everyone, so shell/ has an owner"
    return [
        Problem(
            root / "shell",
            0,
            "shell/ has no owner in CODEOWNERS",
            codes.CODEOWNERS_COVERAGE,
            "shell/",
            location,
            rule,
            f"Add /shell/ @<owner> to {location or CODEOWNERS_PATHS[0]}",
            severity="warning",
        )
    ]
