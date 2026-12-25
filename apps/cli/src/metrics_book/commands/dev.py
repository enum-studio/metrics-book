"""mb dev: the stack on this machine, in Docker."""

from pathlib import Path
from typing import Annotated

import typer

from metrics_book.commands import JsonOption, project_unusable
from metrics_book.dev import DevError, stack
from metrics_book.dev import clean as clean_module
from metrics_book.dev.app_origins import local_app_origins
from metrics_book.dev.images import CoreImageError
from metrics_book.dev.process import Executor, SubprocessExecutor
from metrics_book.dev.workspace import Workspace, locate
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.output.result import Result, emit, refusing

executor: Executor = SubprocessExecutor()

CoreOption = Annotated[
    Path | None,
    typer.Option(
        "--core",
        help=(
            "A checkout of the Metrics Book core to build the core's images from, "
            "instead of the release this project's stack.yml pins."
        ),
    ),
]

app = typer.Typer(
    no_args_is_help=True,
    help=(
        "Run the whole stack on this machine, in Docker. In a project it runs the "
        "core's images at the version stack.yml pins; in the core's checkout it "
        "builds them and runs examples/ecommerce. The compose project name and the "
        "api's port come from a hash of the project's path, so several checkouts "
        "run side by side. MB_DEV_PORT sets the port instead, for a tool that must "
        "know it up front. MB_DEV_NAMESPACE gives parallel runs their own compose "
        "name and port."
    ),
)


DEV_CODES = (
    codes.DEV_REFUSED,
    codes.PROJECT_UNUSABLE,
    codes.BUILD_CORE_VERSION_MISMATCH,
    codes.BUILD_CORE_IMAGE_UNAVAILABLE,
    codes.WAREHOUSE_DROPS_INVALID,
)


def stack_refused(error: DevError) -> RefusalError:
    """The stack could not do what was asked: Docker, the images, a service."""
    if isinstance(error, CoreImageError):
        error.refusal.changed = error.changed + error.refusal.changed
        return error.refusal
    refusal = refuse(
        codes.DEV_REFUSED,
        str(error),
        field=error.field,
        value=error.value,
        suggestion=error.suggestion,
    )
    refusal.changed = error.changed
    return refusal


def workspace_here(core: Path | None = None) -> Workspace:
    try:
        return locate(Path.cwd(), core)
    except DevError as error:
        raise project_unusable(error) from error


def document(started: stack.Stack, **extra: object) -> dict[str, object]:
    return {
        "project_name": started.identity.project_name,
        "port": started.identity.port,
        "url": started.url,
        "connector_url": started.connector_url,
        **extra,
    }


@app.command()
@refusing(
    "dev up",
    (
        *DEV_CODES,
        codes.DEV_REMOTE_TARGET,
        codes.DEV_STACK_STOPPED,
        codes.DEV_PIPELINE_UNKNOWN,
        codes.DEV_RUN_FAILED,
        codes.DEV_RUN_PENDING,
        codes.DEV_RUN_STATUS_INVALID,
        codes.PROJECT_ASSIGNMENTS_RETIRED,
        *codes.BRAND,
        *codes.STYLES,
        *codes.LAYOUTS,
        codes.SECRETS_CHECK,
        codes.SECRETS_REFUSED,
        *codes.CODEOWNERS_PARSE,
        codes.SYNC_ADAPTER_UNREGISTERED,
        codes.WAREHOUSE_BUILD_NOT_READY,
    ),
)
def up(
    core: CoreOption = None,
    json_output: JsonOption = False,
    with_monitoring: Annotated[
        bool,
        typer.Option(
            "--with-monitoring",
            help=(
                "Bootstrap local monitoring credentials and start the "
                "restarts_only profile. Create the local textfiles folder "
                "and empty .gitkeep when absent; JSON lists created paths in changed."
            ),
        ),
    ] = False,
    wait: Annotated[
        bool,
        typer.Option(
            "--wait",
            help=(
                "Wait until the sample data run has passed, catalog included, "
                "and exit by its outcome."
            ),
        ),
    ] = False,
    app_at: Annotated[
        list[str] | None,
        typer.Option(
            "--app",
            metavar="NAME=ORIGIN",
            help=(
                "Where you run an app of apps/ on this machine, such as "
                "purchasing=http://purchasing.localhost:5174. Repeat it for each "
                "app, and at each mb dev up: it is for this start alone."
            ),
        ),
    ] = None,
    wait_timeout: Annotated[
        int,
        typer.Option(
            "--wait-timeout",
            min=1,
            help="Seconds to wait with --wait; the run continues after timeout.",
        ),
    ] = 3600,
) -> None:
    """Build the images and start the stack, with the dev sign-in on and sample data.

    The stack answers before its sample data is in: pages read empty and the
    catalog names none of the project's metrics until the sample data run has
    loaded, built, published and catalogued it. --wait waits for that run,
    as `docker compose up --wait` waits for health, and reports it under
    sample_data: outcome, rows, duration_ms and the failed step; a failed run
    exits 1 (dev.run_failed). Without a requested run there is nothing to
    wait for, and sample_data is null.

    Stage a pending dev admin with the local first-admin command.
    Both dev sign-in locks are required. Startup never recovers initialized state.

    Requests chain unless a run passed, is alive or a request remains untaken.
    Sample data loads in the background; watch it with mb dev logs jobs.
    A declared report_preview account gets a checkout-local throwaway key,
    kept privately under .metrics_book/state/dev and delivered only to jobs.
    A preview bootstrap refusal leaves previews off and reports how to enable them.

    A cerbos container that still mounts /policies, from before 0.1, is removed
    first so compose creates it afresh; changed then lists containers/cerbos.

    Needs Docker Engine 28 or newer. The secrets provider is `env`: the developer's
    own keys for a source go in .env.local, which Git ignores, and the database
    passwords are made for this checkout and kept under .metrics_book/state, which
    Git ignores too. Prints the preview URL and the connector's URL: put its port
    in place of <port> in .mcp.json (Claude Code), .codex/config.toml (Codex) and
    .cursor/mcp.json (Cursor).

    build.core_version_mismatch means stack.core differs from this mb's version.
    build.core_image_unavailable means a core image is neither local nor available
    from the registry. Use --core <path> to build from a core checkout.

    --app opens an app with its own backend from this machine. The file in apps/
    keeps its https origin, and a deployed stack has no such option. The origin is
    http://<name>.localhost:<port>: a browser sends an app at localhost itself the
    sign-in cookie of the stack, on any port. mb dev up does not start the app.

    --with-monitoring requires dev admin access and a monitoring service account
    declared in access/. Configure Alertmanager's test receiver before
    starting it: public settings in stack.yml monitoring:, receiver credentials
    in .metrics_book/state/dev/receiver.env (gitignored, mode 0600; Alertmanager only).
    Bootstrap never changes access declarations or prints a token.

    Example: mb dev up --json
    """
    workspace = workspace_here(core)
    try:
        started = stack.up(
            workspace,
            executor,
            with_monitoring=with_monitoring,
            app_origins=local_app_origins(workspace.project.root, app_at or ()),
        )
        sample_data = (
            stack.run_job(
                workspace,
                executor,
                "chain",
                wait=True,
                dry_run=False,
                timeout=wait_timeout,
                request_id=started.sample_data_request_id,
            )
            if wait and started.sample_data_request_id
            else None
        )
    except DevError as error:
        raise stack_refused(error) from error
    emit(
        "dev up",
        Result(
            changed=started.changed,
            details=document(
                started,
                images=started.images.environment(),
                sample_data_request_id=started.sample_data_request_id,
                sample_data_watch="mb dev logs jobs",
                **({"sample_data": sample_data} if wait else {}),
                previews=started.previews,
                apps=dict(started.app_origins),
            ),
        ),
        json_output=json_output,
        text=(
            f"The stack {started.identity.project_name} is up.\n"
            f"Preview: {started.url}\nConnector: {started.connector_url}"
            + "".join(
                f"\nApp {name}: start it at {origin}, for {started.url}"
                for name, origin in started.app_origins
            )
            + (
                f"\nReport previews are off ({started.previews['code']}). "
                f"{started.previews['suggestion']}"
                if started.preview_refusal
                else ""
            )
            + (
                f"\nSample data is in: {sample_data['rows']} rows in "
                f"{sample_data['duration_ms']} ms."
                if sample_data is not None
                else "\nSample data is loading. Watch it with mb dev logs jobs."
                if started.sample_data_request_id
                else ""
            )
            + (
                "\nCerbos was recreated without its old /policies mount."
                if "containers/cerbos" in started.changed
                else ""
            )
        ),
    )


@app.command()
@refusing("dev down", DEV_CODES)
def down(json_output: JsonOption = False) -> None:
    """Stop the stack and remove its containers. The database and the data stay.

    Example: mb dev down --json
    """
    stopped = _stop(volumes=False)
    emit(
        "dev down",
        Result(details=document(stopped, volumes_removed=False)),
        json_output=json_output,
        text=f"The stack {stopped.identity.project_name} is down; its data stays.",
    )


@app.command()
@refusing("dev reset", DEV_CODES)
def reset(json_output: JsonOption = False) -> None:
    """Stop the stack and throw its data away: the database, the marts, the build.

    Nothing asks first: the command is the confirmation.

    Example: mb dev reset --json
    """
    stopped = _stop(volumes=True)
    emit(
        "dev reset",
        Result(details=document(stopped, volumes_removed=True)),
        json_output=json_output,
        text=f"The stack {stopped.identity.project_name} is down, its data gone.",
    )


@app.command()
@refusing("dev logs", DEV_CODES)
def logs(
    service: Annotated[
        str, typer.Argument(help="A service of compose.yml, like api or jobs.")
    ],
    tail: Annotated[
        int, typer.Option("--tail", min=1, help="How many of the last lines to show.")
    ] = 200,
    json_output: JsonOption = False,
) -> None:
    """Show the last lines a service wrote.

    Example: mb dev logs api --tail 50 --json
    """
    workspace = workspace_here()
    try:
        text = stack.logs(workspace, executor, service, tail)
    except DevError as error:
        raise stack_refused(error) from error
    emit(
        "dev logs",
        Result(details={"service": service, "log": text}),
        json_output=json_output,
        text=text.rstrip("\n"),
    )


@app.command()
@refusing(
    "dev run",
    (
        *DEV_CODES,
        codes.DEV_STACK_STOPPED,
        codes.DEV_CHAIN_RUNNING,
        codes.DEV_PIPELINE_UNKNOWN,
        codes.DEV_REMOTE_TARGET,
        codes.DEV_REQUEST_ID_INVALID,
        codes.DEV_RUN_FAILED,
        codes.DEV_RUN_PENDING,
        codes.DEV_RUN_STATUS_INVALID,
        *codes.BRAND,
    ),
)
def run(
    pipeline: Annotated[str, typer.Argument(help="A runner job, usually chain.")],
    wait: Annotated[
        bool, typer.Option("--wait", help="Wait for the run and exit by its outcome.")
    ] = False,
    dry_run: Annotated[
        bool, typer.Option("--dry-run", help="Show the job without requesting it.")
    ] = False,
    timeout: Annotated[
        int,
        typer.Option(
            "--timeout",
            min=1,
            help="Seconds to wait with --wait; the run continues after timeout.",
        ),
    ] = 600,
    json_output: JsonOption = False,
) -> None:
    """Request one job on this checkout's local dev stack.

    Only the local stack is reachable. --wait reports measured rows, duration
    and the failed step. A failure's detail is in `mb dev logs jobs`.
    A second pending chain is refused; wait for the first to finish and retry.

    Example: mb dev run chain --wait --json
    """
    workspace = workspace_here()
    try:
        details = stack.run_job(
            workspace, executor, pipeline, wait=wait, dry_run=dry_run, timeout=timeout
        )
    except DevError as error:
        raise stack_refused(error) from error
    emit(
        "dev run",
        Result(details=details),
        json_output=json_output,
        text=(
            f"Would run {pipeline} on the local dev stack."
            if dry_run
            else (
                f"Run {details['run_id'] or details['request_id']}: "
                f"{details['outcome']}"
            )
        ),
    )


def _cache_note(outcome: clean_module.Outcome) -> str:
    """What still holds a build cache that a clean could not bring to its cap."""
    left = outcome.build_cache_left
    if left is None or not outcome.over_cap_bytes:
        return ""
    held = ", ".join(
        f"{size / clean_module.GB:.1f} GB {what}"
        for size, what in (
            (left.held_by_images, "in layers of images that stay"),
            (left.in_use, "in use by a build"),
            (left.recent, "used too recently"),
            (left.idle, "that Docker kept"),
        )
        if size
    )
    return (
        f" The build cache still holds {left.bytes / clean_module.GB:.1f} GB, over "
        f"its cap of {outcome.build_cache_cap_bytes / clean_module.GB:.1f} GB"
        f"{': ' + held if held else ''}."
    )


@app.command()
@refusing("dev clean", (codes.DEV_REFUSED,))
def clean(
    older_than: Annotated[
        float,
        typer.Option(
            "--older-than",
            min=0,
            help="Hours a test object must have existed before it is removed.",
        ),
    ] = 6,
    checkouts: Annotated[
        Path | None,
        typer.Option(
            "--checkouts",
            help=(
                "A folder of per-commit clones, one named by each 40-character "
                "commit. A clone whose results are written, or with no results "
                "and untouched for --older-than hours, is removed with every "
                "test object labelled with it once no run holds its lock."
            ),
        ),
    ] = None,
    build_cache_cap: Annotated[
        int | None,
        typer.Option(
            "--build-cache-cap",
            min=0,
            help=(
                "GB of build cache to allow. Default: on a test host, 10% of the "
                "disk Docker keeps its data on, from 10 to 50; elsewhere 50."
            ),
        ),
    ] = None,
    if_free_below: Annotated[
        float | None,
        typer.Option(
            "--if-free-below",
            min=0,
            max=100,
            help=(
                "Do nothing unless Docker's disk has less than this percent free. "
                "Refused where that disk cannot be measured, such as Docker Desktop."
            ),
        ),
    ] = None,
    dry_run: Annotated[
        bool,
        typer.Option(
            "--dry-run", help="List what would go and its bytes; remove nothing."
        ),
    ] = False,
    json_output: JsonOption = False,
) -> None:
    """Remove what test runs left behind in Docker and on disk.

    It removes test containers, networks, volumes and images older than
    --older-than hours that no remaining container uses, clones in --checkouts
    whose results are written, and build cache idle that long once the cache
    is over --build-cache-cap. A test object carries the label
    org.metrics-book.test-checkout or metrics-book.api-run; anything else
    stays, as does anything labelled docker-stack-reaper.keep, pulled base
    images such as anfra's pins, and a running container unless its owner
    process or its checkout is gone.

    On a daemon labelled org.metrics-book.test-host=true (the test image's),
    anonymous volumes and untagged images an hour old that no container uses
    go too, unless labelled docker-stack-reaper.keep or pulled by digest.
    There the cap is sized from the disk. Over it, images that mb build and
    mb dev up made and labelled org.metrics-book.built-image more than
    --older-than hours ago and no container uses go, since their layers count
    as cache, and then younger idle cache, longest idle first, until the cache
    fits, never cache used within the last hour.

    The JSON lists each object with its kind, id, bytes, age and reason, the
    totals by kind, the build cache's size and the free disk before and after.
    A cache over its cap is measured again after the clean: build_cache_left
    has its size and what holds it, build_cache_over_cap_bytes what is over.
    A removal Docker refuses stays in kept and the command exits 1.

    Example: mb dev clean --dry-run --json
    """
    settings = clean_module.Settings(
        older_than_hours=older_than,
        build_cache_cap_bytes=(
            None if build_cache_cap is None else build_cache_cap * clean_module.GB
        ),
        checkouts=checkouts.resolve() if checkouts else None,
        if_free_below_percent=if_free_below,
    )
    if settings.checkouts is not None and not settings.checkouts.is_dir():
        raise refuse(
            codes.DEV_REFUSED,
            "--checkouts names a folder that exists",
            field="checkouts",
            value=str(checkouts),
            suggestion="Pass the folder that holds the per-commit clones",
        )
    try:
        outcome = clean_module.clean(settings, dry_run=dry_run)
    except DevError as error:
        raise stack_refused(error) from error
    details = outcome.document(dry_run=dry_run) | {
        "older_than_hours": older_than,
    }
    refusals = tuple(
        Refusal(
            codes.DEV_REFUSED,
            f"kept.{each.kind}",
            each.id,
            f"Docker or the file system refused the removal: {each.error}",
            "Read the error, stop what still uses it, then run mb dev clean again",
        )
        for each in outcome.kept
    )
    count, size = len(outcome.items), sum(item.bytes for item in outcome.items)
    emit(
        "dev clean",
        Result(
            changed=tuple(
                f"{item.kind}:{item.id}" for item in outcome.items if not dry_run
            ),
            refusals=refusals,
            details=details,
        ),
        json_output=json_output,
        text=(
            "Free disk is above the threshold; nothing to do."
            if outcome.skipped
            else f"{'Would remove' if dry_run else 'Removed'} {count} objects, "
            f"{size / clean_module.GB:.1f} GB.{_cache_note(outcome)}"
        ),
    )


def _stop(*, volumes: bool) -> stack.Stack:
    workspace = workspace_here()
    try:
        return stack.down(workspace, executor, volumes=volumes)
    except DevError as error:
        raise stack_refused(error) from error
