import argparse
import json
import os
import subprocess
import sys
from collections.abc import Callable, Iterator
from contextlib import nullcontext
from pathlib import Path
from typing import TYPE_CHECKING
from uuid import uuid4

import demo_flood
import psycopg
import pytest
from demo_flood import storage_fit
from e2e_support import CommandError, e2e_name, run
from psycopg import sql

if TYPE_CHECKING:
    from testkit.postgres import Database

MIB = 1024 * 1024


def test_every_anfra_process_is_sampled() -> None:
    services = ["api", "anfra", "anfra", "jobs", "anfra"]
    entries = [{"Service": name, "ID": str(n)} for n, name in enumerate(services)]
    assert demo_flood.sampled_containers(entries) == {
        "api": "0",
        "anfra": "1",
        "anfra_2": "2",
        "jobs": "3",
        "anfra_3": "4",
    }


def test_preview_selector_uses_the_current_overview_page() -> None:
    shell = {
        "groups": [
            {"name": "Other", "pages": [{"path": "operations/orders"}]},
            {"name": "Management", "pages": [{"path": "management/overview"}]},
        ],
    }
    assert demo_flood.select_preview(shell) == (
        "/api/v1/pages/management/overview/preview?theme=light"
    )


@pytest.mark.parametrize(
    "shell", [{"groups": []}, {"groups": [{"pages": [{"path": "other"}]}]}]
)
def test_preview_selector_refuses_a_missing_overview_page(shell: object) -> None:
    with pytest.raises(RuntimeError, match="preview_page_missing"):
        demo_flood.select_preview(shell)


@pytest.mark.parametrize(
    "shell", [[], {}, {"groups": [None]}, {"groups": [{"pages": [None]}]}]
)
def test_preview_selector_refuses_a_malformed_page_list(shell: object) -> None:
    with pytest.raises(RuntimeError, match="preview_page_catalog_invalid"):
        demo_flood.select_preview(shell)


def test_preview_diagnostics_include_pages_reports_and_failed_attempts(
    testkit_postgres: "Database",
) -> None:
    run_id = uuid4()
    role = f"diagnostic_{run_id.hex}"
    png = bytes.fromhex("89504e470d0a1a0a")
    with psycopg.connect(testkit_postgres.url("migrator")) as connection:
        connection.execute(
            "insert into run(id,job,trigger,git_sha,status,started_at,finished_at) "
            "values(%s,'report_previews','manual','diagnostic-fixture',"
            "'passed',now(),now())",
            (run_id,),
        )
        before = connection.execute(demo_flood.PREVIEW_DIAGNOSTICS).fetchone()
        assert before is not None
        excess = demo_flood.PREVIEW_STEP_LIMIT + 5
        connection.execute(
            "insert into run_step"
            "(run_id,name,kind,status,started_at,wall_ms,detail,log_tail) "
            "select %s,repeat('æ',%s),'preview','failed',now(),1,"
            "jsonb_build_object('code','synthetic-unapproved-code','content',"
            "'synthetic-private-detail'),'synthetic-private-log' "
            "from generate_series(1,%s)",
            (run_id, demo_flood.PREVIEW_TEXT_BYTES, excess),
        )
        connection.execute(
            "insert into run_step"
            "(run_id,name,kind,status,started_at,wall_ms,detail,log_tail) "
            "values(%s,'management/missing','preview','failed',now(),1,"
            "jsonb_build_object('code','preview_timeout','content',"
            "'synthetic-private-detail'),'synthetic-private-log')",
            (run_id,),
        )
        for table, field, path in (
            ("page_preview", "page_path", "management/overview"),
            ("report_preview", "report_path", "legacy/overview.html"),
        ):
            connection.execute(
                sql.SQL(
                    "insert into {}({},role,theme,png,sha256,rendered_at,run_id) "
                    "values(%s,%s,'light',%s,encode(sha256(%s),'hex'),now(),%s)"
                ).format(sql.Identifier(table), sql.Identifier(field)),
                (path, role, png, png, run_id),
            )
        row = connection.execute(demo_flood.PREVIEW_DIAGNOSTICS).fetchone()
        assert row is not None
        snapshot = row[0]
        previews = [item for item in snapshot["rows"] if item["run_id"] == str(run_id)]
        assert [(item["kind"], item["path"]) for item in previews] == [
            ("page", "management/overview"),
            ("report", "legacy/overview.html"),
        ]
        assert all(
            item["bytes"] == len(png)
            and item["git_sha"] == "diagnostic-fixture"
            and item["run_status"] == "passed"
            and "png" not in item
            for item in previews
        )
        attempts = [item for item in snapshot["steps"] if item["run_id"] == str(run_id)]
        assert len(attempts) == demo_flood.PREVIEW_STEP_LIMIT
        assert attempts[0]["status"] == "failed"
        assert attempts[0]["code"] == "preview_timeout"
        assert all(
            item["code"] is None and item["name"] is None for item in attempts[1:]
        )
        assert snapshot["counts"]["failed_attempts"] == (
            before[0]["counts"]["failed_attempts"] + excess + 1
        )
        assert snapshot["counts"]["page_rows"] == before[0]["counts"]["page_rows"] + 1
        assert (
            snapshot["counts"]["report_rows"] == before[0]["counts"]["report_rows"] + 1
        )
        assert all("detail" not in item and "log_tail" not in item for item in attempts)
        retained = json.dumps(snapshot).encode("utf-8")
        assert len(retained) <= demo_flood.PREVIEW_DIAGNOSTICS_BYTES
        assert b"synthetic-private" not in retained
        assert b"synthetic-unapproved-code" not in retained
        connection.rollback()


def test_flood_cli_reports_command_category_without_child_output(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    output = tmp_path / ".metrics_book/state/flood.json"
    monkeypatch.setattr(demo_flood, "CORE_ROOT", tmp_path)
    monkeypatch.setattr(demo_flood, "owned_run", nullcontext)
    monkeypatch.setattr(sys, "argv", ["demo_flood", "--output", str(output)])

    def failed(_args: argparse.Namespace) -> None:
        raise CommandError("synthetic-private-command-output")

    monkeypatch.setattr(demo_flood, "flood", failed)
    with pytest.raises(SystemExit) as caught:
        demo_flood.main()
    assert caught.value.code == 1
    captured = capsys.readouterr()
    assert json.loads(captured.out) == {
        "error": "command_failed",
        "output": str(output),
    }
    assert captured.err == ""


@pytest.fixture
def flood_proxy(docker_engine: None) -> Iterator[Callable[..., str]]:
    started: list[str] = []

    def start(
        name: str,
        network: str,
        directory: Path,
        origin: str = "http://api:3000",
        hosts: tuple[str, ...] = (),
    ) -> str:
        identifier = demo_flood.start_proxy(name, network, directory, origin, hosts)
        started.append(name)
        return identifier

    try:
        yield start
    finally:
        for name in reversed(started):
            demo_flood.run(["docker", "rm", "--force", name])


def api_http_timeouts() -> dict[str, int]:
    import re

    source = (demo_flood.CORE_ROOT / "apps/api/src/config.ts").read_text()
    block = re.search(r"export const HTTP_TIMEOUTS = \{([^}]+)\}", source)
    assert block is not None
    return {
        name: int(value.replace("_", ""))
        for name, value in re.findall(r"(\w+):\s*([\d_]+)", block[1])
    }


def readings(slope: float = 0.75) -> list[dict[str, float]]:
    return [
        {
            "seconds": minute * 60,
            "execution_rows": minute * 100,
            "database_bytes": (1024 + (slope + 3) * minute) * MIB,
            "audit_table_bytes": 2 * minute * MIB,
            "execution_table_bytes": minute * MIB,
            "result_table_bytes": 256 * MIB,
        }
        for minute in range(31)
    ]


def test_storage_fit_subtracts_audit_and_evidence() -> None:
    result = storage_fit(readings())
    assert result["slope_bytes_per_minute"] == pytest.approx(786432)
    assert result["passed"] is True


def test_storage_fit_uses_only_the_last_ten_minutes() -> None:
    samples = readings()
    for sample in samples[:20]:
        sample["database_bytes"] += 500 * MIB
    assert storage_fit(samples)["slope_bytes_per_minute"] == pytest.approx(786432)


def test_storage_fit_anchors_the_window_at_the_final_sample() -> None:
    samples = readings()
    samples[20]["database_bytes"] += 500 * MIB
    samples.append(
        {
            "seconds": 1810,
            "execution_rows": 3010,
            "database_bytes": (1024 + 3.75 * 1810 / 60) * MIB,
            "audit_table_bytes": 2 * 1810 / 60 * MIB,
            "execution_table_bytes": 1810 / 60 * MIB,
            "result_table_bytes": 256 * MIB,
        }
    )
    assert storage_fit(samples)["slope_bytes_per_minute"] == pytest.approx(786432)


@pytest.mark.parametrize("slope", [1.0, 1.5])
def test_storage_fit_refuses_growth_at_or_above_one_mib(slope: float) -> None:
    assert storage_fit(readings(slope))["passed"] is False


@pytest.mark.parametrize("index", [0, -1])
def test_storage_fit_refuses_a_result_peak_anywhere(index: int) -> None:
    samples = readings(0)
    samples[index]["result_table_bytes"] = 512 * MIB
    result = storage_fit(samples)
    assert result["peak_result_table_bytes"] == 512 * MIB
    assert result["passed"] is False


def test_storage_fit_refuses_missing_minute_samples() -> None:
    assert storage_fit(readings()[-3:])["passed"] is False


def test_storage_fit_refuses_a_stalled_engine() -> None:
    samples = readings()
    for sample in samples:
        sample["execution_rows"] = 99
    assert storage_fit(samples)["passed"] is False


def probe_report() -> dict:
    return {
        "probes": {
            f"{kind}:200": 3
            for kind in (
                "clean_key",
                "signed_query",
                "dirty_key",
                "api_direct",
                "proxy_ping",
                "anonymous_page",
                "anonymous_query",
                "anonymous_preview",
            )
        },
        "probe_events": [
            {"kind": kind, "seconds": second, "status": 200}
            for kind in (
                "clean_key",
                "signed_query",
                "anonymous_query",
                "anonymous_preview",
            )
            for second in (1, 30, 59)
        ],
        "drive_seconds": 60,
        "transport_error_types": {},
        "refusal_shapes": {},
        "containers": {"api": {"restart_delta": 0, "oom": False}},
        "api_unhealthy": False,
    }


@pytest.mark.parametrize("kind", ["clean_key", "signed_query"])
@pytest.mark.parametrize("status", ["503", "error", "302"])
def test_every_privileged_probe_must_answer(kind: str, status: str) -> None:
    report = probe_report()
    report["probes"][f"{kind}:{status}"] = 1
    report["probe_failures"] = {"credential_verification_unavailable": 1}
    assert demo_flood.availability_bars(report)["all_privileged_probes_200"] is False


def test_success_gap_includes_flood_edges() -> None:
    report = probe_report()
    report["drive_seconds"] = 120
    assert demo_flood.availability_bars(report)["probe_success_gaps_under_60s"] is False
    report["drive_seconds"] = 60
    assert all(demo_flood.availability_bars(report).values())


@pytest.mark.parametrize("stage", ["refusal_shapes", "preflight_refusal_shapes"])
@pytest.mark.parametrize(
    "status,code", [(500, "demo_busy"), (502, "demo_busy"), (503, "other")]
)
def test_server_errors_cannot_be_hidden_by_successful_probes(
    status: int, code: str, stage: str
) -> None:
    import json

    report = probe_report()
    report[stage] = {json.dumps({"status": status, "code": code}): 1}
    assert demo_flood.availability_bars(report)["no_unexpected_5xx"] is False


def test_api_unhealthy_is_a_failure_even_without_a_restart() -> None:
    report = probe_report()
    report["api_unhealthy"] = True
    assert demo_flood.availability_bars(report)["containers_available"] is False


def test_retained_error_is_bounded_to_its_first_line() -> None:
    event = {
        "error": "engine aborted\nrequest body must not survive",
        "status": 500,
        "authorization": "synthetic-do-not-retain",
    }
    assert demo_flood.retained_log(event) == {"status": 500, "error": "engine aborted"}


def test_recovery_deadline_starts_when_the_flood_stops() -> None:
    import time

    result = demo_flood.recover(
        "http://127.0.0.1:1", seconds=1, started=time.monotonic() - 2
    )
    assert result == {"seconds": None, "errors": []}


def test_postflight_failure_keeps_recovery_and_container_diagnostics(
    flood_proxy: Callable[..., str],
) -> None:
    import json
    import socket
    import tempfile
    import threading
    import time
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from pathlib import Path

    import httpx

    class Origin(BaseHTTPRequestHandler):
        calls = 0

        def do_POST(self) -> None:
            self.rfile.read(int(self.headers["content-length"]))
            Origin.calls += 1
            if Origin.calls == 1:
                self.connection.shutdown(socket.SHUT_RDWR)
                self.connection.close()
                return
            self.send_response(200)
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"{}")

        def log_message(self, format: str, *args: object) -> None:
            # The test needs transport faults, not unbounded request logs.
            return

    name = e2e_name("diagnostics")
    report = {}
    server = ThreadingHTTPServer(("127.0.0.1", 0), Origin)
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    with tempfile.TemporaryDirectory(
        dir=demo_flood.CORE_ROOT / ".metrics_book/state"
    ) as folder:
        directory = Path(folder)
        try:
            identifier = flood_proxy(name, "bridge", directory)
            observed = demo_flood.inspect(identifier)
            assert observed["health"] is None
            assert observed["memory"] == 256 * MIB
            assert (
                int(
                    demo_flood.run(
                        [
                            "docker",
                            "inspect",
                            "--format",
                            "{{.HostConfig.MemorySwap}}",
                            identifier,
                        ]
                    )
                )
                == 256 * MIB
            )
            arguments = json.loads(
                demo_flood.run(
                    [
                        "docker",
                        "inspect",
                        "--format",
                        "{{json .Config.Cmd}}",
                        identifier,
                    ]
                )
            )
            deadline = next(
                flag.split("=", 1)[1]
                for flag in arguments
                if flag.startswith(
                    "--entryPoints.web.transport.respondingTimeouts.readTimeout="
                )
            )
            timeouts = api_http_timeouts()
            assert (
                float(deadline.removesuffix("s"))
                > (timeouts["requestTimeout"] + timeouts["connectionsCheckingInterval"])
                / 1000
            )
            assert "--global.checknewversion=false" in arguments
            assert "--global.sendanonymoususage=false" in arguments
            assert "--accesslog.filters.statuscodes=500-599" in arguments
            assert "--accesslog.filters.minduration=1s" in arguments
            assert (
                demo_flood.run(
                    [
                        "docker",
                        "inspect",
                        "--format",
                        '{{range .Config.Env}}{{if eq . "GOMEMLIMIT=200MiB"}}'
                        "{{.}}{{end}}{{end}}",
                        identifier,
                    ]
                ).strip()
                == "GOMEMLIMIT=200MiB"
            )
            port = (
                demo_flood.run(["docker", "port", name, "8080/tcp"])
                .strip()
                .split(":")[-1]
            )
            with httpx.Client(timeout=1) as client:
                for _ in range(100):
                    try:
                        if (
                            client.get(f"http://127.0.0.1:{port}/ping").status_code
                            == 200
                        ):
                            break
                    except httpx.HTTPError:
                        pass
                    time.sleep(0.1)
                else:
                    raise AssertionError("Traefik did not become ready")
            with (
                pytest.raises(RuntimeError, match="postflight failed"),
                demo_flood.final_diagnostics(
                    report, {"proxy_fixture": identifier}, directory
                ),
            ):
                report["recovery"] = demo_flood.recover(
                    f"http://127.0.0.1:{server.server_port}", seconds=5, pause=0.01
                )
                raise RuntimeError("postflight failed")
            assert report["recovery"]["seconds"] >= 0
            errors = report["recovery"]["errors"]
            assert len(errors) == 1
            assert errors[0]["error"] == "RemoteProtocolError"
            assert errors[0]["time"].endswith("Z")
            assert report["containers"] == {
                "proxy_fixture": {"restart_delta": 0, "oom": False}
            }
            assert report["diagnostic_errors"] == []
            assert isinstance(
                json.loads((directory / "proxy_fixture.json").read_text()), list
            )
        finally:
            server.shutdown()
            server.server_close()
            thread.join()


def test_a_recovery_502_also_fails_the_server_error_bar() -> None:
    report = probe_report()
    report["recovery"] = {"errors": [{"refusal": {"status": 502, "code": "other"}}]}
    assert demo_flood.availability_bars(report)["no_unexpected_5xx"] is False


def test_copied_demo_declares_no_project_keys() -> None:
    import tempfile
    from pathlib import Path

    import yaml

    from metrics_book.project import load_project

    with tempfile.TemporaryDirectory(
        dir=demo_flood.CORE_ROOT / ".metrics_book/state"
    ) as folder:
        root = demo_flood.make_project(Path(folder), "duckdb")
        (root / "access/anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
        demo_flood.prepare_demo(root)
        assert yaml.safe_load((root / "secrets.yml").read_text()) == []
        assert load_project(root).stack.report_previews is True
        retained = {
            "name": "OTHER_SOURCE_AUTH",
            "used_by": ["jobs"],
            "description": "A declaration the anonymous check must still refuse",
            "required": False,
            "rotate_days": 90,
        }
        (root / "secrets.yml").write_text(yaml.safe_dump([retained]))
        demo_flood.prepare_demo(root)
        assert yaml.safe_load((root / "secrets.yml").read_text()) == [retained]


def test_worker_transport_errors_cannot_be_hidden_by_probes() -> None:
    report = probe_report()
    report["transport_error_types"] = {"ConnectError": 3_000_000}
    assert not all(demo_flood.availability_bars(report).values())


@pytest.mark.parametrize("kind", ["api_direct", "proxy_ping", "anonymous_page"])
@pytest.mark.parametrize("status", ["error", "429", "302"])
def test_audience_and_infrastructure_controls_must_all_answer(
    kind: str, status: str
) -> None:
    report = probe_report()
    report["probes"][f"{kind}:{status}"] = 1
    assert not all(demo_flood.availability_bars(report).values())


def test_anonymous_query_busy_is_reported_but_does_not_fail_a_short_gap() -> None:
    report = probe_report()
    report["probes"]["anonymous_query:429"] = 2
    report["probe_events"].append(
        {"kind": "anonymous_query", "seconds": 20, "status": 429, "code": "demo_busy"}
    )
    report["probe_events"].append(
        {"kind": "anonymous_query", "seconds": 40, "status": 429, "code": "demo_busy"}
    )
    assert all(demo_flood.availability_bars(report).values())
    assert report["anonymous_query_success_share"] == pytest.approx(0.75)
    assert report["probe_success_shares"]["anonymous_query"] == pytest.approx(0.6)
    assert report["probe_success_shares"]["anonymous_preview"] == 1.0


def test_anonymous_share_below_half_fails_overall_and_by_interval() -> None:
    report = probe_report()
    report["probes"]["anonymous_query:429"] = 7
    report["probe_events"] += [
        {
            "kind": "anonymous_query",
            "seconds": second,
            "status": 429,
            "code": "demo_busy",
        }
        for second in (5, 10, 15, 20, 25, 35, 40)
    ]
    bars = demo_flood.availability_bars(report)
    assert report["anonymous_query_success_share"] == pytest.approx(6 / 13)
    assert bars["anonymous_share_at_least_half"] is False
    assert bars["anonymous_share_half_every_interval"] is False


def test_probes_after_the_drive_count_in_the_last_interval() -> None:
    report = probe_report()
    report["probes"]["anonymous_query:429"] = 1
    report["probe_events"].append(
        {"kind": "anonymous_query", "seconds": 61, "status": 429, "code": "demo_busy"}
    )
    bars = demo_flood.availability_bars(report)
    assert report["anonymous_share_by_interval"] == [6 / 7]
    assert bars["anonymous_share_half_every_interval"] is True


def test_one_interval_below_half_fails_a_passing_overall_share() -> None:
    report = probe_report()
    report["drive_seconds"] = 900
    report["probe_events"] = (
        [
            {"kind": kind, "seconds": second, "status": 200}
            for kind in ("clean_key", "signed_query")
            for second in range(1, 900, 30)
        ]
        + [
            {"kind": "anonymous_query", "seconds": second, "status": 200}
            for second in range(1, 600, 30)
        ]
        + [
            {"kind": "anonymous_query", "seconds": second, "status": 200}
            for second in range(601, 900, 59)
        ]
        + [
            {
                "kind": "anonymous_query",
                "seconds": second,
                "status": 429,
                "code": "demo_busy",
            }
            for second in range(610, 900, 20)
        ]
    )
    report["probes"]["anonymous_query:200"] = 26
    report["probes"]["anonymous_query:429"] = 15
    bars = demo_flood.availability_bars(report)
    assert report["anonymous_query_success_share"] >= 0.5
    assert report["anonymous_share_by_interval"][:2] == [1.0, 1.0]
    assert report["anonymous_share_by_interval"][2] < 0.5
    assert bars["anonymous_share_at_least_half"] is True
    assert bars["anonymous_share_half_every_interval"] is False


def test_anonymous_query_must_not_go_a_minute_without_success() -> None:
    report = probe_report()
    report["drive_seconds"] = 120
    report["probe_events"] = [
        {"kind": kind, "seconds": second, "status": 200}
        for kind in ("clean_key", "signed_query")
        for second in (1, 30, 60, 90, 119)
    ] + [{"kind": "anonymous_query", "seconds": 1, "status": 200}]
    assert not all(demo_flood.availability_bars(report).values())


def test_only_demo_busy_is_an_allowed_anonymous_query_refusal() -> None:
    report = probe_report()
    report["probes"]["anonymous_query:429"] = 1
    report["probe_events"].append(
        {
            "kind": "anonymous_query",
            "seconds": 20,
            "status": 429,
            "code": "demo_rate_limited",
        }
    )
    assert not all(demo_flood.availability_bars(report).values())


def test_an_aborted_flood_cannot_pass() -> None:
    report = probe_report()
    report["abort_reason"] = "proxy_ping failed for three consecutive cycles"
    assert not all(demo_flood.availability_bars(report).values())


def test_dead_proxy_aborts_and_connection_errors_back_off_without_worker_events() -> (
    None
):
    import asyncio
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    import httpx

    class Origin(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.path != "/health":
                return
            self.send_response(200)
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"{}")

        def do_POST(self) -> None:
            self.rfile.read(int(self.headers["content-length"]))

        def log_message(self, format: str, *args: object) -> None:
            # Only the driver records this fixture's bounded observations.
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Origin)
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    try:
        result = asyncio.run(
            asyncio.wait_for(
                demo_flood.attack(
                    "http://127.0.0.1:1",
                    f"http://127.0.0.1:{server.server_port}",
                    httpx.Cookies(),
                    "synthetic-key",
                    "/csv",
                    30,
                    2,
                ),
                timeout=120,
            )
        )
        assert (
            result["abort_reason"] == "proxy_ping failed for three consecutive cycles"
        )
        assert result["probes"]["api_direct:200"] == 3
        assert result["probes"].get("anonymous_preview:error", 0) == 3
        assert 0 < result["transport_error_types"]["ConnectError"] < 600
        assert result["answered"].get("slow_body:transport_error", 0) > 0
        assert len(result["probe_events"]) <= 30
        assert all(
            event["kind"]
            in {
                "clean_key",
                "signed_query",
                "dirty_key",
                "proxy_ping",
                "api_direct",
                "anonymous_page",
                "anonymous_query",
                "anonymous_preview",
            }
            for event in result["probe_events"]
        )
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_traffic_mix_exercises_auth_health_previews_and_admitted_mcp() -> None:
    requests = dict(
        demo_flood.traffic_mix(0, "http://localhost:3000", "/csv", "/preview")
    )
    assert requests["health"]["url"] == "/health"
    assert requests["auth"]["url"] == "/api/auth/jwks"
    assert requests["sign_in"]["url"] == "/sign-in"
    assert requests["sign_in"]["method"] == "POST"
    assert requests["preview"]["url"] == "/preview"
    assert len(requests["mcp_batch"]["json"]) == 4
    assert requests["mcp"]["json"]["params"]["name"] == "get_dataset"


def test_proxy_native_deadline_returns_the_api_node_timeout(
    flood_proxy: Callable[..., str],
) -> None:
    import asyncio
    import json
    import subprocess
    import tempfile
    import time
    from pathlib import Path

    import httpx

    script = """
import http from 'node:http';
let readyAt;
const server = http.createServer(JSON.parse(process.argv[1]), (request, response) => {
  request.on('error', error => console.error(error.code));
  if (request.method === 'GET') {
    readyAt ??= Date.now() + 500;
    if (Date.now() < readyAt) response.writeHead(503).end('warming');
    else response.end('ready');
  } else request.resume();
});
server.listen(0, '0.0.0.0', () => console.log(server.address().port));
"""
    name = e2e_name("body_deadline")
    with (
        subprocess.Popen(
            [
                "node",
                "--input-type=module",
                "-e",
                script,
                json.dumps(api_http_timeouts()),
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        ) as origin,
        tempfile.TemporaryDirectory(
            dir=demo_flood.CORE_ROOT / ".metrics_book/state"
        ) as folder,
    ):
        try:
            assert origin.stdout is not None
            origin_port = int(origin.stdout.readline())
            flood_proxy(
                name,
                "bridge",
                Path(folder),
                f"http://host.docker.internal:{origin_port}",
                # Only Docker Desktop names the host without this mapping.
                hosts=("host.docker.internal:host-gateway",),
            )
            command = json.loads(
                run(["docker", "inspect", "--format", "{{json .Config.Cmd}}", name])
            )
            assert (
                "--entryPoints.web.transport.respondingTimeouts.readTimeout=15s"
                in command
            )
            port = int(
                demo_flood.run(["docker", "port", name, "8080/tcp"])
                .strip()
                .split(":")[-1]
            )
            with httpx.Client(timeout=1) as client:
                for _ in range(100):
                    try:
                        ready = (
                            client.get(f"http://127.0.0.1:{port}/ready").content
                            == b"ready"
                        )
                    except httpx.HTTPError:
                        ready = False
                    if ready:
                        break
                    time.sleep(0.1)
                else:
                    raise AssertionError("Origin did not become ready through Traefik")

            async def slow() -> bytes:
                reader, writer = await asyncio.open_connection("127.0.0.1", port)
                try:
                    writer.write(
                        b"POST / HTTP/1.1\r\nHost: demo\r\n"
                        b"Content-Length: 1000000\r\n\r\n{"
                    )
                    await writer.drain()
                    return await asyncio.wait_for(reader.read(), 120)
                finally:
                    writer.close()
                    await writer.wait_closed()

            response = asyncio.run(slow())
            refusal = demo_flood.slow_refusal(response)
            assert refusal is not None
            assert json.loads(refusal)["status"] == 408
            assert api_http_timeouts()["requestTimeout"] == 10_000
            report = probe_report()
            report["slow_body_responses"] = [json.loads(refusal)]
            assert demo_flood.availability_bars(report)["no_unexpected_5xx"] is True
        finally:
            origin.terminate()
            origin.wait(timeout=5)


@pytest.mark.parametrize(
    "status,passed",
    [(408, True), (500, False), (502, False), (503, False), (504, False)],
)
def test_slow_client_http_errors_are_included_in_the_bar(
    status: int, passed: bool
) -> None:
    report = probe_report()
    refusal = demo_flood.slow_refusal(
        f"HTTP/1.1 {status} Status\r\nContent-Length: 0\r\n\r\n".encode()
    )
    assert refusal is not None
    report["refusal_shapes"][refusal] = 1
    assert demo_flood.availability_bars(report)["no_unexpected_5xx"] is passed


@pytest.mark.parametrize(
    "source,status,passed",
    [
        ("ordinary", 504, False),
        ("slow_body", 502, False),
        ("slow_body", 504, False),
        ("slow_body", 408, True),
    ],
)
def test_slow_body_and_ordinary_5xx_fail_but_api_408_passes(
    source: str, status: int, passed: bool
) -> None:
    import json

    report = probe_report()
    response = {
        "status": status,
        "code": "other",
        "shape": "text",
        "elapsed_seconds": 15.01,
    }
    if source == "ordinary":
        report["refusal_shapes"][json.dumps(response)] = 1
    else:
        report["slow_body_responses"] = [response]
    assert demo_flood.availability_bars(report)["no_unexpected_5xx"] is passed


@pytest.mark.parametrize(
    "status,code,outcome",
    [
        (None, None, "closed"),
        (408, "other", "request_timeout_408"),
        (429, "demo_busy", "refused"),
        (499, "other", "refused"),
        (504, "other", "unexpected_5xx"),
        (502, "other", "unexpected_5xx"),
        (503, "demo_busy", "unexpected_5xx"),
        (504, "demo_busy", "unexpected_5xx"),
    ],
)
def test_slow_body_outcomes_keep_refusals_closures_and_api_timeouts_apart(
    status: int | None, code: str | None, outcome: str
) -> None:
    assert (
        demo_flood.slow_body_outcome(
            {"status": status, "code": code, "elapsed_seconds": 15.01}
        )
        == outcome
    )


@pytest.mark.parametrize("kind", sorted(demo_flood.CONTROL_PROBES))
def test_no_unexpected_5xx_also_reads_controls(kind: str) -> None:
    report = probe_report()
    report["probes"][f"{kind}:503"] = 1
    assert demo_flood.availability_bars(report)["no_unexpected_5xx"] is False


def test_quiet_probe_share_ignores_refused_flood_previews() -> None:
    report = probe_report()
    report["probes"]["anonymous_preview:200"] = 3
    report["answered"] = {"preview:429": 100_000}
    demo_flood.availability_bars(report)
    assert report["anonymous_query_success_share"] == 1.0


def test_quiet_preview_probe_refusals_lower_the_combined_share() -> None:
    report = probe_report()
    report["probes"].update({"anonymous_preview:200": 3, "anonymous_preview:429": 2})
    report["answered"] = {"preview:200": 100_000}
    demo_flood.availability_bars(report)
    assert report["anonymous_query_success_share"] == pytest.approx(6 / 8)
    assert report["probe_success_shares"] == {
        "anonymous_query": 1.0,
        "anonymous_preview": 0.6,
    }


@pytest.mark.parametrize("status", [302, 400, 404, 500, 503, "error"])
def test_quiet_preview_unexpected_answers_fail_availability(status: int | str) -> None:
    report = probe_report()
    report["probes"][f"anonymous_preview:{status}"] = 1
    report["probe_events"].append(
        {"kind": "anonymous_preview", "seconds": 20, "status": status}
    )
    assert not all(demo_flood.availability_bars(report).values())


def test_quiet_preview_success_gap_is_reported_and_bounded() -> None:
    report = probe_report()
    report["drive_seconds"] = 61
    report["probe_events"] = [
        event
        for event in report["probe_events"]
        if event["kind"] != "anonymous_preview"
    ] + [{"kind": "anonymous_preview", "seconds": 1, "status": 200}]
    bars = demo_flood.availability_bars(report)
    assert not all(bars.values())
    assert report["probe_longest_success_gap_seconds"]["anonymous_preview"] == 60


@pytest.mark.parametrize("status", [500, 503])
def test_quiet_preview_5xx_fails_existing_server_error_bars(status: int) -> None:
    report = probe_report()
    report["probes"][f"anonymous_preview:{status}"] = 1
    bars = demo_flood.availability_bars(report)
    assert bars["no_control_5xx"] is False
    assert bars["no_unexpected_5xx"] is False


def test_quiet_preview_busy_refusals_are_allowed_but_lower_its_share() -> None:
    report = probe_report()
    report["probes"]["anonymous_preview:429"] = 2
    report["probe_events"].append(
        {"kind": "anonymous_preview", "seconds": 20, "status": 429, "code": "demo_busy"}
    )
    assert all(demo_flood.availability_bars(report).values())
    assert report["anonymous_query_success_share"] == pytest.approx(0.75)
    assert report["probe_success_shares"]["anonymous_preview"] == pytest.approx(0.6)


@pytest.mark.parametrize("ready_after", [3, None])
def test_preview_preflight_polls_and_never_starts_traffic_without_a_200(
    ready_after: int | None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    import httpx

    attempts: list[str] = []
    traffic = []
    timeouts: list[float] = []
    timeout = asyncio.timeout
    arming: list[asyncio.Task[None]] = []
    budget = 2 if ready_after is None else 30

    def observe(seconds: float) -> asyncio.Timeout:
        timeouts.append(seconds)
        timer = timeout(None if ready_after is None else seconds)
        if ready_after is None:

            async def arm_after_requests() -> None:
                # Start the deadline proof after real HTTP startup and polling.
                while len(attempts) < 2:
                    await asyncio.sleep(0.02)
                timer.reschedule(asyncio.get_running_loop().time() + seconds)

            arming.append(asyncio.create_task(arm_after_requests()))
        return timer

    monkeypatch.setattr(asyncio, "timeout", observe)

    class Preview(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.path == "/traffic":
                traffic.append(self.path)
                status = 200
            else:
                attempts.append(self.path)
                status = (
                    200
                    if ready_after is not None and len(attempts) >= ready_after
                    else 404
                )
            self.send_response(status)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, format: str, *args: object) -> None:
            # The preflight retains statuses without response values.
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Preview)
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    url = f"http://127.0.0.1:{server.server_port}"
    preview = {"path": "/preview"}

    def start() -> None:
        asyncio.run(
            asyncio.wait_for(
                demo_flood.wait_for_preview(url, preview, seconds=budget, pause=0.02),
                timeout=60,
            )
        )
        httpx.get(url + "/traffic").raise_for_status()

    try:
        if ready_after is None:
            with pytest.raises(
                RuntimeError, match=r"preview_not_ready.*traffic was not started"
            ):
                start()
            assert len(attempts) > 1
            assert traffic == []
            assert preview["rendered"] is False
            assert preview["preflight_status"] == 404
        else:
            start()
            assert len(attempts) == ready_after
            assert traffic == ["/traffic"]
            assert preview["rendered"] is True
            assert preview["preflight_status"] == 200
            assert preview["preflight_responses"] == {"404": 2, "200": 1}
        assert timeouts == [budget]
        assert (
            sum(preview["preflight_refusal_shapes"].values())
            == preview["preflight_responses"]["404"]
        )
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_diagnostics_complete_without_retired_pool_timing() -> None:
    assert demo_flood.diagnostics_complete(
        {"sampling_errors": [], "diagnostic_errors": [], "pool_waits": None}
    )


@pytest.mark.parametrize("field", ["sampling_errors", "diagnostic_errors"])
def test_diagnostics_refuse_collection_failures(field: str) -> None:
    report = {"sampling_errors": [], "diagnostic_errors": []}
    report[field] = [{"error": "TimeoutError"}]
    assert not demo_flood.diagnostics_complete(report)


@pytest.mark.parametrize("field", ["sampling_errors", "diagnostic_errors"])
def test_diagnostics_refuse_missing_collection_results(field: str) -> None:
    report = {"sampling_errors": [], "diagnostic_errors": []}
    del report[field]
    assert not demo_flood.diagnostics_complete(report)


def test_the_documented_command_starts_outside_pytest() -> None:
    # docs/build/demo_flood.md runs this file as a script, without pytest's path.
    result = subprocess.run(
        [sys.executable, "stack/e2e/demo_flood.py", "--help"],
        cwd=demo_flood.CORE_ROOT,
        env={**os.environ, "PYTHONPATH": ""},
        capture_output=True,
        text=True,
        check=False,
        timeout=60,
    )
    assert result.returncode == 0, result.stderr
    assert "--seconds" in result.stdout


DELAY = "metrics_book_event_loop_delay_ms"
END = "metrics_book_event_loop_delay_window_end_timestamp_seconds"


def scraped(name: str, samples: list[tuple[float, float]], **labels: str) -> dict:
    return {
        "metric": {"__name__": name, **labels},
        "values": [[at, str(value)] for at, value in samples],
    }


def test_event_loop_delay_rows_are_the_windows_that_overlap_the_drive() -> None:
    # Scrapes every 30 s read the window that closed last; the drive ran
    # from 1000 to 1150. Windows closed at 990 (before), 1050, 1110, 1170.
    scrapes = [1_000, 1_030, 1_060, 1_090, 1_120, 1_150, 1_180]
    ends = [990, 990, 1_050, 1_050, 1_110, 1_110, 1_170]
    p99 = [1, 1, 12.5, 12.5, 40, 40, 3]
    peak = [5, 5, 340, 340, 900, 900, 20]
    result = [
        scraped(END, list(zip(scrapes, ends, strict=True))),
        scraped(DELAY, list(zip(scrapes, p99, strict=True)), quantile="0.99"),
        scraped(DELAY, list(zip(scrapes, peak, strict=True)), quantile="1"),
    ]
    assert demo_flood.event_loop_delay_minutes(result, 1_000, 1_150) == [
        {
            "window_end_seconds": 50,
            "window_end": 1_050,
            "p99_ms": 12.5,
            "max_ms": 340.0,
        },
        {
            "window_end_seconds": 110,
            "window_end": 1_110,
            "p99_ms": 40.0,
            "max_ms": 900.0,
        },
        {"window_end_seconds": 170, "window_end": 1_170, "p99_ms": 3.0, "max_ms": 20.0},
    ]
    # Until the window holding the drive's end arrives, the record is short.
    early = [{**series, "values": series["values"][:5]} for series in result]
    rows = demo_flood.event_loop_delay_minutes(early, 1_000, 1_150)
    assert not demo_flood.covers_drive_end(rows, 1_150)
    assert demo_flood.covers_drive_end(
        demo_flood.event_loop_delay_minutes(result, 1_000, 1_150), 1_150
    )


@pytest.mark.parametrize(
    ("closes", "drive_end", "kept"),
    [
        # A late timer: the window holding the drive end closes 3 s late.
        ([1_029.4, 1_089.4, 1_149.4, 1_212.4], 1_150.4, [29, 89, 149, 212]),
        # A window that closes 0.05 s after the drive end holds it; the next
        # one began after the drive.
        ([1_030.45, 1_090.45, 1_150.45, 1_210.45], 1_150.4, [30, 90, 150]),
    ],
)
def test_the_window_holding_the_drive_end_is_kept_however_it_closes(
    closes: list[float], drive_end: float, kept: list[int]
) -> None:
    scrapes = [close + 5 for close in closes]
    result = [
        scraped(END, list(zip(scrapes, closes, strict=True))),
        scraped(DELAY, [(at, 10) for at in scrapes], quantile="0.99"),
        scraped(DELAY, [(at, 99) for at in scrapes], quantile="1"),
    ]
    rows = demo_flood.event_loop_delay_minutes(result, 1_000, drive_end)
    assert [row["window_end_seconds"] for row in rows] == kept
    assert demo_flood.covers_drive_end(rows, drive_end)


@pytest.mark.parametrize(
    "result",
    [
        [],
        [scraped(DELAY, [(1_060, 12.5)], quantile="0.99")],
        [
            scraped(DELAY, [(1_060, 12.5)], quantile="0.5"),
            scraped(END, [(1_060, 1_050)]),
        ],
    ],
)
def test_missing_or_unknown_event_loop_delay_is_not_a_measurement(
    result: list[dict],
) -> None:
    # No series means the API exported nothing; that must never read as no lag.
    with pytest.raises(ValueError, match="event-loop delay"):
        demo_flood.event_loop_delay_minutes(result, 1_000, 1_150)
