import json
import os
import sys
import time
from collections.abc import Callable, Iterator, Mapping
from dataclasses import asdict
from pathlib import Path

import pytest
import yaml

# Share helpers without registering the normal harness's parametrized fixtures.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "e2e"))
from e2e_support import CORE_ROOT, E2eStack, make_project, run, running_stack
from preflight import CREDENTIALS, guarded_script, preflight
from testkit.names import checkout_id, label

from metrics_book.dev.identity import derive_dev_identity
from metrics_book.output.refusal import RefusalError, refuse

ProjectFactory = Callable[[Path, str, Mapping[str, object]], Path]


def pytest_configure(config: pytest.Config) -> None:
    state = CORE_ROOT / ".metrics_book/state/e2e_real"
    state.mkdir(parents=True, exist_ok=True)
    config.option.basetemp = str(state / "pytest")


@pytest.fixture(scope="module")
def project_factory() -> ProjectFactory:
    def create(parent: Path, warehouse: str, settings: Mapping[str, object]) -> Path:
        root = make_project(
            parent, warehouse, warehouse_settings=settings, name_containers=False
        )
        path = root / "stack.yml"
        path.write_text(path.read_text().replace("provider: sops", "provider: env"))
        path = root / "compose.yml"
        compose = yaml.safe_load(path.read_text())
        services = compose["services"]
        # Let the disposable CLI share API loopback without a port forwarder.
        port = derive_dev_identity(root).port
        services["api"]["environment"]["PORT"] = str(port)
        services["api"]["ports"] = [f"127.0.0.1:{port}:{port}"]
        services["jobs"]["environment"].update(
            {
                "SOURCES__SAMPLE_ECOMMERCE__END_DATE": "2026-10-24",
                "SOURCES__SAMPLE_ECOMMERCE__SEED": "42",
                "MB_E2E_BILLING_SINCE": str(time.time()),
            }
        )
        for pair in CREDENTIALS.values():
            services["jobs"]["environment"].update(dict.fromkeys(pair))
            services["anfra"].setdefault("environment", {})[pair[1]] = None
        for name in (*services, "warehouse_relay", "warehouse_gateway"):
            service = services.setdefault(name, {})
            # Compose refuses one name for a service with several containers.
            if "replicas" not in service.get("deploy", {}):
                service["container_name"] = label(
                    "mb_p12", checkout_id(CORE_ROOT), warehouse, name
                )
        path.write_text(yaml.safe_dump(compose, sort_keys=False))
        (root / "warehouse_drops.yml").write_text("""version: 1
drops:
  - id: real_account_scratch
    reason: Discard this run's scratch source
    schemas: [raw_e2e_probe]
    relations: []
""")
        identity = ["-c", "user.name=e2e", "-c", "user.email=e2e@localhost"]
        run(["git", "add", "--all"], cwd=root)
        message = "Configure the real-account run"
        run(["git", *identity, "commit", "-qm", message], cwd=root)
        return root

    return create


@pytest.fixture(scope="module")
def stack(
    project_factory: ProjectFactory, request: pytest.FixtureRequest
) -> Iterator[E2eStack]:
    warehouse = os.environ.get("MB_E2E_REAL_WAREHOUSE", "")
    try:
        if warehouse not in CREDENTIALS:
            raise refuse(
                "e2e_warehouse",
                "Select one real-account warehouse.",
                field="MB_E2E_REAL_WAREHOUSE",
                value="invalid selection",
                suggestion="Set MB_E2E_REAL_WAREHOUSE to bigquery or snowflake.",
            )
        settings = preflight(warehouse)
        if float(os.environ["SOURCES__SAMPLE_ECOMMERCE__SCALE"]) != 0.1:
            raise refuse(
                "e2e_golden_scale",
                "The golden answers were recorded at scale 0.1.",
                field="SOURCES__SAMPLE_ECOMMERCE__SCALE",
                value=float(os.environ["SOURCES__SAMPLE_ECOMMERCE__SCALE"]),
                suggestion=(
                    "Set SOURCES__SAMPLE_ECOMMERCE__SCALE=0.1 for this harness."
                ),
            )
    except RefusalError as error:
        pytest.fail(json.dumps([asdict(item) for item in error.refusals]))

    def checked_project(parent: Path, name: str) -> Path:
        root = project_factory(parent, name, settings)
        # SHOW metadata and namespace checks precede the worker's startup jobs.
        run(
            [sys.executable, "-", "guard", str(time.time())],
            cwd=root,
            stdin=guarded_script(request.module.WAREHOUSE),
        )
        return root

    # running_stack sets the sample scale from the group: 0.1 for this one.
    with running_stack(
        warehouse, group="real_account", project_factory=checked_project
    ) as running:
        yield running
