from pathlib import Path

import pytest
import yaml

from metrics_book.agent_evals.setup import prepare
from metrics_book.templates.fills import FILLS, read_fills

CORE = Path(__file__).resolve().parents[4]


def staging_contracts(models: Path) -> set[str]:
    return {
        model["name"]
        for path in models.rglob("staging/staging.yml")
        for model in yaml.safe_load(path.read_text())["models"]
        if model["config"]["meta"].get("staging_contract") is True
    }


def test_eval_cache_project_installs_and_fills_every_staging_contract(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.chdir(tmp_path)
    prepare()
    models = tmp_path / "transform/models/templates/ecommerce"
    contracts = staging_contracts(models)
    assert contracts == staging_contracts(CORE / "templates/ecommerce/transform/models")
    fills = read_fills((tmp_path / FILLS).read_text())
    assert set(fills) == contracts
    assert fills["stg_conversion_rates_base__rates"] == [
        "stg_conversion_rates_base__sample_ecommerce_rates"
    ]
    assert all(
        list(models.rglob(f"staging/{name}.sql"))
        for names in fills.values()
        for name in names
    )
