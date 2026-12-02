"""Private monitoring timing for e2e stacks, with production rules intact."""

from pathlib import Path
from typing import Any

import yaml

from metrics_book.monitoring_config import monitoring_content

PRIVATE_FILES = {
    "victoriametrics": ("scrape.yml",),
    "vmalert": ("alerts.yml", "rules.yml"),
    "alertmanager": ("alertmanager.yml",),
}


def use_test_monitoring(compose: dict[str, Any]) -> None:
    """Mount the private timing files over the rendered ones in compose."""
    compose["services"]["vmalert"]["command"].append("-evaluationInterval=5s")
    for service, filenames in PRIVATE_FILES.items():
        for mount in compose["services"][service]["volumes"]:
            if isinstance(mount, dict) and mount.get("target") in {
                "/config/" + filename for filename in filenames
            }:
                mount["source"] = "./test-monitoring/" + Path(mount["target"]).name


def render_test_monitoring(root: Path) -> None:
    destination = root / "test-monitoring"
    destination.mkdir(exist_ok=True)
    content = monitoring_content(
        root,
        None,
        templates=Path(__file__).resolve().parents[2] / "stack/monitoring",
    )
    for filename in (name for names in PRIVATE_FILES.values() for name in names):
        document = yaml.safe_load(content[filename])
        if filename == "scrape.yml":
            document["global"]["scrape_interval"] = "5s"
        elif filename == "alertmanager.yml":
            document["route"]["group_wait"] = "0s"
            # Resolved notifications wait for the next group interval.
            document["route"]["group_interval"] = "5s"
        else:
            for group in document["groups"]:
                group["interval"] = "5s"
                for rule in group["rules"]:
                    if "for" in rule:
                        rule["for"] = "5s"
        (destination / filename).write_text(yaml.safe_dump(document, sort_keys=False))
