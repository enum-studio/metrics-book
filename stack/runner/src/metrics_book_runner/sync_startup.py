"""Release preflight for automatic sync startup, before any queue claim."""

import json
import os
import sys
from collections.abc import Mapping

import psycopg

from metrics_book.definition_digest import definition_digest
from metrics_book.output.codes import SYNC_CREDENTIALS_TOO_LARGE, SYNC_STARTUP_REFUSALS
from metrics_book.project import Project
from metrics_book.project.app_origins import development_stack
from metrics_book.project.connection_operations import has_connection_actions
from metrics_book.project.notification_operations import NOTIFICATION_SECRET_NAMES
from metrics_book.project.sync_adapters import ADAPTERS
from metrics_book.project.warehouse_traits import warehouse_has_sync_reader_role
from metrics_book.project.writes import action_apps, connection_names
from metrics_book_runner.identity import (
    CredentialPayloadTooLargeError,
    credential_payload,
    is_worker,
    sync_credentials,
)
from metrics_book_runner.lane_environment import lane_environment
from metrics_book_runner.sync_monitoring import observe_private_state
from metrics_book_runner.sync_preview import SyncRefusedError


def delivery_commands(project: Project) -> list[list[str]]:
    """The workers that send for this project: one for syncs and notifications, one for
    actions, each only where it has work."""
    actions = has_connection_actions(project.root)
    notifications = {
        name
        for channel, name in NOTIFICATION_SECRET_NAMES.items()
        if project.stack.notifications.get(channel) is True
    }
    if not project.syncs and not actions and not notifications:
        return []
    # `mb dev up` makes no login for the sender, so an action that sends would
    # keep the other workers from starting. Without the login nothing can be sent,
    # so a development stack with only such actions starts with no sender. A
    # deployed stack may have a loopback address too, behind a tunnel, so the
    # mark of the dev overlay is asked for as well.
    if (
        actions
        and not project.syncs
        and not notifications
        and os.environ.get("MB_DEV_STACK") == "1"
        and development_stack(os.environ.get("PUBLIC_BASE_URL", ""))
        and not os.environ.get("SYNC_GRANT_DATABASE_URL")
    ):
        sys.stderr.write(
            "sync_worker_off: this development stack has no "
            "SYNC_GRANT_DATABASE_URL, so what an action sends does not leave it. "
            "mb apps try <app> --queued delivers what goes to an app on this machine.\n"
        )
        return []
    syncs = bool(project.syncs or notifications)
    if syncs:
        refuse_large_credentials(
            sync_credentials(lane_environment("sync", project, os.environ), worker=True)
        )
    if actions:
        refuse_large_credentials(
            sync_credentials(
                lane_environment("actions", project, os.environ),
                worker=True,
                action=True,
            )
        )
    if not is_worker() or os.environ.get("MB_SYNC_ENABLED") != "1":
        raise SyncRefusedError("sync.state_insecure")
    if os.environ.get("SYNC_DEFINITION_DIGEST") != definition_digest(project.root):
        raise SyncRefusedError("sync.definition_changed")
    required = {
        "SYNC_STATE_URI",
        "VICTORIAMETRICS_URL",
        "VICTORIAMETRICS_PASSWORD",
        "GATUS_URL",
        "GATUS_TOKEN",
        "SYNC_GRANT_DATABASE_URL",
    }
    if project.syncs:
        required.add("SYNC_RESULT_WRITER_DATABASE_URL")
    if project.syncs and warehouse_has_sync_reader_role(project.stack.warehouse.type):
        required.add("WAREHOUSE_EXPORT_READER_DATABASE_URL")
    if actions:
        required.update(connection_names(project.root))
        if action_apps(project.root):
            # What is signed for an app names this stack.
            required.add("PUBLIC_BASE_URL")
    if notifications:
        required.update(notifications | {"PUBLIC_BASE_URL"})
    required.update(
        name for sync in project.syncs for name in sync.destination.secret_names
    )
    if any(not os.environ.get(name) for name in required):
        raise SyncRefusedError("sync.unavailable")
    if any(
        sync.destination.adapter not in {adapter.name for adapter in ADAPTERS}
        for sync in project.syncs
    ):
        raise SyncRefusedError("sync.non_idempotent")
    # These read-only probes neither enable roles nor grant access. NOLOGIN is
    # intentional until the operator has reviewed and provisioned the project.
    roles = [
        ("SYNC_GRANT_DATABASE_URL", "sync_grant_consumer"),
    ]
    if project.syncs:
        roles.append(("SYNC_RESULT_WRITER_DATABASE_URL", "sync_result_writer"))
    if project.syncs and warehouse_has_sync_reader_role(project.stack.warehouse.type):
        roles.append(
            ("WAREHOUSE_EXPORT_READER_DATABASE_URL", "warehouse_export_reader")
        )
    # The project login can set database defaults for the warehouse, and startup
    # options outrank them, so its timeouts cannot make this probe refuse.
    options = (
        "-c statement_timeout=1500ms -c default_transaction_read_only=on "
        "-c lock_timeout=0 -c idle_in_transaction_session_timeout=0 "
        "-c transaction_timeout=0 -c idle_session_timeout=0"
    )
    for variable, role in roles:
        with psycopg.connect(
            os.environ[variable],
            connect_timeout=2,
            options=options,
        ) as connection:
            row = connection.execute(
                "select current_user= %s and not rolsuper and not rolcreatedb "
                "and not rolcreaterole and not rolreplication and not rolbypassrls "
                "and not exists(select from pg_auth_members where member=pg_roles.oid) "
                "from pg_roles where rolname=current_user",
                (role,),
            ).fetchone()
            if row != (True,):
                raise SyncRefusedError("sync.unavailable")
    from metrics_book_runner.warehouses import prepare_sync_inputs

    if project.syncs:
        prepare_sync_inputs(project.stack.warehouse)
    uri = os.environ["SYNC_STATE_URI"]
    for sync in project.syncs:
        observe_private_state(uri, sync.name, ())
    return [
        *([[sys.argv[0], "sync-worker", "--state-uri", uri]] if syncs else []),
        *([[sys.argv[0], "action-worker"]] if actions else []),
    ]


def refuse_large_credentials(credentials: Mapping[str, str]) -> None:
    """Each worker gets its credentials over one pipe, which holds so much."""
    try:
        credential_payload(credentials)
    except CredentialPayloadTooLargeError as error:
        largest = sorted(
            credentials,
            key=lambda name: (
                -len(json.dumps({name: credentials[name]}).encode()),
                name,
            ),
        )[:3]
        raise SyncRefusedError(
            SYNC_CREDENTIALS_TOO_LARGE,
            value=error.size,
            suggestion=SYNC_STARTUP_REFUSALS[SYNC_CREDENTIALS_TOO_LARGE][2]
            + f" Largest credentials: {', '.join(largest)}.",
        ) from None
