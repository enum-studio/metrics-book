"""Protected core entry point for one notification batch, with scoped credentials."""

import json
import os
import random
import sys
from pathlib import Path

import psycopg

from metrics_book.page_catalog import named_fields
from metrics_book.project import ProjectError, load_project
from metrics_book.project.metric_values import read_metric_values
from metrics_book.project.notification_operations import NOTIFICATION_SECRET_NAMES
from metrics_book.project.pages import load_shell
from metrics_book.project.slack_channels import alert_channels, slack_channels
from metrics_book.project.ui import default_ui
from metrics_book.project.value_names import ValueNames
from metrics_book.semantic_rules.aml import AmlReadError, read_repo
from metrics_book_runner.notify_lane import deliver_next


def _value_names(root: Path) -> ValueNames:
    """The project's own names for stored values and which fields are primary
    keys, as a page gets them. A file nobody can read leaves the message with
    plain names: it never stops a delivery."""
    semantic = root / "semantic"
    try:
        fields = named_fields(read_metric_values(semantic), read_repo(semantic))
    except (ProjectError, AmlReadError, OSError, UnicodeError):
        return {}
    return {each["field"]: each for each in fields}


def main() -> None:
    names = {"SYNC_GRANT_DATABASE_URL", *NOTIFICATION_SECRET_NAMES.values()}
    credentials = {name: os.environ.pop(name) for name in names if name in os.environ}
    try:
        raw = sys.stdin.buffer.read(16385)
        if len(raw) > 16384:
            raise ValueError("notification_request_bound")
        request = json.loads(raw)
        if not isinstance(request, dict) or set(request) != {"root", "public_base_url"}:
            raise ValueError("notification_request_shape")
        if not all(isinstance(value, str) for value in request.values()):
            raise ValueError("notification_request_shape")
        project = load_project(Path(request["root"]))
        enabled = tuple(
            channel
            for channel in NOTIFICATION_SECRET_NAMES
            if project.stack.notifications.get(channel) is True
        )
        email_from = project.stack.notifications.get("email_from", "")
        if not isinstance(email_from, str):
            raise ValueError("notification_email_from")
        # Links follow what the project's web app serves, read from the same
        # reviewed project root as stack.yml (docs/decisions/links.md).
        ui = default_ui(load_shell(project.root).get("ui"))
        with psycopg.connect(
            credentials["SYNC_GRANT_DATABASE_URL"],
            autocommit=True,
            connect_timeout=2,
            options="-c statement_timeout=1500ms -c lock_timeout=500ms",
        ) as connection:
            deliver_next(
                connection,
                enabled=enabled,
                credentials=credentials,
                email_from=email_from,
                public_base_url=request["public_base_url"],
                ui=ui,
                value_names=_value_names(project.root),
                slack_channels=slack_channels(project.root),
                alert_channels=alert_channels(project.root),
                # Each child delivers one thing and knows no other child.
                messages_first=random.random() < 0.5,
            )
    except Exception:
        sys.stderr.write("notification_delivery_failed\n")
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
