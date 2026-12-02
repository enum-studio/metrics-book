"""The exact static monitoring assets permitted in a distribution."""

MONITORING_FILES = (
    "scrape.yml",
    "alerts.yml",
    "alertmanager.yml",
    "gatus.yml",
    "alertmanager-entrypoint.sh",
    "host_metrics.py",
    "prove_host_unit.py",
    "prove_host_usage.py",
    "host_metrics.service",
    "host_metrics.timer",
    "filesystem/.gitkeep",
    "textfiles/.gitkeep",
)
MONITORING_ASSETS = {
    "assets/stack/monitoring": (*MONITORING_FILES, "prepare_store.py"),
    "dev/shipped/monitoring": MONITORING_FILES,
}
HOST_FILES = (
    "host_metrics.py",
    "host_metrics.service",
    "host_metrics.timer",
    "prepare_store.py",
    "alertmanager-entrypoint.sh",
)
