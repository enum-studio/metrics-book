from pathlib import Path

import pytest

from metrics_book.semantic_source import prepare_serving_source, read_semantic_source


def test_source_proof_covers_model_bytes_paths_case_and_every_dataset(tmp_path: Path):
    dataset = tmp_path / "sales.aml"
    dataset.write_text(
        "Dataset sales {} Dataset returns {description: 'Dataset fake {}'}"
    )
    model = tmp_path / "order.AML"
    model.write_text("Model order {}")
    digest = read_semantic_source(tmp_path)[0]
    (tmp_path / ".local.aml").write_text("intentionally not part of the image")
    assert read_semantic_source(tmp_path)[0] == digest
    model.write_text("Model order {description: 'changed'}")
    changed = read_semantic_source(tmp_path)[0]
    assert changed != digest
    model.rename(tmp_path / "renamed.aml")
    assert read_semantic_source(tmp_path)[0] not in (changed, digest)
    source = prepare_serving_source(tmp_path)
    assert dataset.read_text().count(f"metric mb_source_{source} ") == 2
    assert "'Dataset fake {}'" in dataset.read_text()
    with pytest.raises(ValueError, match="reserved"):
        prepare_serving_source(tmp_path)


@pytest.mark.parametrize(
    "aml",
    [
        "Dataset sales { metric x_mb_source_y { definition: @aql 1 ;; } }",
        "Dataset sales { dimension MB_SOURCE_name { type: 'text' } }",
        "Dataset mb_source_sales {}",
    ],
)
def test_a_name_that_contains_the_prefix_is_refused_as_the_api_refuses_it(
    tmp_path: Path, aml: str
):
    (tmp_path / "sales.aml").write_text(aml)
    with pytest.raises(ValueError, match="reserved"):
        read_semantic_source(tmp_path)


def test_unparsed_aml_with_the_prefix_in_any_case_is_refused(tmp_path: Path):
    (tmp_path / "sales.AML").write_text("Dataset s { metric n_MB_Source_x {} }")
    with pytest.raises(ValueError, match="reserved"):
        read_semantic_source(tmp_path)
