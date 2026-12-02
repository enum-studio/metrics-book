from pathlib import Path

import pytest
import yaml

TEMPLATE = Path(__file__).resolve().parents[4] / "templates/ecommerce/transform"


@pytest.mark.parametrize("folder", ["models", "sample_models"])
def test_marts_and_sources_declare_neutral_string_types(folder: str) -> None:
    files = sorted((TEMPLATE / folder).rglob("marts/*.yml")) + sorted(
        (TEMPLATE / folder).glob("sources/*/*.yml")
    )
    assert files, f"no mart or source declaration in {folder}"
    text_columns = []
    for path in files:
        document = yaml.safe_load(path.read_text())
        relations = document.get("models", []) + [
            table
            for source in document.get("sources", [])
            for table in source["tables"]
        ]
        for relation in relations:
            for column in relation["columns"]:
                kind = str(column["data_type"]).lower()
                if any(word in kind for word in ("string", "varchar", "text", "char")):
                    text_columns.append((path, relation["name"], column["name"], kind))
    assert text_columns, "no text column found"
    assert [
        f"{path.relative_to(TEMPLATE)}: {model}.{column} is {kind}"
        for path, model, column, kind in text_columns
        if kind != "string"
    ] == [], "write data_type: string in mart and source declarations"
