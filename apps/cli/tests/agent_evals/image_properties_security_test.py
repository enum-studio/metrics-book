"""Properties of the eval image, read from one container started once per run.

The three tests share the session fixture `image_properties`, so they stay in
this one file and one xdist group: a run starts that container once.
"""

import json
import subprocess

import pytest


@pytest.mark.xdist_group("eval-image-properties")
def test_check_executables_are_private(
    image_properties: subprocess.CompletedProcess[str],
) -> None:
    assert json.loads(image_properties.stdout)["private"] is True


@pytest.mark.xdist_group("eval-image-properties")
def test_image_raw_data_contains_no_models(
    image_properties: subprocess.CompletedProcess[str],
) -> None:
    assert json.loads(image_properties.stdout)["raw"] is True


@pytest.mark.xdist_group("eval-image-properties")
def test_eval_docker_validators_run_offline(
    image_properties: subprocess.CompletedProcess[str],
) -> None:
    assert image_properties.returncode == 0, image_properties.stderr
    assert (
        "0.31.0-rc.2" in image_properties.stdout and "0.58.0" in image_properties.stdout
    )
