from pathlib import Path

import pytest
import testkit
import yaml
from templates_support import install, lock_files, run_templates

from metrics_book.semantic_rules.aml import read_aml
from metrics_book.semantic_rules.rules import metric_sections, tags_of


@pytest.mark.parametrize(
    ("areas", "expected_count"),
    [
        (("sales", "profit", "returns"), 53),
        (("marketing", "customers", "inventory", "operations", "site"), 63),
    ],
)
def test_template_explains_how_to_read_every_metric(
    repo_root: Path,
    areas: tuple[str, ...],
    expected_count: int,
) -> None:
    template = repo_root / "templates/ecommerce"
    metrics = [
        field
        for area in areas
        for block in read_aml(
            template / f"semantic/datasets/ecommerce_{area}.dataset.aml"
        )
        for field in block.fields
        if field.kind == "metric"
    ]
    assert len(metrics) == expected_count
    for metric in metrics:
        assert len(tags_of(metric, "importance:")) == 1, metric.name
        assert len(tags_of(metric, "owner:")) == 1, metric.name
        sections = metric_sections(metric.description or "")
        assert sections["Read it by"], metric.name
        if "role:building_block" not in metric.tags:
            for section in ("Why it matters", "Decisions", "When it moves"):
                assert sections[section], metric.name
    for area in areas:
        assert (
            1
            <= sum(
                "importance:critical" in metric.tags
                and any(tag.startswith(f"domain:{area}.") for tag in metric.tags)
                for metric in metrics
            )
            <= 4
        )
    for path in (template / "terms").glob("*.md"):
        frontmatter = yaml.safe_load(path.read_text().split("---")[1])
        assert frontmatter["group"], path


def test_area_cards_install_at_the_reading_path_with_labels_and_remove_cleanly(
    tmp_path: Path,
) -> None:
    project = testkit.project(tmp_path / "shop")
    result = install(project)
    assert result.exit_code == 0, result.output
    areas = project / "semantic/areas"
    assert {path.stem for path in areas.glob("*.yml")} == {
        "customers",
        "inventory",
        "marketing",
        "operations",
        "profit",
        "returns",
        "sales",
        "site",
    }
    locked = lock_files(project)
    for path in areas.glob("*.yml"):
        assert path.relative_to(project).as_posix() in locked
        card = yaml.safe_load(path.read_text())
        assert "# template: ecommerce@1" in path.read_text()
        assert all(card[key] for key in ("label", "line", "question", "order"))
    removed = run_templates("remove", project)
    assert removed.exit_code == 0, removed.output
    assert not list(areas.glob("*.yml"))
