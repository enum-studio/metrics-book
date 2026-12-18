"""The Slack channels a project alert may name, listed in stack.yml."""

from collections.abc import Mapping
from pathlib import Path
from typing import Any

from metrics_book.project import STACK_FILE, parse_yaml

PREFIX = "channel:"


def slack_channels(root: Path) -> dict[str, str]:
    """Each listed channel's name and Slack id; none where stack.yml lists none."""
    path = root / STACK_FILE
    document = parse_yaml(STACK_FILE, path.read_text()) if path.is_file() else {}
    notifications = document.get("notifications") if isinstance(document, dict) else {}
    listed = (
        notifications.get("slack_channels") if isinstance(notifications, dict) else {}
    )
    if not isinstance(listed, dict):
        return {}
    return {str(name): str(channel) for name, channel in listed.items()}


def channel_targets(alert: Mapping[str, Any]) -> tuple[str, ...]:
    """The channels an alert's notify names, in order."""
    return tuple(
        target.removeprefix(PREFIX)
        for target in alert.get("notify", ())
        if target.startswith(PREFIX)
    )


def an_alert_names_a_channel(root: Path) -> bool:
    """Whether a change to what a channel may read or be called needs a check."""
    folder = root / "alerts"
    return folder.is_dir() and any(
        PREFIX.encode() in path.read_bytes()
        for path in folder.glob("*.yml")
        if path.is_file()
    )
