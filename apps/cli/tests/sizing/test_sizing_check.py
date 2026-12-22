"""mb sizing check: what apply would write now, the sized file and the running
containers' limits agree, or each value that differs is named with its fix."""

import json
from pathlib import Path

import pytest
from typer.testing import CliRunner

from metrics_book import sizing
from metrics_book.cli import app
from metrics_book.commands import sizing as command
from metrics_book.output import codes

runner = CliRunner()
HOST = ("--host-memory", "32g", "--host-cpus", "8")
MIB = 2**20
EXAMPLE = Path(__file__).resolve().parents[4] / "examples/ecommerce/stack.yml"


def write_project(folder: Path, warehouse: str = "duckdb") -> None:
    # The text, not a YAML round trip, which would turn its off: keys to false.
    (folder / "stack.yml").write_text(
        EXAMPLE.read_text().replace(
            "warehouse:\n  type: duckdb\n", f"warehouse:\n  type: {warehouse}\n"
        )
    )


@pytest.fixture(autouse=True)
def checkout(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Each test runs in a project's checkout, as the command is meant to."""
    write_project(tmp_path)
    monkeypatch.delenv("PROJECT_ROOT", raising=False)
    monkeypatch.chdir(tmp_path)


def containers(text: str, **changed: str) -> list[str]:
    """inspect rows for a stack recreated from this sized file: one per
    container, anfra once per process. `changed` overrides a sized value."""
    values = {**sizing.sized_values(text), **changed}
    limits = sizing.shipped_limits()
    services: dict[str, dict[str, str]] = {}
    arguments: dict[str, list[str]] = {}
    replicas: dict[str, int] = {}
    for name, feeds in limits.items():
        for limit in feeds:
            value = values.get(name, limit.floor)
            if limit.kind == "replicas":
                replicas[limit.service] = int(value)
            elif limit.kind == "argument":
                arguments.setdefault(limit.service, []).extend(
                    ["-c", f"{limit.argument}={value}"]
                )
            else:
                services.setdefault(limit.service, {})[limit.kind] = value
    rows = []
    for service, found in services.items():
        memory = sizing.memory_mib(found.get("memory", "256m"), field="memory")
        nano = int(float(found.get("cpus", "1")) * 1e9)
        shm = sizing.memory_mib(found.get("shm_size", "64m"), field="shm_size")
        args = (
            json.dumps([service, "-c", "jit=off", *arguments[service]])
            if service in arguments
            else ""
        )
        row = f"{service}|{memory * MIB}|{nano}|{shm * MIB}|{args}"
        rows += [row] * replicas.get(service, 1)
    return [*rows, "serve_init|536870912|1000000000|67108864|"]


def fake_docker(rows: list[str], calls: list[list[str]]) -> sizing.Capture:
    def capture(argv: list[str]) -> str:
        calls.append(argv)
        if argv[1] == "ps":
            return "".join(f"{index:064x}\n" for index in range(len(rows)))
        assert argv[1] == "inspect"
        return "\n".join(rows) + "\n"

    return capture


def check(
    monkeypatch: pytest.MonkeyPatch,
    rows: list[str],
    *arguments: str,
    calls: list[list[str]] | None = None,
) -> tuple[int, dict]:
    monkeypatch.setattr(
        command, "capture", fake_docker(rows, [] if calls is None else calls)
    )
    result = runner.invoke(
        app, ["sizing", "check", *arguments, "--project-name", "acme", "--json"]
    )
    return result.exit_code, json.loads(result.stdout)


def apply(*arguments: str) -> None:
    result = runner.invoke(app, ["sizing", "apply", *arguments, "--json"])
    assert result.exit_code == 0, result.stdout


def test_compose_names_every_sized_container_limit() -> None:
    limits = sizing.shipped_limits()
    kinds = {
        (limit.service, limit.kind) for feeds in limits.values() for limit in feeds
    }
    assert {
        ("jobs", "memory"),
        ("jobs", "cpus"),
        ("anfra", "memory"),
        ("anfra", "replicas"),
        ("api", "memory"),
        ("postgres", "cpus"),
        ("cerbos", "cpus"),
    } <= kinds
    assert limits["MB_HOST_JOBS_MEMORY"][0].pin == "MB_JOBS_MEMORY"
    assert set(limits) <= set(sizing.SIZED_VARIABLES)
    # Only the api's query slots reach no container setting Docker holds.
    assert set(sizing.SIZED_VARIABLES) - set(limits) == {sizing.API_QUERY_SLOTS}


def test_it_passes_after_an_apply_and_a_recreate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sized = tmp_path / "acme.sizing.env"
    apply("--to", str(sized), *HOST)
    calls: list[list[str]] = []
    code, document = check(
        monkeypatch,
        containers(sized.read_text()),
        "--to",
        str(sized),
        *HOST,
        calls=calls,
    )
    assert code == 0, document["refusals"]
    assert document["refusals"] == []
    assert {each["name"] for each in document["values"]} == set(sizing.SIZED_VARIABLES)
    jobs = next(e for e in document["values"] if e["name"] == "MB_HOST_JOBS_MEMORY")
    assert jobs["expected"] == jobs["sized_file"] == jobs["wanted"]
    assert jobs["running"] == [jobs["wanted"]]
    # Only the project's containers, and of each only its service and limits.
    assert calls[0][-1] == "label=com.docker.compose.project=acme"
    assert calls[1][2:3] == ["--format"]
    assert ".Config.Env" not in calls[1][3] and "Mounts" not in calls[1][3]
    # Arguments leave Docker only for a service whose command takes a setting.
    assert 'eq $service "postgres"}}{{json .Args}}' in calls[1][3]
    assert calls[1][3].count(".Args") == 1


def test_a_setting_changed_without_apply_names_apply(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sized = tmp_path / "acme.sizing.env"
    stack = tmp_path / "acme.env"
    stack.write_text("POSTGRES_PASSWORD=hunter2\n")
    apply("--to", str(sized), "--env-file", str(stack), *HOST)
    rows = containers(sized.read_text())
    stack.write_text("POSTGRES_PASSWORD=hunter2\nMB_STACK_MEMORY=24g\n")

    code, document = check(
        monkeypatch, rows, "--to", str(sized), "--env-file", str(stack), *HOST
    )

    assert code == 1
    refusals = document["refusals"]
    assert {each["code"] for each in refusals} == {codes.SIZING_DRIFT}
    assert "MB_HOST_JOBS_MEMORY" in {each["field"] for each in refusals}
    fix = refusals[0]["suggestion"]
    assert fix.startswith(
        f"mb sizing apply --to {sized} --env-file {stack} --project-name acme"
    )
    assert "--force-recreate" in fix and "jobs" in fix
    assert "hunter2" not in json.dumps(document)


def test_a_host_resized_since_apply_names_apply(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sized = tmp_path / "acme.sizing.env"
    apply("--to", str(sized), *HOST)
    code, document = check(
        monkeypatch,
        containers(sized.read_text()),
        "--to",
        str(sized),
        "--host-memory",
        "64g",
        "--host-cpus",
        "16",
    )
    assert code == 1
    assert all(
        each["suggestion"].startswith("mb sizing apply")
        for each in document["refusals"]
    )


def test_an_apply_without_recreate_names_the_services_to_recreate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sized = tmp_path / "acme.sizing.env"
    apply("--to", str(sized), "--host-memory", "16g", "--host-cpus", "4")
    before = containers(sized.read_text())
    apply("--to", str(sized), *HOST)

    code, document = check(monkeypatch, before, "--to", str(sized), *HOST)

    assert code == 1
    refusals = document["refusals"]
    fields = {each["field"] for each in refusals}
    assert {"MB_HOST_JOBS_MEMORY", "MB_HOST_ANFRA_PROCESSES"} <= fields
    # The file is right; only the containers are behind, and only they are named.
    assert "MB_HOST_API_QUERY_SLOTS" not in fields
    fix = refusals[0]["suggestion"]
    assert "up -d --force-recreate" in fix and "jobs" in fix and "anfra" in fix
    assert "mb sizing apply" not in fix
    jobs = next(e for e in document["values"] if e["name"] == "MB_HOST_JOBS_MEMORY")
    assert jobs["containers_behind"] and not jobs["file_behind"]


def test_a_pin_is_what_the_container_should_run_with(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sized = tmp_path / "acme.sizing.env"
    stack = tmp_path / "acme.env"
    stack.write_text("MB_API_MEMORY=1g\n")
    apply("--to", str(sized), "--env-file", str(stack), *HOST)
    code, document = check(
        monkeypatch,
        containers(sized.read_text()),
        "--to",
        str(sized),
        "--env-file",
        str(stack),
        *HOST,
    )
    assert code == 0, document["refusals"]
    api = next(e for e in document["values"] if e["name"] == "MB_HOST_API_MEMORY")
    assert api["wanted"] == "1024m" == api["running"][0]


def test_a_stopped_service_and_a_missing_file_are_drift(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sized = tmp_path / "acme.sizing.env"
    code, document = check(monkeypatch, [], "--to", str(sized), *HOST)
    assert code == 1
    assert all(e["file_behind"] for e in document["values"])
    apply("--to", str(sized), *HOST)
    rows = [row for row in containers(sized.read_text()) if not row.startswith("jobs")]
    code, document = check(monkeypatch, rows, "--to", str(sized), *HOST)
    assert code == 1
    assert {each["field"] for each in document["refusals"]} == {
        "MB_HOST_JOBS_MEMORY",
        "MB_HOST_JOBS_CPUS",
    }
    assert "not running" in document["refusals"][0]["rule"]


POSTGRES_SETTING_NAMES = {
    sizing.POSTGRES_SHM_SIZE,
    *(variable for variable, _ in sizing.POSTGRES_SETTINGS.values()),
}


def test_postgres_recreated_before_apply_still_runs_old_settings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sized = tmp_path / "acme.sizing.env"
    stack = tmp_path / "acme.env"
    stack.write_text("")
    flags = ("--to", str(sized), "--env-file", str(stack), *HOST)
    apply(*flags)
    old = sizing.sized_values(sized.read_text())
    stack.write_text("MB_POSTGRES_MEMORY=8g\n")
    apply(*flags)
    # Compose read the pin at once, the settings from the file as it then was.
    rows = containers(
        sized.read_text(), **{name: old[name] for name in POSTGRES_SETTING_NAMES}
    )

    code, document = check(monkeypatch, rows, *flags)

    assert code == 1
    refusals = document["refusals"]
    assert {each["field"] for each in refusals} == POSTGRES_SETTING_NAMES
    fix = refusals[0]["suggestion"]
    assert "up -d --force-recreate postgres" in fix
    assert "mb sizing apply" not in fix
    code, document = check(monkeypatch, containers(sized.read_text()), *flags)
    assert code == 0, document["refusals"]


def test_an_unsized_stack_runs_postgres_at_the_compose_defaults(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sized = tmp_path / "acme.sizing.env"
    code, document = check(monkeypatch, containers(""), "--to", str(sized), *HOST)
    assert code == 1
    values = {each["name"]: each for each in document["values"]}
    for name in POSTGRES_SETTING_NAMES:
        assert values[name]["file_behind"], name
        assert not values[name]["containers_behind"], values[name]


def test_it_refuses_a_foreign_file_and_needs_a_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    stack = tmp_path / "acme.env"
    stack.write_text("POSTGRES_PASSWORD=hunter2\n")
    code, document = check(monkeypatch, [], "--to", str(stack), *HOST)
    assert code == 1
    assert document["refusals"][0]["code"] == codes.SIZING_ENV_FILE_FOREIGN
    monkeypatch.delenv("COMPOSE_PROJECT_NAME", raising=False)
    result = runner.invoke(app, ["sizing", "check", "--to", str(stack), "--json"])
    assert result.exit_code == 2
    assert json.loads(result.stdout)["refusals"][0]["field"] == "--project-name"


def host_docker(rows: list[str], usage_mib: int) -> sizing.Capture:
    """A Docker host of 32 GiB and 8 CPUs with one unlimited neighbour outside
    the project, using `usage_mib`, beside the project's own containers."""

    def capture(argv: list[str]) -> str:
        if argv[1] == "info":
            return f"{32 * 1024 * MIB} 8"
        if argv[1] == "ps":
            own = "--filter" in argv
            return "".join(f"{i:064x}\n" for i in range(len(rows) if own else 1))
        if argv[1] == "stats":
            return f"neighbour|{usage_mib}MiB / 32GiB\n"
        assert argv[1] == "inspect"
        if "{{.Name}}" in argv[3]:
            return "/neighbour|other|0|0\n"
        return "\n".join(rows) + "\n"

    return capture


@pytest.mark.parametrize("warehouse", ["duckdb", "postgres"])
def test_a_neighbours_usage_moving_is_not_drift(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, warehouse: str
) -> None:
    write_project(tmp_path, warehouse)
    sized = tmp_path / "acme.sizing.env"
    monkeypatch.setattr(command, "capture", host_docker([], 2048))
    apply("--to", str(sized), "--project-name", "acme")
    written = sizing.sized_values(sized.read_text())
    rows = containers(sized.read_text())

    monkeypatch.setattr(command, "capture", host_docker(rows, 2148))
    again = runner.invoke(
        app, ["sizing", "apply", "--to", str(tmp_path / "now.env"), "--json"]
    )
    assert again.exit_code == 0
    moved = sizing.sized_values((tmp_path / "now.env").read_text())
    assert moved != written, "the neighbour's usage must move a sized value"

    result = runner.invoke(
        app, ["sizing", "check", "--to", str(sized), "--project-name", "acme", "--json"]
    )
    assert result.exit_code == 0, result.stdout
    assert json.loads(result.stdout)["refusals"] == []


def test_memory_drift_beyond_the_slack_is_reported() -> None:
    name = sizing.ANFRA.host_memory
    near = sizing.Compared(name, "2048m", f"{2048 + sizing.SIZING_MEMORY_SLACK_MIB}m")
    far = sizing.Compared(name, "2048m", f"{2049 + sizing.SIZING_MEMORY_SLACK_MIB}m")
    assert not near.file_behind and far.file_behind
    # CPUs, replicas and slots stay exact.
    assert sizing.Compared(sizing.API_QUERY_SLOTS, "8", "9").file_behind


def derived(
    memory_mib: int, cpus: int, usage_mib: int, mode: str = "cap"
) -> dict[str, str]:
    host = sizing.Host(memory_mib=memory_mib, cpus=cpus, source="docker info")
    result = sizing.size(
        host,
        {"MB_STACK_CPU_MODE": mode},
        neighbours=[sizing.Neighbour("other", usage_mib, 0, "usage")],
    )
    return result.variables()


def compared_slots(
    sized: dict[str, str], now: dict[str, str], mode: str = "cap"
) -> dict[str, sizing.Compared]:
    text = "".join(f"{name}={value}\n" for name, value in sized.items())
    found = sizing.compare(now, sizing.HEADER + "\n" + text, {}, (), {}, None, mode)
    return {each.name: each for each in found}


@pytest.mark.parametrize(
    ("memory", "cpus", "before", "after"),
    [(16000, 4, 920, 940), (16000, 4, 2840, 2860)],
)
def test_derived_slots_follow_the_sized_files_memory(
    memory: int, cpus: int, before: int, after: int
) -> None:
    sized = derived(memory, cpus, before)
    now = derived(memory, cpus, after)
    found = compared_slots(sized, now)
    assert not any(each.file_behind for each in found.values())


@pytest.mark.parametrize("mode", ["cap", "share"])
@pytest.mark.parametrize(
    ("memory", "cpus", "before", "after"),
    [
        (32768, 8, 1320, 1340),
        (32768, 8, 1330, 1334),
        (20000, 8, 2466, 2470),
        (48000, 12, 3111, 3115),
    ],
)
def test_anfra_values_follow_the_sized_totals_across_a_process_boundary(
    memory: int, cpus: int, before: int, after: int, mode: str
) -> None:
    sized = derived(memory, cpus, before, mode)
    now = derived(memory, cpus, after, mode)
    found = compared_slots(sized, now, mode)
    assert not any(each.file_behind for each in found.values())


@pytest.mark.parametrize("bad", ["x", "", "2.5"])
def test_a_non_integer_sized_process_count_is_behind_not_a_crash(bad: str) -> None:
    now = derived(32768, 8, 1300)
    sized = {**now, sizing.ANFRA_PROCESSES: bad}
    found = compared_slots(sized, now)
    assert found[sizing.ANFRA_PROCESSES].file_behind


def test_a_cpu_change_still_reports_the_derived_values() -> None:
    sized = derived(32768, 8, 1300)
    now = derived(32768, 4, 1300)
    found = compared_slots(sized, now)
    assert found[sizing.ANFRA_PROCESSES].file_behind


def test_the_neighbour_move_flips_the_slots_it_is_tested_against() -> None:
    for before, after in ((920, 940), (2840, 2860)):
        low, high = derived(16000, 4, before), derived(16000, 4, after)
        assert low[sizing.API_QUERY_SLOTS] != high[sizing.API_QUERY_SLOTS]


def test_outside_a_project_a_difference_names_the_checkout_and_no_change(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_project(tmp_path, "postgres")
    sized = tmp_path / "acme.sizing.env"
    apply("--to", str(sized), *HOST)
    rows = containers(sized.read_text())
    (tmp_path / "stack.yml").unlink()
    monkeypatch.setattr(command, "capture", fake_docker(rows, []))
    arguments = ["sizing", "check", "--to", str(sized), *HOST, "--project-name", "acme"]

    result = runner.invoke(app, [*arguments, "--json"])

    assert result.exit_code == 2, result.stdout
    document = json.loads(result.stdout)
    [refusal] = document["refusals"]
    assert refusal["code"] == codes.PROJECT_UNUSABLE
    assert "no stack.yml" in refusal["rule"]
    assert "project's checkout" in refusal["suggestion"]
    assert document["warehouse"]["source"] == sizing.NO_PROJECT
    assert "sizing apply" not in result.stdout
    assert "--force-recreate" not in result.stdout

    text = runner.invoke(app, arguments)
    assert text.exit_code == 2
    assert "no stack.yml" in text.output
    assert "--force-recreate" not in text.output


@pytest.mark.parametrize("warehouse", ["duckdb", "postgres"])
def test_the_output_names_the_warehouse_it_sized_for(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, warehouse: str
) -> None:
    write_project(tmp_path, warehouse)
    sized = tmp_path / "acme.sizing.env"
    apply("--to", str(sized), *HOST)
    rows = containers(sized.read_text())
    code, document = check(monkeypatch, rows, "--to", str(sized), *HOST)
    assert code == 0, document["refusals"]
    assert document["warehouse"]["source"].endswith("stack.yml: warehouse.type")

    text = runner.invoke(
        app,
        ["sizing", "check", "--to", str(sized), *HOST, "--project-name", "acme"],
    )
    assert text.exit_code == 0, text.output
    assert "stack.yml: warehouse.type" in text.stdout.splitlines()[0]


@pytest.mark.parametrize(
    ("setting", "first", "second"),
    [
        ("shared_buffers", "1GB", "1024MB"),
        ("shared_buffers", "32768", "256MB"),
        ("effective_cache_size", "262144kB", "256MB"),
        ("work_mem", "4096", "4MB"),
        ("maintenance_work_mem", "65536", "64MB"),
    ],
)
def test_a_setting_written_in_another_unit_is_not_drift(
    setting: str, first: str, second: str
) -> None:
    limit = sizing.Limit("postgres", "argument", None, "1MB", setting)

    def behind(wanted: str, running: str) -> bool:
        return sizing.Compared(
            "name", "x", "x", (limit,), wanted, (running,)
        ).containers_behind

    assert not behind(first, second)
    assert not behind(second, first)
    assert behind(first, "8MB")


def test_a_pinned_postgres_compares_its_settings_exactly(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sized = tmp_path / "acme.sizing.env"
    stack = tmp_path / "acme.env"
    flags = ("--to", str(sized), "--env-file", str(stack), *HOST)
    stack.write_text("MB_POSTGRES_MEMORY=2048m\n")
    apply(*flags)
    rows = containers(sized.read_text())
    stack.write_text("MB_POSTGRES_MEMORY=2200m\n")

    code, document = check(monkeypatch, rows, *flags)

    assert code == 1
    behind = {e["name"] for e in document["values"] if e["file_behind"]}
    settings = POSTGRES_SETTING_NAMES - {sizing.POSTGRES_SHM_SIZE}
    assert behind & settings == settings


def test_only_the_settings_compose_sizes_are_kept_and_the_last_wins() -> None:
    text = json.dumps(
        ["postgres", "-c", "work_mem=4MB", "-c", "other=kept-out", "-c", "work_mem=8MB"]
    )
    assert sizing.command_settings(text, {"work_mem"}) == {"work_mem": "8MB"}


@pytest.mark.parametrize(
    ("arguments", "shown"),
    [
        ('["-c", "work_mem=hunter2"]', "<not shown>"),
        ('["-c", "work_mem=4MB; hunter2"]', "<not shown>"),
        ('["-c", "work_mem"]', sizing.NO_LIMIT),
        ('{"work_mem": "hunter2"}', sizing.NO_LIMIT),
        ("hunter2", sizing.NO_LIMIT),
    ],
)
def test_an_argument_that_is_no_size_never_prints_its_value(
    arguments: str, shown: str
) -> None:
    limit = sizing.Limit("postgres", "argument", None, "4MB", "work_mem")
    running = sizing.Running(
        "postgres", 0, 0, 0, sizing.command_settings(arguments, {"work_mem"})
    )
    assert sizing.running_text(limit, running) == shown
