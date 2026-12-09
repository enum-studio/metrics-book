"""Protected core entry point for one notification batch, with scoped credentials."""

import json
import os
import sys
from pathlib import Path

import psycopg

from metrics_book.project import load_project
from metrics_book.project.notification_operations import NOTIFICATION_SECRET_NAMES
from metrics_book.project.pages import load_shell
from metrics_book.project.ui import default_ui
from metrics_book_runner.notify_lane import deliver_next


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
            )
    except Exception:
        sys.stderr.write("notification_delivery_failed\n")
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
