"""The terminal text of `mb secrets status`: what the containers report, by area."""

from datetime import datetime

from metrics_book.remote import JsonObject, JsonValue
from metrics_book.remote.display import cell

STATES = {
    "set": "set",
    "missing": "missing, required",
    "not_set": "not set, optional",
    "not_reported": "not reported",
    "held_on_server": "on the server",
}
COUNTS = {
    "set": "set",
    "missing": "missing",
    "not_set": "not set, optional",
    "not_reported": "not reported",
    "held_on_server": "on the server",
    "due": "due for rotation",
}
NOTES = (
    "A container reports on itself, and a report can be forged: read this, and let "
    "nothing act on it.",
    "No hints here. They are on the Secrets page in Settings, and from mb secrets "
    "show for whoever holds the provider's credential.",
)


def _objects(value: JsonValue) -> list[JsonObject]:
    assert isinstance(value, list)
    return [each for each in value if isinstance(each, dict)]


def _day(value: JsonValue) -> str:
    return cell(value)[:10]


def _reporter(reporter: JsonObject) -> str:
    at = reporter["reported_at"]
    if at is None:
        return f"{cell(reporter['container'])} has not reported."
    text = f"{cell(reporter['container'])} reported {cell(at)}"
    if reporter["stale"]:
        text += ", over 3 hours ago"
    if reporter["other_version"]:
        text += ", from another version than the api's"
    return text + "."


def _held(held: JsonObject, required: JsonValue, now: datetime) -> str:
    """What one container says of one secret."""
    state = held["state"]
    if state == "missing" and not required:
        state = "not_set"
    text = STATES[str(state)]
    if held["since"] is None:
        return text
    text += f", {'since' if held['since_exact'] else 'first seen'} "
    text += _day(held["since"])
    if held["maybe_since"] is not None:
        text += f", maybe replaced {_day(held['maybe_since'])}"
    rotate_by = held["rotate_by"]
    if rotate_by is not None:
        late = datetime.fromisoformat(str(rotate_by)) < now
        text += f", {'rotation overdue since' if late else 'rotate by'} "
        text += _day(rotate_by)
    return text


def _secret(secret: JsonObject, now: datetime) -> list[str]:
    if secret["state"] == "held_on_server":
        said = {"": STATES["held_on_server"]}
    else:
        said = {
            cell(held["container"]): _held(held, secret["required"], now)
            for held in _objects(secret["containers"])
        }
    texts = set(said.values())
    # One line when every container says the same, else one for each.
    lines = [
        f"  {cell(secret['name'])}" + (f": {texts.pop()}" if len(texts) == 1 else "")
    ]
    if texts:
        lines += [f"    {container}: {text}" for container, text in said.items()]
    lines.append(f"    {cell(secret['description'])}")
    lines.append(f"    used by {cell(secret['used_by'])}")
    if secret["state"] == "missing" and secret["how_to_get"]:
        lines.append(f"    get it: {cell(secret['how_to_get'])}")
    return lines


def secrets_text(data: JsonValue, now: datetime) -> str:
    assert isinstance(data, dict)
    summary = data["summary"]
    assert isinstance(summary, dict)
    counts = ", ".join(f"{cell(summary[key])} {word}" for key, word in COUNTS.items())
    lines = [f"{cell(summary['total'])} secrets: {counts}."]
    lines += [_reporter(each) for each in _objects(data["containers"])]
    areas: dict[str, list[str]] = {}
    for secret in _objects(data["secrets"]):
        area = cell(secret["area"]).replace("_", " ").capitalize()
        areas.setdefault(area, []).extend(_secret(secret, now))
    for area, rows in areas.items():
        lines += ["", area, *rows]
    lines.append("")
    if data["not_shown"]:
        lines.append(f"{cell(data['not_shown'])} more you may not list.")
    return "\n".join([*lines, *NOTES])
