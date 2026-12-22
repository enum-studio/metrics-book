"""Every module chooses its warehouse coverage before it can collect."""

import ast
import json
import os
import shutil
import subprocess
from collections.abc import Callable
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest
import testkit
import yaml
from anfra_upgrade_support import PREVIOUS_COMPOSE
from e2e_selection import MODULE_WAREHOUSES, full_warning_sweep, warehouses
from e2e_support import E2eStack
from testkit.projects import GIT_ENVIRONMENT, IDENTITY
from typer.testing import CliRunner

from metrics_book.cli import app
from metrics_book.commands import records
from metrics_book.output.result import Result
from metrics_book.sizing import ANFRA_PROCESSES_MAX


@pytest.mark.parametrize(
    "global_identity", ["", "[user]\nname = Caller\nemail = caller@example.com\n"]
)
def test_e2e_commits_and_merges_use_the_shared_identity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, global_identity: str
) -> None:
    from e2e_support import commit_project
    from reverse_etl_support import git

    config = tmp_path / "gitconfig"
    config.write_text(global_identity)
    for name, value in GIT_ENVIRONMENT.items():
        monkeypatch.setenv(name, value)
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(config))
    for name in IDENTITY:
        monkeypatch.delenv(name, raising=False)
    root = testkit.project(tmp_path / "project", "review_identity", own_repository=True)
    branch = git(root, "branch", "--show-current")
    git(root, "switch", "-c", "synthetic_sync")
    commit_project(root)
    head = git(root, "rev-parse", "HEAD")
    git(root, "switch", branch)
    git(root, "merge", "--no-ff", "synthetic_sync", "-m", "Review the synthetic sync")
    assert len(git(root, "show", "-s", "--format=%P", "HEAD").split()) == 2
    git(root, "commit", "--allow-empty", "-m", "Use the reverse ETL helper")
    expected = "|".join(IDENTITY.values())
    for revision in (head, "HEAD^", "HEAD"):
        assert git(root, "show", "-s", "--format=%an|%ae|%cn|%ce", revision) == expected


def test_stack_timings_survive_body_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import e2e_support as support

    monkeypatch.setattr(support, "CORE_ROOT", tmp_path)
    monkeypatch.setenv("MB_E2E_RUN_ID", "timing")
    monkeypatch.setenv("PYTEST_XDIST_WORKER", "gw2")
    monkeypatch.setattr(support, "stack_port", lambda: 10000)
    monkeypatch.setattr(support, "dev_up", lambda *a, **k: None)
    monkeypatch.setattr(support, "tear_down", lambda root: None)
    monkeypatch.setattr(
        support.E2eStack,
        "__init__",
        lambda self, *a: setattr(self, "job_timings", []),
    )
    monkeypatch.setattr(support.E2eStack, "close_clients", lambda self: None)
    with (
        pytest.raises(RuntimeError, match="body failed"),
        support.running_stack(
            "duckdb", group="main", project_factory=lambda parent, warehouse: parent
        ) as stack,
    ):
        stack.job_timings.append(
            {"name": "chain", "status": "passed", "wall_seconds": 12.0}
        )
        raise RuntimeError("body failed")
    record = json.loads(
        (tmp_path / ".metrics_book/state/e2e/timings/timing.jsonl").read_text()
    )
    assert record["group"] == "main" and record["warehouse"] == "duckdb"
    assert record["worker"] == "gw2"
    assert record["started_at"].endswith("+00:00")
    assert record["jobs"] == [
        {"name": "chain", "status": "passed", "wall_seconds": 12.0}
    ]
    assert all(
        record[key] >= 0
        for key in (
            "image_wait_seconds",
            "up_seconds",
            "open_seconds",
            "teardown_seconds",
        )
    )


def test_timing_lines_are_one_append_write_each(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """O_APPEND writes of one call land whole; two calls could interleave."""
    import e2e_support as support

    monkeypatch.setattr(support, "CORE_ROOT", tmp_path)
    monkeypatch.setenv("MB_E2E_RUN_ID", "writers")
    opened: list[int] = []
    written: list[bytes] = []
    real_open, real_write = os.open, os.write

    def recording_open(path: str | os.PathLike[str], flags: int, *args: int) -> int:
        opened.append(flags)
        return real_open(path, flags, *args)

    def recording_write(descriptor: int, data: bytes) -> int:
        written.append(bytes(data))
        return real_write(descriptor, data)

    monkeypatch.setattr(os, "open", recording_open)
    monkeypatch.setattr(os, "write", recording_write)
    for number in range(3):
        support.write_timing({"number": number, "padding": "x" * 10000})
    assert opened and all(flags & os.O_APPEND for flags in opened)
    assert [json.loads(data) for data in written] == [
        {"number": number, "padding": "x" * 10000} for number in range(3)
    ]
    assert all(data.endswith(b"\n") and data.count(b"\n") == 1 for data in written)
    lines = (
        (tmp_path / ".metrics_book/state/e2e/timings/writers.jsonl")
        .read_text()
        .splitlines()
    )
    assert [json.loads(line)["number"] for line in lines] == [0, 1, 2]


def test_timing_retention_keeps_current_and_newest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import e2e_support as support

    monkeypatch.setattr(support, "CORE_ROOT", tmp_path)
    monkeypatch.setenv("MB_E2E_RUN_ID", "0")
    folder = tmp_path / ".metrics_book/state/e2e/timings"
    folder.mkdir(parents=True)
    for number in range(25):
        path = folder / f"{number}.jsonl"
        path.touch()
        os.utime(path, (number, number))
    support.prune_timings()
    assert {path.stem for path in folder.iterdir()} == {
        "0",
        *(str(n) for n in range(6, 25)),
    }


@pytest.mark.parametrize("state", ["pending", "failed", "absent", "expired"])
def test_stack_waits_before_copying_prebuilt(
    state: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import time

    import e2e_support as support

    monkeypatch.setattr(support, "CORE_ROOT", tmp_path)
    monkeypatch.setenv("MB_E2E_RUN_ID", "waiting")
    marker = support.run_folder() / "builds/main_duckdb"
    marker.parent.mkdir(parents=True)
    if state != "absent":
        marker.write_text(
            json.dumps(
                {"state": state, "error": "build broke", "deadline": time.time() + 600}
            )
        )
    if state == "expired":
        marker.write_text('{"state": "pending", "deadline": 0}')
    support.prebuilt_root("main", "duckdb").mkdir(parents=True)
    copied: list[Path] = []
    polls: list[float] = []

    def poll(seconds: float) -> None:
        assert state == "pending" and not copied
        polls.append(seconds)
        marker.write_text('{"state": "ready"}')

    monkeypatch.setattr(time, "sleep", poll)
    monkeypatch.setattr(support, "stack_port", lambda: 10000)
    monkeypatch.setattr(
        shutil, "copytree", lambda source, *a, **k: copied.append(source)
    )
    monkeypatch.setattr(support, "set_container_names", lambda *a: None)
    monkeypatch.setattr(support, "dev_up", lambda *a, **k: None)
    monkeypatch.setattr(support, "tear_down", lambda root: None)
    monkeypatch.setattr(
        support.E2eStack, "__init__", lambda self, *a: setattr(self, "job_timings", [])
    )
    monkeypatch.setattr(support.E2eStack, "close_clients", lambda self: None)
    if state in {"failed", "expired"}:
        error = RuntimeError if state == "failed" else TimeoutError
        message = "build broke" if state == "failed" else "check deadline"
        with (
            pytest.raises(error, match=message),
            support.running_stack("duckdb", group="main"),
        ):
            pytest.fail("failed build started a stack")
        assert not copied
    else:
        with support.running_stack("duckdb", group="main"):
            assert copied == [support.prebuilt_root("main", "duckdb")]
        assert bool(polls) == (state == "pending")


@pytest.mark.parametrize(
    ("case", "expected_calls"),
    [
        ("busy_then_ready", 2),
        ("busy_until_deadline", 3),
        ("bad_command_exit", 1),
        ("bad_refusal_code", 1),
        ("bad_refusal_field", 1),
        ("bad_observer_exit", 1),
        ("bad_cause", 1),
        ("bad_reason", 1),
    ],
)
def test_discard_retries_only_the_busy_host_observer(
    case: str, expected_calls: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    from itertools import pairwise
    from types import SimpleNamespace
    from unittest.mock import Mock

    import test_reverse_etl as reverse_etl

    elapsed = 0.0
    timeouts: list[float] = []
    code = 2 if case == "bad_command_exit" else 1
    refusal = {
        "code": "sync.busy" if case == "bad_refusal_code" else "sync.unavailable",
        "field": "url" if case == "bad_refusal_field" else "host_observer",
        "value": json.dumps(
            {
                "cause": "cli_timeout" if case == "bad_cause" else "observer_exit",
                "exit_code": 2 if case == "bad_observer_exit" else 1,
                "observer_reason": (
                    "sync_observer_database_error"
                    if case == "bad_reason"
                    else "sync_observer_busy"
                ),
            }
        ),
    }
    refused = {"ok": False, "refusals": [refusal]}
    observed = {"ok": True, "data": {"observed": True, "pending": False}}

    def advance(seconds: float) -> None:
        nonlocal elapsed
        elapsed += seconds

    stack = Mock(spec=E2eStack)

    def invoke(
        target: E2eStack, *args: str, observe: bool, deadline: float
    ) -> tuple[int, dict[str, object]]:
        assert target is stack and args == ("status", "failed") and observe
        timeout = deadline - elapsed
        timeouts.append(timeout)
        advance(min(10, timeout))
        if case == "busy_then_ready" and len(timeouts) == 2:
            return 0, observed
        return code, refused

    monkeypatch.setattr(
        reverse_etl, "time", SimpleNamespace(monotonic=lambda: elapsed, sleep=advance)
    )
    monkeypatch.setattr(reverse_etl, "sync_cli", invoke)

    assert reverse_etl._observed_status(stack, "failed") == (
        (0, observed) if case == "busy_then_ready" else (code, refused)
    )
    assert len(timeouts) == expected_calls
    assert timeouts[0] == 30
    assert all(later < earlier for earlier, later in pairwise(timeouts))
    assert elapsed <= 30


@pytest.mark.parametrize("context_seconds", [4, 8])
def test_sync_observer_shares_its_deadline_with_docker_discovery(
    context_seconds: int, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from types import SimpleNamespace
    from unittest.mock import Mock

    import e2e_support
    import reverse_etl_support as support

    elapsed = 0
    waits: list[tuple[str, float]] = []
    stack = Mock(spec=E2eStack)
    stack.credential_root = tmp_path
    stack.url = "http://127.0.0.1:3000"
    stack.services.side_effect = lambda *, timeout: E2eStack.services(
        stack, timeout=timeout
    )
    stack.containers.side_effect = lambda *, timeout: E2eStack.containers(
        stack, timeout=timeout
    )

    def compose(*args: str, timeout: float) -> str:
        nonlocal elapsed
        assert args[0] == "ps"
        waits.append(("services", timeout))
        elapsed += 2
        return '{"Service":"jobs","Name":"fixture-jobs"}\n'

    def run(command: list[str], *, timeout: float, **kwargs: Any) -> Any:
        nonlocal elapsed
        if command[:2] == ["docker", "context"]:
            waits.append(("context", timeout))
            elapsed += context_seconds
            return subprocess.CompletedProcess(command, 0, "unix:///fixture", "")
        assert kwargs["env"]["MB_SYNC_JOBS_CONTAINER"] == "fixture-jobs"
        assert kwargs["env"]["DOCKER_HOST"] == "unix:///fixture"
        waits.append(("cli", timeout))
        return subprocess.CompletedProcess(command, 0, "{}", "")

    stack.compose.side_effect = compose
    processes = SimpleNamespace(run=run, TimeoutExpired=subprocess.TimeoutExpired)
    monkeypatch.setattr(e2e_support, "subprocess", processes)
    monkeypatch.setattr(support, "subprocess", processes)
    monkeypatch.setattr(support, "time", SimpleNamespace(monotonic=lambda: elapsed))
    monkeypatch.delenv("DOCKER_HOST", raising=False)

    expected = [("services", 10), ("context", 8)]
    if context_seconds == 8:
        with pytest.raises(subprocess.TimeoutExpired):
            support.sync_cli(stack, "status", "failed", observe=True, deadline=10)
    else:
        assert support.sync_cli(
            stack, "status", "failed", observe=True, deadline=10
        ) == (0, {})
        expected.append(("cli", 4))
    assert waits == expected


def test_reverse_etl_subnets_are_distinct_public_and_run_scoped(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import ipaddress

    import reverse_etl_support as support
    from e2e_selection import REVERSE_ETL_SYNC_GROUPS

    monkeypatch.setenv("MB_E2E_RUN_ID", "subnet-proof")
    groups = ("reverse_etl_legacy", "reverse_etl_sync", *REVERSE_ETL_SYNC_GROUPS)
    networks = [
        ipaddress.ip_network(support.recipient_subnet(group, warehouse, offset))
        for group in groups
        for warehouse in ("duckdb", "postgres")
        for offset in (0, 16)
    ]
    assert len(set(networks)) == 4 * len(groups)
    assert all(
        not a.overlaps(b) for i, a in enumerate(networks) for b in networks[i + 1 :]
    )
    assert all(not network.network_address.is_private for network in networks)
    assert all(str(network).startswith("11.") for network in networks)
    assert support.recipient_subnet("reverse_etl_sync", "duckdb", 0) == str(networks[4])
    monkeypatch.setenv("MB_E2E_RUN_ID", "another-run")
    assert support.recipient_subnet("reverse_etl_sync", "duckdb", 0) != str(networks[4])


def test_every_e2e_module_declares_warehouse_coverage() -> None:
    modules = {
        path.stem
        for path in Path(__file__).parent.glob("*.py")
        if path.name.startswith("test_") or path.name.endswith("_test.py")
    }
    assert set(MODULE_WAREHOUSES) == modules
    with pytest.raises(ValueError, match="declare its warehouses"):
        warehouses("test_new_module")


@pytest.mark.parametrize(
    ("module", "test"),
    [
        ("test_reverse_etl", "test_no_sync_project_keeps_build_and_query_available"),
        ("test_reverse_etl", "test_grants_preflight_and_api_deadline"),
        ("test_end_to_end", "test_only_the_api_publishes_a_port"),
        ("test_end_to_end", "test_no_volume_is_mounted_by_both_api_and_jobs"),
        ("test_end_to_end", "test_app_query_data_and_warehouse_are_internal"),
        ("test_semantic_filters", "test_child_copies_are_not_catalog_breakdowns"),
        ("test_own_source", "test_null_filter_flags_fail_on_real_rows"),
        ("test_conventions", "test_house_style_published_catalog_reaches_consumers"),
    ],
)
def test_app_side_subjects_run_on_duckdb_only(module: str, test: str) -> None:
    assert warehouses(module, test) == ("duckdb",)


def test_reverse_etl_keeps_exactly_the_five_warehouse_subjects() -> None:
    from test_reverse_etl import TEST_WAREHOUSES

    assert {
        test for test, choices in TEST_WAREHOUSES.items() if "postgres" in choices
    } == {
        "test_enabled_http_sync_delivers_exact_published_fields",
        "test_cli_preview_has_exact_counts_without_sends",
        "test_crash_preserves_renderer_publish_and_replay",
        "test_preflight_refuses_above_512_kib_without_sends",
        "test_export_role_and_destination_credentials_remain_confined",
    }


def test_each_group_declares_the_stack_it_keeps_up() -> None:
    """mb check weighs a group by GROUP_STACKS, so it must say what starts."""
    from e2e_selection import (
        GROUP_SECONDS,
        GROUP_STACKS,
        MONITORING,
        REVERSE_ETL_SYNC_GROUPS,
    )
    from e2e_support import GROUPS

    assert GROUP_STACKS.keys() == GROUP_SECONDS.keys()
    monitored = {name: group.with_monitoring for name, group in GROUPS.items()}
    for path in sorted(Path(__file__).parent.glob("*.py")):
        for node in ast.walk(ast.parse(path.read_text())):
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Name)
                and node.func.id == "running_stack"
            ):
                keywords = {
                    keyword.arg: keyword.value.value
                    for keyword in node.keywords
                    if isinstance(keyword.value, ast.Constant)
                }
                if isinstance(keywords.get("group"), str):
                    monitored.setdefault(
                        keywords["group"], keywords.get("with_monitoring") is True
                    )
                elif path.name == "reverse_etl_support.py":
                    # The enabled stack's group comes from the sync group table.
                    for name in ("reverse_etl_sync", *REVERSE_ETL_SYNC_GROUPS):
                        monitored.setdefault(
                            name, keywords.get("with_monitoring") is True
                        )
    for bucket, stack in GROUP_STACKS.items():
        group = next(
            (name for name in (bucket, bucket.rsplit("_", 1)[0]) if name in monitored),
            None,
        )
        if group is not None:
            assert stack is not None, bucket
            assert (stack[1] == MONITORING) == monitored[group], bucket
        assert stack is None or (Path(__file__).parents[2] / stack[0]).is_file(), bucket


def test_every_running_stack_call_names_its_group() -> None:
    missing = [
        f"{path.name}:{node.lineno}"
        for path in sorted(Path(__file__).parent.glob("*.py"))
        for node in ast.walk(ast.parse(path.read_text()))
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Name)
        and node.func.id == "running_stack"
        and "group" not in {keyword.arg for keyword in node.keywords}
    ]
    assert missing == []


@pytest.mark.parametrize(
    ("salt", "expected"),
    [("commit-one", "filter"), ("commit-two", "breakdown")],
)
def test_warning_use_rotates_between_filter_and_breakdown(
    salt: str, expected: str
) -> None:
    from test_semantic_filters import warning_use

    assert warning_use("dataset", "model.field", salt) == expected


def test_postgres_monthly_sample_keeps_each_dataset_and_registered_metrics() -> None:
    from e2e_selection import monthly_metric_sample
    from test_semantic_filters import SEMANTIC

    from metrics_book.semantic_rules.aml import read_repo

    metrics = {
        block.name: [
            f.name for f in block.fields if f.kind == "metric" and not f.hidden
        ]
        for block in read_repo(SEMANTIC)
        if block.kind == "dataset"
    }
    sample = monthly_metric_sample(metrics)
    assert sample.keys() == metrics.keys()
    assert metrics["ecommerce_exchange_rates"] == []
    assert sample["ecommerce_exchange_rates"] == []
    for dataset, names in metrics.items():
        assert sample[dataset] == sorted(names)[:1]
    assert sum(map(len, sample.values())) * 3 < sum(map(len, metrics.values()))
    assert sample == monthly_metric_sample(
        {d: names[::-1] for d, names in metrics.items()}
    )


def test_postgres_warning_sample_keeps_each_filter_shape() -> None:
    from test_semantic_filters import (
        COPY_PARENTS,
        SEMANTIC,
        postgres_warning_sample,
        warning_candidates,
        warning_sample,
        warning_use,
    )

    from metrics_book.semantic_rules.aml import read_repo

    blocks = read_repo(SEMANTIC)
    pairs = warning_candidates(blocks)
    selected = postgres_warning_sample(blocks, "commit-one")
    fields = {
        f"{b.name}.{f.name}": f for b in blocks if b.kind == "model" for f in b.fields
    }

    def shapes(pairs: list[tuple[str, str, str]]) -> set[tuple[str | None, bool, str]]:
        return {
            (
                fields[f].type,
                f in COPY_PARENTS,
                warning_use(d, f, "commit-one"),
            )
            for d, _, f in pairs
        }

    assert shapes(list(selected)) == shapes(pairs)
    assert len(selected) == len(shapes(pairs))
    assert selected <= set(pairs)
    assert len(selected) * 3 < len(warning_sample(pairs, "commit-one"))
    assert selected == postgres_warning_sample(blocks[::-1], "commit-one")
    assert selected != postgres_warning_sample(blocks, "commit-two")


@pytest.mark.parametrize("full", (False, True))
def test_postgres_sample_prepares_data_without_duplicate_previews(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    full: bool,
) -> None:
    import yaml
    from e2e_support import SAMPLE_ENVIRONMENT
    from test_semantic_filters import prepare

    monkeypatch.setenv("MB_TEST_ROTATION", "all" if full else "")
    compose: dict[str, dict[str, dict[str, dict[str, str]]]] = {
        "services": {"jobs": {"environment": {}}}
    }
    (tmp_path / "compose.yml").write_text(yaml.safe_dump(compose))
    # Written as projects write it: an unquoted `off` key.
    (tmp_path / "stack.yml").write_text(
        "reports:\n  previews: true\nchecks:\n  off: []\n"
    )
    prepare(tmp_path)
    assert yaml.safe_load((tmp_path / "compose.yml").read_text())["services"]["jobs"][
        "environment"
    ] == {
        **SAMPLE_ENVIRONMENT,
        "SOURCES__SAMPLE_ECOMMERCE__SCALE": "0.1" if full else "0.01",
    }
    assert yaml.safe_load((tmp_path / "stack.yml").read_text()) == {
        "reports": {"previews": False},
        "checks": {"off": []},
    }


def test_postgres_keeps_warehouse_proofs_and_samples_the_oracle() -> None:
    for name in (
        "test_end_to_end",
        "test_phase_7",
        "test_semantic_filters",
    ):
        assert warehouses(name) == ("duckdb", "postgres")
    assert warehouses("test_phase_eight_screens") == ("duckdb",)
    assert warehouses("template_previews_security_test") == ("duckdb",)
    assert warehouses("full_template_previews_security_test") == ("postgres",)
    assert full_warning_sweep(True, "duckdb")
    assert not full_warning_sweep(True, "postgres")
    assert not full_warning_sweep(False, "duckdb")


def test_memory_bound_and_volume_security_run_on_both_warehouses() -> None:
    assert warehouses("test_dbt_memory_bound") == ("duckdb", "postgres")
    assert warehouses("volume_previews_security_test") == ("duckdb", "postgres")


@pytest.mark.parametrize("full", (False, True))
def test_only_volume_groups_use_scale_one(
    monkeypatch: pytest.MonkeyPatch,
    full: bool,
) -> None:
    from e2e_selection import OPERATIONS_GROUPS, chain_scale

    monkeypatch.setenv("MB_TEST_ROTATION", "all" if full else "")
    assert chain_scale("scale_1") == "1"
    assert chain_scale("sample") == ("0.1" if full else "0.01")
    assert chain_scale("bootstrap_failure") == "0.01"
    assert chain_scale("reverse_etl_legacy") == "0.01"
    for group in OPERATIONS_GROUPS:
        assert chain_scale(group) == "0.01"
    assert chain_scale("reverse_etl_sync") == "0.1"
    for group in (
        "main",
        "operations",
        "demo",
    ):
        assert chain_scale(group) == "0.1"


def test_phase_seven_declares_every_tests_warehouse_coverage() -> None:
    import test_phase_7
    from test_phase_7 import TEST_WAREHOUSES

    tests = {
        name
        for name, value in vars(test_phase_7).items()
        if name.startswith("test_") and callable(value)
    }
    assert set(TEST_WAREHOUSES) == tests
    with pytest.raises(ValueError, match="declare its warehouses"):
        warehouses("test_phase_7", "test_new_operation")


def test_end_to_end_declares_the_warehouses_of_every_test_on_a_stack() -> None:
    import inspect

    import test_end_to_end
    from test_end_to_end import TEST_WAREHOUSES

    tests = {
        name: value
        for name, value in vars(test_end_to_end).items()
        if name.startswith("test_") and callable(value)
    }
    # A renamed test leaves its old entry behind and errors at collection.
    assert set(TEST_WAREHOUSES) <= set(tests)
    on_a_stack = {
        name
        for name, value in tests.items()
        if {"stack", "warehouse"} & set(inspect.signature(value).parameters)
    }
    assert on_a_stack <= set(TEST_WAREHOUSES)


def test_postgres_sample_previews_one_report_and_no_page(tmp_path: Path) -> None:
    import yaml
    from e2e_support import GROUPS, make_project

    from metrics_book.project.pages import load_pages
    from metrics_book.report_catalog import report_catalog

    root = make_project(
        tmp_path,
        "postgres",
        name_containers=False,
        prepare=GROUPS["sample"].prepare_copy(),
    )
    (report,) = report_catalog(root)
    assert report["path"] == "fixtures/ecommerce/executive/flash.html"
    assert report["audience"] == ["viewer"]
    assert not load_pages(root)
    assert yaml.safe_load((root / "stack.yml").read_text())["reports"]["previews"]


def test_phase_seven_keeps_postgres_for_warehouse_operations() -> None:
    both = (
        "test_ops_leaves_preserve_causes_and_refuse_viewers",
        "test_removed_template_prunes_only_proven_unused_objects",
    )
    from test_phase_7 import TEST_WAREHOUSES

    for test in TEST_WAREHOUSES:
        assert warehouses("test_phase_7", test) == (
            ("duckdb", "postgres") if test in both else ("duckdb",)
        )


def test_direct_collection_keeps_triggered_upgrades() -> None:
    import os

    from e2e_support import CORE_ROOT, pytest_ignore_collect

    from metrics_book.checks.changes import changed_files
    from metrics_book.checks.e2e_proofs import PROOFS, proof_decisions

    decisions = proof_decisions(
        changed_files(CORE_ROOT), release=os.environ.get("MB_E2E_UPGRADES") == "full"
    )
    for name in PROOFS:
        assert pytest_ignore_collect(CORE_ROOT / "stack/e2e" / name) == (
            None if decisions[name]["ran"] else True
        )


def test_prebuilt_cleanup_preserves_another_run(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import os

    import e2e_support
    from e2e_support import prebuilt_root, remove_prebuilt

    monkeypatch.setattr(e2e_support, "CORE_ROOT", tmp_path)
    original = os.environ["MB_E2E_RUN_ID"]
    roots = []
    try:
        for suffix in ("first", "second"):
            monkeypatch.setenv("MB_E2E_RUN_ID", original + suffix)
            root = prebuilt_root("sample", "duckdb")
            root.mkdir(parents=True)
            (root / "canary").write_text(suffix)
            roots.append(root)
        monkeypatch.setenv("MB_E2E_RUN_ID", original + "first")
        remove_prebuilt()
        assert not roots[0].exists()
        assert (roots[1] / "canary").read_text() == "second"
    finally:
        for suffix in ("first", "second"):
            monkeypatch.setenv("MB_E2E_RUN_ID", original + suffix)
            remove_prebuilt()


def test_operations_groups_cover_each_warehouse_once_and_keep_backup_order() -> None:
    from e2e_selection import OPERATIONS_GROUPS
    from e2e_support import GROUPS
    from test_phase_7 import TEST_WAREHOUSES

    for warehouse in ("duckdb", "postgres"):
        tests = [
            test
            for name, group in OPERATIONS_GROUPS.items()
            if warehouse in (GROUPS[name].only_warehouses or ())
            for test in group
        ]
        assert len(tests) == len(set(tests))
        assert set(tests) == {
            test for test, choices in TEST_WAREHOUSES.items() if warehouse in choices
        }
    assert TEST_WAREHOUSES[
        "test_encrypted_backups_restore_exact_counts_and_schedule_selects_latest"
    ] == ("duckdb",)


def test_operations_share_diagnostics_and_keep_postgres_prune_separate() -> None:
    from e2e_selection import GROUP_SECONDS, OPERATIONS_GROUPS
    from e2e_support import GROUPS

    prune = "test_removed_template_prunes_only_proven_unused_objects"
    assert set(OPERATIONS_GROUPS) == {
        "ops",
        "monitoring",
        "ops_diagnostics",
        "ops_prune",
    }
    for name, warehouse in (("ops", "duckdb"), ("ops_diagnostics", "postgres")):
        assert GROUPS[name].only_warehouses == (warehouse,)
        assert OPERATIONS_GROUPS[name][0] == (
            "test_ops_leaves_preserve_causes_and_refuse_viewers"
        )
    assert GROUPS["ops_prune"].only_warehouses == ("postgres",)
    assert OPERATIONS_GROUPS["ops_prune"] == (prune,)
    assert OPERATIONS_GROUPS["ops_diagnostics"] == OPERATIONS_GROUPS["ops"][:1]
    assert GROUP_SECONDS["ops_diagnostics_postgres"] < 1800
    assert GROUP_SECONDS["ops_prune_postgres"] < 1800
    assert OPERATIONS_GROUPS["ops"] == (
        "test_ops_leaves_preserve_causes_and_refuse_viewers",
        "test_encrypted_backups_restore_exact_counts_and_schedule_selects_latest",
        "test_thirty_day_sql_and_backup_retention_use_real_artifacts",
        "test_existing_named_volumes_are_repaired_before_rendering",
        prune,
    )
    assert GROUPS["monitoring"].only_warehouses == ("duckdb",)
    assert GROUPS["monitoring"].with_monitoring
    assert OPERATIONS_GROUPS["monitoring"] == (
        "test_measured_budget_failure_reaches_cli_and_native_receiver",
        "test_http_healthy_exporter_without_selected_samples_fails",
        "test_native_profile_scrapes_real_key_and_public_health",
        "test_native_missing_scrape_deadline_and_restart_alerts",
    )
    assert GROUP_SECONDS["ops_duckdb"] <= 1795 // 3


def test_long_groups_are_scheduled_before_short_groups(tmp_path: Path) -> None:
    import json
    import os
    import subprocess
    import sys

    from e2e_selection import GROUP_SECONDS, OWN_CASE_COUNTS, group_seconds
    from e2e_support import CORE_ROOT

    output = tmp_path / "collection.json"
    prebuilt = tmp_path / "prebuilt.json"
    plugin = tmp_path / "collection_order.py"
    plugin.write_text(
        "import json\nfrom pathlib import Path\n"
        "def pytest_collection_modifyitems(items):\n    items.reverse()\n"
        "def pytest_collection_finish(session):\n"
        "    rows = [(item.nodeid, item.get_closest_marker('xdist_group').args[0]) "
        "for item in session.items]\n"
        f"    Path({str(output)!r}).write_text(json.dumps(rows))\n"
        "    from e2e_support import selected_groups\n"
        "    selected = selected_groups(session.config)\n"
        f"    Path({str(prebuilt)!r}).write_text(json.dumps(selected))\n"
    )
    collected = subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            "stack/e2e",
            "--collect-only",
            "-m",
            "",
            "-q",
            "-p",
            "collection_order",
        ],
        cwd=CORE_ROOT,
        capture_output=True,
        text=True,
        check=False,
        env={
            **os.environ,
            "MB_E2E_UPGRADES": "full",
            "MB_WARNING_SWEEP": "full",
            "PYTHONPATH": str(tmp_path) + os.pathsep + os.environ.get("PYTHONPATH", ""),
        },
    )
    assert collected.returncode == 0, collected.stdout + collected.stderr
    rows = json.loads(output.read_text())
    from e2e_selection import FULL_RUN_GROUPS

    # A full run leaves no security test to a release (rule 13).
    secured = {
        group.split("::")[0] for node, group in rows if "_security_test.py::" in node
    }
    assert secured and secured <= FULL_RUN_GROUPS, secured - FULL_RUN_GROUPS
    groups = [group for _, group in rows]
    starts = list(dict.fromkeys(groups))
    assert {group.split("::")[0] for group in starts} == GROUP_SECONDS.keys()
    assert starts == sorted(starts, key=lambda name: (-group_seconds(name), name))
    assert groups == [group for group in starts for _ in range(groups.count(group))]
    from e2e_selection import OPERATIONS_GROUPS
    from e2e_support import GROUPS

    for warehouse in ("duckdb", "postgres"):
        for group, tests in OPERATIONS_GROUPS.items():
            actual = [
                node.split("::")[1].split("[")[0]
                for node, name in rows
                if name == f"{group}_{warehouse}"
            ]
            assert actual == [
                test
                for test in tests
                if warehouse in (GROUPS[group].only_warehouses or ())
            ]
        prune = [
            node
            for node, group in rows
            if group
            == (f"ops_prune_{warehouse}" if warehouse == "postgres" else "ops_duckdb")
        ]
        assert len(prune) == (1 if warehouse == "postgres" else 5)
        assert "test_removed_template_prunes_only_proven_unused_objects" in prune[-1]
    assert {name.split("::")[0] for name in starts} == set(GROUP_SECONDS)
    own_source = [
        (node, group)
        for node, group in rows
        if node.startswith("stack/e2e/test_own_source.py::")
    ]
    assert len(own_source) == OWN_CASE_COUNTS["test_own_source"]
    assert len({group for _, group in own_source}) == len(own_source)
    assert not any(group.endswith("]") for _, group in own_source)
    from e2e_support import GROUPS

    assert {"_".join(key) for key in json.loads(prebuilt.read_text())} == {
        f"{name}_{warehouse}"
        for name in GROUPS
        for warehouse in ("duckdb", "postgres")
        if f"{name}_{warehouse}" in starts
        or (name == "bootstrap_failure" and warehouse == "postgres")
    }
    assert "sample_duckdb" not in starts and "sample_screens_duckdb" not in starts
    volume = [node for node, group in rows if group == "scale_1_duckdb"]
    assert volume == [
        "stack/e2e/test_dbt_memory_bound.py::test_the_dbt_build_stays_under_its_memory_bound[duckdb]",
        "stack/e2e/volume_previews_security_test.py::test_production_volume_previews[duckdb]",
    ]
    postgres = [
        node.split("::")[0] for node, group in rows if group == "scale_1_postgres"
    ]
    assert set(postgres) == {
        "stack/e2e/test_dbt_memory_bound.py",
        "stack/e2e/volume_previews_security_test.py",
    }
    reverse = [
        node.split("::")[1].split("[")[0]
        for node, group in rows
        if group == "reverse_etl_sync_duckdb"
    ]
    enabled = reverse.index("test_enabled_http_sync_delivers_exact_published_fields")
    assert enabled < reverse.index("test_grants_preflight_and_api_deadline")
    assert enabled < reverse.index("test_issued_grants_enforce_hard_caps")
    from e2e_selection import REVERSE_ETL_SYNC_GROUPS

    for warehouse, count in (("duckdb", 22), ("postgres", 5)):
        assert (
            sum(
                group
                in {
                    f"{name}_{warehouse}"
                    for name in ("reverse_etl_sync", *REVERSE_ETL_SYNC_GROUPS)
                }
                for _, group in rows
            )
            == count
        )
        # The crash proof runs alone on a replay stack of each warehouse.
        assert [
            node.split("::")[1]
            for node, group in rows
            if group == f"reverse_etl_replay_{warehouse}"
        ] == [f"test_crash_preserves_renderer_publish_and_replay[{warehouse}]"]
    assert sum(group == "reverse_etl_legacy_duckdb" for _, group in rows) == 2
    from e2e_selection import MAIN_GROUPS

    # Main's parts together run every main module once, in main's order.
    main = {
        name: list(
            dict.fromkeys(
                node.split("::")[0] for node, group in rows if group == f"{name}_duckdb"
            )
        )
        for name in MAIN_GROUPS
    }
    assert [module for modules in main.values() for module in modules] == [
        "stack/e2e/test_end_to_end.py",
        "stack/e2e/test_phase_eight_screens.py",
        "stack/e2e/template_previews_security_test.py",
        "stack/e2e/preview_store_security_test.py",
        "stack/e2e/policy_tags_security_test.py",
        "stack/e2e/test_semantic_filters.py",
        "stack/e2e/test_conventions.py",
    ]
    assert main["main"][0] == "stack/e2e/test_end_to_end.py"
    # The upgrade's numbers and grouped answers each run on a stack of their own.
    for group, names in (
        (
            "anfra_upgrade_duckdb",
            (
                "test_template_numbers_and_dates_survive_upgrade",
                "test_changed_pinned_number_is_refused",
            ),
        ),
        (
            "anfra_upgrade_grouped_duckdb",
            (
                "test_grouped_answers_match_approved_upgrade",
                "test_changed_pinned_grouped_answer_is_refused",
            ),
        ),
    ):
        assert {node for node, name in rows if name == group} == {
            f"stack/e2e/test_anfra_upgrade.py::{name}[duckdb]" for name in names
        }
    assert "previews_duckdb" not in starts
    assert "previews_postgres" not in starts
    assert [
        "stack/e2e/full_template_previews_security_test.py::test_one_postgres_report_preview[postgres]",
        "sample_postgres",
    ] in rows


def test_bootstrap_prebuild_disables_unread_previews(tmp_path: Path) -> None:
    import testkit
    import yaml
    from e2e_support import GROUPS

    root = testkit.project(tmp_path / "bootstrap", "bootstrap_fixture")
    prepare = GROUPS["bootstrap_failure"].prepare_copy()
    assert prepare is not None
    prepare(root)
    assert (
        yaml.safe_load((root / "stack.yml").read_text())["reports"]["previews"] is False
    )
    assert GROUPS["bootstrap_failure"].only_warehouses == ("postgres",)


@pytest.mark.parametrize(
    "group_name",
    [
        "main",
        "main_semantic",
        "main_conventions",
        "anfra_upgrade",
        "anfra_upgrade_grouped",
        "sample",
        "bootstrap_failure",
    ],
)
def test_published_customer_notes_are_only_in_the_groups_that_seed_them(
    tmp_path: Path, group_name: str
) -> None:
    import yaml
    from e2e_support import GROUPS

    root = testkit.example(tmp_path / "record_example")
    declaration = root / "records/customer_note.yml"
    models = root / "transform/models/customer_notes_base"
    customer_model = (
        root
        / "transform/models/customer_notes_high_level/marts"
        / "dim_customer_notes_high_level__customers.sql"
    )
    assert not declaration.exists()
    assert not models.exists()
    assert not customer_model.exists()
    group = GROUPS[group_name]
    prepare = group.prepare_copy()
    assert prepare is not None
    prepare(root)
    assert declaration.exists() is group.record_notes
    assert models.exists() is group.record_notes
    assert customer_model.exists() is group.record_notes
    if group.record_notes:
        assert yaml.safe_load(declaration.read_text())["publish"] is True
        assert "fct_customer_notes_base__customer_notes" in customer_model.read_text()


def test_screens_chain_keeps_the_sample_environment_when_queued(tmp_path: Path) -> None:
    import testkit
    import yaml
    from e2e_support import GROUPS, SAMPLE_ENVIRONMENT

    root = testkit.project(tmp_path / "screens", "screens_fixture")
    prepare = GROUPS["main"].prepare_copy()
    assert prepare is not None
    prepare(root)
    assert yaml.safe_load((root / "stack.yml").read_text())["reports"]["previews"]
    compose = yaml.safe_load((root / "compose.yml").read_text())
    environment = compose["services"]["jobs"]["environment"]
    assert {
        name: environment[name] for name in SAMPLE_ENVIRONMENT
    } == SAMPLE_ENVIRONMENT


def test_project_image_cleanup_preserves_another_runs_tags(
    monkeypatch: pytest.MonkeyPatch, docker_output: Callable[..., str]
) -> None:
    import os

    import testkit
    from docker_test_support import remove_image_tags
    from e2e_support import (
        CORE_ROOT,
        commit_project,
        record_project_images,
        remove_prebuilt,
        run,
    )

    from metrics_book.dev.images import base_images

    original = os.environ["MB_E2E_RUN_ID"]
    tags = []
    base = base_images(CORE_ROOT / "stack/compose.yml")["cerbos"]
    try:
        for suffix in ("first", "second"):
            monkeypatch.setenv("MB_E2E_RUN_ID", original + suffix)
            from e2e_support import prebuilt_root

            root = prebuilt_root("sample", "duckdb")
            root.parent.mkdir(parents=True, exist_ok=True)
            testkit.project(root, "image_cleanup")
            run(["git", "init", "--quiet"], cwd=root)
            assert run(
                ["git", "rev-parse", "--show-toplevel"], cwd=root
            ).strip() == str(root)
            (root / "test-run-id").write_text(original + suffix)
            commit_project(root)
            images = record_project_images(root)
            tags.append(images)
            for image in images:
                docker_output("tag", base, image)
        assert set(tags[0]).isdisjoint(tags[1])
        monkeypatch.setenv("MB_E2E_RUN_ID", original + "first")
        remove_prebuilt()
        remaining = set(
            docker_output(
                "image", "ls", "--format={{.Repository}}:{{.Tag}}"
            ).splitlines()
        )
        assert not set(tags[0]) & remaining
        assert set(tags[1]) <= remaining
    finally:
        for images in tags:
            remove_image_tags(*images)
        for suffix in ("first", "second"):
            monkeypatch.setenv("MB_E2E_RUN_ID", original + suffix)
            remove_prebuilt()


def test_reverse_etl_image_is_registered_before_fixture_preparation(
    tmp_path: Path,
) -> None:
    import testkit
    from docker_test_support import recorded_resources, run_directory
    from e2e_support import E2eStack, commit_project, run
    from reverse_etl_support import fixture_image

    root = testkit.project(tmp_path / "project", "sync_cleanup")
    run(["git", "init", "--quiet", str(root)])
    commit_project(root)
    stack = E2eStack(root, "duckdb", tmp_path / "credentials", "test_reverse_etl")
    tag = "mb-e2e-selection:unbuilt-fixture"
    with pytest.raises(FileNotFoundError):
        fixture_image(stack, tag)
    assert tag in recorded_resources(run_directory())["image"]


def test_commit_project_refuses_a_directory_inside_another_repository(
    tmp_path: Path,
) -> None:
    from e2e_support import commit_project, run

    run(["git", "init", "--quiet"], cwd=tmp_path)
    commit_project(tmp_path)
    child = tmp_path / "child"
    child.mkdir()
    (child / "canary").write_text("uncommitted")
    before = run(["git", "rev-parse", "HEAD"], cwd=tmp_path)
    status = run(["git", "status", "--porcelain"], cwd=tmp_path)
    with pytest.raises(RuntimeError, match="Git root"):
        commit_project(child)
    assert run(["git", "rev-parse", "HEAD"], cwd=tmp_path) == before
    assert run(["git", "status", "--porcelain"], cwd=tmp_path) == status


def test_dead_e2e_run_sweep_removes_only_exact_recorded_objects(
    tmp_path: Path, docker_output: Callable[..., str], subprocess: ModuleType
) -> None:
    import os
    import sys
    from hashlib import sha256
    from uuid import uuid4

    from e2e_support import CORE_ROOT

    from metrics_book.dev.images import base_images
    from metrics_book.dev.test_resources import CHECKOUT, OWNER, RUN, cleanup_resources

    child = subprocess.Popen([sys.executable, "-c", "pass"])
    child.wait(timeout=10)
    run = uuid4().hex
    prefix = f"mb_{CORE_ROOT.name}_recorded_{run}"
    names = {kind: prefix + "_" + kind for kind in ("container", "network", "volume")}
    unrecorded, survivor = prefix + "_unrecorded", prefix + "_live"
    labels = {CHECKOUT: str(tmp_path), RUN: run, OWNER: str(child.pid)}
    options = [f"--label={key}={value}" for key, value in labels.items()]
    try:
        first, second, block = sha256(prefix.encode()).digest()[:3]
        docker_output(
            "network",
            "create",
            "--internal",
            f"--subnet=10.{first}.{second}.{block // 16 * 16}/28",
            *options,
            names["network"],
        )
        docker_output("volume", "create", *options, names["volume"])
        docker_output("volume", "create", unrecorded)
        live = {**labels, OWNER: str(os.getpid())}
        docker_output(
            "volume", "create", *(f"--label={k}={v}" for k, v in live.items()), survivor
        )
        image = base_images(CORE_ROOT / "stack/compose.yml")["cerbos"]
        docker_output(
            "create",
            "--name",
            names["container"],
            "--pids-limit=512",
            "--init",
            "--network",
            names["network"],
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            *options,
            "--mount",
            f"type=volume,source={names['volume']},target=/test",
            image,
        )
        cleanup_resources(tmp_path)
        for kind, name in names.items():
            result = subprocess.run(
                ["docker", kind, "inspect", "--format={{.Name}}", name],
                capture_output=True,
                check=False,
            )
            assert result.returncode != 0, (kind, name)
        for name in (unrecorded, survivor):
            assert (
                docker_output("volume", "inspect", "--format={{.Name}}", name) == name
            )
    finally:
        for kind, name in [
            *names.items(),
            ("volume", unrecorded),
            ("volume", survivor),
        ]:
            found = subprocess.run(
                ["docker", kind, "inspect", "--format={{.Name}}", name],
                capture_output=True,
                check=False,
            )
            if found.returncode == 0:
                docker_output(
                    kind,
                    "rm",
                    *(["--force", "--volumes"] if kind == "container" else []),
                    name,
                )


@pytest.mark.parametrize("teardown", [False, True])
def test_cleanup_continues_when_a_listed_object_disappears(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    teardown: bool,
    capsys: pytest.CaptureFixture[str],
) -> None:
    import json
    import subprocess

    from metrics_book.dev import test_resources
    from metrics_book.dev.test_resources import CHECKOUT, OWNER, RUN

    calls: list[tuple[str, ...]] = []

    def execute(*arguments: str) -> str:
        calls.append(arguments)
        if arguments[1] == "ls":
            return "gone\nowned" if arguments[0] == "volume" else ""
        if arguments[1] == "inspect":
            if arguments[-1] == "gone":
                raise subprocess.CalledProcessError(1, arguments)
            return json.dumps({CHECKOUT: str(tmp_path), RUN: "proof", OWNER: "1"})
        return ""

    def dead_owner(owner: int, signal: int) -> None:
        raise ProcessLookupError

    monkeypatch.setattr(shutil, "which", lambda _: "docker")
    monkeypatch.setattr(test_resources, "_docker", execute)
    monkeypatch.setattr(os, "kill", dead_owner)
    test_resources.cleanup_resources(tmp_path, "proof" if teardown else None)
    assert ("volume", "rm", "owned") in calls
    assert ("volume", "rm", "gone") not in calls
    assert capsys.readouterr().err == "Kept volume gone: cleanup failed\n"


@pytest.mark.parametrize("full", [False, True])
def test_semantic_reductions_restore_release_smoke_cases(
    monkeypatch: pytest.MonkeyPatch, full: bool
) -> None:
    monkeypatch.setenv("MB_TEST_ROTATION", "all" if full else "")
    for name in (
        "test_parent_copy_oracle",
        "test_warning_queue_reports_pending_work",
        "test_warning_shapes_oracle",
        "test_existing_template_goldens",
        "test_composite_breakdowns_match_marts",
        "test_child_date_filter_keeps_total_but_dates_selects_the_day",
        "test_fan_out_filter_names_the_relationship",
    ):
        expected = ("duckdb", "postgres") if full else ("duckdb",)
        if name == "test_parent_copy_oracle":
            expected = ("duckdb",)
        assert warehouses("test_semantic_filters", name) == expected


def test_main_and_postgres_sample_share_their_chains() -> None:
    from dataclasses import replace

    from e2e_selection import GROUP_SECONDS, MAIN_GROUPS, chain_scale
    from e2e_support import GROUPS, stack_group

    for name, modules in MAIN_GROUPS.items():
        # Each part of main builds the same project copy as the whole did.
        assert GROUPS[name] == replace(GROUPS["main"], modules=modules)
        assert GROUP_SECONDS[f"{name}_duckdb"] < 1800
        assert chain_scale(name) == "0.1"
        for module in modules:
            assert stack_group(module, "duckdb") == name
    assert GROUPS["main"].only_warehouses == ("duckdb",)
    assert GROUPS["main"].with_monitoring
    assert GROUPS["main"].record_notes
    assert GROUPS["main"].prepare == "template_previews_security_test"
    assert stack_group("test_dbt_memory_bound", "duckdb") == "scale_1"
    assert stack_group("test_end_to_end", "postgres") == "sample"
    assert stack_group("test_semantic_filters", "postgres") == "sample"
    assert GROUPS["sample"].only_warehouses == ("postgres",)
    assert GROUPS["sample"].modules == (
        "test_end_to_end",
        "test_semantic_filters",
        "policy_tags_security_test",
        "full_template_previews_security_test",
    )
    assert GROUPS["sample"].prepare == "full_template_previews_security_test"


def test_anfra_upgrade_keeps_main_sample_preparation_and_has_its_own_stack() -> None:
    from dataclasses import replace

    from e2e_selection import chain_scale
    from e2e_support import GROUPS, stack_group

    upgrade = GROUPS["anfra_upgrade"]
    assert upgrade == replace(GROUPS["main"], modules=("test_anfra_upgrade",))
    # The grouped captures run on a second stack of the same project copy.
    assert GROUPS["anfra_upgrade_grouped"] == upgrade
    assert chain_scale("anfra_upgrade") == chain_scale("main") == "0.1"
    assert chain_scale("anfra_upgrade_grouped") == "0.1"
    assert stack_group("test_anfra_upgrade", "duckdb") == "anfra_upgrade"
    for test, group in (
        ("test_template_numbers_and_dates_survive_upgrade", "anfra_upgrade"),
        ("test_changed_pinned_number_is_refused", "anfra_upgrade"),
        ("test_grouped_answers_match_approved_upgrade", "anfra_upgrade_grouped"),
        ("test_changed_pinned_grouped_answer_is_refused", "anfra_upgrade_grouped"),
    ):
        assert stack_group("test_anfra_upgrade", "duckdb", test) == group


@pytest.mark.parametrize("interrupt", (False, True))
def test_group_chain_report_survives_project_cleanup(
    tmp_path: Path, interrupt: bool
) -> None:
    import shutil
    from contextlib import ExitStack

    import testkit
    from e2e_support import E2eStack, GroupStacks, commit_project, run

    root = testkit.project(tmp_path / "project", "closed_group")
    run(["git", "init", "--quiet", str(root)])
    commit_project(root)
    stack = E2eStack(root, "duckdb", tmp_path / "credentials", "ops")
    stack.chain_runs.update(("first", "failed_prune"))
    exits = ExitStack()
    exits.callback(shutil.rmtree, root)
    groups = GroupStacks()
    groups.open["ops", "duckdb"] = stack, exits
    if interrupt:

        def stop_cleanup() -> None:
            raise KeyboardInterrupt("interrupted teardown")

        exits.callback(stop_cleanup)
        with pytest.raises(KeyboardInterrupt, match="interrupted teardown"):
            groups.close(("ops", "duckdb"))
    else:
        groups.close(("ops", "duckdb"))
    assert not root.exists()
    assert not groups.open
    assert groups.timings == ["duckdb ops: 1 stack start, 2 chain jobs"]


@pytest.mark.parametrize(
    ("test", "selected_warehouse", "group"),
    (
        ("test_ops_leaves_preserve_causes_and_refuse_viewers", "duckdb", "ops"),
        (
            "test_removed_template_prunes_only_proven_unused_objects",
            "postgres",
            "ops_prune",
        ),
        (
            "test_ops_leaves_preserve_causes_and_refuse_viewers",
            "postgres",
            "ops_diagnostics",
        ),
        (
            "test_measured_budget_failure_reaches_cli_and_native_receiver",
            "duckdb",
            "monitoring",
        ),
    ),
)
def test_explicit_operation_nodes_build_only_their_group(
    tmp_path: Path, test: str, selected_warehouse: str, group: str
) -> None:
    import json
    import os
    import subprocess
    import sys

    from e2e_support import CORE_ROOT

    plugin = tmp_path / "build_plan.py"
    output = tmp_path / "builds.json"
    plugin.write_text(
        "import json\nfrom pathlib import Path\n"
        "def pytest_collection_finish(session):\n"
        "    from e2e_support import selected_groups\n"
        f"    Path({str(output)!r}).write_text("
        "json.dumps(selected_groups(session.config)))\n"
    )
    node = f"stack/e2e/test_phase_7.py::{test}[{selected_warehouse}]"
    subprocess.run(
        [
            sys.executable,
            "-m",
            "pytest",
            node,
            "--collect-only",
            "-q",
            "-p",
            "build_plan",
        ],
        cwd=CORE_ROOT,
        env={**os.environ, "PYTHONPATH": str(tmp_path)},
        capture_output=True,
        text=True,
        check=True,
    )
    assert json.loads(output.read_text()) == [[group, selected_warehouse]]


def test_case_groups_move_real_cases_to_a_copy_of_their_group() -> None:
    import importlib

    from e2e_selection import CASE_GROUPS, GROUP_SECONDS, GROUP_STACKS
    from e2e_support import GROUPS, module_group

    for name, (origin, tests) in CASE_GROUPS.items():
        # The further stack builds and publishes what the origin's stack does.
        assert GROUPS[name] == GROUPS[origin]
        (module,) = GROUPS[origin].modules
        (warehouse,) = GROUPS[origin].only_warehouses or ()
        assert module_group(module, warehouse) == origin
        cases = importlib.import_module(module)
        assert all(callable(getattr(cases, test, None)) for test in tests), name
        assert (
            GROUP_STACKS[f"{name}_{warehouse}"] == GROUP_STACKS[f"{origin}_{warehouse}"]
        )
        assert GROUP_SECONDS[f"{name}_{warehouse}"] < 1800
        assert GROUP_SECONDS[f"{origin}_{warehouse}"] < 1800
    from test_anfra_upgrade import BUCKETS

    assert BUCKETS == {"anfra_upgrade": "numbers", "anfra_upgrade_grouped": "grouped"}


def test_preview_readers_keep_volume_and_restart_order() -> None:
    from e2e_support import GROUPS

    assert GROUPS["scale_1"].with_monitoring
    assert GROUPS["scale_1"].prepare == "volume_previews_security_test"
    assert GROUPS["scale_1"].modules == (
        "test_dbt_memory_bound",
        "volume_previews_security_test",
    )
    assert warehouses("volume_previews_security_test") == ("duckdb", "postgres")
    assert GROUPS["main"].modules[-2:] == (
        "preview_store_security_test",
        "policy_tags_security_test",
    )
    assert GROUPS["main_conventions"].modules == ("test_conventions",)


FAKE_DOCKER = """\
#!{python}
import json, pathlib, sys
state = pathlib.Path({state!r})
arguments = sys.argv[1:]
tag = arguments[-1]
labels = json.loads((state / "labels.json").read_text())
if arguments[:2] == ["image", "inspect"]:
    if tag not in labels:
        sys.exit("Error: No such image: " + tag)
    print(labels[tag])
elif arguments[:2] == ["image", "rm"]:
    if tag in json.loads((state / "refused.json").read_text()):
        sys.exit("Error response from daemon: conflict: image is in use")
    with (state / "removed").open("a") as removed:
        removed.write(tag + "\\n")
else:
    sys.exit("unexpected docker call: " + " ".join(arguments))
"""


class FakeDocker:
    def __init__(self, state: Path) -> None:
        self.state = state
        self.labels: dict[str, str] = {}
        self.refused: list[str] = []

    def install(self, monkeypatch: pytest.MonkeyPatch) -> None:
        import sys

        self.state.mkdir(parents=True)
        binary = self.state / "bin"
        binary.mkdir()
        script = binary / "docker"
        script.write_text(
            FAKE_DOCKER.format(python=sys.executable, state=str(self.state))
        )
        script.chmod(0o755)
        monkeypatch.setenv("PATH", f"{binary}:{os.environ['PATH']}")
        self.write()

    def write(self) -> None:
        (self.state / "labels.json").write_text(json.dumps(self.labels))
        (self.state / "refused.json").write_text(json.dumps(self.refused))

    def removed(self) -> list[str]:
        path = self.state / "removed"
        return path.read_text().split() if path.exists() else []


def prebuilt_run(core: Path, run: str, tags: list[str], owner: str | None) -> Path:
    folder = core / ".metrics_book/state/e2e/prebuilt" / run
    (folder / "image-tags").mkdir(parents=True)
    (folder / "image-tags/commit.json").write_text(json.dumps(tags))
    if owner is not None:
        (folder / "owner").write_text(owner)
    return folder


def finished_pid() -> int:
    import subprocess
    import sys

    finished = subprocess.Popen([sys.executable, "-c", "pass"])
    finished.wait()
    return finished.pid


@pytest.fixture
def fake_docker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> tuple[FakeDocker, Path]:
    import e2e_support

    core = tmp_path / "core"
    core.mkdir()
    monkeypatch.setattr(e2e_support, "CORE_ROOT", core)
    monkeypatch.setenv("MB_E2E_RUN_ID", "current")
    monkeypatch.delenv("MB_E2E_CHECK_GROUP", raising=False)
    monkeypatch.delenv("MB_CHECK_DOCKER_RUN_ID", raising=False)
    monkeypatch.setenv("MB_TEST_DOCKER_RUN_ID", "current")
    monkeypatch.setenv("MB_TEST_DOCKER_CHECKOUT", str(core.resolve()))
    monkeypatch.setenv("MB_TEST_DOCKER_OWNER", str(os.getpid()))
    docker = FakeDocker(tmp_path / "docker-state")
    docker.install(monkeypatch)
    return docker, core


def test_refused_tag_removal_keeps_the_run_and_does_not_raise(
    fake_docker: tuple[FakeDocker, Path], capsys: pytest.CaptureFixture[str]
) -> None:
    from e2e_support import remove_prebuilt

    docker, core = fake_docker
    folder = prebuilt_run(core, "current", ["project:a", "project:b"], str(os.getpid()))
    docker.labels = {"project:a": str(core), "project:b": str(core)}
    docker.refused = ["project:b"]
    docker.write()
    remove_prebuilt()
    assert (folder / "image-tags/commit.json").exists()
    errors = capsys.readouterr().err.splitlines()
    assert len([line for line in errors if line.startswith("Kept image tags: ")]) == 1


def test_a_failure_that_is_not_a_refusal_still_raises(
    fake_docker: tuple[FakeDocker, Path],
) -> None:
    from e2e_support import remove_prebuilt

    docker, core = fake_docker
    prebuilt_run(core, "current", ["project:a"], str(os.getpid()))
    (docker.state / "bin/docker").write_text("#!/bin/sh\necho broken >&2\nexit 3\n")
    with pytest.raises(RuntimeError, match="broken"):
        remove_prebuilt()


def test_sweep_removes_the_tags_of_a_run_whose_owner_is_gone(
    fake_docker: tuple[FakeDocker, Path],
) -> None:
    from e2e_support import sweep_finished_runs

    docker, core = fake_docker
    folder = prebuilt_run(core, "over", ["project:over"], str(finished_pid()))
    docker.labels = {"project:over": str(core)}
    docker.write()
    sweep_finished_runs()
    assert docker.removed() == ["project:over"]
    assert not folder.exists()


def test_sweep_keeps_runs_that_are_not_provably_over(
    fake_docker: tuple[FakeDocker, Path],
) -> None:
    from e2e_support import sweep_finished_runs

    docker, core = fake_docker
    names = {
        "live": str(os.getpid()),
        "unowned": None,
        "unreadable": "not a pid",
        "current": str(finished_pid()),
    }
    folders = [
        prebuilt_run(core, name, [f"project:{name}"], owner)
        for name, owner in names.items()
    ]
    docker.labels = {f"project:{name}": str(core) for name in names}
    docker.write()
    sweep_finished_runs()
    assert docker.removed() == []
    assert all(folder.exists() for folder in folders)


def test_sweep_never_removes_a_tag_of_another_checkout(
    fake_docker: tuple[FakeDocker, Path], tmp_path: Path
) -> None:
    from e2e_support import sweep_finished_runs

    docker, core = fake_docker
    prebuilt_run(core, "over", ["project:ours", "project:theirs"], str(finished_pid()))
    docker.labels = {
        "project:ours": str(core),
        "project:theirs": str(tmp_path / "another-checkout"),
    }
    docker.write()
    sweep_finished_runs()
    assert docker.removed() == ["project:ours"]


def test_sweep_keeps_a_run_whose_tag_docker_refuses(
    fake_docker: tuple[FakeDocker, Path], capsys: pytest.CaptureFixture[str]
) -> None:
    from e2e_support import sweep_finished_runs

    docker, core = fake_docker
    folder = prebuilt_run(core, "over", ["project:busy"], str(finished_pid()))
    docker.labels = {"project:busy": str(core)}
    docker.refused = ["project:busy"]
    docker.write()
    sweep_finished_runs()
    assert folder.exists()
    assert "Kept image tags: " in capsys.readouterr().err


def loaded_conftest(request: pytest.FixtureRequest, path: Path) -> ModuleType:
    """The conftest module pytest loaded from path, with the hooks under test."""
    return next(
        plugin
        for plugin in request.config.pluginmanager.get_plugins()
        if isinstance(plugin, ModuleType) and plugin.__file__ == str(path)
    )


def test_collection_alone_leaves_no_run_folder(
    request: pytest.FixtureRequest, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    hooks = loaded_conftest(request, Path(__file__).with_name("conftest.py"))
    monkeypatch.setattr(hooks, "CORE_ROOT", tmp_path)
    monkeypatch.setenv("MB_E2E_RUN_ID", "collected")
    config = pytest.Config.fromdictargs(
        {"collectonly": True},
        [str(Path(__file__).parent)],
    )
    try:
        hooks.pytest_configure(config)
        assert not (tmp_path / ".metrics_book/state/e2e/pytest/collected").exists()
    finally:
        config._ensure_unconfigure()


@pytest.mark.parametrize(
    "damage",
    ["truncated manifest", "empty manifest", "object manifest", "binary owner", "link"],
)
def test_one_bad_folder_is_kept_and_the_sweep_goes_on(
    fake_docker: tuple[FakeDocker, Path],
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    damage: str,
) -> None:
    from e2e_support import sweep_finished_runs

    docker, core = fake_docker
    bad = prebuilt_run(core, "bad", ["project:bad"], str(finished_pid()))
    manifest = bad / "image-tags/commit.json"
    if damage == "truncated manifest":
        manifest.write_text('["project:b')
    elif damage == "empty manifest":
        manifest.write_text("")
    elif damage == "object manifest":
        manifest.write_text('{"project:bad": 1}')
    elif damage == "binary owner":
        (bad / "owner").write_bytes(b"\xff\xfe")
    else:
        target = prebuilt_run(tmp_path, "target", ["project:bad"], str(finished_pid()))
        shutil.rmtree(bad)
        bad.symlink_to(target)
    over = prebuilt_run(core, "over", ["project:over"], str(finished_pid()))
    docker.labels = {"project:bad": str(core), "project:over": str(core)}
    docker.write()

    sweep_finished_runs()

    assert docker.removed() == ["project:over"]
    assert not over.exists()
    assert bad.exists()
    if damage == "link":
        assert (bad / "image-tags/commit.json").exists()
    else:
        assert f"Kept {bad}: " in capsys.readouterr().err


def test_a_manifest_write_stopped_halfway_does_not_keep_the_run(
    fake_docker: tuple[FakeDocker, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    from e2e_support import sweep_finished_runs, write_manifest

    docker, core = fake_docker
    over = prebuilt_run(core, "over", ["project:over"], str(finished_pid()))

    def stopped(path: Path, text: str) -> int:
        path.touch()
        raise KeyboardInterrupt

    with monkeypatch.context() as stopping, pytest.raises(KeyboardInterrupt):
        stopping.setattr(Path, "write_text", stopped)
        write_manifest(over / "image-tags", "later", ["project:later"])
    docker.labels = {"project:over": str(core)}
    docker.write()

    sweep_finished_runs()

    assert docker.removed() == ["project:over"]
    assert not over.exists()


def test_a_missing_docker_is_reported_not_hidden(
    fake_docker: tuple[FakeDocker, Path],
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    from e2e_support import sweep_finished_runs

    _, core = fake_docker
    over = prebuilt_run(core, "over", ["project:over"], str(finished_pid()))
    monkeypatch.setenv("PATH", str(core / "no-docker-here"))

    sweep_finished_runs()

    assert over.exists()
    assert f"Kept {over}: " in capsys.readouterr().err


def test_a_sweep_going_in_another_session_is_left_to_it(
    fake_docker: tuple[FakeDocker, Path],
) -> None:
    import fcntl

    from e2e_support import prebuilt_folder, sweep_finished_runs

    docker, core = fake_docker
    over = prebuilt_run(core, "over", ["project:over"], str(finished_pid()))
    docker.labels = {"project:over": str(core)}
    docker.write()
    with (prebuilt_folder().parent / "sweep.lock").open("a") as held:
        fcntl.flock(held, fcntl.LOCK_EX)
        sweep_finished_runs()
    assert docker.removed() == []
    assert over.exists()


@pytest.mark.parametrize(
    "usable, cpus, expected",
    [(20, None, 5), (6, None, 1), (12, "1", 3), (3, "1", 1)],
)
def test_prebuild_pool_uses_its_cpu_share(
    fake_docker: tuple[FakeDocker, Path],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    request: pytest.FixtureRequest,
    usable: int,
    cpus: str | None,
    expected: int,
) -> None:
    from concurrent.futures import ThreadPoolExecutor

    controller = Controller(
        request,
        monkeypatch,
        tmp_path,
        [("main", "duckdb"), ("ops", "duckdb")],
        set(),
    )
    monkeypatch.delenv("MB_CHECK_CPUS", raising=False)
    if cpus is not None:
        monkeypatch.setenv("MB_CHECK_CPUS", cpus)
    monkeypatch.setattr(controller.conftest, "usable_cpus", lambda: (usable, "host"))
    sizes: list[int] = []

    def pool(workers: int) -> ThreadPoolExecutor:
        sizes.append(workers)
        return ThreadPoolExecutor(workers)

    monkeypatch.setattr(controller.conftest, "ThreadPoolExecutor", pool)
    controller.release.set()
    controller.conftest.pytest_sessionstart(controller.session)
    controller.session.config.stash[controller.conftest.BUILDS].pool.shutdown(wait=True)
    controller.conftest.pytest_sessionfinish(controller.session, pytest.ExitCode.OK)
    assert sizes == [1, expected]


class Controller:
    """The e2e controller's session hooks, with prebuild held until released."""

    def __init__(
        self,
        request: pytest.FixtureRequest,
        monkeypatch: pytest.MonkeyPatch,
        tmp_path: Path,
        selected: list[tuple[str, str]],
        failing: set[str],
    ) -> None:
        import threading
        from types import SimpleNamespace

        from e2e_support import CORE_TAGS, STACKS, SUMMARY, GroupStacks, run_folder

        self.conftest = loaded_conftest(
            request, Path(__file__).with_name("conftest.py")
        )
        config = SimpleNamespace(
            stash=pytest.Stash(),
            option=SimpleNamespace(loadscopereorder=True, collectonly=False),
            invocation_params=SimpleNamespace(dir=tmp_path),
            args=[],
            getoption=lambda name, default=None: default,
        )
        self.conftest.pytest_configure(config)
        self.calls: list[str] = []
        self.release = threading.Event()
        self.entered = threading.Event()
        self.markers = run_folder() / "builds"
        monkeypatch.setattr(self.conftest, "selected_groups", lambda _: selected)
        monkeypatch.setattr(
            self.conftest,
            "GROUPS",
            {
                group: SimpleNamespace(prepare_copy=lambda: None)
                for group, _ in selected
            },
        )
        monkeypatch.setattr(
            self.conftest, "sweep_finished_runs", lambda: self.calls.append("sweep")
        )

        def build(group: str, warehouse: str, prepare: object) -> None:
            self.calls.append(f"prebuild {group}")
            self.entered.set()
            if threading.current_thread() is not threading.main_thread():
                assert self.release.wait(10)
            if group in failing:
                from metrics_book.dev import DevError

                raise DevError(f"{group} build broke", output="more detail")

        def removed() -> None:
            states = {
                json.loads(marker.read_text())["state"]
                for marker in self.markers.iterdir()
            }
            self.calls.append(
                "removed while building" if "pending" in states else "removed"
            )

        monkeypatch.setattr(self.conftest, "prebuild", build)
        monkeypatch.setattr(self.conftest, "remove_prebuilt", removed)
        config.stash[CORE_TAGS] = []
        config.stash[SUMMARY] = []
        config.stash[STACKS] = GroupStacks()
        self.session = SimpleNamespace(config=config)

    def marker(self, group: str) -> dict[str, str]:
        document: dict[str, str] = json.loads(
            (self.markers / f"{group}_duckdb").read_text()
        )
        return document


@pytest.mark.parametrize("build_fails", [False, True])
def test_the_controller_claims_its_run_and_sweeps_before_building(
    build_fails: bool,
    fake_docker: tuple[FakeDocker, Path],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    request: pytest.FixtureRequest,
    capsys: pytest.CaptureFixture[str],
) -> None:
    import threading

    from e2e_support import run_folder

    _, core = fake_docker
    controller = Controller(
        request,
        monkeypatch,
        tmp_path,
        [("main", "duckdb")],
        {"main"} if build_fails else set(),
    )
    assert run_folder().is_relative_to(core)
    assert (run_folder() / "owner").read_text() == str(os.getpid())
    controller.conftest.pytest_sessionstart(controller.session)
    finish = threading.Thread(
        target=controller.conftest.pytest_sessionfinish,
        args=(controller.session, pytest.ExitCode.OK),
    )
    try:
        assert controller.entered.wait(10)
        assert controller.marker("main")["state"] == "pending"
        finish.start()
    finally:
        controller.release.set()
    finish.join(10)
    assert not finish.is_alive()
    # The fake remove_prebuilt records whether any build was still pending.
    assert controller.calls == ["sweep", "prebuild main", "removed"]
    record = controller.marker("main")
    assert record["state"] == ("failed" if build_fails else "ready")
    if build_fails:
        assert record["error"] == "main build broke\nmore detail"
        assert "image build failed:\nmain build broke\nmore detail" in (
            capsys.readouterr().err
        )


def test_an_interrupted_session_leaves_a_running_build_to_the_sweep(
    fake_docker: tuple[FakeDocker, Path],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    request: pytest.FixtureRequest,
    capsys: pytest.CaptureFixture[str],
) -> None:
    controller = Controller(request, monkeypatch, tmp_path, [("main", "duckdb")], set())
    controller.conftest.pytest_sessionstart(controller.session)
    try:
        assert controller.entered.wait(10)
        # Returns without the build finishing: release is set only afterwards.
        controller.conftest.pytest_sessionfinish(
            controller.session, pytest.ExitCode.INTERRUPTED
        )
        assert controller.calls == ["sweep", "prebuild main"]
        assert controller.marker("main")["state"] == "pending"
        assert "main_duckdb still building" in capsys.readouterr().err
    finally:
        controller.release.set()
        builds = controller.session.config.stash[controller.conftest.BUILDS]
        builds.pool.shutdown(wait=True)


def test_a_failed_core_build_fails_every_other_group_without_building(
    fake_docker: tuple[FakeDocker, Path],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    request: pytest.FixtureRequest,
) -> None:
    controller = Controller(
        request,
        monkeypatch,
        tmp_path,
        [("main", "duckdb"), ("scale_1", "duckdb"), ("ops", "duckdb")],
        {"main"},
    )
    controller.release.set()
    controller.conftest.pytest_sessionstart(controller.session)
    # Every build ends before the session finishes, as in a run that finished.
    controller.session.config.stash[controller.conftest.BUILDS].pool.shutdown(wait=True)
    controller.conftest.pytest_sessionfinish(controller.session, pytest.ExitCode.OK)
    assert controller.calls == ["sweep", "prebuild main", "removed"]
    for group in ("scale_1", "ops"):
        record = controller.marker(group)
        assert record["state"] == "failed"
        assert record["error"].startswith(
            "the core images did not build:\nmain build broke"
        )


def test_a_build_stopped_by_a_base_exception_fails_its_group(
    fake_docker: tuple[FakeDocker, Path],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    request: pytest.FixtureRequest,
) -> None:
    controller = Controller(request, monkeypatch, tmp_path, [("main", "duckdb")], set())

    def stopped(*args: object) -> None:
        raise pytest.fail.Exception("stopped", pytrace=False)

    monkeypatch.setattr(controller.conftest, "prebuild", stopped)
    controller.conftest.pytest_sessionstart(controller.session)
    controller.session.config.stash[controller.conftest.BUILDS].pool.shutdown(wait=True)
    assert controller.marker("main") == {
        "state": "failed",
        "error": "the image build stopped before it finished",
    }


def test_root_cleanup_runs_when_another_session_finish_hook_raises(
    monkeypatch: pytest.MonkeyPatch, request: pytest.FixtureRequest
) -> None:
    import pluggy

    root_conftest = loaded_conftest(
        request, Path(__file__).resolve().parents[2] / "conftest.py"
    )
    finished: list[object] = []
    monkeypatch.setattr(root_conftest, "finish_docker_run", finished.append)

    class Failing:
        @pytest.hookimpl
        def pytest_sessionfinish(self, session: object) -> None:
            raise RuntimeError("e2e cleanup failed")

    class Spec:
        @pluggy.HookspecMarker("pytest")
        def pytest_sessionfinish(self, session: object) -> None: ...

    manager = pluggy.PluginManager("pytest")
    manager.add_hookspecs(Spec)
    manager.register(Failing())
    manager.register(root_conftest)
    session = object()
    with pytest.raises(RuntimeError, match="e2e cleanup failed"):
        manager.hook.pytest_sessionfinish(session=session)
    assert finished == [session]


def test_image_tag_kept_while_a_container_uses_it_then_swept(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    docker_output: Callable[..., str],
) -> None:
    import subprocess
    import uuid

    import e2e_support
    from docker_test_support import record_resource, remove_image_tags
    from e2e_support import prebuilt_root, remove_prebuilt, sweep_finished_runs

    core = tmp_path / "core"
    core.mkdir()
    suffix = uuid.uuid4().hex[:12]
    tag = f"mb-e2e-selection:sweep-{suffix}"
    container = f"mb-e2e-selection-sweep-{suffix}"
    monkeypatch.setattr(e2e_support, "CORE_ROOT", core)
    monkeypatch.setenv("MB_E2E_RUN_ID", f"owned-{suffix}")
    monkeypatch.setenv("MB_E2E_CHECK_GROUP", "sample_duckdb")
    record_resource("image", tag)
    record_resource("container", container)
    try:
        subprocess.run(
            [
                "docker",
                "build",
                "--quiet",
                "--tag",
                tag,
                "--label",
                f"org.metrics-book.test-checkout={core}",
                "-",
            ],
            input="FROM scratch\n",
            text=True,
            check=True,
            capture_output=True,
        )
        docker_output("create", "--name", container, tag, "/unused")
        folder = prebuilt_root("sample", "duckdb").parents[1]
        (folder / "image-tags").mkdir(parents=True)
        (folder / "image-tags/commit.json").write_text(json.dumps([tag]))
        (folder / "owner").write_text(str(finished_pid()))

        remove_prebuilt()
        assert "Kept image tags: " in capsys.readouterr().err
        assert folder.exists()
        assert tag in docker_output("image", "ls", "--format={{.Repository}}:{{.Tag}}")

        docker_output("rm", container)
        monkeypatch.setenv("MB_E2E_RUN_ID", f"next-{suffix}")
        sweep_finished_runs()
        assert not folder.exists()
        assert tag not in docker_output(
            "image", "ls", "--format={{.Repository}}:{{.Tag}}"
        )
    finally:
        subprocess.run(["docker", "rm", container], capture_output=True, check=False)
        remove_image_tags(tag)


@pytest.mark.parametrize("workers", [0, 2])
def test_unknown_e2e_group_is_a_usage_error(tmp_path: Path, workers: int) -> None:
    import subprocess
    import sys

    command = [sys.executable, "-m", "pytest", __file__, "--collect-only", "-q"]
    if workers:
        command.remove("--collect-only")
    result = subprocess.run(
        [*command, "-n", str(workers), "--e2e-group", "unknown"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 2, result.stdout + result.stderr
    assert "matched no cases" in result.stdout + result.stderr
    assert "bringing up nodes" not in result.stdout


def test_e2e_controllers_own_separate_tag_folders(tmp_path: Path) -> None:
    import subprocess
    import sys

    script = """import os
import sys
from pathlib import Path
sys.path[:0] = ["stack/e2e", ".", "stack/testkit/src"]
import e2e_support as support
support.CORE_ROOT = Path(sys.argv[1])
os.environ["MB_E2E_RUN_ID"] = "shared-run"
os.environ["MB_E2E_CHECK_GROUP"] = sys.argv[2]
support.claim_run()
builds = support.CORE_ROOT / ".metrics_book/state/e2e/builds/shared-run"
builds.mkdir(parents=True, exist_ok=True)
(builds / sys.argv[2]).touch()
folder = support.run_folder()
(folder / "image-tags").mkdir()
(folder / "image-tags/commit.json").write_text("[]")
support.sweep_finished_runs()
print(folder, flush=True)
input()
support.remove_prebuilt()
"""
    children = [
        subprocess.Popen(
            [sys.executable, "-c", script, str(tmp_path), group],
            cwd=Path(__file__).resolve().parents[2],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        for group in ("main_duckdb", "sample_postgres")
    ]
    try:
        folders = []
        for child in children:
            assert child.stdout is not None
            folders.append(Path(child.stdout.readline().strip()))
        assert folders[0] != folders[1]
        for folder, child in zip(folders, children, strict=True):
            assert (folder / "owner").read_text() == str(child.pid)
        assert all(folder.parent.name == "shared-run" for folder in folders)
        children[0].communicate("\n", timeout=10)
        assert children[0].returncode == 0
        assert not folders[0].exists()
        assert (folders[1] / "image-tags/commit.json").read_text() == "[]"
        builds = tmp_path / ".metrics_book/state/e2e/builds/shared-run"
        assert builds.is_dir()
        children[1].communicate("\n", timeout=10)
        assert children[1].returncode == 0
        assert not folders[1].exists()
        assert not folders[1].parent.exists()
        assert not builds.exists()
    finally:
        for child in children:
            if child.poll() is None:
                child.communicate("\n", timeout=10)


def test_duplicate_group_claim_preserves_the_live_owner(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import e2e_support as support

    monkeypatch.setattr(support, "CORE_ROOT", tmp_path)
    monkeypatch.setenv("MB_E2E_RUN_ID", "shared-run")
    monkeypatch.setenv("MB_E2E_CHECK_GROUP", "main_duckdb")
    support.claim_run()
    owner = support.run_folder() / "owner"
    with pytest.raises(RuntimeError, match=f"main_duckdb.*{os.getpid()}"):
        support.claim_run()
    assert owner.read_text() == str(os.getpid())


def test_prebuild_slots_are_shared_between_group_controllers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import fcntl

    import e2e_support as support

    monkeypatch.setattr(support, "CORE_ROOT", tmp_path)
    monkeypatch.setenv("MB_E2E_RUN_ID", "shared-run")
    with support.prebuild_slot(2), support.prebuild_slot(2):
        slots = list(
            (tmp_path / ".metrics_book/state/e2e/builds/shared-run").glob("slot-*")
        )
        assert len(slots) == 2
        for slot in slots:
            with slot.open("a") as handle, pytest.raises(BlockingIOError):
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
    for slot in slots:
        with slot.open("a") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)


def test_explicit_proof_group_collects_without_changed_inputs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import e2e_support as support

    support.run(["git", "init", "--quiet", "--initial-branch=main"], cwd=tmp_path)
    support.commit_project(tmp_path)
    monkeypatch.setattr(support, "CORE_ROOT", tmp_path)
    monkeypatch.setenv("MB_E2E_UPGRADES", "")
    monkeypatch.delenv("MB_E2E_CHECK_GROUP", raising=False)
    proof = tmp_path / "stack/e2e/test_upgrade_from_wheel.py"
    assert support.pytest_ignore_collect(proof) is True
    monkeypatch.setenv("MB_E2E_CHECK_GROUP", proof.stem)
    assert support.pytest_ignore_collect(proof) is None


def test_the_previous_engine_is_one_container_beside_several(
    tmp_path: Path,
) -> None:
    project = tmp_path / "project.yml"
    project.write_text(
        "services:\n  anfra:\n    image: current\n    deploy:\n"
        "      replicas: ${MB_HOST_ANFRA_PROCESSES:-1}\n"
        "networks: {query: {}}\n"
        "volumes: {marts: {}, anfra_config: {}, anfra_scratch: {}}\n"
    )
    previous = tmp_path / "previous.yml"
    previous.write_text(
        PREVIOUS_COMPOSE.format(
            hostname="previous",
            project_compose=json.dumps(str(project)),
            image="previous",
            labels="{}",
        )
    )
    # Reads the files only: compose refuses a named service with several here.
    rendered = subprocess.run(
        [
            *("docker", "compose", "--file", str(project), "--file", str(previous)),
            *("config", "--format", "json"),
        ],
        check=False,
        env={**os.environ, "MB_HOST_ANFRA_PROCESSES": "4"},
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert rendered.returncode == 0, rendered.stderr
    services = json.loads(rendered.stdout)["services"]
    assert {name: one["deploy"]["replicas"] for name, one in services.items()} == {
        "anfra": 4,
        "previous": 1,
    }


def test_no_service_with_several_containers_gets_a_name(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Compose refuses a name on a service with replicas, so a stack did not start
    where mb sizing gives anfra more than one process."""
    import e2e_support as support

    shutil.copy(support.CORE_ROOT / "stack/compose.yml", tmp_path)
    support.set_container_names(tmp_path, "main", "duckdb")
    services = yaml.safe_load((tmp_path / "compose.yml").read_text())["services"]
    unnamed = {name for name, item in services.items() if "container_name" not in item}
    assert unnamed == {"anfra"}
    assert "replicas" in services["anfra"]["deploy"]

    recorded: list[str] = []
    monkeypatch.setattr(
        support,
        "record_resource",
        lambda kind, name: recorded.append(name) if kind == "container" else None,
    )
    support.record_stack_resources(tmp_path)
    project = support.derive_dev_identity(tmp_path).project_name
    assert f"{project}-anfra-1" in recorded
    assert f"{project}-anfra-{ANFRA_PROCESSES_MAX}" in recorded
    assert support.e2e_name("main", "duckdb", "api") in recorded


class ParserStack(E2eStack):
    def __init__(self, home: Path) -> None:
        self.credential_root = home

    @property
    def url(self) -> str:
        return "http://localhost:3000"


def test_records_orphans_stack_argv_uses_the_root_parser(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def read(operation: str, **options: object) -> Result:
        assert operation == "ops_run"
        assert options["path_parameters"] == {"id": "last_passed"}
        return Result(details={"data": {"items": []}})

    def parse(argv: list[str], **options: Any) -> subprocess.CompletedProcess[str]:
        result = CliRunner().invoke(app, argv[1:])
        return subprocess.CompletedProcess(argv, result.exit_code, result.stdout, "")

    monkeypatch.setattr(records, "execute_read", read)
    monkeypatch.setattr(subprocess, "run", parse)
    status, answer = ParserStack(tmp_path).cli("orphans", group="records")
    assert status == 0, answer
    assert answer["command"] == "records orphans"
    assert answer["data"] is None


def test_api_startup_diagnostic_categories_never_echo_log_values() -> None:
    from e2e_support import api_startup_categories

    secret = "synthetic-sensitive-value"
    categories = api_startup_categories(
        "TypeError: " + secret + "\n" + '{"msg":"the api will not start",'
        '"error":"password authentication failed for user ' + secret + '"}'
    )
    assert categories == [
        "api_refused_startup",
        "database_authentication",
        "runtime_type",
    ]
    assert secret not in json.dumps(categories)
    assert api_startup_categories(secret) == ["unclassified_output"]
    assert api_startup_categories("") == ["no_log_output"]
    assert api_startup_categories(
        "mbr: sync_startup_refused action_send_failed synthetic-sensitive-value"
    ) == ["action_child_failed", "sync_startup_refused"]
    assert api_startup_categories(
        "mbr: sync_worker_stopped (ValueError) synthetic-sensitive-value"
    ) == ["sync_worker_stopped"]
    assert api_startup_categories(
        "Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: Package subpath "
        "'synthetic-sensitive-value' is not defined by exports"
    ) == ["runtime_import"]


@pytest.mark.parametrize("jobs", [False, True])
def test_api_startup_diagnostics_only_request_fixed_state_and_bounded_logs(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    jobs: bool,
) -> None:
    import e2e_support as support

    (tmp_path / "compose.yml").write_text(
        "services:\n  api:\n    container_name: fixture_api\n"
        "  jobs:\n    container_name: fixture_jobs\n"
    )
    commands: list[list[str]] = []

    def execute(command: list[str], **options: Any) -> subprocess.CompletedProcess[str]:
        commands.append(command)
        assert options["timeout"] == 5
        output = (
            "restarting|1|false|unhealthy"
            if command[1] == "inspect"
            else "Error: delivery.project_mismatch synthetic-sensitive-value"
        )
        return subprocess.CompletedProcess(command, 0, output, "")

    monkeypatch.setattr(subprocess, "run", execute)
    assert support.api_startup_diagnostics(
        tmp_path, service="jobs" if jobs else "api"
    ) == {
        "service": "jobs" if jobs else "api",
        "state": "restarting",
        "exit_code": 1,
        "oom_killed": False,
        "health": "unhealthy",
        "categories": ["delivery_project_mismatch"],
    }
    assert commands[1] == [
        "docker",
        "logs",
        "--tail",
        "80",
        "fixture_jobs" if jobs else "fixture_api",
    ]
    assert commands[0] == [
        "docker",
        "inspect",
        "--format",
        "{{.State.Status}}|{{.State.ExitCode}}|{{.State.OOMKilled}}|"
        "{{if .State.Health}}{{.State.Health.Status}}{{end}}",
        "fixture_jobs" if jobs else "fixture_api",
    ]


def test_api_startup_failure_captures_safe_diagnostic_before_teardown(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from contextlib import nullcontext

    import e2e_support as support

    monkeypatch.setattr(support, "CORE_ROOT", tmp_path)
    monkeypatch.setattr(support, "record_stack_resources", lambda root: None)
    monkeypatch.setattr(support, "record_project_images", lambda root: None)
    monkeypatch.setattr(support, "docker_builds", nullcontext)

    def refuse(*args: object, **kwargs: object) -> str:
        raise support.CommandError("startup refused")

    monkeypatch.setattr(support, "run", refuse)
    monkeypatch.setattr(
        support,
        "api_startup_diagnostics",
        lambda root: {"service": "api", "categories": ["runtime_import"]},
    )
    with pytest.raises(support.CommandError, match="startup refused") as failure:
        support.dev_up(tmp_path)
    assert failure.value.__notes__ == [
        "Safe API startup diagnostic: "
        + json.dumps({"service": "api", "categories": ["runtime_import"]})
    ]
    artifacts = list((tmp_path / ".metrics_book/state/e2e/startup").glob("*.json"))
    assert len(artifacts) == 1
    assert json.loads(artifacts[0].read_text()) == {
        "service": "api",
        "categories": ["runtime_import"],
    }


def test_api_startup_diagnostics_bound_each_stream_to_64_kib_before_classifying(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import e2e_support as support

    (tmp_path / "compose.yml").write_text(
        "services:\n  api:\n    container_name: fixture_api\n"
    )
    original = support.api_startup_categories
    sizes: list[int] = []

    def classify(output: str) -> list[str]:
        sizes.append(len(output.encode("utf-8")))
        assert "delivery.project_mismatch" not in output
        assert "synthetic-sensitive-value" not in output
        return original(output)

    def execute(command: list[str], **options: Any) -> subprocess.CompletedProcess[str]:
        if command[1] == "inspect":
            return subprocess.CompletedProcess(
                command, 0, "restarting|1|false|unhealthy", ""
            )
        return subprocess.CompletedProcess(
            command,
            0,
            "synthetic-sensitive-value "
            + "☃" * 100_000
            + " password authentication failed",
            "delivery.project_mismatch " + "x" * 100_000 + " SyntaxError:",
        )

    monkeypatch.setattr(subprocess, "run", execute)
    monkeypatch.setattr(support, "api_startup_categories", classify)
    summary = support.api_startup_diagnostics(tmp_path)
    assert sizes and 64 * 1024 < sizes[0] <= 2 * 64 * 1024
    assert summary["categories"] == ["database_authentication", "runtime_type"]
    assert "synthetic-sensitive-value" not in json.dumps(summary)
    assert "☃" not in json.dumps(summary)
