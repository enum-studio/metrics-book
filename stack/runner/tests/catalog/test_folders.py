"""The README.md of each folder that holds one of the project's dbt models."""

from pathlib import Path

from metrics_book.project.model_folders import FolderReadme
from metrics_book_runner.catalog.folders import WARNING, read_model_folders


def model(package: str, path: str) -> dict[str, str]:
    return {
        "resource_type": "model",
        "package_name": package,
        "original_file_path": path,
    }


def test_reads_the_readme_of_each_model_folder_and_counts_unusable_ones(
    tmp_path: Path,
) -> None:
    transform = tmp_path / "transform"
    for folder, text in (
        ("models/staging", b"# staging\n\nOne model per source.\n"),
        ("models/marts", b"\xff"),
        # A name the catalog's table refuses: left out, not a failed sync.
        ("models/Sales Ops", b"# Sales Ops\n\nText.\n"),
        # Not a folder of the project's models: a package's, and a seed's.
        ("dbt_packages/dbt_utils/models", b"# utils\n\nNot ours.\n"),
        ("seeds", b"# seeds\n\nNot a model folder.\n"),
        # A Python model's folder: the catalog places only SQL models.
        ("models/scoring", b"# scoring\n\nPython models.\n"),
    ):
        (transform / folder).mkdir(parents=True)
        (transform / folder / "README.md").write_bytes(text)
    manifest = {
        "metadata": {"project_name": "shop"},
        "nodes": {
            "model.shop.stg": model("shop", "./models/staging/stg_orders.sql"),
            "model.shop.fct": model("shop", "models/marts/fct_orders.sql"),
            "model.shop.ops": model("shop", "models/Sales Ops/ops.sql"),
            "model.shop.score": model("shop", "models/scoring/score.py"),
            "model.dbt_utils.x": model(
                "dbt_utils", "dbt_packages/dbt_utils/models/x.sql"
            ),
            "seed.shop.s": {
                "resource_type": "seed",
                "package_name": "shop",
                "original_file_path": "seeds/s.csv",
            },
        },
    }
    warnings: dict[str, int] = {}

    found = read_model_folders(transform, manifest, warnings)

    assert found == {
        "models/staging": FolderReadme(
            "# staging\n\nOne model per source.", "One model per source."
        )
    }
    assert warnings == {WARNING: 2}
