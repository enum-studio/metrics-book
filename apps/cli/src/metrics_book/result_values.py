"""Calendar comparisons for cells already declared to mean dates."""

import re
from datetime import date

DAY = re.compile(r"^(\d{4}-\d{2}-\d{2})(?:T00:00:00(?:\.0+)?Z?)?$")


def calendar_date(value: str) -> str:
    match = DAY.fullmatch(value)
    if match is None:
        raise ValueError("A date cell must be a calendar date or its day's start")
    return date.fromisoformat(match[1]).isoformat()
