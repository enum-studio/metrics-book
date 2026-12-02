from pathlib import Path

import yaml

TEMPLATE = Path(__file__).resolve().parents[4] / "templates/ecommerce/transform"
# dbt maps `string` to the warehouse's own text type when it builds a contract.
# These names are one warehouse's spelling and fail or change meaning on another.
LITERAL_STRING_TYPES = {"varchar", "text", "char", "character varying", "nvarchar"}


def staging_files() -> list[Path]:
    return sorted(
        path
        for folder in ("models", "sample_models")
        for path in (TEMPLATE / folder).rglob("staging/*.yml")
    )


def test_staging_contracts_name_the_type_dbt_maps_per_adapter() -> None:
    files = staging_files()
    assert files, "no staging contract found"

    literal = [
        f"{path.relative_to(TEMPLATE)}: {model['name']}.{column['name']}"
        f" is {column['data_type']}"
        for path in files
        for model in yaml.safe_load(path.read_text()).get("models", [])
        for column in model.get("columns", [])
        if str(column.get("data_type", "")).lower() in LITERAL_STRING_TYPES
    ]

    assert literal == [], "write `data_type: string` in a staging contract"
