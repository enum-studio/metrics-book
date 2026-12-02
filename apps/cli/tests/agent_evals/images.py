import os
import subprocess
from pathlib import Path

import pytest
from cli_support import remove_images, resource_prefix
from docker_test_support import record_resource

from metrics_book.checks.test_images import ensure_image


@pytest.fixture(scope="session")
def eval_image(docker_engine: None, request: pytest.FixtureRequest) -> str:
    image = ensure_image(Path(__file__).resolve().parents[4], "eval")
    name = resource_prefix() + "-eval-image-" + os.environ["MB_CLI_RUN_ID"]
    record_resource("image", name)
    request.addfinalizer(lambda: remove_images(name))
    subprocess.run(["docker", "tag", image, name], check=True)
    return name
