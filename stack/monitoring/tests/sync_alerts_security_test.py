import time
from collections.abc import Callable
from contextlib import AbstractContextManager
from datetime import UTC, datetime
from pathlib import Path

import httpx
import pytest
import yaml
from test_monitoring_config import (
    firing,
    render,
    state,
)

from metrics_book.project import ProjectError, Schedule, as_refusal, parse_yaml
from metrics_book_runner.schedule import effective_schedules, render_crontab
from metrics_book_runner.sync_monitoring import (
    SyncHealth,
    health_metrics,
    report_sync_health,
)

__all__ = ["state"]


def enable_sync(state: Path) -> None:
    (state / "secrets.yml").write_text("version: 1\nsecrets: []\n")
    (state / "syncs.yml").write_text(
        yaml.safe_dump(
            {
                "version": 1,
                "syncs": [
                    {
                        "name": "orders",
                        "owner": "@owner",
                        "principal": "sync_orders",
                        "model": "model.project.fct_orders",
                        "columns": {"id": "external_id"},
                        "primary_key": ["id"],
                        "trigger": "after_publish",
                        "destination": {
                            "adapter": "fixture",
                            "origin": "https://public.test",
                            "secret_names": ["DESTINATION__ORDERS__TOKEN"],
                        },
                    }
                ],
            }
        )
    )


@pytest.mark.parametrize("enabled", [True, False])
def test_render_sync_uses_fixed_observer_heartbeat(state: Path, enabled: bool) -> None:
    if enabled:
        enable_sync(state)
    render(state, state / "rendered", {})
    gatus = yaml.safe_load((state / "rendered/gatus.yml").read_text())
    endpoints = [item for item in gatus["external-endpoints"] if item["name"] == "sync"]
    assert endpoints == (
        [
            {
                "name": "sync",
                "group": "jobs",
                "token": "${GATUS_TOKEN}",
                "heartbeat": {"interval": "120s"},
            }
        ]
        if enabled
        else []
    )
    alerts = yaml.safe_load((state / "rendered/alerts.yml").read_text())
    sync_rules = [
        rule
        for group in alerts["groups"]
        for rule in group["rules"]
        if rule.get("labels", {}).get("job") == "sync"
    ]
    assert bool(sync_rules) == enabled
    assert all(
        "orders" not in str(rule) and "public.test" not in str(rule)
        for rule in sync_rules
    )


def test_sync_schedule_is_refused_before_it_can_replace_observer_series(
    state: Path,
) -> None:
    path = state / "stack.yml"
    stack = parse_yaml("stack.yml", path.read_text())
    stack["schedules"] = [{"job": "sync", "cron": "* * * * *", "max_wait_seconds": 60}]
    path.write_text(yaml.safe_dump(stack))
    with pytest.raises(ProjectError) as error:
        render(state, state / "rendered", {})
    refusal = as_refusal(error.value).refusals[0]
    assert (refusal.code, refusal.field, refusal.value) == (
        "sync_schedule_reserved",
        "schedules[0].job",
        "sync",
    )
    schedules = [Schedule("sync", "* * * * *", 60)]
    crontab = render_crontab(schedules)
    assert '"code": "sync_schedule_reserved"' in crontab
    assert "mbr request sync" not in crontab
    assert all(entry.job != "sync" for entry in effective_schedules(schedules))


@pytest.mark.parametrize(
    "scenario",
    ["failed", "stale", "due", "observer", "unavailable", "stopped", "absent", "idle"],
)
def test_sync_alert_firing_and_recovery_without_publish_failure(
    state: Path,
    scenario: str,
    rules_engine: Callable[[Path], AbstractContextManager[tuple[str, str]]],
    replay: Callable[..., None],
) -> None:
    enable_sync(state)
    now = int(time.time()) // 30 * 30

    def samples(failed: str, healthy: str) -> str:
        return ",".join([failed] * 10 + [healthy] * 2)

    expected = {
        "failed": "metrics_book_job_exit_failed",
        "stale": "metrics_book_job_schedule_stale",
        "due": "metrics_book_job_deadline_missed",
        "observer": "metrics_book_sync_observer_failed",
        "unavailable": "metrics_book_sync_observer_failed",
        "stopped": "metrics_book_sync_observer_failed",
        "absent": "metrics_book_sync_observer_failed",
    }
    with rules_engine(state) as (database, origin):
        series = "\n".join(
            [
                'job_exit_code{job="sync"} '
                + samples(
                    "NaN"
                    if scenario == "unavailable"
                    else str(int(scenario == "failed")),
                    "0",
                ),
                'job_exit_code{job="publish"} 0',
                'job_next_deadline_timestamp_seconds{job="sync"} '
                + samples(str(now - 600) if scenario == "due" else "+Inf", "+Inf"),
                'job_schedule_observed_timestamp_seconds{job="sync"} '
                + samples(str(now - 600 if scenario == "stale" else now), str(now)),
                'metrics_book_sync_observer_failed{job="sync"} '
                + samples(str(int(scenario in ("observer", "unavailable"))), "0"),
                'metrics_book_sync_observed_timestamp_seconds{job="sync"} '
                + samples(
                    "_"
                    if scenario == "absent"
                    else str(now - 600 if scenario == "stopped" else now),
                    str(now),
                ),
            ]
        )
        replay(state, database, origin, series, now)
        fired = firing(origin, now, history=True)
        if scenario == "idle":
            assert not set(expected.values()) & fired
        else:
            assert expected[scenario] in fired
        if scenario in ("unavailable", "stopped"):
            assert "metrics_book_job_exit_failed" not in fired
        # The healthy end of the same replayed timeline: nothing fires at now.
        recovered = firing(origin, now)
        assert not set(expected.values()) & recovered


@pytest.mark.parametrize(
    "said,fires",
    [
        # Said once for a stopped lane, and every later word was lost.
        ("1,_,_,_,_,_,_,_,_,_,0,0", True),
        # A worker that ended and was started again within the two minutes. The rule
        # is evaluated from the sixth sample on.
        ("0,_,0,_,0,_,1,_,_,0,_,0", False),
    ],
)
def test_a_parked_action_lane_alerts_beside_a_healthy_sync_lane(
    state: Path,
    rules_engine: Callable[[Path], AbstractContextManager[tuple[str, str]]],
    replay: Callable[..., None],
    said: str,
    fires: bool,
) -> None:
    enable_sync(state)
    now = int(time.time()) // 30 * 30
    at = datetime.now(UTC)
    healthy = health_metrics(SyncHealth(at, at, True), at)
    with rules_engine(state) as (database, origin):
        series = "\n".join(
            [
                f'metrics_book_action_lane_stopped{{job="actions"}} {said}',
                # The sync lane reports all along, and clears nothing.
                *(
                    line.rsplit(" ", 1)[0] + " " + ",".join([value] * 12)
                    for line in healthy.splitlines()
                    for value in [line.rsplit(" ", 1)[1]]
                ),
            ]
        )
        assert "action" not in healthy
        replay(state, database, origin, series, now)
        # The rule saw the stop while it was evaluated, four and a half minutes ago.
        seen = httpx.get(
            origin + "/api/v1/query",
            params={
                "query": "last_over_time(metrics_book_action_lane_stopped[1d])",
                "time": now - 270,
            },
            trust_env=False,
        ).json()["data"]["result"]
        assert [point["value"][1] for point in seen] == ["1"]
        fired = firing(origin, now, history=True)
        assert ("metrics_book_action_lane_stopped" in fired) == fires
        assert "metrics_book_sync_observer_failed" not in fired
        assert "metrics_book_action_lane_stopped" not in firing(origin, now)


def test_native_gatus_receives_aggregate_failure_and_recovery(
    state: Path,
    container: Callable[..., AbstractContextManager[str]],
    port: Callable[[str, int], str],
    wait_http: Callable[..., None],
) -> None:
    enable_sync(state)
    render(state, state / "rendered", {})
    with container(
        "gatus",
        state / "rendered",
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
        now = datetime.now(UTC)
        for failed in (True, False):
            report_sync_health(
                SyncHealth(now, now, True, failures=int(failed)),
                {"GATUS_URL": origin, "GATUS_TOKEN": "synthetic-heartbeat"},
                now,
            )
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                response = httpx.get(
                    origin + "/api/v1/endpoints/statuses", trust_env=False
                )
                response.raise_for_status()
                sync = next(item for item in response.json() if item["name"] == "sync")
                latest = max(sync["results"], key=lambda result: result["timestamp"])
                if latest["success"] is not failed:
                    break
                time.sleep(0.1)
            assert latest["success"] is not failed
