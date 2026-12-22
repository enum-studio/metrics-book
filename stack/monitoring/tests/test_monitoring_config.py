import base64
import importlib.util
import json
import os
import platform
import re
import shlex
import socketserver
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Callable, Iterator, Mapping
from contextlib import AbstractContextManager, ExitStack, contextmanager
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx
import pytest
import yaml
from testkit import names
from testkit.host import ADD_HOST

from metrics_book.project import ProjectError, parse_yaml
from metrics_book.project.jobs import reported_jobs
from metrics_book_runner.report import Outcome, gatus_url
from metrics_book_runner.schedule import effective_schedules, schedule_heartbeat_seconds

HERE = Path(__file__).resolve().parents[1]
ROOT = HERE.parents[1]
PINS = json.loads((HERE / "pins.json").read_text())


def worker_id() -> str:
    return os.environ.get("PYTEST_XDIST_WORKER", "main")


CHECKOUT = names.checkout_id(ROOT, "-")


def scoped_name(label: str) -> str:
    """A Docker name unique to this checkout, xdist worker and call."""
    return names.label(
        "mb", CHECKOUT, worker_id(), label, uuid4().hex[:8], separator="-"
    )


def render(
    project: Path, destination: Path, settings: Mapping[str, str]
) -> tuple[Path, ...]:
    spec = importlib.util.spec_from_file_location(
        "monitoring_config", HERE / "config.py"
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return tuple(
        Path(path) for path in module.render_monitoring(project, destination, settings)
    )


@pytest.fixture
def state() -> Iterator[Path]:
    (ROOT / ".metrics_book/state").mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=ROOT / ".metrics_book/state") as directory:
        path = Path(directory)
        # Mounted as /config: a container's root holds no capability to read a
        # 0700 folder another uid owns, as on a Linux engine.
        path.chmod(0o755)
        (path / "stack.yml").write_text(
            (ROOT / "examples/ecommerce/stack.yml").read_text()
        )
        (path / ".metrics_book/state").mkdir(parents=True)
        yield path


def docker(*arguments: str, input_text: str | None = None, timeout: float = 90) -> str:
    result = subprocess.run(
        ["docker", *arguments],
        input=input_text,
        check=False,
        text=True,
        capture_output=True,
        timeout=timeout,
    )
    assert result.returncode == 0, result.stderr
    return (result.stdout + (result.stderr if arguments[0] == "logs" else "")).strip()


@contextmanager
def container(
    image: str, directory: Path, *arguments: str, options: tuple[str, ...] = ()
) -> Iterator[str]:
    name = scoped_name("mb")
    pin = PINS["images"][image]
    architecture = "arm64" if platform.machine() in ("arm64", "aarch64") else "amd64"
    reference = (
        pin["candidate"].rsplit(":", 1)[0] + "@" + pin["platforms"][architecture]
    )
    docker(
        "run",
        "-d",
        "--name",
        name,
        "--read-only",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--memory=192m",
        "--cpus=0.5",
        "--tmpfs=/tmp:rw,mode=1777",
        # A Linux engine names no host.docker.internal; Docker Desktop does. A
        # container in another's network namespace shares that one's hosts.
        *(
            ()
            if any(option.startswith("--network=container:") for option in options)
            else (ADD_HOST,)
        ),
        "-v",
        f"{directory}:/config:ro",
        *options,
        reference,
        *arguments,
    )
    try:
        yield name
    finally:
        docker("rm", "-f", name)


def port(name: str, internal: int) -> str:
    return "http://127.0.0.1:" + docker("port", name, str(internal)).rsplit(":", 1)[1]


def wait_http(url: str, container_name: str | None = None) -> None:
    deadline = time.monotonic() + 30
    with httpx.Client(trust_env=False, timeout=30) as client:
        while time.monotonic() < deadline:
            if container_name and not docker(
                "ps",
                "--filter",
                "name=^/" + container_name + "$",
                "--format",
                "{{.Names}}",
            ):
                pytest.fail("native process stopped: " + docker("logs", container_name))
            try:
                if client.get(url).status_code == 200:
                    return
            except httpx.TransportError:
                pass
            time.sleep(0.1)
    pytest.fail(f"service did not become ready: {url}")


# The rule-engine cases only need VictoriaMetrics to answer queries, so each
# worker starts one and every case begins from emptied storage. Cases whose
# subject is a container's startup keep their own containers.
_SHARED: dict[str, Any] = {}


def stop_shared_rules_database() -> None:
    if _SHARED:
        _SHARED.pop("stack").close()


def shared_rules_database() -> tuple[str, str]:
    if not _SHARED:
        stack = ExitStack()
        directory = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        database = stack.enter_context(
            container(
                "victoria_metrics",
                directory,
                "-storageDataPath=/tmp/data",
                "-retentionPeriod=31d",
                "-search.latencyOffset=0s",
                "-storage.minFreeDiskSpaceBytes=16MiB",
                options=("-p", "127.0.0.1::8428", "-p", "127.0.0.1::8880"),
            )
        )
        _SHARED.update(stack=stack, database=database, origin=port(database, 8428))
        wait_http(_SHARED["origin"] + "/health")
    return _SHARED["database"], _SHARED["origin"]


@contextmanager
def rules_engine(state: Path) -> Iterator[tuple[str, str]]:
    render(state, state / "rendered", {})
    database, origin = shared_rules_database()
    with httpx.Client(trust_env=False, timeout=30) as client:
        client.post(
            origin + "/api/v1/admin/tsdb/delete_series",
            params={"match[]": '{__name__=~".+"}'},
        ).raise_for_status()
        client.get(origin + "/internal/resetRollupResultCache").raise_for_status()
    yield database, origin


@contextmanager
def flushing(origin: str) -> Iterator[None]:
    """Make every write searchable within 20 ms, so replay needs a short delay."""
    stop = threading.Event()

    def flush() -> None:
        with httpx.Client(trust_env=False, timeout=30) as client:
            while not stop.wait(0.02):
                client.get(origin + "/internal/force_flush")

    thread = threading.Thread(target=flush, daemon=True)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        thread.join()


def evaluate(
    state: Path,
    database: str,
    origin: str,
    series: str,
    *,
    history: bool = False,
    now: int | None = None,
) -> set[str]:
    now = int(time.time()) // 30 * 30 if now is None else now
    replay(state, database, origin, series, now)
    return firing(origin, now, history=history)


def replay(state: Path, database: str, origin: str, series: str, now: int) -> None:
    """Import the series and replay the real rules over the six minutes to now."""
    lines = []
    for line in series.splitlines():
        if line:
            metric, values = line.rsplit(" ", 1)
            samples = values.split(",")
            for offset, value in enumerate(samples):
                timestamp = now - 180 - (len(samples) - 1 - offset) * 30
                if value != "_":
                    lines.append(f"{metric} {value} {timestamp * 1000}")
            for offset in range(1, 7):
                lines.append(
                    f"{metric} {samples[-1]} {(now - 180 + offset * 30) * 1000}"
                )
    with httpx.Client(trust_env=False, timeout=30) as client:
        client.post(
            origin + "/api/v1/import/prometheus", content="\n".join(lines)
        ).raise_for_status()
        client.get(origin + "/internal/force_flush").raise_for_status()
        # Native replay evaluates real holds without changing the rules or the clock.
        # The 1 s default delay waited for VictoriaMetrics to expose recorded
        # series before the alerts that read them; the flusher does that now.
        with (
            flushing(origin),
            container(
                "vmalert",
                state,
                "-rule=/config/rendered/alerts.yml",
                "-rule=/config/rendered/rules*.yml",
                "-datasource.url=http://127.0.0.1:8428",
                "-remoteWrite.url=http://127.0.0.1:8428",
                "-remoteWrite.flushInterval=10ms",
                "-replay.rulesDelay=100ms",
                "-replay.disableProgressBar",
                "-replay.timeFrom="
                + datetime.fromtimestamp(now - 360, UTC).isoformat(),
                "-replay.timeTo=" + datetime.fromtimestamp(now, UTC).isoformat(),
                options=("--network=container:" + database,),
            ) as evaluator,
        ):
            assert docker("wait", evaluator) == "0", docker("logs", evaluator)
            # vmalert replays no rules and still exits 0 when it reads none, so
            # the run must say it read alerts.yml.
            logs = docker("logs", evaluator)
            read = re.search(
                r"found [1-9][0-9]* files? to read from .*/rendered/alerts\.yml", logs
            )
            assert read and "no groups found" not in logs, logs
        client.get(origin + "/internal/force_flush").raise_for_status()


def firing(origin: str, now: int, *, history: bool = False) -> set[str]:
    """Alerts firing at now, or at any point in the ten minutes before it."""
    with httpx.Client(trust_env=False, timeout=30) as client:
        query = (
            'max_over_time(ALERTS{alertstate="firing"}[10m])'
            if history
            else 'last_over_time(ALERTS{alertstate="firing"}[31s])'
        )
        result = client.get(
            origin + "/api/v1/query", params={"query": query, "time": now}
        ).json()["data"]["result"]
        return {
            point["metric"]["alertname"]
            + (
                ":" + point["metric"]["name"]
                if point["metric"]["alertgroup"] == "metrics_book_budgets"
                else ""
            )
            for point in result
            if float(point["value"][1]) == 1
        }


def maintenance_schedule_series(now: int) -> str:
    # These scenarios control chain; default maintenance jobs remain healthy.
    return "\n".join(
        f'job_{metric}_timestamp_seconds{{job="{schedule.job}"}} {now + offset}'
        for schedule in effective_schedules(())
        for metric, offset in (("next_deadline", 86400), ("schedule_observed", 0))
    )


@pytest.mark.parametrize("budgets_configured", [True, False])
def test_quiet_query_does_not_alert_but_stale_transform_does(
    state: Path,
    budgets_configured: bool,
    rules_engine: Callable[[Path], AbstractContextManager[tuple[str, str]]],
    evaluate: Callable[..., set[str]],
) -> None:
    (state / "perf").mkdir()
    (state / "perf/budgets.yml").write_text(
        "format: 1\nbudgets:\n  - name: quiet_query\n"
        "    measure: query_p95_ms\n    maximum: 800\n"
        "    selector: ecommerce_sales\n"
        "  - name: measured_query\n    measure: query_p95_ms\n"
        "    maximum: 800\n    selector: ecommerce_sales\n"
    )
    from metrics_book.perf.budgets import load_budgets
    from metrics_book.perf.rules import render_rules

    (state / ".metrics_book/stack/monitoring").mkdir(parents=True)
    (state / ".metrics_book/stack/monitoring/rules.yml").write_text(
        render_rules(load_budgets(state))
    )
    rules = state / ".metrics_book/stack/monitoring/rules.yml"
    valid_rules = rules.read_bytes()
    rules.write_bytes(valid_rules.replace(b"\n", b"\r\n"))
    with pytest.raises(ProjectError, match="stale budgets"):
        render(state, state / "rendered", {})
    rules.write_bytes(valid_rules)
    if not budgets_configured:
        (state / "perf/budgets.yml").unlink()
        (state / ".metrics_book/stack/monitoring/rules.yml").unlink()
    with rules_engine(state) as (database, origin):
        fired = evaluate(
            state,
            database,
            origin,
            """process_start_time_seconds{job="node"} 1
up{job="node"} 1
job_last_success_timestamp_seconds{job="chain"} 1
metrics_book_budget_failed{name="quiet_query"} 0,0,0
metrics_book_budget_evidence{name="quiet_query",state="no_evidence"} 1,1,1
metrics_book_budget_failed{name="transform_freshness"} 1,1,1
metrics_book_budget_failed{name="measured_query"} 1,1,1
metrics_book_budget_evidence{name="measured_query",state="measured"} 1,1,1""",
        )
    assert "metrics_book_transform_freshness_failed" in fired
    assert "metrics_book_budget_exceeded:quiet_query" not in fired
    assert "metrics_book_budget_evidence_failed:quiet_query" not in fired
    if budgets_configured:
        assert "metrics_book_budget_exceeded:measured_query" in fired


@pytest.mark.parametrize("missing", [False, True])
def test_missing_deadline_and_restart_fire(
    state: Path,
    missing: bool,
    rules_engine: Callable[[Path], AbstractContextManager[tuple[str, str]]],
    evaluate: Callable[..., set[str]],
) -> None:
    with rules_engine(state) as (database, origin):
        fired = evaluate(
            state,
            database,
            origin,
            (
                ""
                if missing
                else 'job_next_deadline_timestamp_seconds{job="chain"} 1,1,1\n'
                'job_schedule_observed_timestamp_seconds{job="chain"} 1,1,1\n'
            )
            + """process_start_time_seconds{job="node"} 1
up{job="node"} 1
metrics_book_container_start_time_seconds{service="api"} 1,2,2
metrics_book_container_info{container_id="abc",service="api"} 1,1,1
up{job="gatus",instance="gatus:8080"} 0,0,0""",
        )
    assert {
        "metrics_book_job_deadline_missing"
        if missing
        else "metrics_book_job_deadline_missed",
        "metrics_book_job_schedule_missing"
        if missing
        else "metrics_book_job_schedule_stale",
        "metrics_book_container_restarted",
        "metrics_book_scrape_failed",
    } <= fired


@pytest.mark.parametrize("anonymous", [False, True])
def test_render_accepts_missing_search_only_on_an_anonymous_project(
    state: Path, anonymous: bool
) -> None:
    settings = state / "stack.yml"
    settings.write_text(
        re.sub(r"^search:\n(?:[ \t].*(?:\n|$))*", "", settings.read_text(), flags=re.M)
    )
    if anonymous:
        (state / "access").mkdir()
        (state / "access/anonymous.yml").write_text("version: 1\nroles: [viewer]\n")
        files = render(state, state / "rendered", {})
        assert state / "rendered/scrape.yml" in files
    else:
        with pytest.raises(ProjectError, match="search is required"):
            render(state, state / "rendered", {})


def test_render_reads_public_settings_and_checks_bytes(state: Path) -> None:
    class PublicOnly(Mapping[str, str]):
        def __getitem__(self, key: str) -> str:
            assert key in {
                "ALERT_RECEIVER",
                "ALERT_EMAIL_TO",
                "ALERT_EMAIL_FROM",
                "ALERT_EMAIL_SMARTHOST",
                "ALERT_EMAIL_USERNAME",
                "TRAEFIK_METRICS_URL",
            }
            raise KeyError(key)

        def __iter__(self) -> Iterator[str]:
            return iter(())

        def __len__(self) -> int:
            return 0

    files = render(state, state / "rendered", PublicOnly())
    assert (state / "rendered/rules.yml").is_file()
    assert {path.name for path in files} == {
        "scrape.yml",
        "alerts.yml",
        "alertmanager.yml",
        "gatus.yml",
        "alertmanager-entrypoint.sh",
        "rules.yml",
    }
    scrape = yaml.safe_load((state / "rendered/scrape.yml").read_text())
    assert scrape["global"]["scrape_interval"] == "30s"
    jobs = {job["job_name"]: job for job in scrape["scrape_configs"]}
    assert set(jobs) == {"node", "postgres", "api", "gatus"}
    assert jobs["api"]["authorization"]["credentials"] == "%{MONITORING_API_KEY}"
    assert jobs["api"]["static_configs"][0]["targets"] == ["api:3000"]
    command = [
        "uv",
        "run",
        "python",
        str(HERE / "config.py"),
        "--project-root",
        str(state),
        "--destination",
        str(state / "rendered"),
        "--check",
    ]
    assert subprocess.run(command, capture_output=True, check=False).returncode == 0
    (state / "rendered/scrape.yml").write_text("stale\n")
    refused = subprocess.run(command, capture_output=True, check=False)
    assert refused.returncode == 1 and b"scrape.yml" in refused.stderr
    assert (state / "rendered/scrape.yml").read_text() == "stale\n"


def test_gatus_health_and_reviewed_heartbeats(
    state: Path,
    docker: Callable[..., str],
    container: Callable[..., AbstractContextManager[str]],
    port: Callable[[str, int], str],
    wait_http: Callable[..., None],
) -> None:
    stack = parse_yaml("stack.yml", (state / "stack.yml").read_text())
    stack["schedules"].append(
        {"job": "restore_test", "cron": "0 0 * * *", "max_wait_seconds": 600}
    )
    (state / "stack.yml").write_text(yaml.safe_dump(stack))
    render(state, state / "rendered", {})
    config = yaml.safe_load((state / "rendered/gatus.yml").read_text())
    assert config["endpoints"] == [
        {
            "name": "health",
            "group": "api",
            "url": "http://api:3000/health",
            "interval": "30s",
            "conditions": [
                "[STATUS] == 200",
                "[BODY].ok == true",
                "[BODY].anfra.ok == true",
            ],
        }
    ]
    endpoints = config["external-endpoints"]
    # Scheduled jobs carry a heartbeat; every other job mbr reports still has
    # an endpoint, or Gatus answers its report with 404.
    assert {entry["name"] for entry in endpoints if "heartbeat" in entry} == {
        "chain",
        "backup",
        "retention",
        "restore_test",
        "report_previews",
        "anonymous_prune",
    }
    assert {entry["name"] for entry in endpoints} == reported_jobs(state) - {"sync"}
    assert sum(entry["name"] == "chain" for entry in endpoints) == 1
    chain = next(entry for entry in endpoints if entry["name"] == "chain")
    assert chain["token"] == "${GATUS_TOKEN}" and chain["group"] == "jobs"
    assert chain["name"] == "chain"
    gap = schedule_heartbeat_seconds("0 * * * *", datetime(2026, 1, 1, tzinfo=UTC), 600)
    assert chain["heartbeat"]["interval"] == f"{gap}s"
    with container(
        "gatus",
        state / "rendered",
        options=(
            # The native config persists here; this endpoint fixture is ephemeral.
            "--user=65534:65534",
            "--tmpfs=/data/store:rw,uid=65534,gid=65534,mode=0700",
            "-p",
            "127.0.0.1::8080",
            "-e",
            "GATUS_CONFIG_PATH=/config/gatus.yml",
            "--user=65534:65534",
            "--tmpfs=/data/store:uid=65534,gid=65534,mode=0700",
            "-e",
            "GATUS_TOKEN=synthetic-heartbeat",
        ),
    ) as name:
        try:
            origin = port(name, 8080)
            wait_http(origin + "/health", name)
        except AssertionError as error:
            raise AssertionError(docker("logs", name)) from error
        with httpx.Client(trust_env=False, timeout=30) as client:
            url = origin + "/api/v1/endpoints/jobs_chain/external?success=true"
            assert client.post(url).status_code == 401
            assert (
                client.post(
                    url, headers={"Authorization": "Bearer synthetic-heartbeat"}
                ).status_code
                == 200
            )
            now = datetime.now(UTC)
            outcome = Outcome("restore_test", "synthetic", "passed", now, now, None)
            assert (
                client.post(
                    gatus_url(origin, outcome),
                    headers={"Authorization": "Bearer synthetic-heartbeat"},
                ).status_code
                == 200
            )
            requested = Outcome("page_exports", "synthetic", "passed", now, now, None)
            assert (
                client.post(
                    gatus_url(origin, requested),
                    headers={"Authorization": "Bearer synthetic-heartbeat"},
                ).status_code
                == 200
            )
            assert client.post(gatus_url(origin, requested)).status_code == 401
            assert (
                client.post(
                    origin + "/api/v1/endpoints/jobs_unreviewed/external?success=true",
                    headers={"Authorization": "Bearer synthetic-heartbeat"},
                ).status_code
                == 404
            )


class DeliveryServer(ThreadingHTTPServer):
    received: list[object]
    fail_delivery: bool
    echo_path: bool = False


class MailServer(socketserver.ThreadingTCPServer):
    received: list[object]
    fail_delivery: bool
    context: ssl.SSLContext


class Receiver(BaseHTTPRequestHandler):
    server: DeliveryServer

    def do_POST(self) -> None:
        self.server.received.append(
            (self.path, self.rfile.read(int(self.headers["Content-Length"])))
        )
        self.send_response(503 if self.server.fail_delivery else 200)
        self.end_headers()
        self.wfile.write(self.path.encode() if self.server.echo_path else b"ok")

    def log_message(self, *_: object) -> None:
        return


class SmtpReceiver(socketserver.StreamRequestHandler):
    server: MailServer

    def handle(self) -> None:
        self.connection.settimeout(30)
        self.wfile.write(b"220 localhost ESMTP\r\n")
        while line := self.rfile.readline():
            command = line.split()[0].upper()
            if command == b"EHLO":
                response = b"250-localhost\r\n250-STARTTLS\r\n250 AUTH PLAIN\r\n"
            elif command == b"STARTTLS":
                self.wfile.write(b"220 start TLS\r\n")
                self.connection = self.server.context.wrap_socket(
                    self.connection, server_side=True
                )
                self.rfile = self.connection.makefile("rb")
                self.wfile = self.connection.makefile("wb", buffering=0)
                continue
            elif command == b"AUTH":
                assert (
                    base64.b64decode(line.split()[2])
                    == b"\0synthetic-user\0synthetic-password"
                )
                response = b"235 authenticated\r\n"
            elif command == b"DATA":
                self.wfile.write(b"354 send data\r\n")
                body = bytearray()
                while (line := self.rfile.readline()) != b".\r\n":
                    if not line:
                        raise ConnectionError("SMTP peer closed the message")
                    body.extend(line)
                self.server.received.append(bytes(body))
                response = (
                    b"550 synthetic delivery refused\r\n"
                    if self.server.fail_delivery
                    else b"250 accepted\r\n"
                )
            elif command == b"QUIT":
                self.wfile.write(b"221 bye\r\n")
                break
            else:
                response = b"250 ok\r\n"
            self.wfile.write(response)


@pytest.mark.parametrize("mode", ["email", "slack", "webhook"])
def test_native_receiver_reads_only_its_tmpfs_secret_files(
    state: Path,
    mode: str,
    docker: Callable[..., str],
    container: Callable[..., AbstractContextManager[str]],
    port: Callable[[str, int], str],
    wait_http: Callable[..., None],
    testkit_host_address: str,
) -> None:
    server = (
        MailServer((testkit_host_address, 0), SmtpReceiver)
        if mode == "email"
        else DeliveryServer((testkit_host_address, 0), Receiver)
    )
    if isinstance(server, MailServer):
        subprocess.run(
            [
                "openssl",
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-keyout",
                str(state / "tls.pem"),
                "-out",
                str(state / "cert.pem"),
                "-subj",
                "/CN=host.docker.internal",
                "-days",
                "1",
            ],
            capture_output=True,
            check=True,
        )
        server.context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        server.context.load_cert_chain(state / "cert.pem", state / "tls.pem")
    server.daemon_threads = True
    server.fail_delivery = True
    server.received = []
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        target = (
            f"http://host.docker.internal:{server.server_address[1]}/synthetic-endpoint"
        )
        secret = {
            "email": "synthetic-password",
            "slack": target,
            "webhook": target,
        }[mode]
        render(
            state,
            state / "rendered",
            {
                "ALERT_RECEIVER": mode,
                "ALERT_EMAIL_TO": "alerts@example.invalid",
                "ALERT_EMAIL_FROM": "metrics-book@example.invalid",
                "ALERT_EMAIL_USERNAME": "synthetic-user",
                "ALERT_EMAIL_SMARTHOST": target.removeprefix("http://").split("/")[0],
            },
        )
        config_path = state / "rendered/alertmanager.yml"
        config = yaml.safe_load(config_path.read_text())
        receiver = config["receivers"][0][mode + "_configs"][0]
        if mode == "email":
            receiver["tls_config"] = {"insecure_skip_verify": True}
            receiver["auth_username"] = "synthetic-user"
        config["route"]["group_wait"] = "0s"
        config_path.write_text(yaml.safe_dump(config))
        assert secret not in config_path.read_text()
        with container(
            "alertmanager",
            state / "rendered",
            options=(
                "--tmpfs=/run/private:rw,uid=65534,gid=65534,mode=0700",
                "--entrypoint=/config/alertmanager-entrypoint.sh",
                "-e",
                {
                    "email": "ALERT_SMTP_PASSWORD",
                    "slack": "ALERT_SLACK_WEBHOOK_URL",
                    "webhook": "ALERT_WEBHOOK_URL",
                }[mode]
                + "="
                + secret,
                "-e",
                f"ALERT_RECEIVER={mode}",
                "-p",
                "127.0.0.1::9093",
            ),
        ) as name:
            origin = port(name, 9093)
            wait_http(origin + "/-/ready", name)
            metadata = docker(
                "exec",
                name,
                "sh",
                "-c",
                "/bin/amtool check-config /config/alertmanager.yml && "
                "stat -c '%a %n' /run/private/* && cat /proc/1/comm && "
                "tr '\\0' ' ' < /proc/1/cmdline && "
                "! grep -qE 'ALERT_(SMTP_PASSWORD|SLACK_WEBHOOK_URL|WEBHOOK_URL)=' "
                "/proc/1/environ",
            )
            assert f"600 /run/private/{mode}" in metadata
            assert secret not in metadata and "alertmanager" in metadata
            with httpx.Client(trust_env=False, timeout=30) as client:
                assert secret not in client.get(origin + "/api/v2/status").text
                client.post(
                    origin + "/api/v2/alerts",
                    json=[{"labels": {"alertname": "synthetic_delivery"}}],
                ).raise_for_status()
            deadline = time.monotonic() + 20
            while not server.received and time.monotonic() < deadline:
                time.sleep(0.1)
            assert server.received, "native receiver did not deliver"
            deadline = time.monotonic() + 20
            while "Notify attempt failed" not in docker("logs", name):
                assert time.monotonic() < deadline, "no failed delivery was logged"
                time.sleep(0.1)
            assert all(secret not in line for line in docker("logs", name).splitlines())
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_native_scrape_validator_and_fixed_operator_target(
    state: Path,
    docker: Callable[..., str],
    container: Callable[..., AbstractContextManager[str]],
) -> None:
    render(
        state,
        state / "rendered",
        {"TRAEFIK_METRICS_URL": "https://traefik:9100/metrics"},
    )
    scrape = yaml.safe_load((state / "rendered/scrape.yml").read_text())
    assert scrape["scrape_configs"][-1] == {
        "job_name": "traefik",
        "scheme": "https",
        "metrics_path": "/metrics",
        "static_configs": [{"targets": ["traefik:9100"]}],
        "metric_relabel_configs": [
            {"source_labels": ["__name__"], "regex": "traefik_.*", "action": "keep"}
        ],
    }
    with container(
        "victoria_metrics",
        state / "rendered",
        "-promscrape.config=/config/scrape.yml",
        "-promscrape.config.dryRun",
        options=(
            "-e",
            "MONITORING_API_KEY=synthetic-monitoring",
        ),
    ) as name:
        assert docker("wait", name) == "0"
    with pytest.raises(ProjectError, match="without credentials"):
        render(
            state,
            state / "rendered",
            {"TRAEFIK_METRICS_URL": "http://user:synthetic@proxy/metrics"},
        )


def test_disk_rules_require_daily_decline_and_reset_safe_counters(
    state: Path, rules_engine: Callable[[Path], AbstractContextManager[tuple[str, str]]]
) -> None:
    with rules_engine(state) as (_, origin):
        rules = yaml.safe_load((state / "rendered/alerts.yml").read_text())
        expressions = {
            rule.get("record", rule.get("alert")): rule["expr"]
            for group in rules["groups"]
            for rule in group["rules"]
        }
        now = int(time.time())
        midnight = now - now % 86400
        lines = []
        points_by_instance: dict[str, list[tuple[float, int]]] = {
            "node": [(2, 900), (1, 800), (0, 700)],
            "sparse": [(2, 900), (0, 700)],
            "rising": [(2, 700), (1, 800), (0, 900)],
            "flat": [(2, 700), (1, 700), (0, 700)],
            "short": [(1, 900), (0.5, 800), (0, 700)],
        }
        for instance, points in points_by_instance.items():
            label = f'{{instance="{instance}",mountpoint="/",fstype="ext4"}}'
            metric = "node_filesystem_avail_bytes"
            for days_ago, value in points:
                timestamp = int(midnight - days_ago * 86400) * 1000
                lines.append(f"{metric}{label} {value} {timestamp}")
            lines.append(f"{metric}{label} {points[-1][1]} {now * 1000}")
        lines.append(
            'node_filesystem_size_bytes{instance="node",mountpoint="/",fstype="ext4"} '
            f"10000 {now * 1000}"
        )
        with httpx.Client(trust_env=False, timeout=30) as client:
            client.post(
                origin + "/api/v1/import/prometheus", content="\n".join(lines)
            ).raise_for_status()
            client.get(origin + "/internal/force_flush").raise_for_status()

            def query(name: str) -> list[dict[str, Any]]:
                result: list[dict[str, Any]] = client.get(
                    origin + "/api/v1/query",
                    params={"query": expressions[name], "time": now},
                ).json()["data"]["result"]
                return result

            days = query("metrics_book_disk_days_until_full")
            assert len(days) == 1 and days[0]["metric"] == {
                "instance": "node",
                "mountpoint": "/",
            }
            assert float(days[0]["value"][1]) == pytest.approx(7)
            assert float(
                query("metrics_book_disk_free_ratio")[0]["value"][1]
            ) == pytest.approx(0.07)
            for alert, metric in (
                (
                    "metrics_book_auth_failures",
                    'metrics_book_auth_failures_total{route="/sign-in"}',
                ),
                (
                    "metrics_book_denied_requests",
                    'metrics_book_audit_events_total{event="deny"}',
                ),
            ):
                series = "\n".join(
                    f"{metric} {value} {(now - 120 + index * 30) * 1000}"
                    for index, value in enumerate([0, 6, 0, 6, 6])
                )
                client.post(
                    origin + "/api/v1/import/prometheus", content=series
                ).raise_for_status()
                client.get(origin + "/internal/force_flush").raise_for_status()
                assert query(alert)


@pytest.mark.parametrize(
    "field",
    [
        "ALERT_RECEIVER",
        "ALERT_EMAIL_TO",
        "ALERT_EMAIL_FROM",
        "ALERT_EMAIL_SMARTHOST",
        "ALERT_EMAIL_USERNAME",
        "TRAEFIK_METRICS_URL",
    ],
)
def test_public_settings_refuse_native_expansion(state: Path, field: str) -> None:
    with pytest.raises(ProjectError) as error:
        render(state, state / "rendered", {field: "http://host/%{MONITORING_API_KEY}"})
    refusal = json.loads(str(error.value))
    assert refusal["code"] == "monitoring_public_expansion"
    assert refusal["field"] == field
    # Every field reports length, because credentials can appear without userinfo.
    assert refusal["value"] == len("http://host/%{MONITORING_API_KEY}")
    assert "http://host/%{MONITORING_API_KEY}" not in str(error.value)
    assert refusal["rule"] and refusal["suggestion"]


def test_telegram_is_refused_until_upstream_redacts(state: Path) -> None:
    with pytest.raises(ProjectError) as error:
        render(state, state / "rendered", {"ALERT_RECEIVER": "telegram"})
    refusal = json.loads(str(error.value))
    assert refusal["code"] == "monitoring_receiver_unsafe"
    assert refusal["field"] == "ALERT_RECEIVER" and refusal["value"] == len("telegram")
    assert "logs" in refusal["rule"]
    assert all(mode in refusal["suggestion"] for mode in ("email", "slack", "webhook"))
    render(state, state / "rendered", {})
    assert "telegram" not in (state / "rendered/alertmanager.yml").read_text()
    assert "TELEGRAM" not in (state / "rendered/alertmanager-entrypoint.sh").read_text()


EMAIL = {
    "ALERT_RECEIVER": "email",
    "ALERT_EMAIL_TO": "alerts@example.invalid",
    "ALERT_EMAIL_FROM": "metrics-book@example.invalid",
    "ALERT_EMAIL_SMARTHOST": "mail.example.invalid:587",
    "ALERT_EMAIL_USERNAME": "metrics-book",
}


@pytest.mark.parametrize("field", list(EMAIL)[1:])
@pytest.mark.parametrize("value", ["", "{{ .ExternalURL }}", "a\nb"])
def test_email_requires_literal_settings(state: Path, field: str, value: str) -> None:
    with pytest.raises(ProjectError) as error:
        render(state, state / "rendered", EMAIL | {field: value})
    refusal = json.loads(str(error.value))
    assert refusal["code"] == "monitoring_setting_invalid" and refusal["field"] == field
    assert refusal["value"] == len(value) and refusal["rule"]
    if value:
        assert value not in str(error.value)
    render(state, state / "rendered", EMAIL | {field: refusal["suggestion"]})


@pytest.mark.parametrize(
    "target",
    [
        "http://host/%24secret",
        "http://host/path with spaces",
        "http://host/\nmetrics",
        "http://host/${TOKEN}",
        "http://h{ost}/metrics",
        "http://host:bad/metrics",
        "http://[bad/metrics",
    ],
)
def test_traefik_target_has_only_literal_host_and_path(
    state: Path, target: str
) -> None:
    with pytest.raises(ProjectError):
        render(state, state / "rendered", {"TRAEFIK_METRICS_URL": target})


@pytest.mark.parametrize("change", ["extra", "mode"])
def test_check_compares_file_set_and_executable_mode(state: Path, change: str) -> None:
    destination = state / ".metrics_book/state/monitoring"
    if change != "clean":
        render(state, destination, {})
        if change == "extra":
            (destination / "rules_extra.yml").write_text("groups: []\n")
        else:
            (destination / "alertmanager-entrypoint.sh").chmod(0o644)
    result = subprocess.run(
        [
            sys.executable,
            str(HERE / "config.py"),
            "--project-root",
            str(state),
            "--destination",
            str(destination),
            "--check",
        ],
        capture_output=True,
        check=False,
    )
    assert result.returncode == 1, result.stderr
    repair = shlex.split(json.loads(result.stderr)["suggestion"])
    assert subprocess.run(repair, capture_output=True, check=False).returncode == 0
    assert (
        subprocess.run(
            [
                sys.executable,
                str(HERE / "config.py"),
                "--project-root",
                str(state),
                "--destination",
                str(destination),
                "--check",
            ],
            capture_output=True,
            check=False,
        ).returncode
        == 0
    )
    assert not (destination / "rules_extra.yml").exists()


def test_render_routes_the_host_core_handler_alert(state: Path) -> None:
    render(state, state / "rendered", {})
    alerts = yaml.safe_load((state / "rendered/alerts.yml").read_text())
    (rule,) = [
        rule
        for group in alerts["groups"]
        for rule in group["rules"]
        if rule.get("alert") == "metrics_book_host_core_handler_enabled"
    ]
    assert rule["expr"] == "metrics_book_host_core_handler == 1"
    assert rule["for"] == "2m"
    routing = yaml.safe_load((state / "rendered/alertmanager.yml").read_text())
    assert "routes" not in routing["route"]
    assert routing["route"]["receiver"] in {
        receiver["name"] for receiver in routing["receivers"]
    }


@pytest.mark.parametrize("firing", [True, False, None])
def test_every_static_alert_has_firing_and_quiet_series(
    state: Path,
    firing: bool | None,
    rules_engine: Callable[[Path], AbstractContextManager[tuple[str, str]]],
    evaluate: Callable[..., set[str]],
) -> None:
    now = int(time.time())
    # Each pair supplies numeric evidence for the actual, unmodified rule.
    cases = {
        "scrape_failed": ('up{job="gatus"}', "0,0,0", "1,1,1"),
        "container_restarted": (
            'metrics_book_container_start_time_seconds{service="api"}',
            "1,2,2",
            # A quiet container existed throughout the 15 minute window.
            ",".join(["1"] * 35),
        ),
        "host_inventory_stale": (
            "metrics_book_host_inventory_timestamp_seconds",
            "1,1,1",
            str(now),
        ),
        "host_core_handler_enabled": (
            "metrics_book_host_core_handler",
            "1,1,1",
            "0,0,0",
        ),
        # Its limit is 1000 bytes below; jobs at 99% of its own stays quiet.
        "container_memory_near_limit": (
            'metrics_book_container_memory_bytes{service="anfra"}',
            "950,950,950",
            "100,100,100",
        ),
        "container_oom_killed": (
            'metrics_book_container_oom_kills{service="jobs"}',
            "0,1,1",
            "2,2,2",
        ),
        # Sized from 8 CPUs, below.
        "host_sizing_drift": ("metrics_book_host_cpus", "16,16,16", "8,8,8"),
        "job_exit_failed": ('job_exit_code{job="chain"}', "1,1,1", "0,0,0"),
        "serving_catalog_missing": (
            "metrics_book_serving_catalog_missing",
            "1,1,1",
            "0,0,0",
        ),
        "warehouse_resource_warning": (
            'metrics_book_warehouse_resource_soft_limit{warehouse="bigquery",scope="overall"}',
            "1,1,1",
            "0,0,0",
        ),
        "queue_stale": (
            "metrics_book_queue_oldest_seconds",
            "601,601,601",
            "600,600,600",
        ),
        "anfra_process_down": (
            "metrics_book_anfra_processes_down",
            "1,1,1",
            "0,0,0",
        ),
        "disk_free_low": (
            'metrics_book_disk_free_ratio{instance="node",mountpoint="/"}',
            "0.05,0.05,0.05",
            "0.5,0.5,0.5",
        ),
        "disk_full_soon": (
            'metrics_book_disk_days_until_full{instance="node",mountpoint="/"}',
            "6,6,6",
            "8,8,8",
        ),
        "denied_requests": (
            'metrics_book_audit_events_total{event="deny"}',
            "0,6,12",
            "0,0,0",
        ),
        "auth_failures": (
            'metrics_book_auth_failures_total{route="/sign-in"}',
            "0,6,12",
            "0,0,0",
        ),
        "key_created": (
            'metrics_book_audit_events_total{event="key_created"}',
            "0,1,1",
            "0,0,0",
        ),
        "admin_action": (
            'metrics_book_audit_events_total{event="admin_action"}',
            "0,1,1",
            "0,0,0",
        ),
        "credential_expiring": (
            'metrics_book_credential_expiry_timestamp_seconds{account="test"}',
            str(now + 86400),
            str(now + 30 * 86400),
        ),
        "transform_freshness_failed": (
            'metrics_book_budget_failed{name="transform_freshness"}',
            "1,1,1",
            "0,0,0",
        ),
        "api_health_failed": (
            'gatus_results_endpoint_success{group="api",name="health"}',
            "0,0,0",
            "1,1,1",
        ),
    }
    expected = {"metrics_book_" + name for name in cases}
    declared = {
        rule["alert"]
        for group in yaml.safe_load((HERE / "alerts.yml").read_text())["groups"]
        for rule in group["rules"]
        if "alert" in rule
    }
    missing = {
        "metrics_book_" + name
        for name in (
            "host_inventory_missing",
            "disk_missing",
            "transform_freshness_missing",
            "api_health_missing",
        )
    }
    assert expected | missing == declared
    series = "\n".join(
        metric + " " + (bad if firing else good) for metric, bad, good in cases.values()
    )
    if firing is None:
        series = ""
    else:
        series += (
            '\nmetrics_book_disk_free_ratio{instance="node",mountpoint="/data"} 0.5'
            '\nmetrics_book_container_memory_limit_bytes{service="anfra"} 1000'
            '\nmetrics_book_container_memory_bytes{service="jobs"} 990'
            '\nmetrics_book_container_memory_limit_bytes{service="jobs"} 1000'
            "\nmetrics_book_host_sized_from_cpus 8"
            "\nmetrics_book_host_memory_bytes 34359738368"
            "\nmetrics_book_host_sized_from_memory_bytes 34355544064"
        )
    series += (
        '\nprocess_start_time_seconds{job="node"} 1'
        '\nup{job="node"} 1'
        '\njob_last_success_timestamp_seconds{job="chain"} 1'
    )
    series += (
        f'\njob_next_deadline_timestamp_seconds{{job="chain"}} {now + 3600}'
        f'\njob_schedule_observed_timestamp_seconds{{job="chain"}} {now}'
    )
    series += "\n" + maintenance_schedule_series(now)
    with rules_engine(state) as (database, origin):
        actual = evaluate(state, database, origin, series)
    assert actual == (missing if firing is None else expected if firing else set())


@pytest.mark.parametrize(
    ("apart", "fires"), [(256 * 2**20 + 1, True), (256 * 2**20, False)]
)
def test_host_sizing_drift_fires_on_memory_more_than_256_mib_apart(
    state: Path,
    apart: int,
    fires: bool,
    rules_engine: Callable[[Path], AbstractContextManager[tuple[str, str]]],
    evaluate: Callable[..., set[str]],
) -> None:
    host_memory = 32 * 2**30
    series = (
        'up{job="node"} 1\nprocess_start_time_seconds{job="node"} 1'
        '\njob_last_success_timestamp_seconds{job="chain"} 1'
        "\nmetrics_book_host_cpus 8\nmetrics_book_host_sized_from_cpus 8"
        f"\nmetrics_book_host_memory_bytes {host_memory}"
        f"\nmetrics_book_host_sized_from_memory_bytes {host_memory - apart}"
    )
    with rules_engine(state) as (database, origin):
        fired = evaluate(state, database, origin, series)
    assert ("metrics_book_host_sizing_drift" in fired) is fires


@pytest.mark.parametrize("overlay", [False, True])
def test_missing_required_series_and_overlay_disk_alert(
    state: Path,
    overlay: bool,
    rules_engine: Callable[[Path], AbstractContextManager[tuple[str, str]]],
    evaluate: Callable[..., set[str]],
) -> None:
    series = (
        'up{job="api"} 1,1,1\nprocess_start_time_seconds{job="node"} 1'
        '\nup{job="node"} 1'
        '\njob_last_success_timestamp_seconds{job="chain"} 1'
    )
    if overlay:
        label = '{instance="node",mountpoint="/",fstype="overlay"}'
        series += f"\nnode_filesystem_avail_bytes{label} 5,5,5"
        series += f"\nnode_filesystem_size_bytes{label} 100,100,100"
    with rules_engine(state) as (database, origin):
        fired = evaluate(state, database, origin, series)
        if overlay:
            expression = yaml.safe_load((state / "rendered/alerts.yml").read_text())[
                "groups"
            ][0]["rules"][0]["expr"]
            with httpx.Client(trust_env=False, timeout=30) as client:
                result = client.get(
                    origin + "/api/v1/query", params={"query": expression}
                ).json()["data"]["result"]
            assert len(result) == 1 and float(result[0]["value"][1]) == 0.05
    assert {
        "metrics_book_transform_freshness_missing",
        "metrics_book_disk_missing",
        "metrics_book_api_health_missing",
    } <= fired


class Exporter(BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        self.send_response(200)
        self.end_headers()
        self.wfile.write(
            b"traefik_requests_total 1\n"
            b"metrics_book_host_inventory_timestamp_seconds 9999999999\n"
        )

    def log_message(self, *_: object) -> None:
        return


def test_traefik_cannot_supply_host_inventory(
    state: Path,
    container: Callable[..., AbstractContextManager[str]],
    port: Callable[[str, int], str],
    wait_http: Callable[..., None],
    testkit_host_address: str,
) -> None:
    server = ThreadingHTTPServer((testkit_host_address, 0), Exporter)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        render(
            state,
            state / "rendered",
            {
                "TRAEFIK_METRICS_URL": f"http://host.docker.internal:{server.server_port}/metrics"
            },
        )
        path = state / "rendered/scrape.yml"
        config = yaml.safe_load(path.read_text())
        assert all(
            not job.get("honor_labels", False) for job in config["scrape_configs"]
        )
        config["global"]["scrape_interval"] = "1s"
        path.write_text(yaml.safe_dump(config))
        with container(
            "victoria_metrics",
            state / "rendered",
            "-storageDataPath=/tmp/data",
            "-promscrape.config=/config/scrape.yml",
            "-search.latencyOffset=0s",
            options=("-p", "127.0.0.1::8428", "-e", "MONITORING_API_KEY=synthetic"),
        ) as name:
            origin = port(name, 8428)
            wait_http(origin + "/health")
            with httpx.Client(trust_env=False, timeout=30) as client:
                deadline = time.monotonic() + 20
                while not client.get(
                    origin + "/api/v1/query", params={"query": "traefik_requests_total"}
                ).json()["data"]["result"]:
                    assert time.monotonic() < deadline
                    time.sleep(0.1)
                assert not client.get(
                    origin + "/api/v1/query",
                    params={"query": "metrics_book_host_inventory_timestamp_seconds"},
                ).json()["data"]["result"]
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


@pytest.mark.parametrize("json_output", [False, True])
@pytest.mark.parametrize("suffix", ["/metrics", "/%{TOKEN}"])
def test_url_refusals_redact_userinfo(
    state: Path, json_output: bool, suffix: str
) -> None:
    target = "http://synthetic-user:synthetic-password@host" + suffix
    with pytest.raises(ProjectError) as error:
        render(state, state / "rendered", {"TRAEFIK_METRICS_URL": target})
    # Public settings are project declarations, independent of the host shell.
    stack_path = state / "stack.yml"
    document = parse_yaml("stack.yml", stack_path.read_text())
    document["monitoring"] = {"traefik_metrics_url": target}
    stack_path.write_text(yaml.safe_dump(document, sort_keys=False))
    result = subprocess.run(
        [
            sys.executable,
            str(HERE / "config.py"),
            "--project-root",
            str(state),
            *(["--json"] if json_output else []),
        ],
        env={"PATH": os.defpath},
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 1
    assert "synthetic-password" not in result.stdout + result.stderr
    assert "synthetic-password" not in str(error.value)
    assert json.loads(str(error.value))["value"] == len(target)
    assert "synthetic-user" not in str(error.value)
    if json_output:
        assert (
            json.loads(result.stdout)["refusals"][0]["field"] == "TRAEFIK_METRICS_URL"
        )
        assert result.stderr == ""


@pytest.mark.parametrize("json_output", [False, True])
def test_check_requires_a_named_destination(state: Path, json_output: bool) -> None:
    render(state, state / ".metrics_book/state/monitoring", {})
    result = subprocess.run(
        [
            sys.executable,
            str(HERE / "config.py"),
            "--project-root",
            str(state),
            "--check",
            *(["--json"] if json_output else []),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 2
    refusal = (
        json.loads(result.stdout)["refusals"][0]
        if json_output
        else json.loads(result.stderr)
    )
    assert (
        refusal["code"] == "monitoring_destination_required"
        and refusal["field"] == "destination"
    )
    assert refusal["value"] is None and "--destination" in refusal["suggestion"]


def test_public_url_length_refuses_the_measured_size(state: Path) -> None:
    target = "http://host/" + "x" * 1_000_000
    with pytest.raises(ProjectError) as error:
        render(state, state / "rendered", {"TRAEFIK_METRICS_URL": target})
    refusal = json.loads(str(error.value))
    assert refusal["code"] == "monitoring_url_too_long" and refusal["value"] == len(
        target
    )
    assert "2048" in refusal["rule"] and len(str(error.value)) < 500


@contextmanager
def receiver_instance(
    state: Path,
    mode: str,
    secret: str,
    level: str = "default",
    runtime: str | None = None,
    both: bool = False,
) -> Iterator[str]:
    render(state, state / "rendered", {"ALERT_RECEIVER": mode})
    path = state / "rendered/alertmanager.yml"
    config = yaml.safe_load(path.read_text())
    config["route"]["group_wait"] = "0s"
    config["route"]["group_interval"] = "1s"
    path.write_text(yaml.safe_dump(config))
    if level == "debug":
        script = state / "rendered/alertmanager-entrypoint.sh"
        script.write_text(
            script.read_text().replace(
                "--cluster.listen-address=",
                "--cluster.listen-address= --log.level=debug",
            )
        )
        assert "--log.level=debug" in script.read_text()
    runtime = runtime or mode
    variable = {"slack": "ALERT_SLACK_WEBHOOK_URL", "webhook": "ALERT_WEBHOOK_URL"}[
        runtime
    ]
    configured = {"slack": "ALERT_SLACK_WEBHOOK_URL", "webhook": "ALERT_WEBHOOK_URL"}[
        mode
    ]
    extra = ("-e", configured + "=" + secret) if both else ()
    with container(
        "alertmanager",
        state / "rendered",
        options=(
            "--tmpfs=/run/private:rw,uid=65534,gid=65534,mode=0700",
            "--entrypoint=/config/alertmanager-entrypoint.sh",
            "-e",
            variable + "=" + secret,
            "-e",
            "ALERT_RECEIVER=" + runtime,
            *extra,
            "-p",
            "127.0.0.1::9093",
        ),
    ) as name:
        yield name


@pytest.mark.parametrize("mode", ["slack", "webhook"])
@pytest.mark.parametrize("case", ["unreachable", "dns", "malformed"])
def test_native_url_failures_redact_paths(
    state: Path,
    mode: str,
    case: str,
    docker: Callable[..., str],
    port: Callable[[str, int], str],
    wait_http: Callable[..., None],
    receiver_instance: Callable[..., AbstractContextManager[str]],
) -> None:
    marker = "synthetic-private-path"
    target = {
        "unreachable": "http://host.docker.internal:1/",
        "dns": "https://absent.invalid/",
        "malformed": "https://hooks.example.com/%zz/",
    }[case] + marker
    with receiver_instance(state, mode, target, "debug") as name:
        origin = port(name, 9093)
        wait_http(origin + "/-/ready", name)
        with httpx.Client(trust_env=False, timeout=30) as client:
            client.post(
                origin + "/api/v2/alerts", json=[{"labels": {"alertname": "synthetic"}}]
            ).raise_for_status()
        deadline = time.monotonic() + 20
        while "Notify attempt failed" not in (logs := docker("logs", name)):
            assert time.monotonic() < deadline
            time.sleep(0.1)
        assert all(marker not in line for line in logs.splitlines())


@pytest.mark.parametrize("mode", ["slack", "webhook"])
def test_receiver_echo_is_a_known_log_residual(
    state: Path,
    mode: str,
    docker: Callable[..., str],
    port: Callable[[str, int], str],
    wait_http: Callable[..., None],
    receiver_instance: Callable[..., AbstractContextManager[str]],
    testkit_host_address: str,
) -> None:
    server = DeliveryServer((testkit_host_address, 0), Receiver)
    server.fail_delivery, server.echo_path, server.received = True, True, []
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    marker = "synthetic-echoed-private-path"
    try:
        with receiver_instance(
            state,
            mode,
            f"http://host.docker.internal:{server.server_port}/{marker}",
            "debug",
        ) as name:
            origin = port(name, 9093)
            wait_http(origin + "/-/ready", name)
            with httpx.Client(trust_env=False, timeout=30) as client:
                client.post(
                    origin + "/api/v2/alerts",
                    json=[{"labels": {"alertname": "synthetic"}}],
                ).raise_for_status()
            deadline = time.monotonic() + 20
            while "Notify attempt failed" not in (logs := docker("logs", name)):
                assert time.monotonic() < deadline
                time.sleep(0.1)
            assert marker in logs, (
                "upstream echo redaction changed; revisit the residual decision"
            )
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def test_first_boot_transients_and_never_transformed_are_quiet(
    state: Path,
    rules_engine: Callable[[Path], AbstractContextManager[tuple[str, str]]],
    evaluate: Callable[..., set[str]],
) -> None:
    from metrics_book.perf.format import format_rules

    (state / "perf").mkdir()
    (state / "perf/budgets.yml").write_text(
        "format: 1\nbudgets:\n  - name: first_transform\n"
        "    measure: transform_wall_ms\n    maximum: 300000\n"
    )
    format_rules(state, write=True)
    render(state, state / "rendered", {})
    event_alerts = {
        "metrics_book_" + name
        for name in ("denied_requests", "auth_failures", "key_created", "admin_action")
    }
    for name in ("alerts.yml", "rules.yml"):
        for group in yaml.safe_load((state / "rendered" / name).read_text())["groups"]:
            for rule in group["rules"]:
                if "alert" in rule:
                    expected = (
                        None
                        if "absent(" in rule["expr"] or rule["alert"] in event_alerts
                        else "2m"
                    )
                    assert rule.get("for") == expected, rule
    boot = int(time.time()) // 30 * 30 - 240
    soon, later = boot + 86400, boot + 30 * 86400
    series = f"""process_start_time_seconds{{job="node"}} 1,1,1
up{{job="node"}} 1,1,1
up{{job="api"}} 0,0,1
metrics_book_container_start_time_seconds{{service="api"}} 1,1,1
metrics_book_host_inventory_timestamp_seconds 1,1,{boot + 60}
job_exit_code{{job="chain"}} 1,1,0
metrics_book_queue_oldest_seconds 601,601,0
gatus_results_endpoint_success{{group="api",name="health"}} 0,0,1
job_next_deadline_timestamp_seconds{{job="chain"}} 1,1,{boot + 3600}
job_schedule_observed_timestamp_seconds{{job="chain"}} 1,1,{boot + 60}
metrics_book_disk_days_until_full{{instance="node",mountpoint="/"}} 6,6,8
metrics_book_credential_expiry_timestamp_seconds{{account="test"}} {soon},{soon},{later}
metrics_book_budget_failed{{name="transform_freshness"}} 1,1,1
metrics_book_budget_evidence{{name="first_transform",state="missing"}} 1,1,1"""
    for job in ("backup", "restore_test", "retention", "anonymous_prune"):
        series += (
            f'\njob_next_deadline_timestamp_seconds{{job="{job}"}} 1,1,{boot + 3600}'
            f'\njob_schedule_observed_timestamp_seconds{{job="{job}"}} 1,1,{boot + 60}'
        )
    for mount in ("/", "/data"):
        label = f'{{instance="node",mountpoint="{mount}",fstype="overlay"}}'
        series += f"\nnode_filesystem_avail_bytes{label} 5,5,50"
        series += f"\nnode_filesystem_size_bytes{label} 100,100,100"
    # Maintenance defaults are monitored too, so quiet evidence includes them.
    for job in ("backup", "retention", "restore_test", "anonymous_prune"):
        series += (
            f'\njob_next_deadline_timestamp_seconds{{job="{job}"}} '
            f"{boot + 3600},{boot + 3600},{boot + 3600}"
            f'\njob_schedule_observed_timestamp_seconds{{job="{job}"}} '
            f"{boot + 60},{boot + 60},{boot + 60}"
        )
    with rules_engine(state) as (database, origin):
        assert not evaluate(state, database, origin, series, history=True)


@pytest.mark.parametrize("missing_mount", ["/", "/data"])
def test_each_required_disk_mount_is_independent(
    state: Path,
    missing_mount: str,
    rules_engine: Callable[[Path], AbstractContextManager[tuple[str, str]]],
    evaluate: Callable[..., set[str]],
) -> None:
    present = "/data" if missing_mount == "/" else "/"
    with rules_engine(state) as (database, origin):
        fired = evaluate(
            state,
            database,
            origin,
            'process_start_time_seconds{job="node"} 1\nup{job="node"} 1\n'
            f'metrics_book_disk_free_ratio{{instance="node",mountpoint="{present}"}}'
            " 0.5",
        )
    assert "metrics_book_disk_missing" in fired


def test_workers_never_share_a_name_or_the_rules_database(
    state: Path,
    monkeypatch: pytest.MonkeyPatch,
    rules_engine: Callable[[Path], AbstractContextManager[tuple[str, str]]],
) -> None:
    for worker in ("gw0", "gw1"):
        monkeypatch.setenv("PYTEST_XDIST_WORKER", worker)
        assert scoped_name("probe").startswith(f"mb-{CHECKOUT}-{worker}-probe-")
    monkeypatch.undo()
    with rules_engine(state) as (database, origin):
        assert database.startswith(f"mb-{CHECKOUT}-{worker_id()}-")
        with httpx.Client(trust_env=False, timeout=30) as client:
            client.post(
                origin + "/api/v1/import/prometheus",
                content=f"leftover_fixture 1 {(int(time.time()) - 60) * 1000}",
            ).raise_for_status()
            client.get(origin + "/internal/force_flush").raise_for_status()
            assert client.get(
                origin + "/api/v1/query", params={"query": "leftover_fixture"}
            ).json()["data"]["result"]
    with (
        rules_engine(state) as (_, origin),
        httpx.Client(trust_env=False, timeout=30) as client,
    ):
        assert not client.get(
            origin + "/api/v1/query", params={"query": "leftover_fixture"}
        ).json()["data"]["result"]


def test_native_node_exporter_observes_the_root_filesystem(
    state: Path,
    container: Callable[..., AbstractContextManager[str]],
    port: Callable[[str, int], str],
    wait_http: Callable[..., None],
) -> None:
    render(state, state / "rendered", {})
    textfiles = state / "textfiles"
    textfiles.mkdir()
    (textfiles / "inventory.prom").write_text(
        "metrics_book_host_inventory_timestamp_seconds 1\n"
    )
    (state / "filesystem").mkdir()
    with container(
        "node_exporter",
        state / "rendered",
        *yaml.safe_load((ROOT / "stack/compose.yml").read_text())["services"][
            "node_exporter"
        ]["command"],
        options=(
            "-v",
            f"{state / 'filesystem'}:/data:ro",
            "-v",
            f"{textfiles}:/textfiles:ro",
            "-p",
            "127.0.0.1::9100",
        ),
    ) as name:
        origin = port(name, 9100)
        wait_http(origin + "/metrics", name)
        with httpx.Client(trust_env=False, timeout=30) as client:
            metrics = client.get(origin + "/metrics").text
        roots = [
            line
            for line in metrics.splitlines()
            if line.startswith("node_filesystem_size_bytes{")
            and 'mountpoint="/"' in line
        ]
        assert roots and all(float(line.rsplit(" ", 1)[1]) > 0 for line in roots)
        assert "process_start_time_seconds " in metrics
        assert "metrics_book_host_inventory_timestamp_seconds 1\n" in metrics


def test_transform_success_survives_a_quiet_runner(
    state: Path,
    rules_engine: Callable[[Path], AbstractContextManager[tuple[str, str]]],
    evaluate: Callable[..., set[str]],
) -> None:
    with rules_engine(state) as (database, origin):
        yesterday = int(time.time()) - 86400
        with httpx.Client(trust_env=False, timeout=30) as client:
            client.post(
                origin + "/api/v1/import/prometheus",
                content='job_last_success_timestamp_seconds{job="chain"} '
                f"{yesterday} {yesterday * 1000}",
            ).raise_for_status()
        fired = evaluate(
            state,
            database,
            origin,
            'process_start_time_seconds{job="node"} 1\nup{job="node"} 1\n'
            'metrics_book_budget_failed{name="transform_freshness"} 1,1,1',
        )
    assert "metrics_book_transform_freshness_failed" in fired
