"""The pieces every brand rule is built from: a measured check, a choice among
names, and the nearest name for a suggestion."""

import difflib

from metrics_book.output.result import Check


def verdict(
    code: str,
    field: str,
    value: str | float | None,
    rule: str,
    passed: bool,
    suggestion: str | None = None,
) -> Check:
    """A check; a suggestion only means something when it failed."""
    return Check(code, field, value, rule, passed, None if passed else suggestion)


def nearest_name(value: str, choices: list[str] | tuple[str, ...]) -> str | None:
    """The choice that holds the value or sits in it (plex: ibm-plex-sans), else the
    closest by spelling."""
    inside = [c for c in choices if len(value) > 2 and (value in c or c in value)]
    close = difflib.get_close_matches(value, choices, n=1, cutoff=0.5)
    found = inside or close
    return found[0] if found else None


def choice(
    code: str,
    field: str,
    value: object,
    choices: tuple[str, ...],
    rule: str = "one of",
) -> Check:
    shown = str(value)
    return verdict(
        code,
        field,
        shown,
        f"{rule}: {', '.join(choices)}",
        isinstance(value, str) and value in choices,
        nearest_name(shown, choices) or choices[0],
    )
