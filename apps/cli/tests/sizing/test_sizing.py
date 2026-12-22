"""mb sizing: the budget, the split and the pins, and every refusal."""

import json
import stat
from pathlib import Path

import pytest
import yaml
from typer.testing import CliRunner

from metrics_book import sizing
from metrics_book.cli import app
from metrics_book.output import codes
from metrics_book.sizing import Host, Neighbour, size

GIB = 1024
FIXED = 1952
# The api takes a sixteenth of the budget, at most 2 GiB, before jobs, anfra and
# Postgres split the rest. Where builds run elsewhere anfra takes a quarter of
# what Postgres's floor leaves, as beside the old fixed 1 GiB Postgres, Postgres
# a sixteenth of the budget, at most 16 GiB, and jobs the rest.
API_800 = 2048
POSTGRES_800 = 16 * GIB
POSTGRES_FLOOR = 1024
LEFT_800 = 800 * GIB - 800 * GIB // 16 - FIXED - API_800


def test_the_fixed_services_are_every_limit_but_jobs_anfra_postgres_and_the_api() -> (
    None
):
    assert sizing.fixed_services_mib() == FIXED


@pytest.mark.parametrize(
    ("host", "jobs", "anfra"),
    [
        # The 8 GiB host keeps the floors; 2 cores share, jobs leaves one free.
        (Host(7900, 2, "t"), (2560, 1, sizing.CLAMPED), (2048, 2, sizing.CLAMPED)),
        # A 32 GB VM with 8 cores: share mode gives jobs and anfra every core.
        (Host(32100, 8, "t"), (18073, 8, sizing.DEFAULT), (6309, 8, sizing.DEFAULT)),
        # An 800 GB box.
        (
            Host(800 * GIB, 96, "t"),
            (
                LEFT_800 - POSTGRES_800 - (LEFT_800 - POSTGRES_FLOOR) // 4,
                96,
                sizing.DEFAULT,
            ),
            ((LEFT_800 - POSTGRES_FLOOR) // 4, 96, sizing.DEFAULT),
        ),
    ],
)
def test_a_dedicated_server_gives_jobs_and_anfra_what_the_rest_leaves(
    host: Host, jobs: tuple[int, int, str], anfra: tuple[int, int, str]
) -> None:
    result = size(host)
    for name, (memory, cpus, source) in (("jobs", jobs), ("anfra", anfra)):
        value = result.services[name]
        assert abs(value["memory_mib"].value - memory) <= 1
        assert value["cpus"].value == cpus
        assert value["memory_mib"].source == source
    assert result.cpu_mode == "share"
    assert result.budget_memory.source == sizing.DEFAULT


def test_api_cpu_limit_uses_the_effective_budget_and_honours_a_pin() -> None:
    host = Host(64 * GIB, 16, "test")
    assert size(host).variables()["MB_HOST_API_CPUS"] == "4"
    assert size(host, {"MB_STACK_CPUS": "8"}).variables()["MB_HOST_API_CPUS"] == "2"
    shared = size(host, neighbours=[Neighbour("neighbour", 512, 10, "limit")])
    assert shared.variables()["MB_HOST_API_CPUS"] == "1"
    assert size(Host(7900, 2, "test")).variables()["MB_HOST_API_CPUS"] == "1"
    pinned = size(host, {"MB_API_CPUS": "3.5"})
    assert pinned.variables()["MB_HOST_API_CPUS"] == "3.5"
    assert pinned.services["api"]["cpus"].source == sizing.OVERRIDE
    with pytest.raises(sizing.SizingError, match="MB_API_CPUS"):
        size(host, {"MB_STACK_CPUS": "4", "MB_API_CPUS": "5"})


@pytest.mark.parametrize(
    ("host", "api_memory", "slots", "processes", "postgres", "cerbos"),
    [
        # The smallest host keeps every old limit: two anfra queries at once
        # and one anfra.
        (Host(7900, 2, "t"), "512m", "2", "1", "1", "0.5"),
        (Host(16000, 4, "t"), "936m", "5", "1", "1", "1"),
        (Host(32100, 8, "t"), "1880m", "8", "4", "2", "2"),
        (Host(64 * GIB, 16, "t"), "2048m", "14", "8", "4", "2"),
        (Host(800 * GIB, 96, "t"), "2048m", "14", "8", "4", "2"),
    ],
)
def test_serving_grows_with_the_host_and_the_smallest_keeps_its_limits(
    host: Host,
    api_memory: str,
    slots: str,
    processes: str,
    postgres: str,
    cerbos: str,
) -> None:
    found = size(host).variables()
    assert found["MB_HOST_API_MEMORY"] == api_memory
    assert found["MB_HOST_API_QUERY_SLOTS"] == slots
    assert found["MB_HOST_ANFRA_PROCESSES"] == processes
    assert found["MB_HOST_POSTGRES_CPUS"] == postgres
    assert found["MB_HOST_CERBOS_CPUS"] == cerbos


@pytest.mark.parametrize("mode", ["share", "cap"])
def test_anfra_runs_a_process_per_core_within_its_memory(mode: str) -> None:
    sized = size(Host(64 * GIB, 16, "t"), {"MB_STACK_CPU_MODE": mode})
    found = sized.variables()
    anfra = sized.services["anfra"]
    processes = int(found["MB_HOST_ANFRA_PROCESSES"])
    assert processes == min(sizing.ANFRA_PROCESSES_MAX, int(anfra["cpus"].value))
    # compose limits each replica: together they keep anfra's memory.
    per_process = sizing.memory_mib(found["MB_HOST_ANFRA_MEMORY"], field="m")
    assert per_process >= sizing.ANFRA_PROCESS_MIN_MIB
    assert per_process * processes <= anfra["memory_mib"].value
    # A page reads one query per process at once; slots hold two readers.
    assert int(found["MB_HOST_API_QUERY_SLOTS"]) <= 2 * processes


def test_a_pinned_anfra_stays_one_process() -> None:
    for pin in ({"MB_ANFRA_MEMORY": "8g"}, {"MB_ANFRA_CPUS": "8"}):
        found = size(Host(64 * GIB, 16, "t"), pin).variables()
        assert found["MB_HOST_ANFRA_PROCESSES"] == "1"


def test_query_slots_follow_what_the_api_heap_holds() -> None:
    # Measured: Node gives V8 259 MiB of a 512 MiB container and 1,120 of 2 GiB;
    # the api refuses more slots than (heap - 139 MiB) / 60 MiB.
    for memory, heap in ((512, 259), (1024, 560), (1536, 864), (2048, 1120)):
        assert sizing.api_query_slots(memory) <= max(2, (heap - 139) // 60)
    pinned = size(Host(64 * GIB, 16, "t"), {"MB_API_MEMORY": "1g"})
    assert pinned.services["api"]["memory_mib"].source == sizing.OVERRIDE
    assert pinned.variables()["MB_HOST_API_QUERY_SLOTS"] == "6"
    with pytest.raises(sizing.SizingError, match="MB_API_MEMORY") as refused:
        size(Host(7900, 2, "t"), {"MB_API_MEMORY": "4g"})
    assert refused.value.kind == "pins_exceed_budget"
    with pytest.raises(sizing.SizingError, match="MB_API_MEMORY"):
        size(Host(64 * GIB, 16, "t"), {"MB_API_MEMORY": "256m"})


def test_postgres_and_cerbos_pins_win_and_fit_the_budget() -> None:
    host = Host(64 * GIB, 16, "t")
    pinned = size(host, {"MB_POSTGRES_CPUS": "6", "MB_CERBOS_CPUS": "0.5"})
    assert pinned.variables()["MB_HOST_POSTGRES_CPUS"] == "6"
    assert pinned.variables()["MB_HOST_CERBOS_CPUS"] == "0.5"
    with pytest.raises(sizing.SizingError, match="MB_CERBOS_CPUS"):
        size(host, {"MB_STACK_CPUS": "4", "MB_CERBOS_CPUS": "5"})


def test_other_containers_shrink_the_budget_and_cap_cores() -> None:
    others = (
        Neighbour("db", 4 * GIB, 2.0, "limit"),
        Neighbour("cache", 300, 0.0, "usage"),
    )
    alone, shared = (
        size(Host(32100, 8, "t")),
        size(Host(32100, 8, "t"), neighbours=others),
    )
    assert alone.budget_memory.value - shared.budget_memory.value == 4 * GIB + 300
    assert shared.budget_cpus.value == 6
    assert shared.cpu_mode == "cap"
    # Cap mode splits the cores: jobs leaves two to serving, anfra takes half.
    assert shared.services["jobs"]["cpus"].value == 4
    assert shared.services["anfra"]["cpus"].value == 3


def neighbours_holding(memory_mib: int, cpus: float = 0.0) -> tuple[Neighbour, ...]:
    return (
        Neighbour("tests", memory_mib - 300, cpus, "limit"),
        Neighbour("cache", 300, 0.0, "usage"),
    )


# A 64 GiB, 16-CPU server keeps a sixteenth, 4 GiB, for the OS and Docker.
SERVER = Host(64 * GIB, 16, "t")
LEFT = 60 * GIB


def test_a_default_memory_budget_other_containers_leave_too_small_refuses() -> None:
    """Test containers whose limits add up to more than the host: the default
    once came out at minus 12 GiB and was used as it was."""
    others = neighbours_holding(72 * GIB)
    with pytest.raises(sizing.SizingError) as raised:
        size(SERVER, neighbours=others, project="acme_metrics")
    error = raised.value
    assert (error.kind, error.field, error.value) == (
        "budget_below_minimum",
        "MB_STACK_MEMORY",
        LEFT - 72 * GIB,
    )
    assert error.rule
    # The message names what they hold, measured, and the largest of them.
    assert f"{72 * GIB} MiB other containers hold" in str(error)
    assert f"tests {72 * GIB - 300} MiB" in str(error)
    # A budget set by hand shares the host with them, as the suggestion says.
    assert error.suggestion == "MB_STACK_MEMORY=6g"
    assert size(
        SERVER, {"MB_STACK_MEMORY": "6g"}, neighbours=others, project="acme_metrics"
    )


def test_without_a_project_the_refusal_asks_for_it_rather_than_a_smaller_stack() -> (
    None
):
    """Unnamed, the stack's own containers count as other containers: a smaller
    budget would shrink a running stack for nothing."""
    with pytest.raises(sizing.SizingError) as raised:
        size(SERVER, neighbours=neighbours_holding(72 * GIB))
    error = raised.value
    assert (error.kind, error.field, error.value) == (
        "budget_below_minimum",
        "MB_STACK_MEMORY",
        LEFT - 72 * GIB,
    )
    assert error.suggestion.startswith("--project-name ")
    assert "compose project" in str(error)
    assert "set MB_STACK_MEMORY" in str(error)


@pytest.mark.parametrize(
    ("held", "refused"), [(LEFT - 6 * GIB, False), (LEFT - 6 * GIB + 1, True)]
)
def test_the_default_memory_budget_refuses_just_under_the_minimum(
    held: int, refused: bool
) -> None:
    if refused:
        with pytest.raises(sizing.SizingError, match="needs at least"):
            size(SERVER, neighbours=neighbours_holding(held), project="acme_metrics")
    else:
        result = size(
            SERVER, neighbours=neighbours_holding(held), project="acme_metrics"
        )
        assert result.budget_memory.value == sizing.MIN_BUDGET_MIB


@pytest.mark.parametrize(
    ("claimed", "cpus", "source"),
    [(14.0, 2, sizing.DEFAULT), (14.5, 2, sizing.CLAMPED), (40.0, 2, sizing.CLAMPED)],
)
def test_the_default_cpu_budget_keeps_its_floor_beside_cpu_limits(
    claimed: float, cpus: int, source: str
) -> None:
    """CPU limits are quotas: past the host they make processes wait, never
    kill them, so neighbours that claim every core leave the stack its floor."""
    budget = size(SERVER, neighbours=neighbours_holding(GIB, claimed)).budget_cpus
    assert (budget.value, budget.source) == (cpus, source)
    if source == sizing.CLAMPED:
        assert "rounded up, leaves" in budget.rule


def test_a_dev_stack_takes_half_the_docker_host_and_never_refuses_it() -> None:
    result = size(Host(16 * GIB, 8, "t"), deployment="dev")
    assert result.budget_memory.value == 8 * GIB
    assert result.budget_cpus.value == 4
    small = size(Host(4 * GIB, 1, "t"), deployment="dev")
    assert small.services["jobs"]["memory_mib"].value == 2560
    assert small.services["jobs"]["cpus"].value == 1


def test_settings_set_the_budget_mode_and_pins() -> None:
    result = size(
        Host(32 * GIB, 8, "t"),
        {
            "MB_STACK_MEMORY": "50%",
            "MB_STACK_CPUS": "6",
            "MB_STACK_CPU_MODE": "cap",
            "MB_JOBS_MEMORY": "8g",
            "MB_ANFRA_CPUS": "1.5",
            "UNRELATED": "ignored",
        },
    )
    assert result.budget_memory.value == 16 * GIB
    assert result.budget_memory.source == sizing.OVERRIDE
    assert result.cpu_mode == "cap"
    assert result.services["jobs"]["memory_mib"].value == 8 * GIB
    assert result.services["jobs"]["memory_mib"].source == sizing.OVERRIDE
    # With jobs pinned, anfra takes what the api and Postgres's sixteenth leave.
    postgres = result.services["postgres"]["memory_mib"].value
    assert postgres == GIB
    assert (
        result.services["anfra"]["memory_mib"].value
        == 16 * GIB - FIXED - GIB - 8 * GIB - postgres
    )
    assert result.variables()["MB_HOST_ANFRA_CPUS"] == "1.5"


@pytest.mark.parametrize(
    ("settings", "kind", "field", "suggestion"),
    [
        (
            {"MB_STACK_MEMORY": "40g"},
            "stack_budget_exceeds_host",
            "MB_STACK_MEMORY",
            "MB_STACK_MEMORY=30g",
        ),
        (
            {"MB_STACK_CPUS": "9"},
            "stack_budget_exceeds_host",
            "MB_STACK_CPUS",
            "MB_STACK_CPUS=8",
        ),
        (
            {"MB_STACK_MEMORY": "4g"},
            "budget_below_minimum",
            "MB_STACK_MEMORY",
            "MB_STACK_MEMORY=6g",
        ),
        (
            {"MB_STACK_CPUS": "1"},
            "budget_below_minimum",
            "MB_STACK_CPUS",
            "MB_STACK_CPUS=2",
        ),
        ({"MB_JOBS_MEMORY": "40g"}, "pins_exceed_budget", "MB_JOBS_MEMORY", None),
        (
            {"MB_JOBS_CPUS": "12"},
            "pins_exceed_budget",
            "MB_JOBS_CPUS",
            "MB_JOBS_CPUS=8",
        ),
        ({"MB_JOBS_MEMORY": "lots"}, "value_invalid", "MB_JOBS_MEMORY", None),
        (
            {"MB_STACK_CPU_MODE": "fair"},
            "value_invalid",
            "MB_STACK_CPU_MODE",
            "MB_STACK_CPU_MODE=share",
        ),
        (
            {"MB_STACK_MEMORY": "150%"},
            "value_invalid",
            "MB_STACK_MEMORY",
            "MB_STACK_MEMORY=50%",
        ),
    ],
)
def test_a_setting_out_of_bounds_refuses_with_a_value_that_passes(
    settings: dict[str, str], kind: str, field: str, suggestion: str | None
) -> None:
    host = Host(32 * GIB, 8, "t")
    with pytest.raises(sizing.SizingError) as raised:
        size(host, settings)
    assert (raised.value.kind, raised.value.field) == (kind, field)
    assert raised.value.rule
    if suggestion is not None:
        assert raised.value.suggestion == suggestion
    name, _, value = raised.value.suggestion.partition("=")
    assert size(host, {**settings, name: value})


def test_a_server_below_the_smallest_host_refuses() -> None:
    with pytest.raises(sizing.SizingError) as raised:
        size(Host(4 * GIB, 4, "t"))
    assert raised.value.kind == "host_too_small"


def test_settings_are_read_from_env_files_and_the_shell_and_nothing_else(
    tmp_path: Path,
) -> None:
    first, second = tmp_path / "a.env", tmp_path / "b.env"
    first.write_text("SECRET=hunter2\nMB_STACK_MEMORY=10g\nMB_JOBS_CPUS=2\n")
    second.write_text("export MB_STACK_MEMORY='12g'\n")
    found = sizing.read_settings((first, second), {"MB_JOBS_CPUS": "3"})
    assert found == {"MB_STACK_MEMORY": "12g", "MB_JOBS_CPUS": "3"}


def test_editing_a_setting_keeps_every_other_line() -> None:
    text = "SECRET=hunter2\n# note\nMB_JOBS_MEMORY=4g\nOTHER=1"
    assert sizing.edit_setting(text, "MB_JOBS_MEMORY", "8g") == (
        "SECRET=hunter2\n# note\nMB_JOBS_MEMORY=8g\nOTHER=1"
    )
    assert sizing.edit_setting(text, "MB_JOBS_MEMORY", None) == (
        "SECRET=hunter2\n# note\nOTHER=1"
    )
    assert sizing.edit_setting(text, "MB_STACK_CPUS", "4").endswith(
        "OTHER=1\nMB_STACK_CPUS=4\n"
    )


def test_neighbours_are_every_container_outside_the_project() -> None:
    answers = {
        "ps": "aaa\nbbb\nccc\n",
        "inspect": (
            f"/acme-jobs-1|acme|{4 * 2**30}|2000000000\n"
            f"/other-db|other|{2 * 2**30}|1500000000\n"
            "/loose|||0\n"
        ),
        "stats": "loose|300.5MiB / 31.3GiB\n",
    }
    found = sizing.neighbours(lambda argv: answers[argv[1]], "acme")
    assert found == (
        Neighbour("loose", 301, 0.0, "usage"),
        Neighbour("other-db", 2 * GIB, 1.5, "limit"),
    )


runner = CliRunner()


def invoke(*arguments: str, env: dict[str, str] | None = None) -> tuple[int, dict]:
    result = runner.invoke(app, [*arguments, "--json"], env=env)
    return result.exit_code, json.loads(result.stdout)


def test_show_reports_every_value_with_its_source_rule_and_bounds() -> None:
    code, document = invoke(
        "sizing", "show", "--host-memory", "32g", "--host-cpus", "8"
    )
    assert code == 0
    assert document["host"] == {"memory_mib": 32 * GIB, "cpus": 8, "source": "flags"}
    for group in (document["budget"], *document["services"].values()):
        for key, value in group.items():
            assert {"value", "source", "rule"} <= value.keys(), key
    jobs = document["services"]["jobs"]["memory_mib"]
    assert {"min", "max", "setting"} <= jobs.keys()
    assert jobs["setting"] == "MB_JOBS_MEMORY"
    assert set(document["variables"]) == set(sizing.SIZED_VARIABLES)
    # The load measures its scratch ceiling; show names the rule and override.
    scratch = document["disk"]["load_scratch_ceiling_bytes"]
    assert scratch["setting"] == "LOAD_SCRATCH_CEILING_BYTES"
    assert scratch["min"] == 8 * 1024**3
    assert "free space" in scratch["rule"]
    # Each publish measures what the marts take again as tables.
    tables = document["disk"]["served_tables_bytes"]
    assert "twice the run's Parquet" in tables["rule"]
    assert "BUILD_DISK_FLOOR_BYTES" in tables["rule"]
    # So does its DuckDB headroom, from the memory its process holds.
    headroom = document["memory"]["load_duckdb_headroom_bytes"]
    assert headroom["setting"] == "DUCKDB_HEADROOM_BYTES"
    assert headroom["default"] == 1024**3
    assert "peak memory" in headroom["rule"]


def test_apply_writes_its_own_file_shows_a_diff_and_changes_nothing_twice(
    tmp_path: Path,
) -> None:
    target = tmp_path / "acme.sizing.env"
    flags = ("--to", str(target), "--host-memory", "32g", "--host-cpus", "8")
    code, preview = invoke("sizing", "apply", *flags, "--dry-run")
    assert code == 0 and preview["changed"] == [str(target)] and not target.exists()
    assert "+MB_HOST_JOBS_MEMORY=" in preview["diff"]
    code, _ = invoke("sizing", "apply", *flags)
    assert code == 0
    assert target.read_text().startswith(sizing.HEADER)
    assert stat.S_IMODE(target.stat().st_mode) == 0o644
    code, again = invoke("sizing", "apply", *flags)
    assert again["changed"] == [] and again["diff"] == ""


@pytest.mark.parametrize(
    ("args", "exit_code", "code"),
    [
        (("set", "MB_JOBS_MEMORY", "40g"), 1, codes.SIZING_PINS_EXCEED_BUDGET),
        (("set", "MB_STACK_MEMORY", "64g"), 1, codes.SIZING_STACK_BUDGET_EXCEEDS_HOST),
        (("set", "MB_STACK_MEMORY", "2g"), 1, codes.SIZING_BUDGET_BELOW_MINIMUM),
        (("set", "MB_STACK_CPU_MODE", "fair"), 1, codes.SIZING_VALUE_INVALID),
        (("set", "POSTGRES_PASSWORD", "x"), 2, codes.SIZING_SETTING_UNKNOWN),
    ],
)
def test_set_refuses_and_changes_nothing(
    tmp_path: Path, args: tuple[str, ...], exit_code: int, code: str
) -> None:
    stack_env = tmp_path / "acme.env"
    stack_env.write_text("POSTGRES_PASSWORD=hunter2\n")
    result = runner.invoke(
        app,
        [
            "sizing",
            *args,
            "--env-file",
            str(stack_env),
            "--host-memory",
            "32g",
            "--host-cpus",
            "8",
            "--json",
        ],
    )
    assert result.exit_code == exit_code
    refusal = json.loads(result.stdout)["refusals"][0]
    assert refusal["code"] == code and refusal["suggestion"]
    assert stack_env.read_text() == "POSTGRES_PASSWORD=hunter2\n"


def test_show_refuses_a_host_too_small_and_docker_out_of_reach() -> None:
    code, document = invoke("sizing", "show", "--host-memory", "4g", "--host-cpus", "4")
    assert code == 1
    assert document["refusals"][0]["code"] == codes.SIZING_HOST_TOO_SMALL
    code, document = invoke("sizing", "show", env={"PATH": "/nonexistent"})
    assert code == 1
    assert document["refusals"][0]["code"] == codes.SIZING_DOCKER_UNREACHABLE


def test_every_shipped_compose_puts_serving_ahead_of_builds() -> None:
    from metrics_book.assets import ASSETS

    services = yaml.safe_load((ASSETS / "compose.yml").read_text())["services"]
    for name in ("api", "postgres", "anfra", "cerbos"):
        assert services[name]["cpu_shares"] == 8 * services["jobs"]["cpu_shares"]
    assert services["jobs"]["oom_score_adj"] == 500
    reserved = {
        name: services[name]["deploy"]["resources"]["reservations"]["memory"]
        for name in ("api", "postgres", "anfra")
    }
    assert reserved == {"api": "256m", "postgres": "512m", "anfra": "1g"}
    limits = services["jobs"]["deploy"]["resources"]["limits"]
    assert limits["memory"] == sizing.JOBS.memory_expression
    assert limits["cpus"] == sizing.JOBS.cpus_expression


def test_a_shared_sixteen_core_host_serves_with_half_the_cores() -> None:
    # A 64 GB, 16-core VM that also runs an app without CPU limits: cap mode.
    shared = size(
        Host(62 * GIB, 16, "t"), neighbours=[Neighbour("app", 6 * GIB, 0.0, "usage")]
    )
    found = shared.variables()
    assert shared.cpu_mode == "cap"
    anfra = shared.services["anfra"]
    assert (anfra["cpus"].value, found["MB_HOST_JOBS_CPUS"]) == (8, "14")
    # Its processes split those eight cores, so the cap still holds.
    processes = int(found["MB_HOST_ANFRA_PROCESSES"])
    assert processes > 1
    assert float(found["MB_HOST_ANFRA_CPUS"]) * processes <= 8
    assert (found["MB_HOST_API_CPUS"], found["MB_HOST_POSTGRES_CPUS"]) == ("4", "4")
    assert found["MB_HOST_CERBOS_CPUS"] == "2"


@pytest.mark.parametrize("warehouse", [None, "duckdb", "postgres"])
def test_the_smallest_host_keeps_postgres_its_old_limit_on_any_warehouse(
    warehouse: str | None,
) -> None:
    found = size(Host(7900, 2, "t"), warehouse=warehouse).variables()
    assert (
        found["MB_HOST_JOBS_MEMORY"],
        found["MB_HOST_ANFRA_MEMORY"],
        found["MB_HOST_API_MEMORY"],
        found["MB_HOST_POSTGRES_MEMORY"],
    ) == ("2560m", "2048m", "512m", "1024m")


@pytest.mark.parametrize(
    ("host", "postgres"),
    [(Host(32100, 8, "t"), 30094 // 16), (Host(800 * GIB, 96, "t"), 16 * GIB)],
)
def test_beside_another_warehouse_postgres_takes_a_sixteenth_up_to_16_gib(
    host: Host, postgres: int
) -> None:
    for warehouse in (None, "duckdb", "bigquery"):
        sized = size(host, warehouse=warehouse)
        assert sized.services["postgres"]["memory_mib"].value == postgres
        assert sized.variables()["MB_HOST_POSTGRES_MEMORY"] == f"{postgres}m"


@pytest.mark.parametrize("host", [Host(32100, 8, "t"), Host(800 * GIB, 96, "t")])
def test_on_a_postgres_warehouse_postgres_takes_the_build_share(host: Host) -> None:
    """Every build and query runs in Postgres there: anfra and jobs each get an
    eighth, Postgres the rest."""
    sized = size(host, warehouse="postgres")
    budget = int(sized.budget_memory.value)
    api = int(sized.services["api"]["memory_mib"].value)
    free = budget - FIXED - api
    memory = {
        name: int(values["memory_mib"].value)
        for name, values in sized.services.items()
        if "memory_mib" in values
    }
    assert memory["jobs"] == memory["anfra"] == free // 8
    assert memory["postgres"] == free - 2 * (free // 8)
    assert sum(memory.values()) + FIXED == budget
    assert "Postgres" in sized.services["postgres"]["memory_mib"].rule
    assert sized.document()["warehouse"]["value"] == "postgres"


def test_a_postgres_pin_wins_and_must_fit_the_budget() -> None:
    host = Host(32 * GIB, 8, "t")
    pinned = size(host, {"MB_POSTGRES_MEMORY": "8g"}, warehouse="postgres")
    postgres = pinned.services["postgres"]["memory_mib"]
    assert (postgres.value, postgres.source) == (8 * GIB, sizing.OVERRIDE)
    found = pinned.variables()
    assert found["MB_HOST_POSTGRES_MEMORY"] == "8192m"
    # Its settings follow the pin.
    assert found["MB_HOST_POSTGRES_SHARED_BUFFERS"] == "2048MB"
    # With Postgres pinned, jobs takes what anfra's eighth leaves.
    assert pinned.services["jobs"]["memory_mib"].value > 8 * GIB
    with pytest.raises(sizing.SizingError) as refused:
        size(host, {"MB_POSTGRES_MEMORY": "40g"})
    assert (refused.value.kind, refused.value.field) == (
        "pins_exceed_budget",
        "MB_POSTGRES_MEMORY",
    )
    with pytest.raises(sizing.SizingError, match="MB_POSTGRES_MEMORY"):
        size(host, {"MB_POSTGRES_MEMORY": "512m"})


@pytest.mark.parametrize("warehouse", [None, "postgres"])
@pytest.mark.parametrize(
    "pin", ["MB_JOBS_MEMORY", "MB_ANFRA_MEMORY", "MB_API_MEMORY", "MB_POSTGRES_MEMORY"]
)
def test_the_largest_pin_a_refusal_suggests_fits_the_budget(
    pin: str, warehouse: str | None
) -> None:
    host = Host(64 * GIB, 16, "t")
    with pytest.raises(sizing.SizingError) as refused:
        size(host, {pin: "200g"}, warehouse=warehouse)
    name, value = refused.value.suggestion.split("=")
    sized = size(host, {name: value}, warehouse=warehouse)
    limits = [
        int(service["memory_mib"].value)
        for service in sized.services.values()
        if "memory_mib" in service
    ]
    assert sum(limits) + sized.fixed_mib <= int(sized.budget_memory.value)


@pytest.mark.parametrize(
    ("memory", "expected"),
    [
        # The 1 GiB floor: work_mem stays at Postgres's own 4 MB.
        (1024, ("256m", "256MB", "768MB", "64MB", "4MB")),
        # 19,698 MiB, a 32 GiB host's postgres warehouse: 14,774 MiB over
        # 300 connections' worth, 2 workers and 2 is 12 MB.
        (19698, ("4924m", "4924MB", "14773MB", "1231MB", "12MB")),
        # Large: maintenance_work_mem stops at 2 GiB.
        (573000, ("143250m", "143250MB", "429750MB", "2048MB", "358MB")),
    ],
)
def test_postgres_settings_follow_its_limit(
    memory: int, expected: tuple[str, ...]
) -> None:
    found = sizing.postgres_settings(memory)
    shm, shared, cache, maintenance, work = expected
    assert f"{int(found['shm_size_mib'].value)}m" == shm
    assert f"{int(found['shared_buffers_mib'].value)}MB" == shared
    assert f"{int(found['effective_cache_size_mib'].value)}MB" == cache
    assert f"{int(found['maintenance_work_mem_mib'].value)}MB" == maintenance
    assert f"{int(found['work_mem_mib'].value)}MB" == work


def test_sizing_reads_the_warehouse_from_the_projects_stack_yml(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("PROJECT_ROOT", raising=False)
    monkeypatch.chdir(tmp_path)
    flags = ("sizing", "show", "--host-memory", "32g", "--host-cpus", "8")
    code, outside = invoke(*flags)
    assert code == 0
    assert outside["warehouse"]["value"] is None
    assert outside["warehouse"]["source"] == sizing.NO_PROJECT
    example = Path(__file__).resolve().parents[4] / "examples/ecommerce/stack.yml"
    # The text, not a YAML round trip, which would turn its off: keys to false.
    text = example.read_text()
    assert "warehouse:\n  type: duckdb\n" in text
    (tmp_path / "stack.yml").write_text(
        text.replace("warehouse:\n  type: duckdb\n", "warehouse:\n  type: postgres\n")
    )
    (tmp_path / "models").mkdir()
    monkeypatch.chdir(tmp_path / "models")
    code, inside = invoke(*flags)
    assert code == 0, inside
    assert inside["warehouse"]["value"] == "postgres"
    assert inside["warehouse"]["source"].endswith("stack.yml: warehouse.type")
    postgres = inside["services"]["postgres"]["memory_mib"]["value"]
    assert postgres > outside["services"]["postgres"]["memory_mib"]["value"]
    (tmp_path / "stack.yml").write_text("format: [")
    code, broken = invoke(*flags)
    assert code == 1
    assert broken["refusals"][0]["code"] == codes.PROJECT_UNUSABLE
