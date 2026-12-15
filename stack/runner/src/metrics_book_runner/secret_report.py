"""What the jobs container says of its own secrets: which are set, four
characters where the manifest allows them, and marks that show a change
(docs/specs/2026-12-15-secrets-screen.md, S1). The api has a twin in
apps/api/src/secrets/report.ts.
"""

import json
import threading
import time
from collections.abc import Mapping
from contextlib import suppress
from dataclasses import dataclass

import psycopg
import typer

from metrics_book.project import Project
from metrics_book.secrets import load_manifest
from metrics_book.secrets.screen_hint import change_mark, screen_hint

# The change marks' key comes from the container's own login, which it always
# holds and the database does not.
KEY_NAME = "DATABASE_URL"
RETRY_SECONDS = 30
REPEAT_SECONDS = 3600


@dataclass(frozen=True)
class SecretReport:
    commit: str
    key_mark: str
    items: str


def secret_report(project: Project, environ: Mapping[str, str]) -> SecretReport:
    manifest = load_manifest(project.root).applying_to(project.stack)
    last4 = {secret.name for secret in manifest.secrets if secret.last4}
    key = environ[KEY_NAME]
    items = []
    for name in manifest.environment_names("jobs"):
        # An empty variable is a missing secret.
        if value := environ.get(name):
            items.append(
                {
                    "name": name,
                    "state": "set",
                    "hint": screen_hint(name, value, last4=name in last4),
                    "change_mark": change_mark(key, name, value),
                }
            )
        else:
            items.append({"name": name, "state": "missing"})
    return SecretReport(
        environ["GIT_SHA"], change_mark(key, KEY_NAME, key), json.dumps(items)
    )


def start_secret_report(project: Project, environ: Mapping[str, str]) -> None:
    """Builds the report here, before any lane runs project code, and leaves the
    sending to a thread that holds the report and the one login it sends with."""
    try:
        report = secret_report(project, environ)
    except Exception as error:
        unavailable(error)
        return
    threading.Thread(
        target=keep_reporting,
        args=(environ[KEY_NAME], report),
        name="secret-report",
        daemon=True,
    ).start()


def keep_reporting(database_url: str, report: SecretReport) -> None:
    while True:
        try:
            send(database_url, report)
            wait = REPEAT_SECONDS
        except Exception as error:
            unavailable(error)
            wait = RETRY_SECONDS
        time.sleep(wait)


def send(database_url: str, report: SecretReport) -> None:
    with psycopg.connect(
        database_url,
        autocommit=True,
        connect_timeout=2,
        options="-c statement_timeout=2s -c lock_timeout=2s",
        # A server that went quiet cannot cancel a statement; the kernel gives up.
        tcp_user_timeout=5000,
    ) as connection:
        connection.execute(
            "select public.secret_report_write(%s, %s, %s::jsonb)",
            (report.commit, report.key_mark, report.items),
        )


def unavailable(error: Exception) -> None:
    # The class alone: driver text can hold the login, and a name is not for a log.
    with suppress(OSError):
        typer.echo(
            f"mbr: secrets.report_unavailable ({type(error).__name__})", err=True
        )
