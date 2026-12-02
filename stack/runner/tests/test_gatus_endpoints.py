"""Every job report mbr sends reaches an endpoint the mounted Gatus config lists.

Gatus answers 404 to a report for a key its config does not list, so a job
without an endpoint loses every report it makes.
"""

from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import pytest
import yaml

from metrics_book.monitoring_config import monitoring_content
from metrics_book.project.jobs import JOB_NAMES
from metrics_book_runner import report as report_module
from metrics_book_runner.report import Outcome, report

EXAMPLE = Path(__file__).resolve().parents[3] / "examples/ecommerce"
NOW = datetime(2026, 10, 25, 10, 0, tzinfo=UTC)


def gatus_key(group: str, name: str) -> str:
    """config/key/key.go at the pinned Gatus v5.37.0."""

    def sanitize(value: str) -> str:
        value = value.strip().lower()
        for character in "/_., #+&":
            value = value.replace(character, "-")
        return value

    return sanitize(group) + "_" + sanitize(name)


def mounted_gatus_config(project: Path) -> tuple[str, dict[str, Any]]:
    compose = yaml.safe_load((project / "compose.yml").read_text())
    services = compose["services"]
    for service in ("gatus", "jobs"):
        assert "GATUS_TOKEN" in services[service]["environment"], service
    (bind,) = (
        volume
        for volume in services["gatus"]["volumes"]
        if volume.get("target") == services["gatus"]["environment"]["GATUS_CONFIG_PATH"]
    )
    assert bind["type"] == "bind" and bind["read_only"] is True
    path = project / bind["source"]
    return path.read_text(), yaml.safe_load(path.read_text())


def test_every_job_report_has_a_gatus_endpoint(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    text, config = mounted_gatus_config(EXAMPLE)
    # mb dev up and mb build render this file; a stale copy is what Gatus reads.
    assert text == monitoring_content(EXAMPLE, {}, verify_rules=False)["gatus.yml"]
    endpoints = {
        gatus_key(entry["group"], entry["name"]): entry
        for entry in config["external-endpoints"]
    }
    sent: list[tuple[str, str, dict[str, str]]] = []
    monkeypatch.setattr(
        report_module,
        "send",
        lambda variable, origin, *, path, content, headers: sent.append(
            (variable, path, dict(headers))
        ),
    )
    environ = {
        "GATUS_URL": "http://gatus:8080",
        "GATUS_TOKEN": "synthetic-token",
        "PROJECT_ROOT": str(EXAMPLE),
    }
    project_jobs = {
        path.stem for path in (EXAMPLE / "jobs").glob("*.py") if path.stem[0] != "_"
    }
    for job in sorted(JOB_NAMES | project_jobs):
        for status in ("passed", "failed"):
            report(Outcome(job, "synthetic", status, NOW, NOW, None), environ)
    missing = set()
    for variable, path, headers in sent:
        assert variable == "GATUS_URL"
        assert headers == {"Authorization": "Bearer synthetic-token"}
        key = urlsplit(path).path.removeprefix("/api/v1/endpoints/")
        key = key.removesuffix("/external")
        if key not in endpoints:
            missing.add(key)
            continue
        # Gatus expands ${GATUS_TOKEN} from the environment compose gives it.
        assert endpoints[key]["token"] == "${GATUS_TOKEN}"
    assert sent and not missing, sorted(missing)
