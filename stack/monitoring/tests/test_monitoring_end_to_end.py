"""Native profile assertions collected once by stack/e2e/test_phase_7.py."""

from __future__ import annotations

import json
import time
from datetime import datetime
from typing import TYPE_CHECKING, Any

import pytest
import yaml

if TYPE_CHECKING:
    from e2e_support import E2eStack

__test__ = False


def test_measured_budget_failure_reaches_cli_and_native_receiver(phase_7: Any) -> None:
    stack = phase_7
    code, result = stack.cli("check")
    assert code == 1
    (measured,) = [
        c for c in result["data"]["checks"] if c["field"] == "measured_memory"
    ]
    assert measured["evidence"] == "measured" and measured["value"] > 1
    stack.wait_metric(
        'metrics_book_budget_value{name="measured_memory"}', measured["value"]
    )
    stack.wait_metric('metrics_book_budget_limit{name="measured_memory"}', 1)
    stack.wait_metric(
        'ALERTS{alertname="metrics_book_budget_exceeded",name="measured_memory",alertstate="firing"}',
        1,
    )
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        events = json.loads(
            stack.compose("exec", "-T", "phase_7_receiver", "cat", "/tmp/events.json")
        )
        if any(
            alert["status"] == "firing"
            and alert["labels"].get("name") == "measured_memory"
            for event in events
            for alert in event["alerts"]
        ):
            break
        time.sleep(0.5)
    else:
        pytest.fail("native Alertmanager did not deliver the measured budget alert")
    _assert_budget_equality_and_one_above(stack)


def _assert_budget_equality_and_one_above(stack: E2eStack) -> None:
    from e2e_support import commit_project, local

    _, baseline = stack.cli("check")
    (measurement,) = [
        c for c in baseline["data"]["checks"] if c["field"] == "measured_memory"
    ]
    value = measurement["value"]
    assert (
        measurement["evidence"] == "measured" and isinstance(value, int) and value > 1
    )
    budgets = stack.root / "perf/budgets.yml"
    for maximum, breached in ((value, False), (value - 1, True)):
        document = yaml.safe_load(budgets.read_text())
        next(b for b in document["budgets"] if b["name"] == "measured_memory")[
            "maximum"
        ] = maximum
        budgets.write_text(yaml.safe_dump(document))
        local(stack.root, "fmt")
        commit_project(stack.root)
        stack.compose("restart", "api")
        stack.wait_api()
        code, result = stack.cli("check")
        failed = [
            (c["field"], c.get("code"), c.get("value"))
            for c in result["data"]["checks"]
            if not c["passed"]
        ]
        assert code == int(breached), f"maximum {maximum}, failed checks: {failed}"
        (check,) = [
            c for c in result["data"]["checks"] if c["field"] == "measured_memory"
        ]
        assert (
            check["value"],
            check["passed"],
            check["evidence"],
        ) == (value, not breached, "measured")
        (item,) = [i for i in result["data"]["items"] if i["name"] == "measured_memory"]
        assert item["values"]["maximum"] == maximum
        stack.wait_metric('metrics_book_budget_value{name="measured_memory"}', value)
        stack.wait_metric('metrics_book_budget_limit{name="measured_memory"}', maximum)
        stack.wait_metric(
            'metrics_book_budget_failed{name="measured_memory"}', int(breached)
        )
    # Only the final one-above case needs a fresh native evaluation. Equality
    # remains covered by CLI/metrics here and native replay in monitoring config.
    stack.compose("up", "-d", "--no-deps", "--force-recreate", "--wait", "vmalert")
    deadline = time.monotonic() + 300
    while time.monotonic() < deadline:
        (rule,) = stack.jobs_python(
            """
import json, urllib.request
url = 'http://vmalert:8880/api/v1/rules'
with urllib.request.urlopen(url, timeout=300) as response:
    groups = json.load(response)['data']['groups']
print(json.dumps([rule for group in groups for rule in group['rules']
    if rule['name'] == 'metrics_book_budget_exceeded'
    and rule['labels'].get('name') == 'measured_memory']))
""",
            service="phase_7_probe",
        )
        assert rule["annotations"]["maximum"] == str(value - 1)
        if (
            datetime.fromisoformat(rule["lastEvaluation"]).timestamp() > 0
            and rule["health"] == "ok"
            and rule["state"] == "firing"
        ):
            break
        time.sleep(0.5)
    else:
        pytest.fail("native rule did not evaluate the measured budget boundary")
    stack.wait_metric(
        'sum(last_over_time(ALERTS{alertname="metrics_book_budget_exceeded",'
        'name="measured_memory",alertstate="firing"}[45s])) or vector(0)',
        1,
    )


def test_http_healthy_exporter_without_selected_samples_fails(phase_7: Any) -> None:
    stack = phase_7
    directory = stack.root / ".metrics_book/stack/monitoring/textfiles"
    inventory = directory / "metrics_book_host.prom"
    original = inventory.read_bytes()
    try:
        inventory.unlink()
        stack.wait_metric('up{job="node"}', 1)
        deadline = time.monotonic() + 180
        while time.monotonic() < deadline:
            code, result = stack.cli("doctor")
            (host,) = [
                check
                for check in result["data"]["checks"]
                if check["field"] == "host_inventory"
            ]
            if not host["passed"]:
                assert code == 1 and host["evidence"] in {"missing", "stale"}
                stack.wait_metric('up{job="node"}', 1)
                break
            time.sleep(0.5)
        else:
            pytest.fail("healthy exporter concealed missing selected collector samples")
    finally:
        inventory.write_bytes(original)
    stack.require_host_samples()


def test_native_profile_scrapes_real_key_and_public_health(phase_7: Any) -> None:
    stack = phase_7
    for job in ("api", "node", "postgres", "gatus"):
        stack.wait_metric(f'up{{job="{job}"}}', 1)
    stack.wait_metric('gatus_results_endpoint_success{group="api",name="health"}', 1)
    # Outcomes are pushed once; earlier alert checks can outlive instant lookback.
    stack.wait_metric('last_over_time(job_exit_code{job="chain"}[30m])', 0)
    stack.wait_metric('gatus_results_endpoint_success{group="jobs",name="noop"}', 1)
    stack.wait_metric(
        'job_next_deadline_timestamp_seconds{job="backup"}', positive=True
    )
    stack.require_host_samples()
    assert stack.monitor("container_cpu_usage_seconds_total") == []
    assert stack.monitor("container_memory_working_set_bytes") == []
    # These inspect templates select no container environments or credentials.
    services = stack.services()
    for service in (
        "victoriametrics",
        "vmalert",
        "alertmanager",
        "node_exporter",
        "postgres_exporter",
        "gatus",
    ):
        inspected = stack.inspect_safe(services[service]["ID"])
        assert not inspected["ports"]
        assert all(
            "docker.sock" not in mount["Source"] for mount in inspected["mounts"]
        )
    assert "cadvisor" not in services
    assert set(stack.networks()["monitoring_egress"]["Containers"]) == {
        services["alertmanager"]["ID"],
        services["phase_7_receiver"]["ID"],
    }
    assert not stack.networks()["query"]["Containers"].get(services["gatus"]["ID"])
    paths = stack.ops_paths()
    assert paths
    assert stack.jobs_python(
        """
import json, os, sys, urllib.error, urllib.request
headers = {'Authorization': 'Bearer ' + os.environ['MONITORING_API_KEY'],
    'Content-Type': 'application/json'}
paths = json.loads(sys.argv[1])
codes = []
for method, path, authenticated in [('GET', '/ops/metrics', True),
        ('GET', '/ops/metrics', False)] + [(m, p, True) for m, p in paths]:
    request = urllib.request.Request('http://api:3000/api/v1' + path,
        headers=headers if authenticated else {}, method=method,
        data=b'{}' if method == 'POST' else None)
    try:
        with urllib.request.urlopen(request, timeout=300) as response:
            codes.append(response.status)
    except urllib.error.HTTPError as error:
        codes.append(error.code)
print(json.dumps(codes))
""",
        json.dumps(paths),
        service="phase_7_probe",
    ) == [200, 401, *([403] * len(paths))]

    reachable = stack.networks()["query"]["Containers"]
    targets = [
        reachable[container["ID"]]["IPv4Address"].split("/")[0]
        for container in stack.containers()
        if container["Service"] == "anfra"
    ]
    assert targets
    probe = """
import json, socket, sys
try:
    connection = socket.create_connection((sys.argv[1], 7878), timeout=300)
except OSError:
    print(json.dumps(False))
else:
    connection.close()
    print(json.dumps(True))
"""
    for target in targets:
        for service, connects in (("api", True), ("gatus", False), ("api", True)):
            network = "container:" + services[service]["ID"]
            assert stack.probe(probe, target, network=network) is connects


def test_native_missing_scrape_deadline_and_restart_alerts(phase_7: Any) -> None:
    stack = phase_7
    stack.wait_metric('job_next_deadline_timestamp_seconds{job="noop"}', positive=True)
    stack.wait_metric(
        'metrics_book_container_start_time_seconds{service="phase_7_probe"}',
        positive=True,
    )
    try:
        stack.compose("stop", "postgres_exporter", "jobs")
        stack.compose("restart", "phase_7_probe")
        stack.collect_host()
        for alert, selector in (
            ("metrics_book_scrape_failed", 'job="postgres"'),
            ("metrics_book_job_deadline_missed", 'job="noop"'),
            ("metrics_book_container_restarted", 'service="phase_7_probe"'),
        ):
            stack.wait_metric(
                f'ALERTS{{alertname="{alert}",{selector},alertstate="firing"}}', 1
            )
    finally:
        stack.compose("start", "--wait", "jobs", "postgres_exporter")
        stack.wait_metric('up{job="postgres"}', 1)
