from collections.abc import Callable, Iterator
from contextlib import AbstractContextManager, contextmanager
from pathlib import Path
from types import ModuleType

import pytest
from anfra_check_support import write_root

from metrics_book.anfra_check import check as anfra_validate
from metrics_book.checks import metric_values


@pytest.mark.parametrize("check", [anfra_validate, metric_values])
def test_anfra_staging_stays_private_and_is_removed(
    serving: Callable[..., AbstractContextManager[str]],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    check: ModuleType,
) -> None:
    root = write_root(tmp_path)
    (root / "metric_values.yml").write_text(
        "datasets: {sales: {breakdowns: {country: fct_orders.country_code}}}\n"
    )
    parents: list[Path] = []

    @contextmanager
    def inspect_staging(image: str, repo: Path) -> Iterator[str]:
        with serving(image, repo) as container:
            assert repo.name == "repo"
            assert repo.parent.stat().st_mode & 0o777 == 0o700
            assert repo.stat().st_mode & 0o777 == 0o755
            parents.append(repo.parent)
            yield container

    monkeypatch.setattr(check, "serving", inspect_staging)
    assert check.check_root(root) == []
    assert len(parents) == 1
    assert not parents[0].exists()
