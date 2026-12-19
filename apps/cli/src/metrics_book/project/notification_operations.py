"""Core-reviewed notification destinations, independent of project connections."""

from dataclasses import dataclass
from pathlib import Path

from metrics_book.project import parse_stack


@dataclass(frozen=True)
class NotificationOperation:
    name: str
    origin: str
    method: str
    path: str
    secret_name: str
    content_type: str = "application/json"
    auth_header: str = "Authorization"


NOTIFICATION_OPERATIONS = (
    NotificationOperation(
        "resend_email",
        "https://api.resend.com",
        "POST",
        "/emails",
        "NOTIFY__EMAIL__API_KEY",
    ),
    NotificationOperation(
        "slack_lookup",
        "https://slack.com",
        "POST",
        "/api/users.lookupByEmail",
        "NOTIFY__SLACK__TOKEN",
        "application/x-www-form-urlencoded",
    ),
    NotificationOperation(
        "slack_channel",
        "https://slack.com",
        "POST",
        "/api/conversations.info",
        "NOTIFY__SLACK__TOKEN",
        "application/x-www-form-urlencoded",
    ),
    NotificationOperation(
        "slack_message",
        "https://slack.com",
        "POST",
        "/api/chat.postMessage",
        "NOTIFY__SLACK__TOKEN",
    ),
)
NOTIFICATION_SECRET_NAMES = {
    "email": "NOTIFY__EMAIL__API_KEY",
    "slack": "NOTIFY__SLACK__TOKEN",
}


def has_notifications(root: Path) -> bool:
    settings = parse_stack(
        (root / "stack.yml").read_text(),
        allow_missing_search=(root / "access/anonymous.yml").exists(),
    ).notifications
    return any(settings.get(channel) is True for channel in NOTIFICATION_SECRET_NAMES)
