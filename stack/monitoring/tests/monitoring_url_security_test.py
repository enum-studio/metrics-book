import json
import shlex
from collections.abc import Callable
from contextlib import AbstractContextManager
from pathlib import Path

import pytest
import yaml
from test_monitoring_config import (
    ROOT,
    render,
)
from test_monitoring_config import (
    state as state,
)

from metrics_book.monitoring_config import MonitoringError


@pytest.mark.parametrize(
    "host", ["metadata.google.internal", "postgres:5432", "169.254.169.254"]
)
def test_traefik_refuses_other_hosts(state: Path, host: str) -> None:
    target = f"http://{host}/metrics"
    with pytest.raises(MonitoringError) as error:
        render(state, state / "rendered", {"TRAEFIK_METRICS_URL": target})
    refusal = error.value.refusal
    assert refusal.code == "monitoring_traefik_host"
    assert refusal.field == "TRAEFIK_METRICS_URL" and refusal.value == len(target)
    assert target not in str(error.value)


@pytest.mark.parametrize(
    "host", ["traefik", "dokploy-traefik", "coolify-proxy", "host.docker.internal"]
)
def test_traefik_accepts_known_hosts(state: Path, host: str) -> None:
    render(state, state / "rendered", {"TRAEFIK_METRICS_URL": f"http://{host}/metrics"})
    scrape = yaml.safe_load((state / "rendered/scrape.yml").read_text())
    assert scrape["scrape_configs"][-1]["static_configs"] == [{"targets": [host]}]


def test_traefik_host_mapping_is_operator_supplied(state: Path) -> None:
    compose = yaml.safe_load((ROOT / "stack/compose.yml").read_text())
    service = compose["services"]["victoriametrics"]
    assert "extra_hosts" not in service
    assert all(compose["networks"][name]["internal"] for name in service["networks"])
    with pytest.raises(MonitoringError) as error:
        render(state, state / "rendered", {"TRAEFIK_METRICS_URL": "http://other/"})
    assert "mapping" in error.value.refusal.rule
    assert "plain HTTP" in error.value.refusal.rule
    decision = " ".join((ROOT / "docs/decisions/monitoring.md").read_text().split())
    assert "mapping" in decision and "every host port" in decision


@pytest.mark.parametrize("mode", ["slack", "webhook"])
def test_receiver_disables_redirects(state: Path, mode: str) -> None:
    render(state, state / "rendered", {"ALERT_RECEIVER": mode})
    config = yaml.safe_load((state / "rendered/alertmanager.yml").read_text())
    receiver = config["receivers"][0][mode + "_configs"][0]
    assert receiver["http_config"]["follow_redirects"] is False


@pytest.mark.parametrize("mode", ["slack", "webhook"])
def test_receiver_host_policy(
    state: Path,
    mode: str,
    docker: Callable[..., str],
    container: Callable[..., AbstractContextManager[str]],
    port: Callable[[str, int], str],
    wait_http: Callable[..., None],
    receiver_instance: Callable[..., AbstractContextManager[str]],
) -> None:
    host_cases = [
        ("http://hooks.example.com/x", False),
        ("https://127.0.0.1/x", False),
        ("https://[::1]/x", False),
        ("https://2130706433/x", False),
        ("https://0x7f.1/x", False),
        ("https://localhost/x", False),
        ("https://metadata.google.internal/x", False),
        ("https://printer.local/x", False),
        ("https://nas.lan/x", False),
        ("https://foo.corp/x", False),
        ("https://foo.home.arpa/x", False),
        ("https://localhost.localdomain/x", False),
        ("https://bad host.example.com/x", False),
        ("https://bad\\host.example.com/x", False),
        ("https://bad\thost.example.com/x", False),
        ("https://bad\nhost.example.com/x", False),
        ("https://hooks.example.com:evil.internal:443/x", False),
        ("https://good.example.com@metadata.google.internal/x", False),
        ("https://metadata.google.internal./x", False),
        ("https://[::1]:443/x", False),
        ("https://METADATA.GOOGLE.INTERNAL/x", False),
        ("https://hooks.example.com/x", True),
        ("https://synthetic:password@hooks.example.com/x", True),
        ("https://HOOKS.EXAMPLE.COM/x", True),
        ("http://host.docker.internal:9/x", True),
    ]
    marker = "synthetic-receiver-private-path"
    probe = state / "policy-probe"
    render(state, probe, {"ALERT_RECEIVER": mode})
    script = probe / "alertmanager-entrypoint.sh"
    original = script.read_text().splitlines(keepends=True)
    assert original == (
        ROOT / "stack/monitoring/alertmanager-entrypoint.sh"
    ).read_text().splitlines(keepends=True)
    assert sum(line.startswith("exec ") for line in original) == 1
    assert original[-1].startswith("exec /bin/alertmanager ")
    folded = [*original[:-1], "exit 0\n"]
    policy = script.parent / "policy.sh"
    policy.write_text("".join(folded))
    folded = policy.read_text().splitlines(keepends=True)
    assert folded[:-1] == original[:-1]
    assert folded[-1] == "exit 0\n"
    variable = "ALERT_SLACK_WEBHOOK_URL" if mode == "slack" else "ALERT_WEBHOOK_URL"
    other = "ALERT_WEBHOOK_URL" if mode == "slack" else "ALERT_SLACK_WEBHOOK_URL"
    cases = [
        (target.removesuffix("/x") + "/" + marker, accepted, "host")
        for target, accepted in host_cases
    ]
    cases += [
        (f"https://hooks.example.com:{port}/{marker}", False, "port")
        for port in ("0", "99999")
    ]
    cases += [
        ("https://hooks.example.com/" + marker, True, "fallback"),
        ("http://127.0.0.1:" + marker + "/hook", False, "port"),
        ("http://host/" + marker * 100, False, "length"),
    ]
    cases += [
        ("http://host.docker.internal:1/" + marker, False, shape)
        for shape in ("mismatch", "choice")
    ]
    # The unmodified entrypoint refuses before it reaches exec. The shell inside
    # the container reads its status, which a loaded Docker VM's runtime lost
    # once (255) when the refusal was read as the container's exit code.
    cases += [("https://metadata.google.internal/" + marker, False, "entrypoint")]
    commands = []
    for target, _, shape in cases:
        configured = other if shape == "mismatch" else variable
        runtime = (
            ("webhook" if mode == "slack" else "slack")
            if shape in ("mismatch", "choice")
            else mode
        )
        commands.append(
            f"output=$(unset ALERT_RECEIVER; {configured}={shlex.quote(target)} "
            + (f"{other}={shlex.quote(target)} " if shape == "choice" else "")
            + ("" if shape == "fallback" else f"ALERT_RECEIVER={runtime} ")
            + "/bin/sh /config/"
            + ("alertmanager-entrypoint.sh" if shape == "entrypoint" else "policy.sh")
            + " 2>&1); "
            "status=$?; printf '%s\\n' \"$status\" \"$output\" 'END_CASE'"
        )
    with container(
        "alertmanager",
        script.parent,
        "-c",
        "sleep 3600",
        options=(
            "--tmpfs=/run/private:rw,uid=65534,gid=65534,mode=0700",
            "--entrypoint=/bin/sh",
        ),
    ) as name:
        outputs = docker(
            "exec", "-i", name, "/bin/sh", input_text="\n".join(commands)
        ).split("\nEND_CASE")
        assert len(outputs) == len(cases) + 1 and not outputs[-1].strip()
        for (target, accepted, shape), output in zip(cases, outputs[:-1], strict=True):
            status, logs = (
                output.strip().split("\n", 1)
                if "\n" in output.strip()
                else (output.strip(), "")
            )
            assert status == ("0" if accepted else "1"), (mode, target, logs)
            assert marker not in logs
            if accepted:
                assert not logs
            elif shape in ("host", "port", "length", "entrypoint"):
                refusal = json.loads(logs)
                assert (
                    refusal["code"]
                    == {
                        "host": "monitoring_url_host",
                        "entrypoint": "monitoring_url_host",
                        "port": "monitoring_url_port_invalid",
                        "length": "monitoring_url_too_long",
                    }[shape]
                )
                assert refusal["field"] == variable
                assert refusal["value"] == (len(target) if shape == "length" else None)
                assert {
                    "host": "denylist",
                    "entrypoint": "denylist",
                    "port": "65535",
                    "length": "2048",
                }[shape] in refusal["rule"]
                if shape in ("host", "entrypoint"):
                    assert (
                        refusal["suggestion"]
                        == "Set an https URL on a public host name"
                    )
            else:
                assert ("ALERT_RECEIVER" if shape == "choice" else variable) in logs
    with receiver_instance(state, mode, "https://hooks.example.com/" + marker) as name:
        wait_http(port(name, 9093) + "/-/ready", name)
        assert marker not in docker("logs", name)
