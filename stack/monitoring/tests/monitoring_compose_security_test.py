import base64
import hashlib
import importlib.util
import io
import json
import os
import re
import runpy
import shutil
import subprocess
import tarfile
import tempfile
import threading
import time
from collections.abc import Callable, Generator, Iterator
from contextlib import closing
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest
import testkit
import yaml
from test_monitoring_config import scoped_name, worker_id

from metrics_book.monitoring_config import differing_files, monitoring_content
from metrics_book.project import load_project

ROOT = Path(__file__).resolve().parents[3]
COMPOSE = ROOT / "stack/compose.yml"
MONITORING = COMPOSE.parent / "monitoring"
AUTHORIZATION = (
    "Basic " + base64.b64encode(b"metrics_book:synthetic-monitoring-password").decode()
)
LIMITS = {
    "victoriametrics": 128,
    "vmalert": 48,
    "alertmanager": 48,
    "node_exporter": 32,
    "postgres_exporter": 32,
    "gatus": 64,
}
# The live stack runs with short timings so the delivery proof takes seconds.
# The production values (30 s scrape, 30 s evaluation of alerts.yml, 2 m
# holds, 30 s group_wait, a 120 s boot grace) are asserted on the fresh render
# below; rules.yml names no interval, so production evaluates it at vmalert's
# 1 m default. test_monitoring_config replays the rendered production rules in
# simulated time, short outages included. Only this test writes these values: the
# shipped config check flags every file they change.
SHORT_TIMINGS = {
    "scrape.yml": (("scrape_interval: 30s", "scrape_interval: 5s"),),
    "alerts.yml": (
        ("interval: 30s", "interval: 5s"),
        ("for: 2m", "for: 20s"),
        # The missing-schedule alerts' boot grace after the first node scrape.
        ("[31d])) > 120)", "[31d])) > 20)"),
    ),
    "rules.yml": (("for: 2m", "for: 20s"),),
    "alertmanager.yml": (("group_wait: 30s", "group_wait: 1s"),),
}
HEALTH = {
    "victoriametrics": ("/usr/bin/wget", "8428/health"),
    "vmalert": ("/usr/bin/wget", "8880/health"),
    "alertmanager": ("/bin/wget", "9093/-/healthy"),
    "node_exporter": ("/bin/wget", "9100/metrics"),
    "postgres_exporter": ("/bin/wget", "9187/metrics"),
}


def synthetic_environment() -> dict[str, str]:
    return (
        {
            key: value
            for key, value in os.environ.items()
            if key in {"PATH", "HOME"} or key.startswith("DOCKER_")
        }
        | {
            f"MB_{name}_IMAGE": f"test-{name.lower()}:synthetic"
            for name in ("API", "JOBS", "ANFRA", "CERBOS")
        }
        | {
            "VICTORIAMETRICS_PASSWORD": "synthetic-monitoring-password",
            "VICTORIAMETRICS_ADMIN_KEY": "synthetic-admin-key",
        }
    )


def docker(*arguments: str, environ: dict[str, str] | None = None) -> str:
    result = subprocess.run(
        ["docker", *arguments],
        env=synthetic_environment() if environ is None else environ,
        capture_output=True,
        text=True,
        timeout=120,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    return result.stdout


def configuration() -> dict[str, Any]:
    result: dict[str, Any] = json.loads(
        docker(
            "compose",
            "--env-file",
            "/dev/null",
            "-f",
            str(COMPOSE),
            "--profile",
            "restarts_only",
            "config",
            "--format",
            "json",
        )
    )
    return result


def test_fresh_project_has_private_ignored_backup_directory(
    tmp_path: Path, subprocess: ModuleType
) -> None:
    project = load_project(testkit.project(tmp_path / "fresh_backup", "fresh_backup"))
    directory = project.root / "backups"
    name = scoped_name("backup")
    pin = json.loads((MONITORING / "pins.json").read_text())["images"][
        "victoria_metrics"
    ]
    result = subprocess.run(
        [
            "docker",
            "run",
            "--rm",
            "--name",
            name,
            "--read-only",
            "--user",
            "1000:1000",
            "--mount",
            f"type=bind,source={directory},target=/backup",
            "--entrypoint",
            "/bin/sh",
            pin["candidate"] + "@" + pin["index"],
            "-ec",
            "test -d /backup",
        ],
        capture_output=True,
        text=True,
        env=synthetic_environment(),
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert directory.stat().st_mode & 0o777 == 0o700
    assert (
        subprocess.run(
            [
                "git",
                "-C",
                str(project.root),
                "check-ignore",
                "--quiet",
                "backups/synthetic",
            ],
            check=False,
        ).returncode
        == 0
    )


SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin"


def prepare_store_refusal(
    tmp_path: Path, container: str, run: ModuleType, path: str = SYSTEM_PATH
) -> dict[str, Any]:
    script = tmp_path / "prepare_store.py"
    script.write_bytes((MONITORING / "prepare_store.py").read_bytes())
    (tmp_path / "json.py").write_text('raise RuntimeError("planted module imported")\n')
    python = shutil.which("python3", path=SYSTEM_PATH)
    assert python is not None
    result = run.run(
        [python, "-I", str(script), container, "gatus"],
        capture_output=True,
        text=True,
        env=synthetic_environment() | {"PATH": path},
        check=False,
    )
    assert result.returncode == 1
    document = json.loads(result.stdout)
    assert document["ok"] is False
    (refusal,) = document["refusals"]
    assert set(refusal) == {"code", "field", "value", "rule", "suggestion"}
    assert refusal["code"].startswith("monitoring_store_")
    assert refusal["field"] and refusal["suggestion"]
    assert "Traceback" not in result.stderr
    return dict(refusal)


def test_prepare_store_refuses_an_invalid_container_before_docker(
    tmp_path: Path,
) -> None:
    refusal = prepare_store_refusal(tmp_path, "invalid", subprocess)
    assert refusal["code"] == "monitoring_store_container_invalid"
    assert refusal["value"] == "invalid"


def test_prepare_store_refuses_a_missing_container_at_the_daemon(
    tmp_path: Path, subprocess: ModuleType
) -> None:
    # The system PATH alone may miss the Docker CLI (Docker Desktop puts it in
    # /usr/local/bin); without it this case would prove the no-command path.
    docker = shutil.which("docker")
    assert docker is not None
    path = f"{SYSTEM_PATH}:{Path(docker).parent}"
    refusal = prepare_store_refusal(tmp_path, "0" * 64, subprocess, path)
    assert refusal["code"] == "monitoring_store_copy_failed"


def test_prepare_store_refuses_without_a_docker_command(tmp_path: Path) -> None:
    # No Docker CLI on PATH: the refusal names Docker, not a missing container.
    empty = tmp_path / "bin"
    empty.mkdir()
    refusal = prepare_store_refusal(tmp_path, "0" * 64, subprocess, str(empty))
    assert refusal["code"] == "monitoring_store_docker_unavailable"


def test_profile_contains_only_pinned_hardened_upstream_services() -> None:
    config = configuration()
    services = config["services"]
    selected = {
        name
        for name, service in services.items()
        if service.get("profiles") == ["restarts_only"]
    }
    assert selected == set(LIMITS)
    assert len(selected) == 6
    pins = json.loads((MONITORING / "pins.json").read_text())
    assert pins["cadvisor"]["mode"] == "restarts_only"
    assert "cadvisor" not in services
    cpu_total = 0.0
    monitor_volumes = set()
    for name in selected:
        service = services[name]
        pin = pins["images"]["victoria_metrics" if name == "victoriametrics" else name]
        assert service["image"] == pin["candidate"] + "@" + pin["index"]
        assert "build" not in service
        assert re.fullmatch(r"[1-9][0-9]*:[1-9][0-9]*", service["user"])
        assert service["read_only"] is True
        assert service["cap_drop"] == ["ALL"]
        assert not service.get("cap_add")
        assert service["security_opt"] == ["no-new-privileges:true"]
        assert service["restart"] == "unless-stopped"
        limits = service["deploy"]["resources"]["limits"]
        assert int(limits["memory"]) == LIMITS[name] * 1024**2
        assert float(limits["cpus"]) > 0
        cpu_total += float(limits["cpus"])
        networks = {"monitoring"}
        if name in {"victoriametrics", "gatus"}:
            networks.add("monitoring_ingest")
        if name == "postgres_exporter":
            networks.add("app")
        if name == "alertmanager":
            networks.add("monitoring_egress")
        assert set(service["networks"]) == networks
        forbidden = {
            "ports",
            "devices",
            "privileged",
            "pid",
            "network_mode",
            "ipc",
            "volumes_from",
            "uts",
            "userns_mode",
            "env_file",
        }
        assert not forbidden & service.keys()
        for mount in service.get("volumes", []):
            assert mount["source"] not in {"/", "/var/lib/docker", "/sys/fs/cgroup"}
            assert "docker.sock" not in str(mount)
            if mount["type"] == "bind":
                assert mount["read_only"] is True
                assert mount["bind"]["create_host_path"] is False
            else:
                monitor_volumes.add(mount["source"])
        if name == "gatus":
            assert service.get("healthcheck") == {"disable": True}
        else:
            wget, endpoint = HEALTH[name]
            assert service["healthcheck"]["test"] == [
                "CMD",
                "/bin/sh",
                "-ec",
                f"{wget} -q -O /dev/null http://127.0.0.1:{endpoint}",
            ]
    assert sum(LIMITS.values()) == 352
    assert cpu_total <= 2
    assert config["networks"]["monitoring"]["internal"] is True
    assert not config["networks"]["monitoring_egress"].get("internal", False)
    assert {
        name
        for name, service in services.items()
        if "monitoring_egress" in service["networks"]
    } == {"alertmanager"}
    assert set(services["jobs"]["networks"]) == {
        "data",
        "egress",
        "monitoring_ingest",
        "report_preview",
    }
    assert {
        name
        for name, service in services.items()
        if "monitoring_ingest" in service["networks"]
    } == {"jobs", "victoriametrics", "gatus"}
    for name in ("api", "jobs"):
        assert not monitor_volumes & {
            mount["source"] for mount in services[name]["volumes"]
        }
    assert services["victoriametrics"]["environment"] == {
        "MONITORING_API_KEY": None,
        "httpAuth_password": "synthetic-monitoring-password",
        **{
            name: "synthetic-admin-key"
            for name in (
                "snapshotAuthKey",
                "forceMergeAuthKey",
                "forceFlushAuthKey",
                "search_resetCacheAuthKey",
                "reloadAuthKey",
                "pprofAuthKey",
                "flagsAuthKey",
                "configAuthKey",
                "deleteAuthKey",
            )
        },
    }
    for name, service in services.items():
        if name != "victoriametrics":
            assert "synthetic-admin-key" not in service.get("environment", {}).values()
            assert not any(
                "AuthKey" in key or "ADMIN_KEY" in key
                for key in service.get("environment", {})
            )
    assert {"-storage.maxHourlySeries=10000", "-storage.maxDailySeries=20000"} <= set(
        services["victoriametrics"]["command"]
    )
    assert services["vmalert"]["environment"] == {
        prefix + "_basicAuth_password": "synthetic-monitoring-password"
        for prefix in ("datasource", "remoteWrite", "remoteRead")
    }
    assert services["node_exporter"].get("environment", {}) == {}
    assert {"-envflag.enable", "-httpAuth.username=metrics_book"} <= set(
        services["victoriametrics"]["command"]
    )
    assert "/alertmanager:size=16m" in services["alertmanager"]["tmpfs"]
    assert (
        "/run/private:size=1m,uid=65534,gid=65534,mode=0700"
        in services["alertmanager"]["tmpfs"]
    )
    assert services["gatus"]["environment"] == {
        "GATUS_TOKEN": None,
        "GATUS_CONFIG_PATH": "/config/gatus.yml",
    }
    assert services["postgres_exporter"]["environment"] == {"DATA_SOURCE_NAME": None}
    assert set(services["alertmanager"]["environment"]) == {
        "ALERT_RECEIVER",
        "ALERT_SMTP_PASSWORD",
        "ALERT_SLACK_WEBHOOK_URL",
        "ALERT_WEBHOOK_URL",
    }
    node = services["node_exporter"]
    assert (
        r"--collector.filesystem.mount-points-include=^(/|/data)\z" in node["command"]
    )
    assert not any("rootfs" in argument for argument in node["command"])
    assert {mount["target"] for mount in node["volumes"]} == {"/textfiles", "/data"}
    assert "--collector.textfile.directory=/textfiles" in node["command"]
    assert (
        "shared_preload_libraries=pg_stat_statements" in services["postgres"]["command"]
    )
    assert services["jobs"]["environment"]["BACKUP_URI"] == "file:///data/backups"
    assert (
        services["jobs"]["environment"]["VICTORIAMETRICS_URL"]
        == "http://victoriametrics:8428"
    )
    assert services["jobs"]["environment"]["GATUS_URL"] == "http://gatus:8080"
    assert "GATUS_TOKEN" in services["jobs"]["environment"]
    assert any(
        mount["target"] == "/data/backups" for mount in services["jobs"]["volumes"]
    )


type NativeQuery = Callable[[str], list[dict[str, Any]]]
type NativeMonitoring = tuple[
    dict[str, list[dict[str, Any]]], Callable[[], NativeQuery]
]


@pytest.fixture(scope="module")
def native_monitoring(
    docker_engine: None, testkit_host_address: str
) -> Iterator[NativeMonitoring]:
    # Closing the suspended probe tears down only this module's private stack.
    with closing(native_monitoring_checks(testkit_host_address)) as checks:
        query = next(checks)
        # Retain boot evidence before the delivery test intentionally stops Gatus.
        boot = {
            "gatus": query('up{job="gatus"} == 1'),
            "persisted": query("metrics_book_fixture_persisted"),
        }
        yield boot, lambda: next(checks)


@pytest.mark.xdist_group("native_monitoring")
def test_native_images_serve_health_and_gatus_is_scraped(
    native_monitoring: NativeMonitoring,
) -> None:
    boot, _ = native_monitoring
    assert boot["gatus"]
    assert boot["persisted"][0]["value"][1] == "1"


@pytest.mark.xdist_group("native_monitoring")
def test_native_flood_and_alert_delivery(native_monitoring: NativeMonitoring) -> None:
    _, check_delivery = native_monitoring
    check_delivery()


def native_monitoring_checks(host_address: str) -> Generator[NativeQuery]:
    """host_address: where the alert receiver binds, testkit_host_address."""
    config = configuration()
    assert set(LIMITS) <= config["services"].keys()
    state = ROOT / ".metrics_book/state"
    state.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(
        prefix=f"{ROOT.name}-{worker_id()}-", dir=state
    ) as directory:
        work = Path(directory)
        spec = importlib.util.spec_from_file_location(
            "monitoring_config", MONITORING / "config.py"
        )
        assert spec is not None and spec.loader is not None
        renderer = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(renderer)
        renderer.render_monitoring(ROOT, work / "config", {})
        shipped = monitoring_content(ROOT, {}, templates=MONITORING)
        assert differing_files(ROOT, work / "config", shipped) == []
        for name, replacements in SHORT_TIMINGS.items():
            text = (work / "config" / name).read_text()
            for production, short in replacements:
                assert production in text, (name, production)
                assert short not in text, (name, short)
                text = text.replace(production, short)
            (work / "config" / name).write_text(text)
        assert sorted(differing_files(ROOT, work / "config", shipped)) == sorted(
            SHORT_TIMINGS
        )
        assert yaml.safe_load((work / "config/gatus.yml").read_text())["storage"] == {
            "type": "sqlite",
            "path": "/data/store/gatus.db",
        }
        services = config["services"]
        runtime = {name: services[name] for name in (*LIMITS, "postgres", "jobs")}
        # rules.yml groups name no interval and take vmalert's default.
        assert not any(
            argument.startswith("-evaluationInterval")
            for argument in runtime["vmalert"]["command"]
        )
        assert not any(
            "evaluationinterval" in name.lower()
            for name in runtime["vmalert"].get("environment") or {}
        )
        runtime["vmalert"]["command"].append("-evaluationInterval=5s")
        source = yaml.safe_load(COMPOSE.read_text())["services"]
        for name, service in runtime.items():
            # Preserve production's declared limits in this reduced runtime.
            if "ulimits" in source[name]:
                service["ulimits"] = source[name]["ulimits"]
            service.pop("profiles", None)
            service["restart"] = "no"
            for mount in service.get("volumes", []):
                if mount["type"] == "bind" and "/config/" in mount["target"]:
                    mount["source"] = str(work / "config" / Path(mount["target"]).name)
        for target in ("textfiles", "filesystem"):
            (work / target).mkdir()
        for mount in runtime["node_exporter"]["volumes"]:
            mount["source"] = str(
                work
                / ("textfiles" if mount["target"] == "/textfiles" else "filesystem")
            )
        postgres = runtime["postgres"]
        postgres["environment"] = {
            name: "synthetic-password" for name in postgres["environment"]
        }
        runtime["postgres_exporter"]["environment"]["DATA_SOURCE_NAME"] = (
            "postgresql://postgres_exporter:synthetic-password@postgres:5432/metrics_book?sslmode=disable"
        )
        runtime["victoriametrics"]["environment"]["MONITORING_API_KEY"] = (
            "synthetic-key"
        )
        runtime["gatus"]["environment"]["GATUS_TOKEN"] = "synthetic-heartbeat"
        jobs_image = testkit.core_image("jobs")
        built = subprocess.run(
            ["docker", "image", "inspect", jobs_image],
            check=False,
            capture_output=True,
            text=True,
        )
        assert built.returncode == 0, built.stderr
        # This probe runs no worker or serving bootstrap, but still needs Postgres.
        runtime["jobs"].update(
            image=jobs_image,
            entrypoint=["python", "-c", "import time; time.sleep(1800)"],
            command=[],
            volumes=[
                {
                    "type": "bind",
                    "source": str(ROOT / "apps/api/drizzle"),
                    "target": "/fixture/migrations",
                    "read_only": True,
                }
            ],
            environment={},
            depends_on={"postgres": services["jobs"]["depends_on"]["postgres"]},
        )
        watching = threading.Event()
        deliveries: list[tuple[float, dict[str, Any]]] = []

        class Receiver(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                deliveries.append(
                    (
                        time.monotonic(),
                        json.loads(
                            self.rfile.read(int(self.headers["Content-Length"]))
                        ),
                    )
                )
                self.send_response(200)
                self.end_headers()

            def log_message(self, format: str, *args: object) -> None:
                return

        receiver = ThreadingHTTPServer((host_address, 0), Receiver)
        listener = threading.Thread(target=receiver.serve_forever, daemon=True)
        listener.start()
        # A Linux engine names no host.docker.internal; Docker Desktop does.
        runtime["alertmanager"]["extra_hosts"] = ["host.docker.internal:host-gateway"]
        runtime["alertmanager"]["environment"] = {
            "ALERT_RECEIVER": "webhook",
            "ALERT_WEBHOOK_URL": f"http://host.docker.internal:{receiver.server_port}/synthetic",
        }
        project = scoped_name("native")
        # Match the dev overlay's private /28s instead of Docker's small pool.
        subnet = int(hashlib.sha256(project.encode()).hexdigest()[:4], 16)
        for index, network in enumerate(config["networks"].values()):
            network["ipam"] = {
                "config": [
                    {"subnet": f"10.{subnet // 256}.{subnet % 256}.{index * 16}/28"}
                ]
            }
        for section in ("networks", "volumes"):
            for name, resource in config[section].items():
                resource["name"] = project + "_" + name
        path = work / "compose.json"
        path.write_text(
            json.dumps(
                {
                    "services": runtime,
                    "networks": config["networks"],
                    "volumes": config["volumes"],
                }
            )
        )
        argv = ("compose", "--env-file", "/dev/null", "-p", project, "-f", str(path))

        def fetch(url: str, *options: str) -> str:
            return docker(
                *argv,
                "exec",
                "-T",
                "victoriametrics",
                "/usr/bin/wget",
                "-qO-",
                "--header=Authorization: " + AUTHORIZATION,
                *options,
                url,
            )

        def query(expression: str) -> list[dict[str, Any]]:
            from urllib.parse import quote

            result = json.loads(
                fetch("http://127.0.0.1:8428/api/v1/query?query=" + quote(expression))
            )
            observations: list[dict[str, Any]] = result["data"]["result"]
            return observations

        measurements: dict[str, object] = {}
        started = time.monotonic()
        try:
            docker(*argv, "config", "-q")
            docker(*argv, "create")
            prepare_store = runpy.run_path(str(MONITORING / "prepare_store.py"))[
                "prepare_store"
            ]
            for name in ("victoriametrics", "gatus"):
                identifier = docker(*argv, "ps", "--all", "--quiet", name).strip()
                prepare_store(identifier, name, synthetic_environment())
            try:
                docker(*argv, "up", "-d", "--wait", "--wait-timeout", "90")
            except AssertionError as error:
                raise AssertionError(
                    str(error) + docker(*argv, "logs", "--no-color", "--tail", "30")
                ) from error
            password_statements = int(
                docker(
                    *argv,
                    "exec",
                    "-T",
                    "postgres",
                    "psql",
                    "-U",
                    "postgres",
                    "-d",
                    "metrics_book",
                    "-Atc",
                    "select count(*) from public.pg_stat_statements "
                    "where query ilike '%password%'",
                )
            )
            (state / "first-start-password-statements.json").write_text(
                json.dumps({"count": password_statements})
            )
            assert password_statements == 0
            identifier = docker(*argv, "ps", "--quiet", "alertmanager").strip()
            mounts = json.loads(
                docker("inspect", "--format", "{{json .Mounts}}", identifier)
            )
            assert all(mount["Type"] != "volume" for mount in mounts)
            probe = """
import base64, json, os, socket, urllib.error, urllib.request
os.environ.clear()
assert os.getuid() == 1000
blocked = []
for host, port in (
    ("alertmanager", 9093), ("vmalert", 8880), ("node_exporter", 9100),
    ("postgres_exporter", 9187), ("api", 3000),
):
    try:
        socket.getaddrinfo(host, port)
    except socket.gaierror:
        blocked.append(host)
    else:
        raise AssertionError(host + " resolved from jobs")
    try:
        socket.create_connection((host, port), timeout=2)
    except OSError:
        pass
    else:
        raise AssertionError(host + " connected from jobs")
for path in (
    "/api/v1/import/prometheus", "/api/v1/admin/tsdb/delete_series?match[]=up",
    "/api/v1/query?query=up", "/targets", "/target_response?id=synthetic",
):
    body = b"up 1\\n" if "import/" in path or "delete_series" in path else None
    request = urllib.request.Request("http://victoriametrics:8428" + path, data=body)
    try:
        urllib.request.urlopen(request, timeout=5)
    except urllib.error.HTTPError as error:
        assert error.code == 401, (path, error.code)
    else:
        raise AssertionError(path + " accepted no credential")
credentials = base64.b64encode(b"metrics_book:synthetic-monitoring-password")
request = urllib.request.Request(
    "http://victoriametrics:8428/api/v1/admin/tsdb/delete_series?match[]=up",
    data=b"", headers={"Authorization": "Basic " + credentials.decode()},
)
try:
    urllib.request.urlopen(request, timeout=5)
except urllib.error.HTTPError as error:
    assert error.code == 401
else:
    raise AssertionError("push credential deleted history")
print(json.dumps(blocked))
"""
            assert (
                len(
                    json.loads(
                        docker(
                            *argv,
                            "exec",
                            "-T",
                            "--user",
                            "1000:1000",
                            "jobs",
                            "python",
                            "-c",
                            probe,
                        )
                    )
                )
                == 5
            )
            admin_probe = """
import base64, json, urllib.error, urllib.request
headers = {"Authorization": "Basic " + base64.b64encode(
    b"metrics_book:synthetic-monitoring-password").decode()}
paths = (
    ("/snapshot/create", 200), ("/snapshot/delete_all", 200),
    ("/api/v1/admin/tsdb/snapshot", 200),
    ("/internal/force_merge", 200), ("/internal/force_flush", 200),
    ("/internal/resetRollupResultCache", 200), ("/-/reload", 200),
    ("/debug/pprof/", 200), ("/debug/pprof/cmdline", 200),
    ("/debug/pprof/heap", 200), ("/debug/pprof/goroutine", 200),
    ("/debug/pprof/allocs", 200), ("/debug/pprof/block", 200),
    ("/debug/pprof/mutex", 200), ("/debug/pprof/threadcreate", 200),
    ("/debug/pprof/symbol", 200), ("/debug/pprof/profile?seconds=1", 200),
    ("/debug/pprof/trace?seconds=1", 200), ("/flags", 200), ("/config", 200),
    ("/api/v1/admin/tsdb/delete_series?match[]=nonexistent_fixture", 204),
)
observed = {}
for path, expected in paths:
    def request(suffix):
        try:
            with urllib.request.urlopen(urllib.request.Request(
                "http://victoriametrics:8428" + path + suffix, headers=headers,
                # VictoriaMetrics changes nothing on a GET, so these are posted.
                data=b"" if path.startswith(
                    ("/snapshot/", "/internal/", "/api/v1/admin/")
                ) else None,
            ), timeout=15) as response:
                return response.status
        except urllib.error.HTTPError as error:
            return error.code
    assert request("") == 401, path + " accepted push password"
    separator = "&" if "?" in path else "?"
    status = request(separator + "authKey=synthetic-admin-key")
    assert status == expected, (path, status, expected)
    observed[path] = status
print(json.dumps(observed))
"""
            measurements["admin_paths"] = json.loads(
                docker(
                    *argv,
                    "exec",
                    "-T",
                    "jobs",
                    "python",
                    "-c",
                    admin_probe,
                )
            )
            for name in HEALTH:
                command = services[name]["healthcheck"]["test"][1:]
                docker(*argv, "exec", "-T", name, *command)
            assert fetch("http://gatus:8080/health")
            measurements["startup_seconds"] = round(time.monotonic() - started, 2)
            assert (
                docker(
                    *argv,
                    "exec",
                    "-T",
                    "victoriametrics",
                    "/bin/sh",
                    "-ec",
                    "stat -c '%u:%g:%a' /victoria-metrics-data/store",
                ).strip()
                == "65534:65534:700"
            )
            identifier = docker(*argv, "ps", "--quiet", "gatus").strip()
            copied = subprocess.run(
                ["docker", "cp", f"{identifier}:/data/store", "-"],
                capture_output=True,
                env=synthetic_environment(),
                check=True,
                timeout=30,
            )
            with tarfile.open(fileobj=io.BytesIO(copied.stdout)) as archive:
                members = archive.getmembers()
                assert all(member.uid == member.gid == 65534 for member in members)
                assert members[0].mode == 0o700
                assert any(member.name.endswith("gatus.db") for member in members)
            measurements["store_owner"] = "65534:65534"
            measurements["store_mode"] = "0700"
            docker(
                *argv,
                "exec",
                "-T",
                "victoriametrics",
                "/usr/bin/wget",
                "-qO-",
                "--post-data=metrics_book_fixture_persisted 1",
                "--header=Authorization: " + AUTHORIZATION,
                "http://127.0.0.1:8428/api/v1/import/prometheus",
            )
            fetch(
                "http://127.0.0.1:8428/internal/force_flush?authKey=synthetic-admin-key",
                "--post-data=",
            )
            deadline = time.monotonic() + 60
            while not (
                query('up{job="gatus"} == 1')
                and query("metrics_book_fixture_persisted")
            ):
                assert time.monotonic() < deadline, "missing Gatus scrape"
                time.sleep(0.5)
            assert "pg_exporter_last_scrape_error 0" in fetch(
                "http://postgres_exporter:9187/metrics"
            )
            node_metrics = fetch("http://node_exporter:9100/metrics")
            assert any(
                'mountpoint="/data"' in line
                for line in node_metrics.splitlines()
                if line.startswith("node_filesystem_size_bytes{")
            )
            assert "container_cpu_usage_seconds_total" not in node_metrics
            docker(
                *argv,
                "up",
                "-d",
                "--no-deps",
                "--force-recreate",
                "--wait",
                "--wait-timeout",
                "60",
                "victoriametrics",
                "gatus",
            )
            assert query("metrics_book_fixture_persisted")[0]["value"][1] == "1"
            assert fetch("http://gatus:8080/health")
            measurements["stores_survived_recreate"] = True
            measurements["boot_evidence_seconds"] = round(time.monotonic() - started, 2)
            yield query
            groups = json.loads(fetch("http://vmalert:8880/api/v1/rules"))["data"][
                "groups"
            ]
            ((group, scrape_rule),) = [
                (group, rule)
                for group in groups
                for rule in group["rules"]
                if rule["name"] == "metrics_book_scrape_failed"
            ]
            assert group["interval"] == 5
            assert scrape_rule["duration"] == 20
            targets = json.loads(fetch("http://victoriametrics:8428/api/v1/targets"))[
                "data"
            ]["activeTargets"]
            (gatus_target,) = [
                target for target in targets if target["labels"]["job"] == "gatus"
            ]
            assert gatus_target["discoveredLabels"]["__scrape_interval__"] == "5s"
            native_config = yaml.safe_load(
                json.loads(fetch("http://alertmanager:9093/api/v2/status"))["config"][
                    "original"
                ]
            )
            assert native_config["route"]["group_wait"] == "1s"
            assert not native_config["route"].get("routes")
            migrations = """
from pathlib import Path
import psycopg
with psycopg.connect(
    "postgresql://migrator:synthetic-password@postgres:5432/metrics_book"
) as connection:
    for path in sorted(Path("/fixture/migrations").glob("*.sql")):
        for statement in path.read_text().split("--> statement-breakpoint"):
            if statement.strip():
                connection.execute(statement.encode())
"""
            migrations_started = time.monotonic()
            docker(*argv, "exec", "-T", "jobs", "python", "-c", migrations)
            measurements["migrations_seconds"] = round(
                time.monotonic() - migrations_started, 2
            )
            missing_names = {
                "metrics_book_job_deadline_missing",
                "metrics_book_job_schedule_missing",
            }

            def missing_alerts() -> set[str]:
                alerts = json.loads(fetch("http://vmalert:8880/api/v1/alerts"))["data"][
                    "alerts"
                ]
                return {
                    alert["labels"]["alertname"]
                    for alert in alerts
                    if alert["state"] == "firing"
                } & missing_names

            missing_started = time.monotonic()
            deadline = missing_started + 180
            while missing_alerts() != missing_names:
                assert time.monotonic() < deadline, (
                    "missing schedule alerts never fired"
                )
                time.sleep(0.5)
            measurements["schedule_missing_fired_seconds"] = round(
                time.monotonic() - missing_started, 2
            )
            pushing = """
import os, time, psycopg
from datetime import UTC, datetime
from metrics_book_runner.report import Outcome, report
from metrics_book_runner.schedule import report_schedules
from metrics_book_runner.cli import enqueue_deploy_catalog
from metrics_book.project import Schedule
os.environ.clear()
assert os.getuid() == 1000
with psycopg.connect(
    "postgresql://jobs_rw:synthetic-password@postgres:5432/metrics_book",
    autocommit=True,
) as connection:
    enqueue_deploy_catalog(connection, "synthetic")
    while True:
        now = datetime.now(UTC)
        environment = {
            "VICTORIAMETRICS_URL": "http://victoriametrics:8428",
            "VICTORIAMETRICS_PASSWORD": "synthetic-monitoring-password",
        }
        report(Outcome("noop", "synthetic", "passed", now, now, None), environment)
        report_schedules(connection, (Schedule("chain", "0 * * * *", 600),),
                         "synthetic", environment, now)
        time.sleep(1)
"""
            docker(
                *argv,
                "exec",
                "-d",
                "--user",
                "1000:1000",
                "jobs",
                "python",
                "-c",
                pushing,
            )
            schedules_started = time.monotonic()
            deadline = schedules_started + 90
            while missing_alerts():
                assert time.monotonic() < deadline, (
                    "authenticated schedule push did not clear missing alerts"
                )
                time.sleep(0.5)
            measurements["schedule_missing_cleared_seconds"] = round(
                time.monotonic() - schedules_started, 2
            )
            assert query("job_next_deadline_timestamp_seconds")
            assert query("job_schedule_observed_timestamp_seconds")
            flood = r"""
import base64, urllib.request
content = "".join('cardinality_fixture{series="%s"} 1\n' % i for i in range(220000))
request = urllib.request.Request(
    "http://victoriametrics:8428/api/v1/import/prometheus", data=content.encode(),
    headers={"Authorization": "Basic " + base64.b64encode(
        b"metrics_book:synthetic-monitoring-password").decode()},
)
with urllib.request.urlopen(request, timeout=60) as response:
    assert response.status == 204
"""
            flood_started = time.monotonic()
            flood_wall = time.time()
            docker(*argv, "exec", "-T", "jobs", "python", "-c", flood)
            deadline = time.monotonic() + 60
            while not query("count(cardinality_fixture)"):
                assert time.monotonic() < deadline, "flood never reached storage"
                time.sleep(0.5)
            count = int(query("count(cardinality_fixture)")[0]["value"][1])
            assert 0 < count <= 20000, ("series limiter missing", count)
            measurements["flood_submitted_series"] = 220000
            measurements["flood_retained_series"] = count
            measurements["flood_seconds"] = round(time.monotonic() - flood_started, 2)
            flooded_at = time.time()
            identifier = docker(*argv, "ps", "--quiet", "victoriametrics").strip()
            assert (
                docker(
                    "inspect",
                    "--format",
                    "{{.State.Running}}:{{.RestartCount}}:{{.State.OOMKilled}}",
                    identifier,
                ).strip()
                == "true:0:false"
            )
            assert fetch("http://127.0.0.1:8428/health")
            # Gatus stops after the flood, so its alert proves the pipeline
            # still fires and delivers on a flooded VictoriaMetrics.
            docker(*argv, "stop", "gatus")
            stopped = time.monotonic()
            gatus_alert: dict[str, float] = {}
            watch_failure: list[BaseException] = []

            def gatus_alert_firing() -> bool:
                alerts = json.loads(fetch("http://vmalert:8880/api/v1/alerts"))["data"][
                    "alerts"
                ]
                for alert in alerts:
                    if (
                        alert["state"] == "firing"
                        and alert["labels"].get("job") == "gatus"
                        and alert["labels"]["alertname"] == "metrics_book_scrape_failed"
                    ):
                        active_at = datetime.fromisoformat(
                            alert["activeAt"]
                        ).timestamp()
                        groups = json.loads(fetch("http://vmalert:8880/api/v1/rules"))[
                            "data"
                        ]["groups"]
                        (rule,) = [
                            rule
                            for group in groups
                            for rule in group["rules"]
                            if rule["name"] == "metrics_book_scrape_failed"
                        ]
                        evaluated = datetime.fromisoformat(
                            rule["lastEvaluation"]
                        ).timestamp()
                        assert evaluated >= active_at + 20
                        gatus_alert["active_at"] = active_at
                        gatus_alert["evaluated_at"] = evaluated
                        return True
                return False

            def watch_gatus_alert() -> None:
                try:
                    while not watching.is_set():
                        if gatus_alert_firing():
                            gatus_alert["seen"] = time.monotonic() - stopped
                            return
                        time.sleep(0.5)
                except BaseException as error:
                    watch_failure.append(error)

            watcher = threading.Thread(target=watch_gatus_alert, daemon=True)
            watcher.start()
            watcher.join(max(0.0, stopped + 1200 - time.monotonic()))
            assert not watch_failure, watch_failure
            assert "seen" in gatus_alert, (
                "failed Gatus target did not fire its up alert"
            )
            measurements["gatus_alert_seconds"] = round(gatus_alert["seen"], 2)

            def gatus_deliveries() -> list[float]:
                return [
                    arrived
                    for arrived, delivery in list(deliveries)
                    for alert in delivery["alerts"]
                    if arrived >= stopped
                    and alert.get("labels", {}).get("job") == "gatus"
                    and alert.get("labels", {}).get("alertname")
                    == "metrics_book_scrape_failed"
                    and alert.get("status") == "firing"
                ]

            delivery_deadline = time.monotonic() + 600
            while not gatus_deliveries():
                assert time.monotonic() < delivery_deadline, (
                    "Gatus alert did not deliver"
                )
                time.sleep(0.5)
            # The pusher writes every second; a real series must land after the
            # flood the limiter dropped excess series from.
            deadline = time.monotonic() + 60
            while True:
                series = query('job_last_success_timestamp_seconds{job="noop"}')
                if series and float(series[0]["value"][1]) > flooded_at:
                    break
                assert time.monotonic() < deadline, (
                    "no real series landed after the flood"
                )
                time.sleep(0.5)
            # The flood carries its import time, and the alert waits above can
            # outlast an instant query's five-minute lookback on a busy machine.
            # Count every series stored since the flood began instead.
            since_flood = time.time() - flood_wall
            measurements["flood_to_check_seconds"] = round(since_flood, 2)
            retained = query(
                f"count(last_over_time(cardinality_fixture[{int(since_flood) + 60}s]))"
            )
            assert retained, ("flooded series left storage", since_flood)
            assert int(retained[0]["value"][1]) <= 20000, retained
            assert (
                docker(
                    "inspect",
                    "--format",
                    "{{.State.Running}}:{{.RestartCount}}:{{.State.OOMKilled}}",
                    identifier,
                ).strip()
                == "true:0:false"
            )
            drop_metrics = fetch("http://127.0.0.1:8428/metrics")
            drops = {
                line.split()[0]: float(line.split()[1])
                for line in drop_metrics.splitlines()
                if line.startswith("vm_hourly_series_limit_rows_dropped_total ")
                or line.startswith("vm_daily_series_limit_rows_dropped_total ")
            }
            assert sum(drops.values()) > 0, "no excess series drop evidence"
            measurements["series_drops"] = drops
            measurements["gatus_stop_to_end_seconds"] = round(
                time.monotonic() - stopped, 2
            )
            (state / "native-profile-measurements.json").write_text(
                json.dumps(measurements, indent=2) + "\n"
            )
            yield query
        finally:
            watching.set()
            try:
                docker(*argv, "down", "-v", "-t", "2", "--remove-orphans")
            finally:
                receiver.shutdown()
                receiver.server_close()
                listener.join()
