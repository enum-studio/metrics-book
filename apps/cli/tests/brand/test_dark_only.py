"""A project may bring only a dark logo or mark: the light one falls back to the
core's, drawn in the project's palette, and the build runs."""

from pathlib import Path

import pytest
import testkit
from brand_support import HARBOR, svg

from metrics_book.brand.assets import effective
from metrics_book.dev.brand_image import STAGE, stage_brand

DARK = svg(body='<rect width="10" height="10" fill="#e0b000"/>')
LIGHT = svg(body='<rect width="10" height="10" fill="#2a78d6"/>')


@pytest.mark.parametrize("role", ["logo", "mark"])
def test_only_a_dark_file_keeps_it_and_adds_the_cores_light_one(role: str) -> None:
    shown = effective({f"{role}-dark.svg": DARK}, HARBOR)
    assert shown[f"{role}-dark.svg"] == DARK
    assert shown[f"{role}.svg"] == effective({}, HARBOR)[f"{role}.svg"]


@pytest.mark.parametrize("role", ["logo", "mark"])
def test_only_a_light_file_stays_as_it_was(role: str) -> None:
    shown = effective({f"{role}.svg": LIGHT}, HARBOR)
    assert shown[f"{role}.svg"] == LIGHT
    assert f"{role}-dark.svg" not in shown


@pytest.mark.parametrize("name", ["logo-dark.svg", "mark-dark.svg"])
def test_a_project_with_only_a_dark_file_builds(name: str, tmp_path: Path) -> None:
    project = testkit.project(tmp_path / "acme")
    (project / "brand").mkdir(exist_ok=True)
    (project / "brand" / name).write_bytes(DARK)
    folder = stage_brand(project)
    assert folder == project / STAGE
    assert (folder / name).read_bytes() == DARK
    assert (folder / name.replace("-dark", "")).exists()
