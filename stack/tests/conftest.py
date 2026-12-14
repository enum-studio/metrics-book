from collections.abc import Callable
from pathlib import Path

import pytest
from warehouse_gateway_support import docker as execute_docker


@pytest.fixture(name="docker")
def docker_command(docker_engine: None) -> Callable[..., str]:
    return execute_docker


HERE = Path(__file__).parent


# tryfirst: xdist names each test's group in its own hook. The root conftest
# adds Docker markers later, so grouping here does not depend on those markers.
@pytest.hookimpl(tryfirst=True)
def pytest_collection_modifyitems(items: list[pytest.Item]) -> None:
    # A file's tests share its module-scoped images and fixed image tags, so
    # they stay on one worker; files run side by side.
    for item in items:
        # The hook sees every collected test; a run of all of stack/ keeps the
        # runner's own groups.
        if not item.path.is_relative_to(HERE):
            continue
        # The API image file only groups the cases that share a fixed image tag.
        if item.path.name == "api_image_files_security_test.py":
            continue
        # A test that names its own group, with image tags of its own, keeps it.
        if item.get_closest_marker("xdist_group") is not None:
            continue
        item.add_marker(pytest.mark.xdist_group(item.path.stem))
