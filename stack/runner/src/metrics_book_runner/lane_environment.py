"""Positive environment policies for the trusted lane processes."""

import os
import sys
from collections.abc import Mapping, Sequence
from contextvars import ContextVar
from typing import Literal

from metrics_book.project import Project, ProjectError, WarehouseConfig, load_project
from metrics_book.project.notification_operations import NOTIFICATION_SECRET_NAMES
from metrics_book.project.pipelines import PSEUDONYMIZE_KEY
from metrics_book.project.writes import connection_names
from metrics_book.secrets import load_manifest
from metrics_book.secrets.manifest import (
    CORE_MANIFEST,
    SYNC_DESTINATION_NAME,
    read_entries,
)
from metrics_book_runner.context import (
    SAMPLE_ENVIRONMENT_NAMES,
    SYNC_ACCESS_NAMES,
    SYNC_MASKING_NAMES,
    SYNC_READER_NAMES,
)
from metrics_book_runner.feed_read import apps_with_feeds, token_name
from metrics_book_runner.warehouses import child_environment, warehouse_module

# False explicitly embeds the CLI in a host that owns its process boundary.
CONSOLE_ENTRY: ContextVar[bool | None] = ContextVar("console_entry", default=None)

LaneEnvironment = Literal["build", "sync", "actions", "feeds", "observer", "scheduler"]
PUBLIC = frozenset(
    {
        "PATH",
        "HOME",
        "LANG",
        "LC_CTYPE",
        "LC_ALL",
        "TZ",
        "PROJECT_ROOT",
        "GIT_SHA",
        "LOG_LEVEL",
        "PYTHONUNBUFFERED",
        "PYTHONDONTWRITEBYTECODE",
        # DuckDB's allocator policy, set in the jobs image: no secret, and every
        # process that opens DuckDB needs it (docs/decisions/runner.md).
        "DUCKDB_JE_MALLOC_CONF",
    }
)
if sys.platform == "darwin":
    PUBLIC |= {"__CF_USER_TEXT_ENCODING"}

MONITORING_SECRETS = frozenset({"VICTORIAMETRICS_PASSWORD", "GATUS_TOKEN"})
MONITORING = frozenset({"VICTORIAMETRICS_URL", "GATUS_URL"}) | MONITORING_SECRETS
BUILD_SECRETS = frozenset(
    {
        "DATABASE_URL",
        "BACKUP_DATABASE_URL",
        "OPENAI_API_KEY",
        "GEMINI_API_KEY",
        "REPORT_PREVIEW_PRIVATE_JWK",
        # The worker hands it only to a load child whose package pseudonymizes.
        PSEUDONYMIZE_KEY,
    }
)
BUILD = (
    frozenset(
        [
            "MARTS_URI",
            "BUILD_ARTIFACTS_URI",
            "LOAD_SCRATCH_URI",
            "BUILD_DISK_FLOOR_BYTES",
            # DuckDB's budget is the container's limit less this (dbt_profile).
            "DUCKDB_HEADROOM_BYTES",
            "LOAD_SCRATCH_CEILING_BYTES",
            "MAP_TILES_MAX_BYTES",
            # The lake's folder and the bound on its catalog (D14 of
            # docs/specs/2026-12-09-ducklake-marts.md); the warehouse validates them.
            "LAKE_URI",
            "LAKE_CATALOG_MAX_BYTES",
            # Where the jobs image bakes the pinned DuckLake extension. Without it
            # dbt-duckdb would fetch the extension while a build runs (D9).
            "MB_DUCKDB_EXTENSION_DIR",
            "ANFRA_CONFIG_URI",
            "MB_RUNNER_REQUEST_SOCKET",
            "MB_SYNC_ENABLED",
            "BACKUP_URI",
            "BACKUP_AGE_RECIPIENT",
            "REPORT_PREVIEW_API_URL",
            "REPORT_PREVIEW_ASSETS_URI",
            "PUBLIC_BASE_URL",
            # Where this deployment runs each app, whose feeds the feeds job reads.
            "APP_ORIGINS",
            # The kit render's dev-only folder, and the provider it checks
            # to refuse outside the dev stack (jobs/kit_preview.py).
            "KIT_PREVIEW_URI",
            "KIT_PREVIEW_SCRIPT_SECONDS",
            "MB_SECRETS_PROVIDER",
            "PLAYWRIGHT_BROWSERS_PATH",
            "RUNTIME__DLTHUB_TELEMETRY",
        ]
    )
    | SAMPLE_ENVIRONMENT_NAMES
    | BUILD_SECRETS
)
SYNC_WORKER_CREDENTIAL_NAMES = (
    frozenset({"DATABASE_URL"})
    | MONITORING_SECRETS
    | SYNC_ACCESS_NAMES
    | SYNC_READER_NAMES
    | SYNC_MASKING_NAMES
)
SYNC = (
    frozenset(
        [
            "MARTS_URI",
            "BUILD_ARTIFACTS_URI",
            "SYNC_STATE_URI",
            "SYNC_API_ORIGIN",
            # The links of a notification.
            "PUBLIC_BASE_URL",
            "MB_SYNC_ENABLED",
            "SYNC_DEFINITION_DIGEST",
        ]
    )
    | SYNC_WORKER_CREDENTIAL_NAMES
)
# The action lane's worker also gets the secrets of the project's connections, and no
# login but the one that takes a send. Nothing here reaches a sync, and no sync's
# destination, reader, result writer or masking key is here.
ACTION_WORKER_CREDENTIAL_NAMES = frozenset(
    {"SYNC_GRANT_DATABASE_URL", "VICTORIAMETRICS_PASSWORD"}
)
ACTIONS = (
    frozenset(
        {
            "PUBLIC_BASE_URL",
            # Where this deployment runs each app, whose operations an action sends to.
            "APP_ORIGINS",
            # Where this deployment sends for each connection.
            "CONNECTION_ORIGINS",
            "VICTORIAMETRICS_URL",
        }
    )
    | ACTION_WORKER_CREDENTIAL_NAMES
)
NO_LANE = {
    "INFISICAL_UNIVERSAL_AUTH_CLIENT_ID": "Entrypoint bootstrap only.",
    "INFISICAL_UNIVERSAL_AUTH_CLIENT_SECRET": "Entrypoint bootstrap only.",
}


def lane_of(argv: Sequence[str]) -> LaneEnvironment:
    if argv[0] == "supercronic":
        return "scheduler"
    if "sync-worker" in argv:
        return "sync"
    if "action-worker" in argv:
        return "actions"
    if "feeds-worker" in argv:
        return "feeds"
    if "worker" in argv or "run" in argv:
        return "build"
    return "observer"


def warehouse_build_names(config: WarehouseConfig) -> frozenset[str]:
    module = warehouse_module(config)
    return frozenset(
        value
        for attribute in (
            "URL_VARIABLE",
            "PUBLISHER_URL_VARIABLE",
            "READER_URL_VARIABLE",
            "OWNER_VARIABLE",
            "READER_VARIABLE",
            "BENCHMARK_URL_VARIABLE",
            "DIAGNOSTICS_URL_VARIABLE",
        )
        if isinstance(value := getattr(module, attribute, None), str)
    )


def jobs_secrets(project: Project) -> set[str]:
    manifest = load_manifest(project.root).applying_to(project.stack)
    return {secret.name for secret in manifest.for_container("jobs")}


def lane_environment(
    lane: LaneEnvironment, project: Project | None, source: Mapping[str, str]
) -> dict[str, str]:
    if lane == "scheduler":
        names = {"PATH", "TZ", "MB_RUNNER_REQUEST_SOCKET"}
    elif lane == "actions":
        names = set(PUBLIC | ACTIONS)
        if project is not None:
            names.update(set(connection_names(project.root)) & jobs_secrets(project))
    else:
        names = set(
            PUBLIC | {"DATABASE_URL", "VICTORIAMETRICS_URL", "VICTORIAMETRICS_PASSWORD"}
        )
        if lane == "observer":
            names.update({"MARTS_URI", "ANFRA_CONFIG_URI"})
        elif lane in ("build", "sync", "feeds"):
            if project is None:
                secrets = set()
                entries = read_entries(CORE_MANIFEST, core=True)
            else:
                secrets = jobs_secrets(project)
                entries = load_manifest(project.root).secrets
            core = {secret.name for secret in entries if secret.core}
            names.update(MONITORING)
            if lane in ("build", "feeds"):
                names.update(
                    name for name in BUILD if name not in core or name in secrets
                )
                if project is not None:
                    if lane == "build":
                        names.update(
                            warehouse_build_names(project.stack.warehouse) & secrets
                        )
                    names.update(
                        child_environment(
                            project.stack.warehouse, "dlt_pipeline", secrets
                        ).inherited
                    )
                if lane == "build":
                    names.update(
                        name
                        for name in secrets
                        if name.startswith(("SOURCES__", "DBT_ENV_SECRET_"))
                    )
                else:
                    # It loads and does no more, so of the warehouse's logins it has the
                    # one its load child gets: none that seals, prunes or reads for
                    # others. Of the other secrets it holds the feeds' own.
                    names -= BUILD_SECRETS - {"DATABASE_URL"}
                    if project is not None:
                        names.update(
                            secrets
                            & {
                                token_name(a.name)
                                for a in apps_with_feeds(project.root)
                            }
                        )
            else:
                names.update(SYNC)
                if project is not None:
                    names.update(
                        name
                        for channel, name in NOTIFICATION_SECRET_NAMES.items()
                        if project.stack.notifications.get(channel) is True
                        and name in secrets
                    )
                names.update(
                    name
                    for sync in (project.syncs if project is not None else ())
                    for name in sync.destination.secret_names
                    if name in secrets and SYNC_DESTINATION_NAME.fullmatch(name)
                )
    return {**{name: source[name] for name in names if name in source}, "MB_LANE": lane}


def enter_lane(command: str) -> None:
    console = CONSOLE_ENTRY.get()
    if console is None:
        sys.stderr.write("mbr: lane_entry_required\n")
        raise SystemExit(1)
    if not console:
        return
    lane = lane_of((command,))
    try:
        project = load_project()
    except ProjectError as error:
        sys.stderr.write(f"{error}\n")
        raise SystemExit(2) from None
    environment = lane_environment(lane, project, os.environ)
    if os.environ.keys() != environment.keys() or os.environ.get("MB_LANE") != lane:
        if "MB_LANE" in os.environ:
            extra = sorted(os.environ.keys() - environment.keys())
            missing = sorted(environment.keys() - os.environ.keys())
            changed = ["MB_LANE"] if os.environ.get("MB_LANE") != lane else []
            sys.stderr.write(
                f"mbr: lane_environment_refused extra={extra!r} "
                f"missing={missing!r} changed={changed!r}\n"
            )
            raise SystemExit(1)
        from metrics_book_runner.entry import launch_lane

        launch_lane(environment)
