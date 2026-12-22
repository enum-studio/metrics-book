from pathlib import Path
from typing import Annotated

import typer

from metrics_book import host_metrics_install as host
from metrics_book.commands import DryRunOption, JsonOption
from metrics_book.dev.process import SubprocessExecutor
from metrics_book.output import codes
from metrics_book.output.result import Result, emit, refusing

app = typer.Typer(help="Install or remove the wheel's host collector as root.")
REFUSALS = (
    codes.HOST_METRICS_PROJECT_INVALID,
    codes.HOST_METRICS_PATH_INVALID,
    codes.HOST_METRICS_NOT_LINUX,
    codes.HOST_METRICS_NOT_ROOT,
    codes.HOST_METRICS_SYSTEMD_FAILED,
)
ProjectOption = Annotated[
    str, typer.Option("--project-name", help="Compose project name.")
]


@app.command()
@refusing("host-metrics install", REFUSALS)
def install(
    project_name: ProjectOption,
    textfiles: Annotated[
        Path,
        typer.Option(help="Must be /var/lib/metrics-book/textfiles/<project-name>."),
    ],
    sized_file: Annotated[
        Path | None,
        typer.Option(
            help=(
                "The stack's sized file from mb sizing apply, such as "
                "/etc/metrics-book/<project>.sizing.env. The collector then "
                "reports what the stack was sized from beside the host's memory "
                "and CPUs, for the sizing drift alert and mb verify."
            )
        ),
    ] = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Install wheel code and hardened systemd units on a Linux host.

    A person runs this as root, from an mb only root can write. Install that mb with

    sudo env UV_TOOL_DIR=/opt/metrics-book/mb-tool
    UV_TOOL_BIN_DIR=/opt/metrics-book/bin uv tool install metrics-book==<version>

    then run sudo /opt/metrics-book/bin/mb host-metrics install.
    First confirm uv under sudo's secure_path is root-owned too.
    Running a user-owned mb with sudo has already run that user's startup code;
    the source check happens afterwards.
    Set MB_TEXTFILES_PATH to this directory when launching compose.
    Bind checks see only mb's own environment, not compose's deploy settings.
    When set there, checks require a directory under the fixed textfiles root,
    a compose project name, root-owned parents and a monitor-owned 0755 leaf.
    Nothing validates the setting at deploy. Read node_exporter's actual mount
    with docker inspect, compare it with this path and confirm the metric arrives.
    Agents use --dry-run to read the units, commands, paths and diff on any OS.
    A failure removes what the run added. Proving the hardening directives on real
    Linux remains an operator step.

    Example: mb host-metrics install --project-name acme
    --textfiles /var/lib/metrics-book/textfiles/acme --dry-run --json
    """
    outcome = host.install(
        project_name,
        textfiles,
        paths=host.HostPaths(),
        executor=SubprocessExecutor(),
        dry_run=dry_run,
        sized_file=sized_file,
    )
    paths = host.HostPaths()
    details = {
        "service": outcome.files[str(paths.service(project_name))[1:]].decode(),
        "timer": outcome.files[str(paths.timer(project_name))[1:]].decode(),
        "commands": outcome.commands,
        "on_failure": outcome.on_failure,
        "path": host.CHILD_PATH,
        "paths": outcome.paths,
    }
    emit(
        "host-metrics install",
        Result(
            changed=outcome.changed,
            details={"dry_run": dry_run, "diff": outcome.diff, "details": details},
        ),
        json_output=json_output,
        text=outcome.diff if dry_run else "Host collector installed.",
    )


@app.command()
@refusing("host-metrics remove", REFUSALS)
def remove(
    project_name: ProjectOption,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Disable the timer and remove this project's systemd units as root.

    Leaves the shared collector, the monitor user and the textfile directory.
    Example: mb host-metrics remove --project-name acme --dry-run --json
    """
    outcome = host.remove(
        project_name,
        paths=host.HostPaths(),
        executor=SubprocessExecutor(),
        dry_run=dry_run,
    )
    emit(
        "host-metrics remove",
        Result(
            changed=outcome.changed,
            details={
                "dry_run": dry_run,
                "diff": outcome.diff,
                "details": {
                    "left": outcome.left,
                    "commands": outcome.commands,
                    "path": host.CHILD_PATH,
                },
            },
        ),
        json_output=json_output,
        text=outcome.diff
        if dry_run
        else "Host units removed; shared collector and monitor user retained.",
    )
