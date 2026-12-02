"""Findings a check prints as JSON lines: one object a line with `file`, `line`, `what`
and a Refusal's `code`, `field`, `value`, `rule` and `suggestion`.

The runner lifts them out of a check's output into the result's `findings`, so
`mb check --json` and `mb fmt --json` carry them whole, and shows each as a line
for a person.
"""

import json
from collections.abc import Mapping


def render_finding(finding: Mapping[str, object]) -> str:
    """`file:line: what`, and the suggestion when there is one."""
    where = (
        f"{finding['file']}:{finding['line']}" if finding["line"] else finding["file"]
    )
    suggestion = f"; try {finding['suggestion']}" if finding["suggestion"] else ""
    return f"{where}: {finding['what']}{suggestion}"


def split_findings(output: str) -> tuple[tuple[dict[str, object], ...], str]:
    """The findings among the lines of output, and the rest of the output."""
    findings: list[dict[str, object]] = []
    rest: list[str] = []
    for line in output.splitlines():
        try:
            parsed = json.loads(line) if line.startswith("{") else None
        except json.JSONDecodeError:
            parsed = None
        if isinstance(parsed, dict) and {"file", "what", "code"} <= parsed.keys():
            findings.append(parsed)
        else:
            rest.append(line)
    return tuple(findings), "\n".join(rest)
