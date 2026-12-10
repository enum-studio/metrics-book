"""The settings of the mart file rule (docs/standards/performance.md, Storage)."""

from pathlib import Path

import pytest
import yaml

from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.model import DEFAULTS
from metrics_book.output.refusal import RefusalError

SETTINGS = [
    ("max_files", 200, 1, 100000),
    ("min_median_file_bytes", 64 * 1024 * 1024, 1048576, 10737418240),
    ("small_file_count", 16, 1, 100000),
]


def write(root: Path, document: object) -> None:
    (root / "conventions.yml").write_text(yaml.safe_dump(document))


@pytest.mark.parametrize("name, default, low, high", SETTINGS)
def test_a_setting_has_its_default_and_loads_at_both_bounds(
    tmp_path: Path, name: str, default: int, low: int, high: int
) -> None:
    assert getattr(DEFAULTS, name) == default
    for value in (low, high):
        write(tmp_path, {"format": 1, "marts": {name: value}})
        loaded = load_conventions(tmp_path)
        assert loaded is not None
        assert getattr(loaded.conventions, name) == value
        assert f"marts.{name}" in loaded.set_rules


@pytest.mark.parametrize("name, default, low, high", SETTINGS)
def test_a_value_outside_the_bounds_is_refused_with_the_bounds(
    tmp_path: Path, name: str, default: int, low: int, high: int
) -> None:
    for value in (low - 1, high + 1, True, "many"):
        write(tmp_path, {"format": 1, "marts": {name: value}})
        with pytest.raises(RefusalError) as caught:
            load_conventions(tmp_path)
        (refusal,) = caught.value.refusals
        assert refusal.code == "conventions.invalid"
        assert refusal.field == f"conventions.yml:marts.{name}"
        assert refusal.value == value
        assert f"from {low} to {high}" in refusal.rule
        assert f"from {low} to {high}" in str(refusal.suggestion)
        assert f"default is {default}" in str(refusal.suggestion)


def test_only_the_file_count_rule_can_be_turned_off(tmp_path: Path) -> None:
    write(tmp_path, {"format": 1, "off": ["marts.max_files"]})
    loaded = load_conventions(tmp_path)
    assert loaded is not None and "marts.max_files" in loaded.off
    for name in ("min_median_file_bytes", "small_file_count"):
        write(tmp_path, {"format": 1, "off": [f"marts.{name}"]})
        with pytest.raises(RefusalError) as caught:
            load_conventions(tmp_path)
        assert {r.code for r in caught.value.refusals} == {"conventions.fixed"}
