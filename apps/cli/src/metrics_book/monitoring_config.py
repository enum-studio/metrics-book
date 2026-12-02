"""Render native monitoring configuration using public project settings only."""

import argparse
import json
import re
import shlex
import sys
import tempfile
from collections.abc import Mapping, Sequence
from dataclasses import asdict
from datetime import UTC, datetime
from pathlib import Path
from typing import Final
from urllib.parse import urlsplit

import croniter
import yaml

from metrics_book.assets import ASSETS
from metrics_book.monitoring_paths import MONITORING, mode_differs, validate_path
from metrics_book.output import codes
from metrics_book.output.refusal import Refusal
from metrics_book.output.result import Result
from metrics_book.perf.budgets import load_budgets
from metrics_book.perf.format import rules_path
from metrics_book.perf.rules import RulesDumper, render_rules
from metrics_book.project import ProjectError, parse_stack
from metrics_book.project.jobs import project_jobs, reported_jobs, reviewed_job
from metrics_book.project.schedules import (
    effective_schedules,
    maintenance_refusal,
    schedule_heartbeat_seconds,
)
from metrics_book.project.syncs import load_syncs

HERE = ASSETS / "stack/monitoring"
TRAEFIK_METRICS_HOSTS: Final = frozenset(
    {"traefik", "dokploy-traefik", "coolify-proxy", "host.docker.internal"}
)
PUBLIC_NAMES = (
    "ALERT_RECEIVER",
    "ALERT_EMAIL_TO",
    "ALERT_EMAIL_FROM",
    "ALERT_EMAIL_SMARTHOST",
    "ALERT_EMAIL_USERNAME",
    "TRAEFIK_METRICS_URL",
)
TRANSFORM_PASSED = (
    "max(max_over_time(job_last_success_timestamp_seconds"
    '{job=~"chain|transform"}[31d])) > 0'
)


class MonitoringError(ProjectError):
    def __init__(self, refusal: Refusal, exit_code: int = 1) -> None:
        self.refusal, self.exit_code = refusal, exit_code
        super().__init__(json.dumps(asdict(refusal)))


def public_text(value: str) -> str:
    return re.sub(r"(//)[^/?#]*@", r"\1", value)


def invalid_setting(
    field: str,
    value: str | float | None,
    rule: str,
    suggestion: str,
    code: str = codes.MONITORING_SETTING_INVALID,
    exit_code: int = 1,
) -> MonitoringError:
    # Even a refused public URL can contain mistakenly supplied credentials.
    if isinstance(value, str):
        value = len(value)
    return MonitoringError(
        Refusal(code, field, value, public_text(rule), public_text(suggestion)),
        exit_code,
    )


def monitoring_content(
    project_root: Path,
    environ: Mapping[str, str] | None = None,
    *,
    templates: Path = HERE,
    verify_rules: bool = True,
) -> dict[str, str]:
    """Render public settings; leave secret expansion to each native process.

    Raises ProjectError for invalid public settings or stale generated budgets.
    The renderer never looks up a credential or copies one into its output.
    """
    core = not (project_root / "stack.yml").is_file()
    project = project_root / "examples/ecommerce" if core else project_root
    validate_path(project, project / MONITORING, directory=True)
    stack = parse_stack(
        (project / "stack.yml").read_text(),
        allow_missing_search=(project / "access/anonymous.yml").exists(),
    )
    if "unknown" in project_jobs(project):
        raise ProjectError(
            "jobs/unknown.py: every unreviewed job reports under the name unknown",
            field="jobs/unknown.py",
            value="unknown",
            suggestion="Rename jobs/unknown.py to a name that says what the job does.",
        )
    for index, schedule in enumerate(stack.schedules):
        if refusal := maintenance_refusal(schedule, index):
            raise MonitoringError(
                Refusal(
                    refusal["code"],
                    refusal["field"],
                    refusal["value"],
                    refusal["rule"],
                    refusal["suggestion"],
                )
            )
    settings = {
        name: (
            stack.monitoring.get(name.lower(), "")
            if environ is None
            else environ.get(name, "")
        )
        for name in PUBLIC_NAMES
    }
    if len(settings["TRAEFIK_METRICS_URL"]) > 2048:
        raise invalid_setting(
            "TRAEFIK_METRICS_URL",
            len(settings["TRAEFIK_METRICS_URL"]),
            "URL length must be <= 2048 characters",
            "Use a shorter literal URL",
            "monitoring_url_too_long",
        )
    for name, value in settings.items():
        if "%{" in value:
            raise invalid_setting(
                name,
                value,
                "Public settings cannot expand native environment variables",
                "Use a literal public setting without %{",
                "monitoring_public_expansion",
            )
    scrape = yaml.safe_load((templates / "scrape.yml").read_text())
    if target := settings["TRAEFIK_METRICS_URL"]:
        literal = re.fullmatch(
            r"https?://[A-Za-z0-9.-]+(?::([0-9]{1,5}))?(?:/[A-Za-z0-9_./-]*)?", target
        )
        if not literal or (literal[1] and not 1 <= int(literal[1]) <= 65535):
            raise invalid_setting(
                "TRAEFIK_METRICS_URL",
                target,
                "Use a literal http(s) host and path "
                "without credentials, query or fragment",
                "http://traefik:9100/metrics",
            )
        url = urlsplit(target)
        if url.hostname not in TRAEFIK_METRICS_HOSTS:
            raise invalid_setting(
                "TRAEFIK_METRICS_URL",
                target,
                "The host must be Traefik's container name on the monitoring network: "
                "traefik, dokploy-traefik or coolify-proxy, or host.docker.internal "
                "with a project-supplied mapping on Linux, which exposes every "
                "host port over plain HTTP",
                "http://traefik:9100/metrics",
                codes.MONITORING_TRAEFIK_HOST,
            )
        scrape["scrape_configs"].append(
            {
                "job_name": "traefik",
                "scheme": url.scheme,
                "metrics_path": url.path or "/metrics",
                "static_configs": [{"targets": [url.netloc]}],
                "metric_relabel_configs": [
                    {
                        "source_labels": ["__name__"],
                        "regex": "traefik_.*",
                        "action": "keep",
                    }
                ],
            }
        )
    receiver = settings["ALERT_RECEIVER"] or "webhook"
    if receiver == "telegram":
        raise invalid_setting(
            "ALERT_RECEIVER",
            receiver,
            "Telegram delivery failures expose bot tokens in logs",
            "Choose email, slack or webhook",
            "monitoring_receiver_unsafe",
        )
    forms = yaml.safe_load((templates / "alertmanager.yml").read_text())
    if receiver not in forms:
        raise invalid_setting(
            "ALERT_RECEIVER",
            receiver,
            "Choose a supported receiver",
            "Choose email, slack or webhook",
        )
    selected = forms[receiver]
    if receiver == "email":
        for name, field, pattern, example in (
            ("TO", "to", r"[A-Za-z0-9_.+-]+@[A-Za-z0-9.-]+", "alerts@example.invalid"),
            (
                "FROM",
                "from",
                r"[A-Za-z0-9_.+-]+@[A-Za-z0-9.-]+",
                "metrics-book@example.invalid",
            ),
            (
                "SMARTHOST",
                "smarthost",
                r"[A-Za-z0-9.-]+:[0-9]{1,5}",
                "mail.example.invalid:587",
            ),
            ("USERNAME", "auth_username", r"[A-Za-z0-9_.@+-]+", "metrics-book"),
        ):
            value = settings["ALERT_EMAIL_" + name]
            if not re.fullmatch(pattern, value) or (
                name == "SMARTHOST" and not 1 <= int(value.rsplit(":", 1)[1]) <= 65535
            ):
                raise invalid_setting(
                    "ALERT_EMAIL_" + name,
                    len(value) if name == "SMARTHOST" else value,
                    "A nonempty literal receiver setting is required",
                    example,
                )
            selected[0][field] = value
    alertmanager = {
        "route": {
            "receiver": receiver,
            "group_by": ["alertname", "job", "service"],
            "group_wait": "30s",
            "group_interval": "5m",
            "repeat_interval": "4h",
        },
        "receivers": [{"name": receiver, receiver + "_configs": selected}],
    }
    gatus = yaml.safe_load((templates / "gatus.yml").read_text())
    alerts = yaml.safe_load((templates / "alerts.yml").read_text())
    jobs: dict[str, int] = {}
    for schedule in effective_schedules(stack.schedules):
        job = reviewed_job(schedule.job, {"PROJECT_ROOT": str(project)})
        if job == "unknown":
            raise ProjectError(
                f"stack.yml: schedule job {schedule.job} needs a reviewed job module"
            )
        try:
            gap = schedule_heartbeat_seconds(
                schedule.cron,
                datetime(2026, 1, 1, tzinfo=UTC),
                schedule.max_wait_seconds,
            )
        except croniter.CroniterError as error:
            raise ProjectError(
                "stack.yml: schedules.cron must have a possible recurring occurrence"
            ) from error
        jobs[job] = max(jobs.get(job, 0), gap)
    heartbeats = dict(jobs)
    if load_syncs(project):
        heartbeats["sync"] = 120
    if "chain" in jobs and stack.report_previews:
        heartbeats["report_previews"] = jobs["chain"]
    # mbr reports every run it records, scheduled or requested, and Gatus
    # answers 404 to a key it does not list. Sync reports only its observer's
    # health, and explicitly disabled previews report nothing.
    reported = reported_jobs(project) - {"sync"}
    if not stack.report_previews:
        reported -= {"report_previews"}
    for job in sorted(reported | heartbeats.keys()):
        gatus["external-endpoints"].append(
            {
                "name": job,
                "group": "jobs",
                "token": "${GATUS_TOKEN}",
                **(
                    {"heartbeat": {"interval": f"{heartbeats[job]}s"}}
                    if job in heartbeats
                    else {}
                ),
            }
        )
    deadline_jobs = set(jobs)
    if "sync" in heartbeats:
        deadline_jobs.add("sync")
        alerts["groups"][-1]["rules"].append(
            {
                "alert": "metrics_book_sync_observer_failed",
                "expr": 'metrics_book_sync_observer_failed{job="sync"} != 0 '
                "or (time() - metrics_book_sync_observed_timestamp_seconds"
                '{job="sync"} > 120) '
                'or absent(metrics_book_sync_observed_timestamp_seconds{job="sync"})',
                "for": "2m",
                "labels": {"job": "sync"},
            }
        )
    for job in sorted(deadline_jobs):
        for name, metric, condition in (
            (
                "deadline_missed",
                "job_next_deadline_timestamp_seconds",
                "time() > {metric}",
            ),
            (
                "schedule_stale",
                "job_schedule_observed_timestamp_seconds",
                "time() - {metric} > 120",
            ),
        ):
            selector = f'{metric}{{job="{job}"}}'
            expression = condition.format(metric=selector)
            if job == "sync" and name == "deadline_missed":
                expression += (
                    " and on (job) (time() - "
                    'metrics_book_sync_observed_timestamp_seconds{job="sync"} <= 120)'
                )
            alerts["groups"][-1]["rules"].append(
                {
                    "alert": "metrics_book_job_" + name,
                    "expr": expression,
                    "for": "2m",
                    "labels": {"job": job},
                }
            )
            alerts["groups"][-1]["rules"].append(
                {
                    "alert": "metrics_book_job_"
                    + name.replace("missed", "missing").replace("stale", "missing"),
                    "expr": f"absent({selector}) and on () "
                    '(min(time() - tfirst_over_time(up{job="node"}[31d])) > 120)',
                    "labels": {"job": job},
                }
            )
    content = {
        name: yaml.dump(document, Dumper=RulesDumper, sort_keys=False, width=1000)
        for name, document in (
            ("scrape.yml", scrape),
            ("alerts.yml", alerts),
            ("alertmanager.yml", alertmanager),
            ("gatus.yml", gatus),
        )
    }
    name = "alertmanager-entrypoint.sh"
    content[name] = (templates / name).read_text()
    budgets = load_budgets(project)
    content["rules.yml"] = render_rules(budgets)
    if budgets.entries:
        rules = rules_path(project_root)
        validate_path(project_root, rules, directory=False)
        expected = render_rules(budgets)
        if verify_rules and (
            not rules.is_file() or rules.read_bytes() != expected.encode()
        ):
            raise ProjectError("stack/monitoring/rules.yml: stale budgets; run mb fmt")
        document = yaml.safe_load(expected)
        transform_budgets = {
            entry.name
            for entry in budgets.entries
            if entry.measure == "transform_wall_ms"
        }
        for group in document["groups"]:
            for rule in group["rules"]:
                rule["for"] = "2m"
                if rule["labels"]["name"] in transform_budgets:
                    rule["expr"] = f"({rule['expr']}) and on () ({TRANSFORM_PASSED})"
        content["rules.yml"] = yaml.dump(
            document, Dumper=RulesDumper, sort_keys=False, width=1000
        )
    return content


def differing_files(
    project_root: Path, destination: Path, content: Mapping[str, str]
) -> list[str]:
    validate_path(project_root, destination, directory=True)
    differing = [
        name
        for name, text in content.items()
        if not (destination / name).is_file()
        or (destination / name).read_bytes() != text.encode()
        or mode_differs((destination / name).lstat().st_mode, name.endswith(".sh"))
    ]
    if destination.is_dir():
        differing.extend(
            sorted({path.name for path in destination.iterdir()} - content.keys())
        )
    return differing


def render_monitoring(
    project_root: Path,
    destination: Path,
    environ: Mapping[str, str] | None = None,
    *,
    templates: Path = HERE,
) -> tuple[Path, ...]:
    validate_path(project_root, destination, directory=True)
    content = monitoring_content(project_root, environ, templates=templates)
    return write_monitoring(project_root, destination, content)


def write_monitoring(
    project_root: Path, destination: Path, content: Mapping[str, str]
) -> tuple[Path, ...]:
    validate_path(project_root, destination, directory=True)
    if not differing_files(project_root, destination, content):
        return tuple(destination / name for name in content)
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as temporary:
        pending = Path(temporary) / "pending"
        pending.mkdir()
        for name, text in content.items():
            (pending / name).write_text(text)
            (pending / name).chmod(0o755 if name.endswith(".sh") else 0o644)
        backup = Path(temporary) / "previous"
        if destination.exists():
            destination.rename(backup)
        try:
            pending.rename(destination)
        except OSError:
            if backup.exists():
                backup.rename(destination)
            raise
    return tuple(destination / name for name in content)


def main(
    argv: Sequence[str] | None = None,
    *,
    default_root: Path | None = None,
    templates: Path = HERE,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project-root", type=Path, default=default_root or Path.cwd())
    parser.add_argument("--destination", type=Path)
    parser.add_argument("--json", action="store_true", dest="json_output")
    parser.add_argument(
        "--check",
        action="store_true",
        help="Compare a named destination's bytes, file set and executable modes",
    )
    args = parser.parse_args(argv)
    destination = (
        args.destination or args.project_root / ".metrics_book/stack/monitoring/runtime"
    )
    changed: tuple[str, ...] = ()
    suggestion = shlex.join(
        [
            sys.executable,
            "-I",
            *(
                [str(templates / "config.py")]
                if (templates / "config.py").is_file()
                else ["-m", "metrics_book.monitoring_config"]
            ),
            "--project-root",
            str(args.project_root),
            "--destination",
            str(destination),
        ]
    )
    try:
        if args.check and args.destination is None:
            raise invalid_setting(
                "destination",
                None,
                "--check requires a named destination",
                suggestion,
                "monitoring_destination_required",
                2,
            )
        validate_path(args.project_root, destination, directory=True)
        if args.check:
            content = monitoring_content(args.project_root, templates=templates)
            stale = differing_files(args.project_root, destination, content)
            if stale:
                raise invalid_setting(
                    "destination",
                    str(destination),
                    "stale monitoring files: " + ", ".join(stale),
                    suggestion,
                    codes.MONITORING_CONFIG_STALE,
                )
        else:
            changed = tuple(
                str(path)
                for path in render_monitoring(
                    args.project_root,
                    destination,
                    templates=templates,
                )
            )
    except MonitoringError as error:
        if args.json_output:
            print(
                json.dumps(
                    Result(refusals=(error.refusal,)).document("monitoring config")
                )
            )
        else:
            print(str(error), file=sys.stderr)
        return error.exit_code
    except (OSError, ValueError, ProjectError) as error:
        refusal = invalid_setting("monitoring", None, str(error), suggestion)
        if args.json_output:
            print(
                json.dumps(
                    Result(refusals=(refusal.refusal,)).document("monitoring config")
                )
            )
        else:
            print(str(refusal), file=sys.stderr)
        return 1
    if args.json_output:
        print(json.dumps(Result(changed=changed).document("monitoring config")))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
