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
from metrics_book.output.refusal import Refusal, RefusalError, refuse
from metrics_book.output.result import Check, Result, emit, refusing

app = typer.Typer(
    help=(
        "See, check and change how much of the host the stack uses: the "
        "budget, the split among jobs, anfra, Postgres and the api, and pins."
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
CHECK_REFUSALS = (*REFUSALS, codes.SIZING_DRIFT)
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


def warehouse_line(result: sizing.Sizing) -> str:
    return (
        f"warehouse: {result.warehouse or 'not postgres'} ({result.warehouse_source})"
    )


def summary(result: sizing.Sizing) -> str:
    lines = [
        f"host: {result.host.memory_mib} MiB, {result.host.cpus} CPUs "
        f"({result.host.source})",
        f"budget: {int(result.budget_memory.value)} MiB "
        f"({result.budget_memory.source}), "
        f"{sizing.cpus_text(result.budget_cpus.value)} CPUs "
        f"({result.budget_cpus.source}), CPU mode {result.cpu_mode}",
        warehouse_line(result),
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


ToOption = Annotated[
    Path,
    typer.Option(
        "--to",
        help=(
            "The sized file, of its own, such as "
            "/etc/metrics-book/<project>.sizing.env. Compose reads it as the "
            "--env-file after the stack's."
        ),
    ),
]


def _flags(
    to: Path,
    env_files: list[Path] | None,
    project: str,
    host_memory: str | None,
    host_cpus: int | None,
) -> str:
    flags = [f"--to {to}", *(f"--env-file {path}" for path in env_files or ())]
    flags.append(f"--project-name {project}")
    if host_memory is not None and host_cpus is not None:
        flags.append(f"--host-memory {host_memory} --host-cpus {host_cpus}")
    return " ".join(flags)


def recreate(
    to: Path, env_files: list[Path] | None, project: str, services: list[str]
) -> str:
    """The guides' compose command, with every -f the deployment uses, that
    recreates the named services so they take the sized file's limits."""
    files = " ".join(f"--env-file {path}" for path in [*(env_files or ()), to])
    return (
        f"docker compose --project-name {project} {files} -f compose.yml "
        f"up -d --force-recreate {' '.join(services)}"
    )


RECREATE_NOTE = (
    "Recreate with every -f file the stack uses, as the deploy guide's dc does"
)


def drift_refusals(
    compared: tuple[sizing.Compared, ...],
    to: Path,
    env_files: list[Path] | None,
    project: str,
    host_memory: str | None,
    host_cpus: int | None,
) -> list[Refusal]:
    behind = [each for each in compared if each.file_behind]
    stale = [
        each for each in compared if not each.file_behind and each.containers_behind
    ]
    apply = f"mb sizing apply {_flags(to, env_files, project, host_memory, host_cpus)}"
    changed = sorted({s for each in behind for s in each.services})
    after_apply = f" && {recreate(to, env_files, project, changed)}" if changed else ""
    fix_containers = recreate(
        to, env_files, project, sorted({s for each in stale for s in each.services})
    )
    refusals = []
    for each in behind:
        running = ", ".join(each.running) or "not running"
        refusals.append(
            Refusal(
                codes.SIZING_DRIFT,
                each.name,
                each.sized,
                f"{each.name} is {each.expected} as mb sizing apply would write it "
                f"now; the sized file has {each.sized or 'nothing'}"
                + (
                    f" and the running {'/'.join(each.services)} has {running}"
                    if each.limits
                    else ""
                )
                + (f". {RECREATE_NOTE}" if changed else ""),
                f"{apply}{after_apply}",
            )
        )
    for each in stale:
        running = ", ".join(each.running) or "not running"
        refusals.append(
            Refusal(
                codes.SIZING_DRIFT,
                each.name,
                running,
                f"{each.name} is {each.sized} in the sized file, so compose gives "
                f"{'/'.join(each.services)} {each.wanted}; the running container has "
                f"{running}. {RECREATE_NOTE}",
                fix_containers,
            )
        )
    return refusals


def no_project_refusal() -> Refusal:
    """Outside a project the split is a guess at the warehouse, so a difference
    from it names no fix: applying it could shrink the service the builds run in."""
    return Refusal(
        codes.PROJECT_UNUSABLE,
        "stack.yml",
        "not found",
        "no stack.yml was found from here, and the split depends on the warehouse "
        "it names, so the values that differ may be right",
        "Run mb sizing check again in the project's checkout",
    )


def check_text(result: sizing.Sizing, compared: tuple[sizing.Compared, ...]) -> str:
    lines = [warehouse_line(result), "name: apply now | sized file | running"]
    for each in compared:
        running = ", ".join(each.running) or ("not running" if each.limits else "-")
        lines.append(
            f"{each.name}: {each.expected} | {each.sized or 'missing'} | {running}"
        )
    lines.append("The sized file and the running containers match the host.")
    return "\n".join(lines)


@app.command()
@refusing("sizing check", CHECK_REFUSALS)
def check(
    to: ToOption,
    env_file: EnvFilesOption = None,
    project_name: ProjectOption = None,
    host_memory: HostMemoryOption = None,
    host_cpus: HostCpusOption = None,
    json_output: JsonOption = False,
) -> None:
    """Check that the sized file and the running containers match the host.

    Compares three things for every sized value: what mb sizing apply would
    write now, with the same options, the sized file --to, and what Docker holds
    for each running container of the compose project: its limits, its /dev/shm
    size and Postgres's startup settings. Run it in the project's checkout: the
    split follows the warehouse its stack.yml names. Where no stack.yml is
    found, a difference refuses with project.unusable and suggests no change.
    Exits 0 when all three agree. Exits 1 with sizing.drift for each value that
    differs and the command that fixes it: mb sizing apply when the file is
    behind the host or a setting, recreating the named services when their
    containers still run
    with the file's old limits or settings. Run it after every deploy and
    upgrade, and after resizing the host. Changes nothing.

    Example: mb sizing check --to acme.sizing.env --project-name acme --json
    """
    project = project_name or os.environ.get("COMPOSE_PROJECT_NAME") or None
    if project is None:
        raise refuse(
            codes.SIZING_VALUE_INVALID,
            "mb sizing check reads the running containers of one compose project",
            field="--project-name",
            suggestion="mb sizing check --to <sized file> --project-name <project>",
            exit_code=2,
        )
    try:
        settings = sizing.read_settings(env_file or (), os.environ)
        result = measure(env_file, project, host_memory, host_cpus, settings=settings)
        sized_text = sizing.read_sized_file(to)
    except sizing.SizingError as error:
        raise refusal(error) from None
    compose = sizing.shipped_compose()
    limits = sizing.compose_limits(compose)
    arguments: dict[str, set[str]] = {}
    for feeds in limits.values():
        for limit in feeds:
            if limit.kind == "argument":
                arguments.setdefault(limit.service, set()).add(limit.argument)
    compared = sizing.compare(
        result.variables(),
        sized_text,
        settings,
        sizing.running_limits(capture, project, arguments),
        limits,
        sizing.compose_environment(compose),
        result.cpu_mode,
    )
    refusals = drift_refusals(compared, to, env_file, project, host_memory, host_cpus)
    unknown = bool(refusals) and result.warehouse_source == sizing.NO_PROJECT
    if unknown:
        refusals = [no_project_refusal()]
    emit(
        "sizing check",
        Result(
            checks=tuple(
                Check(
                    codes.SIZING_DRIFT,
                    each.name,
                    each.sized,
                    "apply now, the sized file and the running containers agree",
                    not (each.file_behind or each.containers_behind),
                )
                for each in compared
            ),
            refusals=tuple(refusals),
            details={
                "to": str(to),
                "project": project,
                "host": result.document()["host"],
                "warehouse": result.document()["warehouse"],
                "values": [each.document() for each in compared],
            },
        ),
        json_output=json_output,
        text=check_text(result, compared),
        refused_exit=2 if unknown else 1,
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
