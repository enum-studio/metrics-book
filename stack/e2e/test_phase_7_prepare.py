from collections.abc import Callable
from pathlib import Path

import pytest
import testkit
from e2e_support import run
from test_phase_7 import needs_initial_chain, prepare

from metrics_book.project import load_project


@pytest.fixture
def prepare_phase_7(docker_engine: None) -> Callable[[Path], None]:
    """Phase 7's project edits, which end in mb fmt and so shfmt in Docker."""
    return prepare


def test_phase_7_keeps_query_evidence_free_of_previews(
    tmp_path: Path, prepare_phase_7: Callable[[Path], None]
) -> None:
    root = testkit.project(tmp_path / "project", "phase_7_fixture")
    run(["git", "init", "--quiet", str(root)])
    prepare_phase_7(root)
    assert not load_project(root).stack.report_previews
    import yaml

    # Queries from earlier operations must not affect the native memory boundary.
    assert [
        budget["name"]
        for budget in yaml.safe_load((root / "perf/budgets.yml").read_text())["budgets"]
    ] == ["measured_memory"]


def test_phase_seven_monitoring_timing_is_private_to_its_stack(
    tmp_path: Path, prepare_phase_7: Callable[[Path], None]
) -> None:
    import yaml

    root = testkit.project(tmp_path / "project", "phase_7_timing")
    run(["git", "init", "--quiet", str(root)])
    prepare_phase_7(root)
    compose = yaml.safe_load((root / "compose.yml").read_text())
    assert "-evaluationInterval=5s" in compose["services"]["vmalert"]["command"]
    for service, filenames in {
        "victoriametrics": ("scrape.yml",),
        "vmalert": ("alerts.yml", "rules.yml"),
        "alertmanager": ("alertmanager.yml",),
    }.items():
        for filename in filenames:
            mounts = compose["services"][service]["volumes"]
            mount = next(
                m
                for m in mounts
                if isinstance(m, dict) and m["target"] == "/config/" + filename
            )
            assert mount["source"] == "./test-monitoring/" + filename
    for filename in ("alerts.yml", "rules.yml"):
        document = yaml.safe_load((root / "test-monitoring" / filename).read_text())
        assert all(group["interval"] == "5s" for group in document["groups"])
        assert all(
            rule["for"] == "5s"
            for group in document["groups"]
            for rule in group["rules"]
            if "for" in rule
        )
    route = yaml.safe_load((root / "test-monitoring/alertmanager.yml").read_text())[
        "route"
    ]
    assert (route["group_wait"], route["group_interval"]) == ("0s", "5s")
    # Formatting a changed budget must update the private rules too.
    from e2e_support import local

    budgets = root / "perf/budgets.yml"
    budgets.write_text(budgets.read_text().replace("maximum: 1", "maximum: 73"))
    local(root, "fmt")
    rules = yaml.safe_load((root / "test-monitoring/rules.yml").read_text())
    assert any(
        rule["annotations"]["maximum"] == "73"
        for group in rules["groups"]
        for rule in group["rules"]
    )
    assert (
        yaml.safe_load((root / "test-monitoring/scrape.yml").read_text())["global"][
            "scrape_interval"
        ]
        == "5s"
    )


def test_shipped_monitoring_keeps_production_intervals_and_holds(
    tmp_path: Path,
) -> None:
    import yaml
    from e2e_support import CORE_ROOT

    from metrics_book.monitoring_config import monitoring_content

    root = testkit.project(tmp_path / "production", "production_timing")
    from metrics_book.assets import ASSETS

    # Omitting evaluationInterval retains this pinned image's production default.
    command = [
        "-envflag.enable",
        "-datasource.basicAuth.username=metrics_book",
        "-remoteWrite.basicAuth.username=metrics_book",
        "-remoteRead.basicAuth.username=metrics_book",
        "-rule=/config/alerts.yml",
        "-rule=/config/rules.yml",
        "-datasource.url=http://victoriametrics:8428",
        "-remoteWrite.url=http://victoriametrics:8428",
        "-remoteRead.url=http://victoriametrics:8428",
        "-notifier.url=http://alertmanager:9093",
    ]
    for compose_path in (CORE_ROOT / "stack/compose.yml", ASSETS / "compose.yml"):
        service = yaml.safe_load(compose_path.read_text())["services"]["vmalert"]
        assert service["command"] == command
        assert service["image"] == (
            "victoriametrics/vmalert:v1.154.1@sha256:"
            "aafb962b5a5713c71f0d697d629416f9cccf23aecb74f0ec5e829ddbf3f221f2"
        )
    # The installed CLI uses default templates from its shipped assets.
    for content in (
        monitoring_content(root, None),
        monitoring_content(root, None, templates=CORE_ROOT / "stack/monitoring"),
    ):
        static = yaml.safe_load(content["alerts.yml"])
        assert {group["interval"] for group in static["groups"]} == {"30s"}
        assert {
            rule["for"]
            for group in static["groups"]
            for rule in group["rules"]
            if "for" in rule
        } == {"2m"}
        scrape = yaml.safe_load(content["scrape.yml"])
        rules = yaml.safe_load(content["rules.yml"])
        route = yaml.safe_load(content["alertmanager.yml"])["route"]
        assert scrape["global"]["scrape_interval"] == "30s"
        assert all(
            rule["for"] == "2m" for group in rules["groups"] for rule in group["rules"]
        )
        assert (
            route["group_wait"],
            route["group_interval"],
            route["repeat_interval"],
        ) == (
            "30s",
            "5m",
            "4h",
        )
        assert all("interval" not in group for group in rules["groups"])


def test_harness_subprocess_deadline_stops_a_child_that_cannot_finish() -> None:
    import subprocess
    import sys

    import pytest

    # The hold is the deadline's subject, independent of host scheduling speed.
    with pytest.raises(subprocess.TimeoutExpired):
        run([sys.executable, "-I", "-c", "import time; time.sleep(60)"], timeout=0.1)


def test_api_health_wait_accepts_a_slow_successful_response(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import threading
    import time
    from http.server import BaseHTTPRequestHandler, HTTPServer

    from e2e_support import E2eStack, commit_project

    requests: list[str] = []

    class Health(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            requests.append(self.path)
            if len(requests) == 1:
                time.sleep(6)
            self.send_response(200)
            self.end_headers()

        def log_message(self, format: str, *args: object) -> None:
            return

    with HTTPServer(("127.0.0.1", 0), Health) as server:
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            monkeypatch.setenv("MB_DEV_PORT", str(server.server_port))
            root = testkit.project(tmp_path / "project", "slow_health")
            run(["git", "init", "--quiet", str(root)])
            commit_project(root)
            stack = E2eStack(root, "duckdb", tmp_path / "credentials")
            stack.wait_api()
            assert requests == ["/health"]
        finally:
            server.shutdown()
            thread.join()


@pytest.mark.parametrize(
    "selected",
    (
        ("test_thirty_day_sql_and_backup_retention_use_real_artifacts",),
        ("test_removed_template_prunes_only_proven_unused_objects",),
        ("test_measured_budget_failure_reaches_cli_and_native_receiver",),
    ),
)
@pytest.mark.parametrize("diagnostics_selected", (False, True))
def test_operation_subsets_initialize_the_chain_without_diagnostics(
    selected: tuple[str, ...],
    diagnostics_selected: bool,
) -> None:
    if diagnostics_selected:
        selected += ("test_ops_leaves_preserve_causes_and_refuse_viewers",)
    assert needs_initial_chain(selected) is not diagnostics_selected
