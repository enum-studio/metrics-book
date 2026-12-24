"""Prove reviewed sync delivery preserves publishing and project compatibility."""

import json
import os
import subprocess
import time
from collections.abc import Iterator
from contextlib import ExitStack
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import uuid4

import httpx
import pytest
from e2e_support import CORE_ROOT, MB, E2eStack, run, running_stack
from reverse_etl_support import (
    DECIDED_STATE,
    enabled_stack,
    lane_holders,
    recipient,
    sync_cli,
    wait_sync,
)

from metrics_book.project import FORMAT, load_project
from metrics_book.sizing import API_MEMORY_MAX_MIB

# sync_sender.py gives one send this long in all before it counts as unanswered.
SEND_SECONDS = 5

TEST_WAREHOUSES = {
    "test_no_sync_project_keeps_build_and_query_available": ("duckdb",),
    "test_no_sync_cli_refusal_leaves_next_publish_available": ("duckdb",),
    "test_tracked_dbt_lock_keeps_review_compatible": ("duckdb",),
    "test_enabled_http_sync_delivers_exact_published_fields": ("duckdb", "postgres"),
    "test_grants_preflight_and_api_deadline": ("duckdb",),
    "test_connection_action_pending_to_isolated_tls_delivery": ("duckdb",),
    "test_a_decided_action_leaves_no_value_in_any_log": ("duckdb",),
    "test_cli_preview_has_exact_counts_without_sends": ("duckdb", "postgres"),
    "test_crash_preserves_renderer_publish_and_replay": ("duckdb", "postgres"),
    "test_discard_preview_and_discard_send_nothing": ("duckdb",),
    "test_ineligible_and_private_address_send_nothing": ("duckdb",),
    "test_preflight_refuses_above_512_kib_without_sends": ("duckdb", "postgres"),
    "test_invalid_review_evidence_cannot_queue": ("duckdb",),
    "test_revoked_review_stops_next_send": ("duckdb",),
    "test_cerbos_grant_refusal_meets_api_deadline": ("duckdb",),
    "test_export_role_and_destination_credentials_remain_confined": (
        "duckdb",
        "postgres",
    ),
    "test_issued_grants_enforce_hard_caps": ("duckdb",),
    "test_review_reads_each_codeowners_location": ("duckdb",),
    "test_build_requires_executable_ownership": ("duckdb",),
    "test_build_refuses_semantically_unmapped_fields": ("duckdb",),
}


@pytest.fixture(scope="module")
def stack_lifecycle() -> Iterator[ExitStack]:
    # Pytest retains the last module fixture across unrelated fixture groups.
    # One owner closes it before another phase or warehouse starts a stack.
    with ExitStack() as lifecycle:
        yield lifecycle


@pytest.fixture(scope="module")
def legacy_stack(
    request: pytest.FixtureRequest, stack_lifecycle: ExitStack
) -> E2eStack:
    stack_lifecycle.close()
    return stack_lifecycle.enter_context(
        running_stack(request.param, group="reverse_etl_legacy")
    )


def test_no_sync_project_keeps_build_and_query_available(
    legacy_stack: E2eStack, summary: list[str]
) -> None:
    stack = legacy_stack
    project = load_project(stack.root)
    # A project with no syncs at the current format still builds and answers.
    assert project.stack.format == FORMAT
    assert project.syncs == ()
    assert not (stack.root / "syncs.yml").exists()
    before = run(
        ["git", "status", "--porcelain", "--untracked-files=all"], cwd=stack.root
    )
    assert before == ""

    published = stack.run_job("chain")
    summary.append(
        f"{stack.warehouse} no-sync chain {published.status} "
        f"{published.wall_seconds:.1f} s"
    )
    assert (published.status, published.error) == ("passed", None), published
    assert stack.served_run() == published.id
    steps = stack.steps(published.id)
    assert {"dlt_resource", "dbt_model", "publish"} <= {
        step["kind"] for step in steps if step["status"] == "passed"
    }
    assert all(not step["kind"].startswith("sync") for step in steps)

    admin = stack.signed_in_client("dev@metrics-book.test")
    answer = admin.post(
        "/api/v1/query",
        json={
            "dataset": "ecommerce_sales",
            "aql": "explore { measures { number_of_orders } }",
            "limit": 10,
        },
    )
    assert answer.status_code == 200
    assert int(answer.json()["result"]["records"][0][0]) > 0
    evidence = admin.get("/api/v1/verify/review")
    assert evidence.status_code == 200
    assert evidence.json() == {
        "enabled": False,
        "verified": True,
        "git_sha": run(["git", "rev-parse", "HEAD"], cwd=stack.root).strip(),
    }

    # A disabled feature must not acquire work or credentials merely because
    # migrations and its files are present in the new core image.
    with httpx.Client(base_url=stack.url, timeout=30) as unsigned:
        for client, expected in ((admin, 404), (unsigned, 401)):
            for method, path, body in (
                ("GET", "/api/v1/sync", None),
                ("GET", "/api/v1/sync/missing", None),
                ("POST", "/api/v1/sync/missing/run", {}),
                ("POST", "/api/v1/sync/missing/discard", {}),
            ):
                response = client.request(method, path, json=body)
                assert response.status_code == expected
                if client is unsigned:
                    assert response.json() == {"error": "unauthorized"}

    (counts,) = stack.sql(
        "migrator",
        "metrics_book",
        "select (select count(*)::int from job_request where job='sync') "
        "as requests, (select count(*)::int from sync_grant) as grants, "
        "(select count(*)::int from sync_verification) as verifications",
    )
    assert counts == {"requests": 0, "grants": 0, "verifications": 0}
    assert not (stack.root / "syncs.yml").exists()
    assert (
        run(["git", "status", "--porcelain", "--untracked-files=all"], cwd=stack.root)
        == before
    )


def test_no_sync_cli_refusal_leaves_next_publish_available(
    legacy_stack: E2eStack, summary: list[str]
) -> None:
    stack = legacy_stack
    stack.login("dev@metrics-book.test", "legacy", write=False)
    status, work = stack.cli("top", identity="legacy")
    assert status == 0 and work["ok"] is True
    environment = {
        "PATH": os.defpath,
        "HOME": str(stack.credential_root / "legacy"),
    }
    child = subprocess.run(
        [str(MB), "sync", "list", "--url", stack.url, "--json"],
        cwd=CORE_ROOT,
        env=environment,
        text=True,
        capture_output=True,
        timeout=30,
        check=False,
    )
    assert child.returncode == 1
    result = json.loads(child.stdout)
    assert result["ok"] is False
    assert result["http_status"] == 404
    assert [refusal["code"] for refusal in result["refusals"]] == ["remote.not_found"]
    assert all(
        {"code", "field", "value", "rule", "suggestion"} <= refusal.keys()
        for refusal in result["refusals"]
    )

    previous = stack.served_run()
    restarts = stack.jobs_restarts()
    published = stack.run_job("chain")
    summary.append(
        f"{stack.warehouse} publish after disabled sync {published.status} "
        f"{published.wall_seconds:.1f} s"
    )
    assert (published.status, published.error) == ("passed", None), published
    assert stack.served_run() == published.id != previous
    assert stack.jobs_restarts() == restarts
    (counts,) = stack.sql(
        "jobs_rw",
        "metrics_book",
        "select count(*)::int as requests from job_request where job='sync'",
    )
    assert counts == {"requests": 0}


def test_tracked_dbt_lock_keeps_review_compatible(sync_stack: E2eStack) -> None:
    review = sync_stack.signed_in_client("dev@metrics-book.test").get(
        "/api/v1/verify/review"
    )
    assert review.status_code == 200
    assert review.json()["verified"] is True, review.json()


@pytest.fixture(scope="module")
def sync_stack(request: pytest.FixtureRequest, stack_lifecycle: ExitStack) -> E2eStack:
    group, warehouse = request.param
    stack_lifecycle.close()
    return stack_lifecycle.enter_context(
        enabled_stack(warehouse, group=group, tracked_lock=True)
    )


def test_enabled_http_sync_delivers_exact_published_fields(
    sync_stack: E2eStack, summary: list[str]
) -> None:
    stack = sync_stack
    admin = stack.signed_in_client("dev@metrics-book.test")
    review = admin.get("/api/v1/verify/review")
    (CORE_ROOT / ".metrics_book/state/review_diagnostic.json").write_text(
        json.dumps({"review": review.json(), "events": recipient(stack)})
    )
    assert review.status_code == 200 and review.json()["verified"] is True, (
        review.json(),
        recipient(stack),
    )
    with httpx.Client(base_url=stack.url, timeout=30) as unsigned:
        assert unsigned.post("/api/v1/sync/contacts/run", json={}).status_code == 401
    published = stack.run_job("chain")
    assert (published.status, published.error) == ("passed", None), published
    before = time.monotonic()
    queued = admin.post(
        "/api/v1/sync/contacts/run", json={"source_run_id": published.id}
    )
    assert queued.status_code == 202, queued.text
    result = wait_sync(stack, queued.json()["request_id"])
    summary.append(
        f"{stack.warehouse} enabled delivery {time.monotonic() - before:.2f} s"
    )
    assert result["status"] == "passed", result
    delivered = [event for event in recipient(stack) if event["method"] == "PUT"]
    assert len(delivered) == 4
    assert {event["path"] for event in delivered} == {
        f"/records/contact-{n}" for n in range(1, 5)
    }
    assert recipient(stack, "effects.json") == {
        event["path"]: event["body"] for event in delivered
    }
    assert all(event["credential_ok"] for event in delivered)
    assert {json.dumps(event["body"], sort_keys=True) for event in delivered} == {
        json.dumps(
            {
                "external_id": f"contact-{number}",
                "value": "1.2345",
                "generation": published.id,
            },
            sort_keys=True,
        )
        for number in range(1, 5)
    }
    grants = stack.sql(
        "migrator",
        "metrics_book",
        "select r.operation,r.source_run_id,g.consumed_at from sync_grant g "
        "join sync_authorization_request r on r.id=g.request_id "
        "where r.invocation_run_id=$1 order by g.issued_at",
        (result["id"],),
    )
    assert {grant["operation"] for grant in grants} == {"read", "send"}
    assert all(
        grant["source_run_id"] == published.id and grant["consumed_at"] is not None
        for grant in grants
    )


def test_connection_action_pending_to_isolated_tls_delivery(
    sync_stack: E2eStack,
) -> None:
    from reverse_etl_support import (
        action_child,
        action_failure_diagnostics,
        assert_private_child,
    )

    stack = sync_stack
    # A targeted invocation has no earlier sync test to publish its catalog.
    if not stack.sql(
        "migrator",
        "metrics_book",
        "select id from catalog_node where id='dimension:dim_sync_contacts.contact_id'",
    ):
        published = stack.run_job("chain")
        assert (published.status, published.error) == ("passed", None), published
    admin = stack.signed_in_client("dev@metrics-book.test")
    endpoint = "/api/v1/actions/send_fixture_task"
    payload = {"entity_key": "contact-1", "fields": {"note": "Synthetic task"}}
    with httpx.Client(base_url=stack.url, timeout=30) as unsigned:
        assert unsigned.post(endpoint, json=payload).status_code == 401
    stack.compose(
        "exec",
        "-T",
        "api",
        "node",
        "-e",
        "if(Object.keys(process.env).some(k=>k.startsWith('CONNECTION__')))process.exit(1)",
    )
    # Brief 20b proves pending then one send. The running stack already passed
    # release preflight; pausing exposes pending without retesting cold bootstrap.
    stack.compose("pause", "jobs")
    paused = True
    send_id: str | None = None
    action_mode = stack.root.parent / "recipient/action_mode"
    action_mode.write_text("hold")
    try:
        response = admin.post(endpoint, json={**payload, "press_id": str(uuid4())})
        assert response.status_code == 202, response.text
        send_id = response.json()["send_id"]
        assert response.json()["status"] == "pending"
        pending = admin.get(f"/api/v1/actions/sends/{send_id}")
        assert pending.status_code == 200 and pending.json()["status"] == "pending"
        (binding,) = stack.sql(
            "migrator",
            "metrics_book",
            "select s.status,s.body_digest,g.consumed_at,a.action,a.resource_kind,"
            "a.resource_id,a.decision,a.dataset,a.status as audit_status "
            "from action_send s join action_send_grant g on g.send_id=s.id "
            "join audit_event a on a.id=g.audit_id where s.id=$1",
            (send_id,),
        )
        assert binding == {
            "status": "pending",
            "body_digest": binding["body_digest"],
            "consumed_at": None,
            "action": "run",
            "resource_kind": "action",
            "resource_id": "send_fixture_task",
            "decision": "allow",
            "dataset": "sync_contacts",
            "audit_status": "pending",
        }
        assert recipient(stack, "action_events.json") == []
        stack.compose("unpause", "jobs")
        paused = False
        # The send is held only as long as the sender waits for its answer, five
        # seconds, so each of two sends is probed as two users and no probe outlives
        # its send.
        assert_private_child(stack, action_child(stack), users=(1004, 1005))
        deadline = time.monotonic() + 3
        while (
            not recipient(stack, "action_events.json") and time.monotonic() < deadline
        ):
            time.sleep(0.02)
        assert recipient(stack, "action_events.json") == [
            {
                "method": "POST",
                "path": "/actions",
                "credential_ok": True,
                "body": {"action": "send_fixture_task", **payload},
                "body_digest": binding["body_digest"],
            }
        ]
        action_mode.write_text("ok")
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            status = admin.get(f"/api/v1/actions/sends/{send_id}")
            assert status.status_code == 200
            if status.json()["status"] in {"done", "failed"}:
                break
            time.sleep(0.1)
        assert status.json()["status"] == "done", status.text
        assert status.json()["reason"] is None
        (grant,) = stack.sql(
            "migrator",
            "metrics_book",
            "select g.consumed_at,s.started_at,s.finished_at from action_send_grant g "
            "join action_send s on s.id=g.send_id where g.send_id=$1",
            (send_id,),
        )
        assert grant["consumed_at"] == grant["started_at"]
        assert grant["consumed_at"] is not None and grant["finished_at"] is not None
        action_mode.write_text("hold")
        second = admin.post(endpoint, json={**payload, "press_id": str(uuid4())})
        assert second.status_code == 202, second.text
        assert_private_child(stack, action_child(stack), users=(1000, 1002))
        action_mode.write_text("ok")
        second_url = f"/api/v1/actions/sends/{second.json()['send_id']}"
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            ended = admin.get(second_url).json()
            if ended["status"] in {"done", "failed"}:
                break
            time.sleep(0.1)
        assert ended["status"] == "done", ended
        # Observe a completed iteration of the new dispatcher, not merely a
        # healthy supervisor still doing its cold-start release preflight.
        (before_restart,) = stack.sql(
            "jobs_rw", "metrics_book", "select clock_timestamp() as at"
        )
        stack.compose("restart", "jobs")
        deadline = time.monotonic() + 300  # The existing stack startup deadline.
        ready = False
        while time.monotonic() < deadline:
            (observed,) = stack.sql(
                # Its own login: another one is not shown what a session runs.
                "sync_grant_consumer",
                "metrics_book",
                "select exists(select from pg_stat_activity "
                "where application_name='metrics_book_action_worker' "
                "and backend_start>%s::timestamptz and state='idle' "
                "and query='select pg_advisory_unlock_all()') as ready",
                (before_restart["at"],),
            )
            ready = observed["ready"] is True
            if ready:
                break
            time.sleep(0.5)
        assert ready, "Restarted action dispatcher did not complete an iteration"
        # The two sends, and neither again.
        assert len(recipient(stack, "action_events.json")) == 2
        assert admin.get(f"/api/v1/actions/sends/{send_id}").json()["status"] == "done"
    except Exception as failure:
        # Capture only closed status/categories before fixture teardown removes
        # the queue and processes. Never attach payloads, credentials or raw logs.
        diagnostic = action_failure_diagnostics(stack, send_id)
        failure.add_note("Safe action delivery diagnostic: " + json.dumps(diagnostic))
        try:
            state = CORE_ROOT / ".metrics_book/state/e2e/action-delivery"
            state.mkdir(parents=True, exist_ok=True)
            (state / "last.json").write_text(json.dumps(diagnostic) + "\n")
        except OSError:
            failure.add_note("Safe action delivery diagnostic artifact unavailable")
        raise
    finally:
        action_mode.write_text("ok")
        if paused:
            stack.compose("unpause", "jobs")


def test_a_decided_action_leaves_no_value_in_any_log(sync_stack: E2eStack) -> None:
    """A press and the question before the send: no container logs what was typed,
    the row's value or the person's address."""
    stack = sync_stack
    if not stack.sql(
        "migrator",
        "metrics_book",
        "select id from catalog_node where id='dimension:dim_sync_contacts.contact_id'",
    ):
        published = stack.run_job("chain")
        assert (published.status, published.error) == ("passed", None), published
    email = "dev@metrics-book.test"
    admin = stack.signed_in_client(email)
    page = admin.post(
        "/api/v1/query",
        json={
            "dataset": "sync_contacts",
            "aql": "explore { dimensions { state: dim_sync_contacts.decided_state } }",
        },
    )
    assert page.status_code == 200, page.text
    assert page.json()["result"]["records"] == [[DECIDED_STATE]]
    typed = f"typed-{uuid4()}"
    endpoint = "/api/v1/actions/send_decided_task"
    since = (datetime.now(UTC) - timedelta(seconds=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    before = len(recipient(stack, "action_events.json"))
    refused = admin.post(
        endpoint,
        json={
            "entity_key": "contact-1",
            "fields": {"note": "refused"},
            "press_id": str(uuid4()),
        },
    )
    assert refused.status_code == 403, refused.text
    assert refused.json()["error"] == "actions.refused"
    pressed = admin.post(
        endpoint,
        json={
            "entity_key": "contact-1",
            "fields": {"note": typed},
            "press_id": str(uuid4()),
        },
    )
    assert pressed.status_code == 202, pressed.text
    send_id = pressed.json()["send_id"]
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        status = admin.get(f"/api/v1/actions/sends/{send_id}").json()
        if status["status"] not in {"pending", "sending"}:
            break
        time.sleep(0.2)
    assert status["status"] == "done", status
    events = recipient(stack, "action_events.json")[before:]
    assert [event["body"]["fields"] for event in events] == [{"note": typed}]
    # It was asked about twice: at the press, and before it left.
    asked = stack.sql(
        "migrator",
        "metrics_book",
        "select action,status,after from audit_event where resource_kind='action' "
        "and resource_id='send_decided_task' and decision='allow' "
        "and action in ('run','release') and after is not null order by id",
    )
    submitted = {
        "policy": "decided_task",
        "fields": ["note"],
        "row": ["dim_sync_contacts.decided_state"],
    }
    assert [(row["action"], row["status"]) for row in asked] == [
        ("run", "accepted"),
        ("release", "released"),
    ]
    assert all(row["after"] == {"submitted": submitted} for row in asked)
    logs = stack.compose("logs", "--no-color", "--since", since)
    # Cerbos and the api both wrote in that time, so silence proves something.
    assert "cerbos" in logs and "/api/v1/actions/" in logs
    for value in (typed, DECIDED_STATE, email):
        lines = [line for line in logs.splitlines() if value in line]
        # The container and the count, so a failure repeats no value.
        assert not lines, sorted({line.split("|", 1)[0].strip() for line in lines})


def test_grants_preflight_and_api_deadline(
    sync_stack: E2eStack, summary: list[str]
) -> None:
    stack = sync_stack
    limits = json.loads(
        run(
            [
                "docker",
                "inspect",
                "--format",
                "{{json .HostConfig}}",
                stack.services()["api"]["Name"],
            ]
        )
    )
    # The api runs under the limits compose resolves, which follow the host's size.
    config = json.loads(stack.compose("config", "--format", "json"))
    configured = config["services"]["api"]["deploy"]["resources"]["limits"]
    assert limits["Memory"] == int(configured["memory"])
    assert 512 <= limits["Memory"] / 2**20 <= API_MEMORY_MAX_MIB
    assert limits["NanoCpus"] == float(configured["cpus"]) * 1e9 > 0
    records = stack.sql(
        "migrator",
        "metrics_book",
        "select r.operation,r.rows,r.bytes,r.requests,r.callback_requests,"
        "extract(epoch from (r.completed_at-r.admitted_at))*1000 as milliseconds,"
        "g.fields,g.released_at,g.consumed_at,g.limits,a.decision "
        "from sync_authorization_request r join sync_grant g on g.request_id=r.id "
        "join audit_event a on a.id=g.audit_id where r.sync_name='contacts'",
    )
    reads = [r for r in records if r["operation"] == "read"]
    sends = [r for r in records if r["operation"] == "send"]
    assert len(reads) == 1 and len(sends) == 4
    assert reads[0]["released_at"] is not None
    assert all(
        r["consumed_at"] is not None and r["decision"] == "allow" for r in records
    )
    assert all(
        set(r["fields"]) == {"contact_id", "score", "published_id"} for r in records
    )
    assert all(0 <= float(r["milliseconds"]) < 2000 for r in records)
    assert sum(r["rows"] for r in sends) == 4
    assert all(r["requests"] == r["callback_requests"] == 1 for r in sends)
    summary.append(
        f"{stack.warehouse} grant maximum "
        f"{max(float(r['milliseconds']) for r in records):.2f} ms; "
        f"{time.strftime('%Y-%m-%d')} {os.uname().machine}, API 512 MiB/1 CPU"
    )
    # The serving generation is no longer leased once the private package owns it.
    (lease,) = stack.sql(
        "jobs_rw",
        "metrics_book",
        "select sync_generation_leased(%s) as leased",
        (stack.served_run(),),
    )
    assert lease == {"leased": False}


def test_cli_preview_has_exact_counts_without_sends(sync_stack: E2eStack) -> None:
    from reverse_etl_support import puts, sync_cli

    stack = sync_stack
    before = puts(stack)
    code, response = sync_cli(stack, "run", "preview", "--dry-run")
    assert code == 0, response
    result = wait_sync(stack, response["data"]["request_id"])
    assert result["status"] == "passed", result
    code, response = sync_cli(stack, "status", "preview")
    assert code == 0, response
    preview = response["data"]["preview"]
    assert preview["rows"] == preview["requests"] == 4
    assert preview["callback_requests"] == 4
    assert preview["reserve"] == 8
    assert preview["callback_sizes"] == [4]
    assert preview["bytes"] == sum(
        len(json.dumps(event["body"], separators=(",", ":")).encode())
        + len(event["body"]["external_id"])
        for event in puts(stack)
    )
    assert preview["omitted_rows"] == 4 and preview["truncated"] is False
    assert preview["fields"] == [
        ["contact_id", "external_id"],
        ["score", "value"],
        ["published_id", "generation"],
    ]
    assert puts(stack) == before
    (quota,) = stack.sql(
        "migrator",
        "metrics_book",
        "select count(*)::int as count from sync_quota where sync_name='preview'",
    )
    assert quota == {"count": 0}


def _status_observer_busy(code: int, status: object) -> bool:
    if code != 1 or not isinstance(status, dict) or status.get("ok") is not False:
        return False
    refusals = status.get("refusals")
    if not isinstance(refusals, list) or len(refusals) != 1:
        return False
    refusal = refusals[0]
    if (
        not isinstance(refusal, dict)
        or refusal.get("code") != "sync.unavailable"
        or refusal.get("field") != "host_observer"
        or not isinstance(refusal.get("value"), str)
    ):
        return False
    try:
        detail = json.loads(refusal["value"])
    except ValueError:
        return False
    return (
        isinstance(detail, dict)
        and type(detail.get("exit_code")) is int
        and detail
        == {
            "cause": "observer_exit",
            "exit_code": 1,
            "observer_reason": "sync_observer_busy",
        }
    )


def _observed_status(stack: E2eStack, name: str) -> tuple[int, Any]:
    # A busy lane refusal says to wait and rerun; an agent does, for 30 s.
    deadline = time.monotonic() + 30
    code = 1
    status: Any = None
    while time.monotonic() < deadline:
        try:
            code, status = sync_cli(
                stack, "status", name, observe=True, deadline=deadline
            )
        except subprocess.TimeoutExpired:
            return 1, {"cause": "sync_status_observation_timeout"}
        except json.JSONDecodeError:
            return 1, {"cause": "sync_status_invalid_json"}
        if not _status_observer_busy(code, status):
            return code, status
        time.sleep(max(0, min(0.25, deadline - time.monotonic())))
    return code, status


def test_discard_preview_and_discard_send_nothing(sync_stack: E2eStack) -> None:
    # Sync health is one series for every sync, and later tests leave syncs
    # failed on purpose, so this runs before them (source order within the group).
    from reverse_etl_support import mode, puts, queue, wait_alert

    stack = sync_stack
    since = len(recipient(stack))
    mode(stack, "refuse")
    try:
        failed = wait_sync(stack, queue(stack, "failed"))
        assert failed["status"] == "failed", failed
    finally:
        mode(stack, "ok")
    stack.wait_metric(
        'ALERTS{alertname="metrics_book_job_exit_failed",job="sync",alertstate="firing"}',
        1,
    )
    wait_alert(stack, "firing", since)
    before = puts(stack)
    code, preview = sync_cli(
        stack, "discard", "failed", "--expect", failed["id"], "--dry-run"
    )
    assert code == 0, preview
    assert preview["data"]["discard_preview"]["packages"] > 0
    assert puts(stack) == before
    code, queued = sync_cli(stack, "discard", "failed", "--expect", failed["id"])
    assert code == 0, queued
    discarded = wait_sync(stack, queued["data"]["request_id"])
    assert discarded["status"] == "passed", discarded
    assert puts(stack) == before
    code, status = _observed_status(stack, "failed")
    data = status.get("data") if isinstance(status, dict) else None
    assert (
        code == 0
        and isinstance(data, dict)
        and data.get("observed") is True
        and data.get("pending") is False
    ), json.dumps({"exit_code": code, "status": status, "lane": lane_holders(stack)})
    assert puts(stack) == before
    stack.wait_metric('job_exit_code{job="sync"}', 0)
    wait_alert(stack, "resolved", since)


def test_crash_preserves_renderer_publish_and_replay(
    sync_stack: E2eStack, summary: list[str]
) -> None:
    from concurrent.futures import ThreadPoolExecutor

    from reverse_etl_support import (
        assert_private_child,
        lane_pids,
        mode,
        puts,
        queue,
        resume_renderer,
        wait_alert,
        wait_puts,
    )

    stack = sync_stack
    # On its own stack no earlier sync test has published the generation it
    # replays, so it publishes one first, as a targeted invocation would.
    if not stack.sql(
        "migrator",
        "metrics_book",
        "select id from catalog_node where id='dimension:dim_sync_contacts.contact_id'",
    ):
        first = stack.run_job("chain")
        assert (first.status, first.error) == ("passed", None), first
    since = len(recipient(stack))
    original = stack.served_run()
    restarts = stack.jobs_restarts()
    count = len(puts(stack))
    started = time.monotonic()
    with ThreadPoolExecutor(max_workers=1) as executor:
        build = executor.submit(stack.run_job, "chain")
        mode(stack, "refuse")
        try:
            rejected = wait_sync(
                stack, queue(stack, "failed_publish", source_run_id=original)
            )
            # Whole, so a refusal before the send names its field and value:
            # pytest cuts a dict short, and several causes share one code.
            refusal = json.dumps(rejected, default=str)
            assert rejected["status"] == "failed", refusal
            assert rejected["detail"]["code"] == "sync.contract", refusal
            assert len(puts(stack)) == count + 1
            assert puts(stack)[-1]["credential_ok"] is True
            assert stack.served_run() == original
            assert not build.done()
        finally:
            mode(stack, "ok")
        discard = stack.signed_in_client("dev@metrics-book.test").post(
            "/api/v1/sync/failed_publish/discard", json={"expect": rejected["id"]}
        )
        assert discard.status_code == 202, json.dumps(
            {
                "response": discard.text,
                "review": stack.sql(
                    "migrator",
                    "metrics_book",
                    "select at,decision,status from audit_event "
                    "where action='sync_verification' order by id desc limit 5",
                ),
            },
            default=str,
        )
        assert wait_sync(stack, discard.json()["request_id"])["status"] == "passed"
        count = len(puts(stack))
        deadline = time.monotonic() + 1800
        while time.monotonic() < deadline and not build.done():
            if lane_pids(stack)["1002"]:
                break
            time.sleep(0.1)
        else:
            raise AssertionError("The live renderer was not observed")
        # Cleanup must overlap the live renderer, so its supervisor is held
        # before the replay starts, however quickly Chromium finishes.
        peer = lane_pids(stack, "hold")["held_renderer"][0]
        try:
            mode(stack, "hold")
            request = queue(stack, "replay", source_run_id=original)
            wait_puts(stack, count + 1)
            first_seen = time.monotonic()
            (handoff,) = stack.sql(
                "migrator",
                "metrics_book",
                "select bool_and(g.released_at is not null) as released "
                "from sync_grant g join sync_authorization_request r "
                "on r.id=g.request_id "
                "where r.sync_name='replay' and r.operation='read'",
            )
            assert handoff == {"released": True}
            (lease,) = stack.sql(
                "jobs_rw",
                "metrics_book",
                "select sync_generation_leased(%s) as leased",
                (original,),
            )
            assert lease == {"leased": False}
            lanes = lane_pids(stack)
            assert peer in lanes["1002"] and len(lanes["1003"]) == 1, lanes
            assert_private_child(stack, lanes["1003"][0], users=(1000, 1002, 1003))
            lane_pids(stack, "kill")
            held_seconds = time.monotonic() - first_seen
            failed = wait_sync(stack, request)
            assert failed["status"] == "failed", failed
            # The recipient answers nothing while it holds. After SEND_SECONDS
            # the sender gives up and dlt sends the same record again, so a
            # slow machine reaches the kill with more than one send. Each must
            # be the first one again: same key, value and generation.
            held = puts(stack)[count:]
            assert all(put == held[0] for put in held), held
            assert 1 <= len(held) <= 1 + held_seconds // SEND_SECONDS, held_seconds
            count += len(held)
            assert peer in lane_pids(stack)["1002"]
        finally:
            try:
                mode(stack, "ok")
            finally:
                resume_renderer(stack, peer)
        published = build.result(timeout=1800)
    assert published.status == "passed", published
    assert stack.served_run() == published.id != original
    previews = [step for step in stack.steps(published.id) if step["kind"] == "preview"]
    assert previews and all(step["status"] == "passed" for step in previews), (
        json.dumps(
            [
                {
                    "status": step["status"],
                    "code": (step["detail"] or {}).get("code"),
                    "target": (step["detail"] or {}).get("page")
                    or (step["detail"] or {}).get("report"),
                    "role": (step["detail"] or {}).get("role"),
                    "theme": (step["detail"] or {}).get("theme"),
                    "cause": (step["detail"] or {}).get("cause"),
                    "started_at": str(step["started_at"]),
                    "wall_ms": step["wall_ms"],
                }
                for step in previews
                if step["status"] != "passed"
            ]
        )
        if previews
        else "no preview steps"
    )
    assert stack.jobs_restarts() == restarts
    assert len(puts(stack)) == count
    _, observation = _observed_status(stack, "replay")
    assert observation.get("data", {}).get("observed") is True, json.dumps(observation)
    assert observation["data"]["pending"] is True
    assert observation["data"]["possible_ambiguity"] is True
    stack.compose("restart", "jobs")
    stack.compose("up", "--detach", "--wait", "jobs")
    _, rebuilt = _observed_status(stack, "replay")
    for field in ("pending", "possible_ambiguity", "observed"):
        assert rebuilt["data"][field] == observation["data"][field]
    stack.wait_metric(
        'ALERTS{alertname="metrics_book_job_exit_failed",job="sync",alertstate="firing"}',
        1,
    )
    wait_alert(stack, "firing", since)
    (window,) = stack.sql(
        "migrator",
        "metrics_book",
        "select bool_and(started_at+interval '900 seconds' "
        ">= clock_timestamp()+interval '120 seconds') "
        "as open from sync_quota where sync_name='replay'",
    )
    assert window == {"open": True}, "Replay quota has less than 120 seconds left"
    # Both retries name the same failed request. Neither may bypass the real
    # minimum interval or send the accepted row again.
    for _ in range(2):
        refused = wait_sync(stack, queue(stack, "replay", resume=failed["id"]))
        assert refused["status"] == "failed", refused
        assert refused["detail"]["code"] == "sync.quota_exceeded", refused
        assert len(puts(stack)) == count
        decisions = stack.sql(
            "migrator",
            "metrics_book",
            "select r.operation,g.consumed_at,a.decision,a.status "
            "from sync_authorization_request r join sync_grant g on g.request_id=r.id "
            "join audit_event a on a.id=g.audit_id where r.invocation_run_id=$1",
            (refused["id"],),
        )
        assert decisions == [
            {
                "operation": "read",
                "consumed_at": None,
                "decision": "allow",
                "status": "ok",
            }
        ]
        assert (
            stack.sql(
                "migrator",
                "metrics_book",
                "select a.id from audit_event a join sync_authorization_request r "
                "on r.id=a.request_id where r.invocation_run_id=$1 "
                "and a.action='sync_result'",
                (refused["id"],),
            )
            == []
        )
    # Prove the failed sync does not pin a generation retired by real publications.
    removed: set[str] = set()
    for _ in range(2):
        later = stack.run_job("chain")
        assert later.status == "passed", later
        removed.update(
            run_id
            for step in stack.steps(later.id)
            if step["kind"] == "prune"
            for run_id in step["detail"].get("run_ids", [])
        )
    from datetime import datetime
    from math import ceil

    from metrics_book_runner.warehouses.duckdb import READER_GRACE_SECONDS

    for _ in range(ceil(READER_GRACE_SECONDS / 10) + 3):
        if original in removed:
            break
        pruned = stack.run_job("prune")
        assert pruned.status == "passed", pruned
        removed.update(
            run_id
            for step in stack.steps(pruned.id)
            if step["kind"] == "prune"
            for run_id in step["detail"].get("run_ids", [])
        )
        retained = {
            run_id
            for step in stack.steps(pruned.id)
            if step["kind"] == "prune"
            for field in ("waiting_run_ids", "leased_run_ids")
            for run_id in step["detail"].get(field, [])
        }
        assert original in removed or original in retained
        for step in stack.steps(pruned.id):
            if step["kind"] != "prune" or original not in step["detail"].get(
                "waiting_run_ids", []
            ):
                continue
            retired_at = stack.jobs_python(
                """
import json, os, sys
from pathlib import Path
retired = Path.from_uri(os.environ['ANFRA_CONFIG_URI']) / 'retired.json'
print(json.dumps(json.loads(retired.read_text())[sys.argv[1]]))
""",
                original,
                worker=True,
            )
            started_at_epoch = datetime.fromisoformat(step["started_at"]).timestamp()
            assert retired_at + READER_GRACE_SECONDS > started_at_epoch
        if original in removed:
            break
        time.sleep(10)
    else:
        raise AssertionError("Prune did not remove the retired generation")
    summary.append(
        f"{stack.warehouse} crash with publish and alerts "
        f"{time.monotonic() - started:.2f} s"
    )


def test_ineligible_and_private_address_send_nothing(
    sync_stack: E2eStack, summary: list[str]
) -> None:
    from reverse_etl_support import puts, queue

    stack = sync_stack
    before = puts(stack)
    admin = stack.signed_in_client("dev@metrics-book.test")
    started = time.monotonic()
    hidden = admin.post("/api/v1/sync/private_contacts/run", json={})
    milliseconds = (time.monotonic() - started) * 1000
    missing = admin.post("/api/v1/sync/absent/run", json={})
    assert hidden.status_code == missing.status_code == 404
    assert hidden.json() == missing.json()
    assert milliseconds < 2000
    summary.append(
        f"{stack.warehouse} ineligible HTTP refusal {milliseconds:.2f} ms; "
        f"{time.strftime('%Y-%m-%d')} {os.uname().machine}, API 512 MiB/1 CPU"
    )
    assert stack.jobs_python(
        "import json,socket; print(json.dumps(sorted({r[4][0] for r in "
        "socket.getaddrinfo('shared.test',443,type=socket.SOCK_STREAM)})))"
    ) == ["100.64.0.1"]
    for name in ("shared_address", "private_address"):
        result = wait_sync(stack, queue(stack, name))
        assert result["status"] == "failed", result
        assert result["detail"]["code"] == "sync.destination_address", result
        assert puts(stack) == before


def test_preflight_refuses_above_512_kib_without_sends(sync_stack: E2eStack) -> None:
    from reverse_etl_support import puts, queue

    stack = sync_stack
    before = puts(stack)
    result = wait_sync(stack, queue(stack, "oversized"))
    assert result["status"] == "failed", result
    assert puts(stack) == before
    grants = stack.sql(
        "migrator",
        "metrics_book",
        "select r.operation,g.consumed_at,g.released_at "
        "from sync_authorization_request r "
        "join sync_grant g on g.request_id=r.id where r.sync_name='oversized'",
    )
    assert len(grants) == 1 and grants[0]["operation"] == "read", grants
    # The read started, refused on its bound and never handed its input to dlt.
    assert grants[0]["consumed_at"] is not None, json.dumps(grants, default=str)
    assert grants[0]["released_at"] is None, json.dumps([grants, result], default=str)
    assert result["detail"]["code"] == "sync.limit_exceeded", result


@pytest.mark.parametrize("fault", ["absent", "wrong_sha", "expired"])
def test_invalid_review_evidence_cannot_queue(sync_stack: E2eStack, fault: str) -> None:
    from reverse_etl_support import change_evidence, puts

    stack = sync_stack
    admin = stack.signed_in_client("dev@metrics-book.test")
    before = puts(stack)
    replies = stack.root.parent / "recipient/replies.json"
    original = replies.read_bytes()
    replies.write_text("{}")
    if fault == "absent":
        change_evidence(
            stack, "update sync_verification set is_current=false where is_current"
        )
    elif fault == "wrong_sha":
        change_evidence(
            stack,
            "update sync_verification set git_sha=$1 where is_current",
            ("0" * 40,),
        )
    else:
        change_evidence(
            stack,
            "update sync_verification set verified_at=now()-interval '10 minutes', "
            "expires_at=now()-interval '5 minutes' where is_current",
        )
    try:
        assert admin.get("/api/v1/verify/review").json()["verified"] is False
        refused = admin.post("/api/v1/sync/contacts/run", json={})
        assert refused.status_code == 503
        assert puts(stack) == before
    finally:
        replies.write_bytes(original)
        # Only the real HTTPS review verifier may restore positive evidence.
        stack.compose("restart", "api")
        stack.wait_api()
        assert admin.get("/api/v1/verify/review").json()["verified"] is True


def test_revoked_review_stops_next_send(sync_stack: E2eStack) -> None:
    from reverse_etl_support import change_evidence, mode, puts, queue, wait_puts

    stack = sync_stack
    replies = stack.root.parent / "recipient/replies.json"
    original = replies.read_bytes()
    before = len(puts(stack))
    mode(stack, "hold")
    try:
        request = queue(stack, "revoked")
        wait_puts(stack, before + 1)
        assert puts(stack)[-1]["credential_ok"] is True
        replies.write_text("{}")
        change_evidence(
            stack, "update sync_verification set is_current=false where is_current"
        )
        mode(stack, "ok")
        refused = wait_sync(stack, request)
        assert refused["status"] == "failed", refused
        assert len(puts(stack)) == before + 1
        decisions = stack.sql(
            "migrator",
            "metrics_book",
            "select r.completed_at from sync_authorization_request r "
            "where r.invocation_run_id=$1 and r.operation='send' "
            "and not exists(select from sync_grant g where g.request_id=r.id)",
            (refused["id"],),
        )
        # Missing review evidence cannot certify even a persisted refusal.
        assert decisions == [{"completed_at": None}]
    finally:
        mode(stack, "ok")
        replies.write_bytes(original)
        stack.compose("restart", "api")
        stack.wait_api()
        assert (
            stack.signed_in_client("dev@metrics-book.test")
            .get("/api/v1/verify/review")
            .json()["verified"]
            is True
        )


def test_cerbos_grant_refusal_meets_api_deadline(
    sync_stack: E2eStack, summary: list[str]
) -> None:
    from reverse_etl_support import puts, queue

    stack = sync_stack
    before = puts(stack)
    refused = wait_sync(stack, queue(stack, "denied_read"))
    assert refused["status"] == "failed", refused
    assert puts(stack) == before
    (decision,) = stack.sql(
        "migrator",
        "metrics_book",
        "select extract(epoch from (r.completed_at-r.admitted_at))*1000 "
        "as milliseconds,a.decision from sync_authorization_request r "
        "join audit_event a on a.request_id=r.id and a.action='sync_decision' "
        "where r.invocation_run_id=$1 and r.operation='read' "
        "and not exists(select from sync_grant g where g.request_id=r.id)",
        (refused["id"],),
    )
    assert decision["decision"] == "deny" and decision["milliseconds"] is not None
    milliseconds = float(decision["milliseconds"])
    assert 0 <= milliseconds < 2000
    summary.append(
        f"{stack.warehouse} grant refusal {milliseconds:.2f} ms; "
        f"{time.strftime('%Y-%m-%d')} {os.uname().machine}, API 512 MiB/1 CPU"
    )


def test_export_role_and_destination_credentials_remain_confined(
    sync_stack: E2eStack,
) -> None:
    stack = sync_stack
    stack.compose(
        "exec",
        "-T",
        "api",
        "node",
        "-e",
        "if(Object.keys(process.env).some(k=>k.startsWith('DESTINATION__')))process.exit(1)",
    )
    stack.compose(
        "exec",
        "-T",
        "jobs",
        "python",
        "-I",
        "-c",
        """
import os,psycopg
url = os.environ['WAREHOUSE_EXPORT_READER_DATABASE_URL']
with psycopg.connect(url,autocommit=True) as db:
    assert db.execute("select current_user").fetchone()==('warehouse_export_reader',)
    assert db.execute("select count(*) from pg_roles where rolname=current_user and "
        "not (rolsuper or rolinherit or rolcreatedb or rolcreaterole "
        "or rolreplication or rolbypassrls)").fetchone()==(1,)
    assert db.execute("select count(*) from pg_class c "
        "join pg_namespace n on n.oid=c.relnamespace "
        "where n.nspname not in ('pg_catalog','information_schema') "
        "and n.nspname not like 'pg_toast%%' "
        "and c.relkind in ('r','p','v','m','f') "
        "and has_table_privilege(c.oid,'INSERT,UPDATE,DELETE,TRUNCATE')"
        ).fetchone()==(0,)
    try:
        db.execute("create table public.forbidden_sync_write(id integer)")
    except psycopg.errors.InsufficientPrivilege:
        pass
    else:
        raise AssertionError('Export identity can create tables')
""",
    )


def test_issued_grants_enforce_hard_caps(sync_stack: E2eStack) -> None:
    # Exercise constraints on a real API-issued grant, rolling back each probe.
    sync_stack.compose(
        "exec",
        "-T",
        "api",
        "node",
        "--input-type=module",
        "-e",
        """
import assert from 'node:assert/strict';
import pg from 'pg';
const db=new pg.Client({connectionString:process.env.MIGRATOR_DATABASE_URL});
await db.connect();
try {
  const {rows:[{id,limits}]}=await db.query(
    'select id,limits from sync_grant order by issued_at limit 1');
  const probes=[[2000,524288,true],[2001,524288,false],[2000,524289,false]];
  for (const [rows,bytes,valid] of probes) {
    await db.query('begin');
    try {
      await db.query('update sync_grant set limits=$1 where id=$2',
        [{...limits,max_rows:rows,max_bytes:bytes},id]);
      assert.equal(valid,true,'Above-ceiling grant was accepted');
    } catch(error) {
      assert.equal(valid,false);
      assert.equal(error.code,'23514');
      assert.equal(error.constraint,'sync_grant_limits_check');
    } finally { await db.query('rollback'); }
  }
} finally { await db.end(); }
""",
    )


@pytest.mark.parametrize(
    "location", [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]
)
def test_review_reads_each_codeowners_location(
    sync_stack: E2eStack, location: str
) -> None:
    stack = sync_stack
    replies = stack.root.parent / "recipient/replies.json"
    original = replies.read_bytes()
    values = json.loads(original)
    locations = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]
    try:
        for key in values:
            if any(
                key.startswith(f"/contents/{prior}?")
                for prior in locations[: locations.index(location)]
            ):
                values[key] = {"status": 404, "body": {}}
        replies.write_text(json.dumps(values))
        stack.compose("restart", "api")
        stack.wait_api()
        assert (
            stack.signed_in_client("dev@metrics-book.test")
            .get("/api/v1/verify/review")
            .json()["verified"]
            is True
        )
        assert any(
            event.get("path", "").startswith(f"/contents/{location}?")
            for event in recipient(stack)
        )
    finally:
        replies.write_bytes(original)
        stack.compose("restart", "api")
        stack.wait_api()


@pytest.mark.parametrize("executable", ["jobs", "pipelines"])
def test_build_requires_executable_ownership(
    sync_stack: E2eStack, executable: str
) -> None:
    from reverse_etl_support import check_definitions, git

    stack = sync_stack
    branch = git(stack.root, "branch", "--show-current")
    git(stack.root, "switch", "-c", "unowned_" + executable)
    try:
        for path in (".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"):
            (stack.root / path).write_text(f"* @owner\n/{executable}/ @unapproved\n")
        git(stack.root, "add", ".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS")
        for _ in range(2):
            git(
                stack.root,
                "commit",
                "--allow-empty",
                "-m",
                "Check executable coverage",
            )
        git(
            stack.root,
            "update-ref",
            "refs/remotes/origin/ownership_base",
            git(stack.root, "rev-parse", "HEAD^1"),
        )
        code, findings = check_definitions(stack, "ownership_base")
        assert code == 1, findings
        assert any(
            f["code"] == "sync.review_required"
            and executable in f["value"]
            and f["rule"] == "trusted owners required"
            for f in findings
        ), findings
    finally:
        git(stack.root, "switch", branch)
        git(stack.root, "update-ref", "-d", "refs/remotes/origin/ownership_base")


def test_build_refuses_semantically_unmapped_fields(sync_stack: E2eStack) -> None:
    import yaml
    from reverse_etl_support import check_definitions, git

    stack = sync_stack
    path = stack.root / "syncs.yml"
    original = path.read_bytes()
    definitions = yaml.safe_load(original)
    definitions["syncs"][0]["columns"]["internal_id"] = "hidden"
    git(stack.root, "update-ref", "refs/remotes/origin/mapping_base", "HEAD^1")
    try:
        path.write_text(yaml.safe_dump(definitions))
        code, findings = check_definitions(stack, "mapping_base")
        assert code == 1, findings
        assert any(
            f["code"] == "project.unusable"
            and f["field"] == "columns"
            and f["value"] == 0
            and f["suggestion"] == "Expose one visible direct dimension per column."
            for f in findings
        ), findings
    finally:
        path.write_bytes(original)
        git(stack.root, "update-ref", "-d", "refs/remotes/origin/mapping_base")
