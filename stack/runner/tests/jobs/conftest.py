"""Fixtures shared by the jobs tests in every module and on every worker."""

from collections.abc import Iterator

import pytest
from sync_packaging_security_test import build_project_images
from uid_boundary_security_test import uid_image

__all__ = ["uid_image"]


@pytest.fixture(scope="session")
def project_images(
    uid_image: str, tmp_path_factory: pytest.TempPathFactory
) -> Iterator[tuple[str, str, str, str]]:
    # One definition here, so the four sync modules share one build per worker;
    # the runner conftest puts all their cases on one worker.
    yield from build_project_images(uid_image, tmp_path_factory)
