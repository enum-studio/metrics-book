"""Prove named-volume preview renders and their audited definition reads."""

import json
from collections import Counter
from datetime import datetime, timedelta
from pathlib import Path

import yaml
from e2e_support import E2eStack, JobRun
from test_phase_7 import named_store_observations

from metrics_book.brand.look import modes_of
from metrics_book.project import ProjectLoader, load_project, parse_yaml
from metrics_book.project.pages import load_pages
from metrics_book.report_catalog import report_catalog

Preview = tuple[str, str, str, str]
DEFINITION_ROUTES = {
    "page": "/api/v1/pages/:path{.+?}",
    "report": r"/api/v1/reports/:path{.+\.html}/definition",
}


def declared_previews(root: Path) -> list[Preview]:
    accounts_path = "access/service_accounts.yml"
    accounts = parse_yaml(accounts_path, (root / accounts_path).read_text())
    (roles,) = [a["roles"] for a in accounts if a["name"] == "report_preview"]
    modes = modes_of(load_project(root).stack.brand)
    targets: list[Preview] = []
    for report in report_catalog(root):
        audience = report["audience"]
        assert isinstance(audience, list)
        targets.extend(
            ("report", str(report["path"]), role, theme)
            for role in audience
            for theme in modes
        )
    for page in load_pages(root):
        audience = page.document.get("audience", "everyone")
        targets.extend(
            ("page", page.path, role, theme)
            for role in roles
            if audience == "everyone" or role in audience
            for theme in modes
        )
    # Budget exhaustion may cut short the role currently rendering.
    role_order = list(dict.fromkeys(role for _, _, role, _ in targets))
    return sorted(targets, key=lambda target: role_order.index(target[2]))


def assert_previews(
    stack: E2eStack,
    chain: JobRun,
    report_count: int,
    *,
    page_count: int = 0,
    allow_budget: bool = False,
) -> list[str]:
    steps = [s for s in stack.steps(chain.id) if s["kind"] == "preview"]
    budget = [s for s in steps if s["detail"].get("code") == "preview_budget_exhausted"]
    failed = [
        f"{s['name']}:{s['detail'].get('page', s['detail'].get('report'))}:"
        f"{s['detail'].get('role')}:{s['detail'].get('theme')}:"
        f"{s['detail'].get('code')}"
        for s in steps
        if s["status"] != "passed" and not (allow_budget and s in budget)
    ]
    assert not failed, "\n".join(failed)
    assert (chain.status, chain.error) == ("passed", None)
    expected = declared_previews(stack.root)
    assert len(set(expected)) == len(expected)
    assert Counter(target[0] for target in expected) == Counter(
        report=report_count, page=page_count
    )
    if budget:
        assert allow_budget and len(budget) == 1 and steps[-1] == budget[0]
        assert budget[0]["name"] == "report_previews"
        assert budget[0]["status"] == "failed"
        steps = steps[:-1]
        assert len(steps) < len(expected), "A full render set cannot exhaust the budget"
        expected = expected[: len(steps)]
    completed: list[Preview] = []
    for step in steps:
        kind = step["name"].removesuffix("_preview")
        assert kind in DEFINITION_ROUTES and step["name"] == f"{kind}_preview"
        detail = step["detail"]
        completed.append((kind, detail[kind], detail["role"], detail["theme"]))
    if budget:
        assert completed == expected
    else:
        assert Counter(completed) == Counter(expected)

    rows = stack.sql(
        "jobs_rw",
        "metrics_book",
        "select 'report' as kind, report_path as path, role, theme, rendered_at, "
        "octet_length(png) as bytes, encode(substring(png for 8), 'hex') as signature "
        "from report_preview where run_id = %s "
        "union all "
        "select 'page', page_path, role, theme, rendered_at, "
        "octet_length(png), encode(substring(png for 8), 'hex') "
        "from page_preview where run_id = %s",
        [chain.id, chain.id],
    )
    assert Counter(
        (r["kind"], r["path"], r["role"], r["theme"]) for r in rows
    ) == Counter(expected)
    assert all(r["bytes"] > 8 and r["signature"] == "89504e470d0a1a0a" for r in rows)
    rendered_at = {
        (r["kind"], r["path"], r["role"], r["theme"]): datetime.fromisoformat(
            r["rendered_at"]
        )
        for r in rows
    }
    assert all(timestamp.utcoffset() is not None for timestamp in rendered_at.values())
    assert {
        (r["kind"], r["path"], r["role"], r["theme"]): r["bytes"] for r in rows
    } == {
        target: step["detail"]["bytes"]
        for target, step in zip(completed, steps, strict=True)
    }
    # Both bounds come from the database, not this reader's position in main.
    (window,) = stack.sql(
        "jobs_rw",
        "metrics_book",
        "select started_at, finished_at from run where id = %s",
        [chain.id],
    )
    start, end = (
        datetime.fromisoformat(window[k]) for k in ("started_at", "finished_at")
    )
    statuses: Counter[str] = Counter()
    definitions: dict[str, tuple[str, datetime]] = {}
    log_times = []
    errors = []
    refused = []
    for line in stack.compose("logs", "--no-color", "api").splitlines():
        try:
            record = json.loads(line[line.index("{") :])
        except (ValueError, json.JSONDecodeError):
            continue
        if record.get("msg") != "request" and record.get("level") != "error":
            continue
        at = datetime.fromisoformat(record["time"])
        log_times.append(at)
        began = at - timedelta(milliseconds=record.get("duration_ms", 0))
        if not start <= began <= end:
            continue
        if record.get("msg") == "request":
            statuses[str(record["status"])] += 1
            if record["status"] in (403, 429, 499, 503):
                refused.append(
                    (record["route"], record["status"], record["request_id"])
                )
            if (
                record["status"] == 200
                and record["method"] == "GET"
                and record["route"] in DEFINITION_ROUTES.values()
            ):
                definitions[record["request_id"]] = (record["route"], at)
        if record.get("level") == "error":
            errors.append(record.get("msg"))
    assert log_times and min(log_times) <= start, "Chain log window was rotated away"
    assert statuses or (budget and not expected), "No API requests in the chain window"
    assert not any(statuses[str(code)] for code in (403, 429, 499, 503)), refused
    assert not errors, errors
    audit = stack.sql(
        "migrator",
        "metrics_book",
        "select event.status,event.action,event.resource_kind,event.resource_id,"
        "event.decision,event.request_id,event.roles "
        "from audit_event event join run "
        "on event.at between run.started_at and run.finished_at "
        "where run.id = $1 and event.principal_id = 'report_preview'",
        [chain.id],
    )
    assert audit or (budget and not expected), (
        "No report_preview audit in the chain window"
    )
    assert not any(row["decision"] == "deny" for row in audit), audit
    assert not any(row["status"] == "unavailable" for row in audit)
    resources = {
        (DEFINITION_ROUTES[kind], kind, f"{kind}:{path}", (role,))
        for kind, path, role, _ in expected
    }
    authorized = {}
    for event in audit:
        request_id = event["request_id"]
        if request_id not in definitions:
            continue
        if (event["action"], event["status"], event["decision"]) != (
            "view",
            "ok",
            "allow",
        ):
            continue
        route, at = definitions[request_id]
        resource = (
            route,
            event["resource_kind"],
            event["resource_id"],
            tuple(event["roles"]),
        )
        assert resource in resources, resource
        authorized[request_id] = (resource, at)
    assert definitions.keys() == authorized.keys(), (
        "Definition reads without allow audit"
    )
    for target, step in zip(completed, steps, strict=True):
        kind, path, role, _ = target
        resource = (DEFINITION_ROUTES[kind], kind, f"{kind}:{path}", (role,))
        began = datetime.fromisoformat(step["started_at"])
        saved = rendered_at[target]
        assert start <= began < saved <= end, (target, began, saved)
        # Node truncates ISO timestamps to milliseconds. The entire logged
        # millisecond must be before the microsecond-precision database save.
        latest = saved - timedelta(milliseconds=1)
        assert any(
            actual == resource and began <= at <= latest
            for actual, at in authorized.values()
        ), ("No successful audited definition read for frame", target)
    unavailable = stack.signed_in_client("dev@metrics-book.test").get(
        "/api/v1/admin/audit",
        params={
            "principal": "report_preview",
            "status": "unavailable",
            "limit": 200,
            "from": start.isoformat(),
            "to": end.isoformat(),
        },
    )
    assert unavailable.status_code == 200
    assert unavailable.json()["events"] == []
    return [str(s["detail"]) for s in budget]


def prepare(root: Path) -> None:
    """The Postgres sample's copy, rendering one report and no pages.

    The sample's modules read no report, page or goal, so its chain renders
    only flash.html, and this proof shares the sample's stack and chain.
    """
    from test_semantic_filters import prepare as prepare_sample
    from testkit.reports import report_only

    prepare_sample(root)
    report_only(root)
    for report in (root / "semantic/apps").rglob("*.html"):
        if report.name != "flash.html":
            report.unlink()
    config = root / "stack.yml"
    # PyYAML's safe loader would read the `checks: off` key as the boolean false.
    document = yaml.load(config.read_text(), Loader=ProjectLoader)
    document.setdefault("reports", {})["previews"] = True
    config.write_text(yaml.safe_dump(document))


def test_one_postgres_report_preview(stack: E2eStack, first_run: JobRun) -> None:
    assert_previews(stack, first_run, 2)
    named_store_observations(stack)
