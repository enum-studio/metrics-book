from collections.abc import Callable
from contextlib import AbstractContextManager
from pathlib import Path

import httpx
import pytest
import yaml
from test_monitoring_config import render, state

from metrics_book.project import parse_yaml

__all__ = ["state"]


def test_preview_uses_the_chain_heartbeat_without_a_separate_schedule(
    state: Path,
) -> None:
    destination = state / "rendered"
    render(state, destination, {})
    gatus = yaml.safe_load((destination / "gatus.yml").read_text())
    endpoints = {item["name"]: item for item in gatus["external-endpoints"]}
    assert endpoints["report_previews"] == {
        **endpoints["chain"],
        "name": "report_previews",
    }
    alerts = yaml.safe_load((destination / "alerts.yml").read_text())
    assert all(
        rule.get("labels", {}).get("job") != "report_previews"
        for group in alerts["groups"]
        for rule in group["rules"]
    )


@pytest.mark.parametrize("enabled", [True, False])
def test_gatus_does_not_monitor_deliberately_disabled_previews(
    state: Path,
    enabled: bool,
    container: Callable[..., AbstractContextManager[str]],
    port: Callable[[str, int], str],
    wait_http: Callable[..., None],
) -> None:
    path = state / "stack.yml"
    stack = parse_yaml("stack.yml", path.read_text())
    stack["reports"] = {"previews": enabled}
    path.write_text(yaml.safe_dump(stack))
    destination = state / "rendered"
    render(state, destination, {})
    with container(
        "gatus",
        destination,
        options=(
            "--user=65534:65534",
            "--tmpfs=/data/store:rw,uid=65534,gid=65534,mode=0700",
            "-p",
            "127.0.0.1::8080",
            "-e",
            "GATUS_CONFIG_PATH=/config/gatus.yml",
            "-e",
            "GATUS_TOKEN=synthetic-heartbeat",
        ),
    ) as name:
        origin = port(name, 8080)
        wait_http(origin + "/health", name)
        with httpx.Client(trust_env=False, timeout=30) as client:
            response = client.post(
                origin
                + "/api/v1/endpoints/jobs_report-previews/external?success=false",
                headers={"Authorization": "Bearer synthetic-heartbeat"},
            )
            assert response.status_code == (200 if enabled else 404)
            previews = [
                entry
                for entry in client.get(origin + "/api/v1/endpoints/statuses").json()
                if entry["name"] == "report_previews"
            ]
            if enabled:
                assert previews[0]["results"][0]["success"] is False
            else:
                assert previews == []
