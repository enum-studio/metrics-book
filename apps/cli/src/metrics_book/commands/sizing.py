"""mb sizing: how much of the host the stack uses, and the settings that change it."""

import os
import subprocess
from pathlib import Path
from typing import Annotated

import typer

from metrics_book import sizing
from metrics_book.commands import DryRunOption, JsonOption
from metrics_book.dbt_profile import DUCKDB_HEADROOM_SETTING, HEADROOM_RULE
from metrics_book.output import codes
from metrics_book.output.refusal import RefusalError, refuse
from metrics_book.output.result import Result, emit, refusing

app = typer.Typer(
    help=(
        "See and change how much of the host the stack uses: the budget, the "
        "split among jobs, anfra, Postgres and the api, and pins."
    )
)

REFUSALS = (
    codes.SIZING_DOCKER_UNREACHABLE,
    codes.SIZING_HOST_TOO_SMALL,
    codes.SIZING_STACK_BUDGET_EXCEEDS_HOST,
    codes.SIZING_BUDGET_BELOW_MINIMUM,
    codes.SIZING_PINS_EXCEED_BUDGET,
    codes.SIZING_VALUE_INVALID,
    codes.SIZING_SETTING_UNKNOWN,
    codes.SIZING_ENV_FILE_FOREIGN,
    codes.PROJECT_UNUSABLE,
)
KINDS = {
    "docker_unreachable": codes.SIZING_DOCKER_UNREACHABLE,
    "host_too_small": codes.SIZING_HOST_TOO_SMALL,
    "stack_budget_exceeds_host": codes.SIZING_STACK_BUDGET_EXCEEDS_HOST,
    "budget_below_minimum": codes.SIZING_BUDGET_BELOW_MINIMUM,
    "pins_exceed_budget": codes.SIZING_PINS_EXCEED_BUDGET,
    "value_invalid": codes.SIZING_VALUE_INVALID,
    "env_file_foreign": codes.SIZING_ENV_FILE_FOREIGN,
    "project_unusable": codes.PROJECT_UNUSABLE,
}

EnvFilesOption = Annotated[
    list[Path] | None,
    typer.Option(
        "--env-file",
        help=(
            "The stack's env file, such as /etc/metrics-book/<project>.env; "
            "repeat it in the order compose reads them. Only the sizing's own "
            "settings are read from it."
        ),
    ),
]
ProjectOption = Annotated[
    str | None,
    typer.Option(
        "--project-name",
        help=(
            "The stack's compose project. Its own containers are not counted "
            "as other containers on the host. Default: COMPOSE_PROJECT_NAME."
        ),
    ),
]
HostMemoryOption = Annotated[
    str | None,
    typer.Option(help="Size for this much memory, such as 32g, not docker info's."),
]
HostCpusOption = Annotated[
    int | None,
    typer.Option(help="Size for this many CPUs, not docker info's.", min=1),
]


def capture(argv: list[str]) -> str:
    try:
        completed = subprocess.run(
            argv,
            capture_output=True,
            text=True,
            check=True,
            timeout=60,
            stdin=subprocess.DEVNULL,
        )
    except (OSError, subprocess.SubprocessError) as error:
        detail = getattr(error, "stderr", None) or str(error)
        raise refuse(
            codes.SIZING_DOCKER_UNREACHABLE,
            f"{argv[0]} {argv[1]} failed: {str(detail).strip()[:400]}",
            field=" ".join(argv[:2]),
            suggestion=(
                "Run this where Docker runs the stack, with DOCKER_HOST or the "
                "context set as compose uses it, or pass --host-memory and "
                "--host-cpus to size a host by hand"
            ),
        ) from None
    return completed.stdout


def refusal(error: sizing.SizingError) -> RefusalError:
    return refuse(
        KINDS[error.kind],
        f"{error} (rule: {error.rule})",
        field=error.field,
        value=None if error.value is None else str(error.value),
        suggestion=error.suggestion,
    )


def measure(
    env_files: list[Path] | None,
    project: str | None,
    host_memory: str | None,
    host_cpus: int | None,
    settings: dict[str, str] | None = None,
) -> sizing.Sizing:
    project = project or os.environ.get("COMPOSE_PROJECT_NAME") or None
    if (host_memory is None) != (host_cpus is None):
        raise sizing.SizingError(
            "pass --host-memory and --host-cpus together",
            kind="value_invalid",
            field="--host-memory" if host_memory is None else "--host-cpus",
            value=None,
            rule="a host by hand needs both its memory and its CPUs",
            suggestion="--host-memory 32g --host-cpus 8",
        )
    if host_memory is not None and host_cpus is not None:
        host = sizing.Host(
            memory_mib=sizing.memory_mib(host_memory, field="--host-memory"),
            cpus=host_cpus,
            source="flags",
        )
        found: tuple[sizing.Neighbour, ...] = ()
    else:
        host = sizing.docker_host(capture)
        found = sizing.neighbours(capture, project)
    if settings is None:
        settings = sizing.read_settings(env_files or (), os.environ)
    warehouse, source = sizing.project_warehouse()
    return sizing.size(
        host,
        settings,
        project=project,
        neighbours=found,
        warehouse=warehouse,
        warehouse_source=source,
    )


def summary(result: sizing.Sizing) -> str:
    lines = [
        f"host: {result.host.memory_mib} MiB, {result.host.cpus} CPUs "
        f"({result.host.source})",
        f"budget: {int(result.budget_memory.value)} MiB "
        f"({result.budget_memory.source}), "
        f"{sizing.cpus_text(result.budget_cpus.value)} CPUs "
        f"({result.budget_cpus.source}), CPU mode {result.cpu_mode}",
        f"warehouse: {result.warehouse or 'not postgres'} ({result.warehouse_source})",
    ]
    for name, values in result.services.items():
        cpus = values["cpus"]
        amounts = []
        if memory := values.get("memory_mib"):
            amounts.append(f"{int(memory.value)} MiB ({memory.source})")
        amounts.append(f"{sizing.cpus_text(cpus.value)} CPUs ({cpus.source})")
        lines.append(f"{name}: {', '.join(amounts)}")
    postgres = result.services[sizing.POSTGRES.name]
    lines.append(
        "postgres settings: "
        + ", ".join(
            f"{setting} {int(postgres[f'{setting}_mib'].value)} MiB"
            for setting in (*sizing.POSTGRES_SETTINGS, "shm_size")
        )
    )
    lines.append(
        f"load scratch ceiling: {sizing.SCRATCH_CEILING_RULE} "
        f"(measured by each load; {sizing.SCRATCH_CEILING} sets it)"
    )
    lines.append(
        f"load DuckDB headroom: {HEADROOM_RULE} "
        f"(measured by each load; {DUCKDB_HEADROOM_SETTING} sets the floor)"
    )
    lines.append(
        f"served tables: {sizing.SERVED_TABLES_RULE} (measured by each publish)"
    )
    return "\n".join(lines)


@app.command()
@refusing("sizing show", REFUSALS)
def show(
    env_file: EnvFilesOption = None,
    project_name: ProjectOption = None,
    host_memory: HostMemoryOption = None,
    host_cpus: HostCpusOption = None,
    json_output: JsonOption = False,
) -> None:
    """Show the host, the stack's budget and every sized limit, with why.

    Measures the Docker host (docker info) and the other containers on it, reads
    the sizing settings from the stack env files and the shell and the
    warehouse from the project's stack.yml, here or in a folder above (on
    postgres, Postgres takes the build's share), and reports each
    value with its source (default from host, operator override, clamped to
    bound), the rule that produced it and its bounds. Exits 1 when a setting is
    refused, so it doubles as the check before a deploy. Changes nothing.

    Example: mb sizing show --env-file acme.env --project-name acme --json
    Example: mb sizing show --host-memory 8g --host-cpus 2 --json
    """
    try:
        result = measure(env_file, project_name, host_memory, host_cpus)
    except sizing.SizingError as error:
        raise refusal(error) from None
    emit(
        "sizing show",
        Result(details=result.document()),
        json_output=json_output,
        text=summary(result),
    )


@app.command()
@refusing("sizing apply", REFUSALS)
def apply(
    to: Annotated[
        Path,
        typer.Option(
            "--to",
            help=(
                "The sized file to write, of its own, such as "
                "/etc/metrics-book/<project>.sizing.env. Compose reads it as the "
                "--env-file after the stack's."
            ),
        ),
    ],
    env_file: EnvFilesOption = None,
    project_name: ProjectOption = None,
    host_memory: HostMemoryOption = None,
    host_cpus: HostCpusOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Write the sized service limits where compose reads them.

    Writes the jobs, anfra, api, Postgres and Cerbos limits, Postgres's memory
    settings and the api's anfra query slots to --to. Run it in the project's
    checkout: the split follows the warehouse its stack.yml names. It refuses
    a file it did not write. Run it at every deploy and upgrade and after
    resizing the host, then recreate the sized services. mb dev up sizes its
    own stack on every start.

    Example: mb sizing apply --to acme.sizing.env --env-file acme.env --dry-run --json
    """
    try:
        if any(to.resolve() == path.resolve() for path in env_file or ()):
            raise sizing.SizingError(
                f"--to {to} is a stack env file given with --env-file",
                kind="env_file_foreign",
                field="--to",
                value=str(to),
                rule="mb sizing apply writes only a file of its own",
                suggestion="Give --to a path of its own, such as "
                "/etc/metrics-book/<project>.sizing.env",
            )
        result = measure(env_file, project_name, host_memory, host_cpus)
        text = result.env_file()
        before = sizing.read_sized_file(to)
    except sizing.SizingError as error:
        raise refusal(error) from None
    difference = sizing.diff(to, before, text)
    changed: tuple[str, ...] = ()
    if before != text:
        changed = (str(to),)
        if not dry_run:
            try:
                sizing.write_file(to, text)
            except sizing.SizingError as error:
                raise refusal(error) from None
    emit(
        "sizing apply",
        Result(
            changed=changed,
            details={
                "dry_run": dry_run,
                "to": str(to),
                "diff": difference,
                **result.document(),
            },
        ),
        json_output=json_output,
        text=difference if dry_run else summary(result),
    )


def _set(
    name: str,
    value: str | None,
    env_file: Path,
    project_name: str | None,
    host_memory: str | None,
    host_cpus: int | None,
    dry_run: bool,
    json_output: bool,
    command: str,
) -> None:
    if name not in sizing.SETTINGS:
        raise refuse(
            codes.SIZING_SETTING_UNKNOWN,
            f"{name} is not a sizing setting; the settings are "
            + ", ".join(sizing.SETTINGS),
            field="NAME",
            value=name,
            suggestion=f"mb sizing set {sizing.STACK_MEMORY} 50% --env-file {env_file}",
            exit_code=2,
        )
    try:
        if value is not None:
            sizing.check_value(name, value)
        try:
            before = env_file.read_text()
        except FileNotFoundError:
            before = None
        after = sizing.edit_setting(before or "", name, value)
        changed_lines = {
            line
            for line in set((before or "").splitlines()) ^ set(after.splitlines())
            if line
        }
        if any(
            line.removeprefix("export ").split("=", 1)[0].strip() != name
            for line in changed_lines
        ):
            raise sizing.SizingError(
                f"{env_file} would change beyond {name}'s own line",
                kind="value_invalid",
                field=name,
                value=None,
                rule="mb sizing set changes one setting's line and nothing else",
                suggestion=f"Edit {name} in {env_file} by hand",
            )
        shell = sizing.read_settings((), os.environ)
        # The value being set is checked as written; the shell's own value of
        # it, which compose would take instead, is reported, not used.
        overridden = shell.pop(name, None) is not None
        result = measure(
            None,
            project_name,
            host_memory,
            host_cpus,
            settings={**sizing.read_settings_text(after), **shell},
        )
    except sizing.SizingError as error:
        raise refusal(error) from None
    changed: tuple[str, ...] = ()
    if after != (before or ""):
        changed = (str(env_file),)
        if not dry_run:
            try:
                sizing.write_file(env_file, after, mode=0o600)
            except sizing.SizingError as error:
                raise refusal(error) from None
    emit(
        command,
        Result(
            changed=changed,
            details={
                "dry_run": dry_run,
                "env_file": str(env_file),
                "setting": name,
                "value": value,
                "overridden_by_shell": overridden,
                "diff": sizing.diff(env_file, before, after, redact=True),
                "next": (
                    "mb sizing apply --to <sized file> --env-file "
                    f"{env_file}, then recreate the sized services"
                ),
                **result.document(),
            },
        ),
        json_output=json_output,
        text=summary(result),
    )


StackEnvOption = Annotated[
    Path,
    typer.Option(
        "--env-file",
        help="The stack's env file to edit, such as /etc/metrics-book/<project>.env.",
    ),
]


@app.command("set")
@refusing("sizing set", REFUSALS)
def set_(
    name: Annotated[
        str, typer.Argument(help="A sizing setting, such as MB_STACK_MEMORY.")
    ],
    value: Annotated[str, typer.Argument(help="Its value, such as 24g, 50% or share.")],
    env_file: StackEnvOption,
    project_name: ProjectOption = None,
    host_memory: HostMemoryOption = None,
    host_cpus: HostCpusOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Set one sizing setting in the stack's env file.

    MB_STACK_MEMORY and MB_STACK_CPUS set the stack budget (24g, 6 or a share
    such as 50%). MB_STACK_CPU_MODE selects share or cap. MB_API_MEMORY,
    MB_API_CPUS, MB_POSTGRES_MEMORY, MB_POSTGRES_CPUS, MB_CERBOS_CPUS,
    MB_JOBS_MEMORY, MB_JOBS_CPUS, MB_ANFRA_MEMORY and MB_ANFRA_CPUS pin a
    service limit. The command sizes
    the host before saving the setting and refuses values outside the budget.
    The diff shows only sizing settings. Run mb sizing apply before you
    recreate the sized services: compose reads a pin at once, but Postgres's
    settings follow it only through the sized file.

    Example: mb sizing set MB_STACK_MEMORY 50% --env-file acme.env --dry-run --json
    Example: mb sizing set MB_JOBS_MEMORY 24g --env-file acme.env --json
    """
    _set(
        name,
        value,
        env_file,
        project_name,
        host_memory,
        host_cpus,
        dry_run,
        json_output,
        "sizing set",
    )


@app.command()
@refusing("sizing unset", REFUSALS)
def unset(
    name: Annotated[
        str, typer.Argument(help="A sizing setting, such as MB_JOBS_MEMORY.")
    ],
    env_file: StackEnvOption,
    project_name: ProjectOption = None,
    host_memory: HostMemoryOption = None,
    host_cpus: HostCpusOption = None,
    dry_run: DryRunOption = False,
    json_output: JsonOption = False,
) -> None:
    """Remove one sizing setting from the stack's env file: its default returns.

    Example: mb sizing unset MB_JOBS_MEMORY --env-file acme.env --dry-run --json
    """
    _set(
        name,
        None,
        env_file,
        project_name,
        host_memory,
        host_cpus,
        dry_run,
        json_output,
        "sizing unset",
    )
