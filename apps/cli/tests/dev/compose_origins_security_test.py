"""The api binds a queued send to the origins in use, and jobs sends it: a compose
file that hands one of them alone the variables sends nothing, or for an app signs
for an address its page does not have."""

from pathlib import Path

import pytest
import yaml

FILES = (
    "stack/compose.yml",
    "apps/cli/src/metrics_book/assets/compose.yml",
    "examples/ecommerce/compose.yml",
)


@pytest.mark.parametrize("path", FILES)
@pytest.mark.parametrize("name", ["APP_ORIGINS", "CONNECTION_ORIGINS"])
def test_the_api_and_jobs_are_both_handed_the_origins(
    repo_root: Path, path: str, name: str
) -> None:
    services = yaml.safe_load((repo_root / path).read_text())["services"]
    for service in ("api", "jobs"):
        environment = services[service]["environment"]
        # No value here, so each takes the operator's.
        assert name in environment and environment[name] is None, service
