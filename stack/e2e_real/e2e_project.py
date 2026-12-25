"""The project the real-account tests build: the shop template with the models of
project/, which make each case of an incremental mart with dbt's own statements."""

import json
import re
import shutil
from collections.abc import Mapping, Sequence
from dataclasses import asdict, dataclass, replace
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path

import testkit
from testkit.dbt import run_dbt

from metrics_book.project import Project, load_project

OWN = Path(__file__).with_name("project")
# Models that join the project in the scenario's last part alone.
LATER = Path(__file__).with_name("later")
SHOPS = ("north", "south", "west")
WRONG_SHOP = "nowhere"
DAYS = 30
EVENTS_A_DAY = 4
# The microbatch mart builds one batch for each day from here to today.
BATCHES = 6


@dataclass(frozen=True)
class Event:
    event_id: int
    shop: str
    happened_on: str | None
    happened_at: str
    updated_at: str
    amount: str | None
    note: str | None = None


def moment(day: date, hour: int) -> str:
    return datetime.combine(day, time(hour, 30), UTC).isoformat()


def first_events(today: date) -> list[Event]:
    """Four events on each of the last 30 days, and one without a date."""
    events = []
    for number in range(DAYS * EVENTS_A_DAY):
        day = today - timedelta(days=DAYS - number // EVENTS_A_DAY)
        events.append(
            Event(
                number + 1,
                SHOPS[number % 3],
                day.isoformat(),
                moment(day, number % 24),
                moment(day, 23),
                None if number % 10 == 0 else f"{number * 7}.{number % 10}25",
                f"note {number}" if number % 4 == 0 else None,
            )
        )
    undated = Event(9001, "north", None, moment(today, 1), moment(today, 1), "1.5")
    return [*events, undated]


def on(events: Sequence[Event], day: date) -> list[Event]:
    return [event for event in events if event.happened_on == day.isoformat()]


def changed_events(events: Sequence[Event], today: date) -> list[Event]:
    """Later events of known days, with one more second on the clock of each change:
    two added, two with another value, one moved to another day, one removed, one whole
    day removed, and one more without a date."""
    now = moment(today, 2)
    two, four, old = (today - timedelta(days=days) for days in (2, 4, 20))
    gone = {on(events, two)[0].event_id, *(e.event_id for e in on(events, four))}
    kept = {e.event_id: e for e in events if e.event_id not in gone}
    for event in (on(events, two)[1], on(events, old)[0]):
        kept[event.event_id] = replace(event, amount="0.0001", updated_at=now)
    moved = on(events, old)[1]
    kept[moved.event_id] = replace(
        moved, happened_on=two.isoformat(), note=None, updated_at=now
    )
    added = [
        Event(9101, "west", two.isoformat(), now, now, "10.0000", "added"),
        Event(9102, "south", today.isoformat(), now, now, "-3.2500"),
        Event(9103, "south", None, now, now, None, "no date"),
    ]
    return [*kept.values(), *added]


def later(events: Sequence[Event], today: date, number: int) -> list[Event]:
    """One more event yesterday, for a run that has to show something new."""
    now = moment(today, 2 + number)
    day = today - timedelta(days=1)
    return [
        *events,
        Event(9200 + number, "north", day.isoformat(), now, now, str(number)),
    ]


def write_events(root: Path, events: Sequence[Event]) -> None:
    path = root / "pipelines/e2e_events/events.json"
    path.write_text(json.dumps([asdict(event) for event in events]))


def own_models() -> set[str]:
    return {path.stem for folder in (OWN, LATER) for path in folder.rglob("*.sql")}


def set_warehouse(root: Path, warehouse: str, settings: Mapping[str, object]) -> None:
    # Edited as text: a YAML round trip would turn the key `off` into false.
    stack = root / "stack.yml"
    chosen = (
        f"warehouse:\n  type: {warehouse}\n  settings: {json.dumps(dict(settings))}"
    )
    text, changed = re.subn(
        r"^warehouse:\n  type: .*\n  settings: .*$",
        lambda _: chosen,
        stack.read_text(),
        flags=re.M,
    )
    assert changed == 1
    text = re.sub(r"^schedules:\n(?:[ -].*\n)*", "schedules: []\n", text, flags=re.M)
    stack.write_text(text)


def on_duckdb(root: Path, settings: Mapping[str, object]) -> Project:
    set_warehouse(root, "duckdb", settings)
    return load_project(root)


def add_own_models(root: Path, *, today: date, left_out: Sequence[str] = ()) -> None:
    shutil.copytree(OWN, root, dirs_exist_ok=True)
    for name in left_out:
        for path in root.rglob(f"{name}.sql"):
            path.unlink()
    variables = {"e2e_begin": (today - timedelta(days=BATCHES)).isoformat()}
    with (root / "transform/dbt_project.yml").open("a") as file:
        file.write(f"\nvars: {json.dumps(variables)}\n")
    write_events(root, first_events(today))


def make_project(
    root: Path,
    warehouse: str,
    settings: Mapping[str, object],
    *,
    today: date,
    left_out: Sequence[str] = (),
) -> Project:
    testkit.example(root)
    add_own_models(root, today=today, left_out=left_out)
    set_warehouse(root, warehouse, settings)
    run_dbt("deps", "--project-dir", str(root / "transform"))
    return load_project(root)
