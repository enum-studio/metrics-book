from pathlib import Path

import pytest

from metrics_book.skills import AREAS, Area, RepoKind, area_path, repo_kind_of


@pytest.mark.parametrize(
    ("area", "core", "project"),
    [
        ("root", ".", "."),
        ("pipelines", "templates/ecommerce/sample_data", "pipelines"),
        ("transform", "templates/ecommerce/transform", "transform"),
        ("semantic", "templates/ecommerce/semantic", "semantic"),
        ("access", "templates/ecommerce/access", "access"),
        ("api", "apps/api", None),
        ("monitoring", "stack/monitoring", None),
    ],
)
def test_each_area_maps_to_a_folder_in_the_core_and_in_a_project(
    area: Area, core: str, project: str | None
) -> None:
    assert area_path(area, "core") == Path(core)
    assert area_path(area, "project") == (Path(project) if project else None)


def test_the_areas_are_the_seven_keys_the_lock_may_use() -> None:
    assert AREAS == (
        "root",
        "pipelines",
        "transform",
        "semantic",
        "access",
        "api",
        "monitoring",
    )


@pytest.mark.parametrize(
    ("files", "expected"),
    [(["stack.yml"], "project"), (["stack/compose.yml", "skills.lock.yml"], "core")],
)
def test_a_stack_yml_at_the_root_makes_a_project(
    tmp_path: Path, files: list[str], expected: RepoKind
) -> None:
    for name in files:
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / name).touch()

    assert repo_kind_of(tmp_path) == expected
