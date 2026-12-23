"""A pipeline package's pipeline.yml, as the load job and mb check read it."""

from datetime import date
from pathlib import Path

import pytest

from metrics_book.checks.project_files import (
    pipeline_settings_findings,
    raw_lake_findings,
)
from metrics_book.output import codes
from metrics_book.project.pipelines import (
    DEFAULT_TIMEOUT_MINUTES,
    PipelineSettings,
    PipelineSettingsError,
    ResourceColumns,
    load_pipeline_settings,
)


def package(root: Path, text: str | None, name: str = "shop") -> Path:
    folder = root / "pipelines" / name
    folder.mkdir(parents=True)
    (folder / "__init__.py").write_text("")
    if text is not None:
        (folder / "pipeline.yml").write_text(text)
    return root


def test_a_package_without_the_file_runs_on_the_core_defaults(tmp_path: Path) -> None:
    settings = load_pipeline_settings(package(tmp_path, None), "shop")

    assert settings == PipelineSettings()
    assert settings.timeout_minutes == DEFAULT_TIMEOUT_MINUTES
    assert not settings.pseudonymizes


def test_the_file_sets_the_knobs_and_the_columns(tmp_path: Path) -> None:
    root = package(
        tmp_path,
        "timeout_minutes: 90\n"
        "buffer_max_items: 1000\n"
        "file_max_bytes: 67108864\n"
        "extract_workers: 2\n"
        "resources:\n"
        "  customers:\n"
        "    drop: [notes, avatar_base64]\n"
        "    pseudonymize: [email]\n",
    )

    settings = load_pipeline_settings(root, "shop")

    assert settings == PipelineSettings(
        timeout_minutes=90,
        buffer_max_items=1000,
        file_max_bytes=64 * 2**20,
        extract_workers=2,
        resources={
            "customers": ResourceColumns(
                drop=("notes", "avatar_base64"), pseudonymize=("email",)
            )
        },
    )
    assert settings.pseudonymizes


@pytest.mark.parametrize(
    ("text", "field", "value"),
    [
        ("normalize_workers: 4\n", "normalize_workers", "normalize_workers"),
        ("timeout_minutes: 0\n", "timeout_minutes", 0),
        ("buffer_max_items: true\n", "buffer_max_items", "bool"),
        ("file_max_bytes: 1024\n", "file_max_bytes", 1024),
        ("frozen: true\n", "frozen", "bool"),
        ("frozen:\n", "frozen", "NoneType"),
        ("frozen: ' '\n", "frozen", " "),
        (f"frozen: {'a' * 201}\n", "frozen", "a" * 201),
        ("copied_on: 2024-06-30\n", "copied_on", "2024-06-30"),
        ("frozen: Copy.\ncopied_on: June 2024\n", "copied_on", "June 2024"),
        ("frozen: Copy.\ncopied_on:\n", "copied_on", "NoneType"),
        ("frozen: Copy.\ncopied_on: 2024-02-31\n", "copied_on", "2024-02-31"),
        ("frozen: Copy.\ncopied_on: 20240630\n", "copied_on", 20240630),
        ("resources: [customers]\n", "resources", "list"),
        ("resources:\n  Customers: {drop: [a]}\n", "resources.Customers", "Customers"),
        ("resources:\n  customers: {}\n", "resources.customers", "dict"),
        ("resources:\n  customers: {mask: [a]}\n", "resources.customers.mask", "mask"),
        ("resources:\n  customers: {drop: []}\n", "resources.customers.drop", "list"),
        (
            "resources:\n  customers: {drop: [firstName]}\n",
            "resources.customers.drop",
            "firstName",
        ),
        (
            "resources:\n  customers: {pseudonymize: [customer__email]}\n",
            "resources.customers.pseudonymize",
            "customer__email",
        ),
        (
            "resources:\n  customers: {drop: [_dlt_id]}\n",
            "resources.customers.drop",
            "_dlt_id",
        ),
        (
            "resources:\n  customers: {drop: [a, a]}\n",
            "resources.customers.drop",
            "a",
        ),
        (
            "resources:\n  customers: {drop: [email], pseudonymize: [email]}\n",
            "resources.customers",
            "email",
        ),
    ],
)
def test_a_wrong_setting_refuses_with_the_field_and_a_suggestion(
    tmp_path: Path, text: str, field: str, value: object
) -> None:
    with pytest.raises(PipelineSettingsError) as raised:
        load_pipeline_settings(package(tmp_path, text), "shop")

    refusal = raised.value.refusal
    assert refusal.code == codes.PIPELINES_SETTINGS_INVALID
    assert refusal.field == f"pipelines/shop/pipeline.yml:{field}"
    assert refusal.value == value
    assert refusal.suggestion


def test_a_frozen_source_says_why_and_when_it_was_copied(tmp_path: Path) -> None:
    root = package(
        tmp_path,
        "frozen: One-time copy of the old shop system.\ncopied_on: 2024-06-30\n",
    )
    package(root, "extract_workers: 2\n", name="ads")

    assert (
        load_pipeline_settings(root, "shop").frozen
        == "One-time copy of the old shop system."
    )
    assert load_pipeline_settings(root, "shop").copied_on == date(2024, 6, 30)
    assert load_pipeline_settings(root, "ads").frozen is None
    assert pipeline_settings_findings(root) == []


def test_a_linked_file_is_refused(tmp_path: Path) -> None:
    root = package(tmp_path, None)
    (tmp_path / "elsewhere.yml").write_text("timeout_minutes: 5\n")
    (root / "pipelines/shop/pipeline.yml").symlink_to(tmp_path / "elsewhere.yml")

    with pytest.raises(PipelineSettingsError, match="regular file"):
        load_pipeline_settings(root, "shop")


def test_mb_check_reports_each_refusal_against_its_file(tmp_path: Path) -> None:
    root = package(tmp_path, "extract_workers: 99\n")
    package(root, "resources:\n  orders:\n    drop: [notes]\n", name="ads")

    (finding,) = pipeline_settings_findings(root)

    assert finding["file"] == str(root / "pipelines/shop/pipeline.yml")
    assert finding["code"] == codes.PIPELINES_SETTINGS_INVALID
    assert finding["field"] == "pipelines/shop/pipeline.yml:extract_workers"


def test_mb_check_reports_yaml_that_does_not_parse(tmp_path: Path) -> None:
    (finding,) = pipeline_settings_findings(package(tmp_path, "resources: [\n"))

    assert finding["code"] == codes.PIPELINES_SETTINGS_INVALID
    assert "pipelines/shop/pipeline.yml" in str(finding["what"])


def test_a_package_loads_into_the_build_file_unless_it_says_lake(
    tmp_path: Path,
) -> None:
    root = package(tmp_path, "extract_workers: 2\n")
    package(root, "store: lake\n", name="ads")

    assert load_pipeline_settings(root, "shop").store == "build"
    assert load_pipeline_settings(root, "ads").store == "lake"


@pytest.mark.parametrize("value", ["raw", "true", "[lake]"])
def test_an_unknown_store_is_refused(tmp_path: Path, value: str) -> None:
    root = package(tmp_path, f"store: {value}\n")

    with pytest.raises(PipelineSettingsError, match="is build or lake") as raised:
        load_pipeline_settings(root, "shop")
    assert raised.value.refusal.suggestion.startswith("Set store to lake")


def sources(root: Path, text: str) -> None:
    models = root / "transform/models/staging"
    models.mkdir(parents=True)
    (models / "_sources.yml").write_text(f"sources:\n{text}")


def test_a_source_names_the_raw_lake_when_and_only_when_it_is_loaded_there(
    tmp_path: Path,
) -> None:
    root = package(tmp_path, "store: lake\n")
    package(root, None, name="ads")
    sources(
        root,
        "  - {name: shop, schema: raw_shop}\n"
        "  - {name: raw_shop, database: raw_lake}\n"
        "  - {name: ads, schema: raw_ads, database: raw_lake}\n"
        "  - {name: raw_ads}\n",
    )

    findings = raw_lake_findings(root, "duckdb")

    assert [(finding["code"], finding["field"]) for finding in findings] == [
        (
            codes.PIPELINES_SOURCE_DATABASE,
            f"transform/models/staging/_sources.yml:sources.{name}.database",
        )
        for name in ("shop", "ads")
    ]
    assert "database: raw_lake" in str(findings[0]["suggestion"])


@pytest.mark.parametrize(
    ("store", "refused"),
    [(None, ["raw_ads", "shop"]), ("store: lake\n", ["raw_ads"])],
)
def test_dbt_yaml_is_read_as_dbt_reads_it(
    tmp_path: Path, store: str | None, refused: list[str]
) -> None:
    root = package(tmp_path, store)
    # shop takes its database from the merge key alone, and in any case.
    sources(
        root,
        "  - &lake {name: raw_ads, database: RAW_LAKE}\n"
        "  - {<<: *lake, name: shop, schema: raw_shop}\n",
    )
    (root / "transform/models/staging/broken.yml").write_text("sources: [")

    assert [
        str(finding["field"]).rsplit(".", 2)[1]
        for finding in raw_lake_findings(root, "duckdb")
    ] == refused


def test_a_pipeline_yml_that_is_refused_is_reported_once(tmp_path: Path) -> None:
    root = package(tmp_path, "store: raw\n")

    assert len(pipeline_settings_findings(root)) == 1
    assert raw_lake_findings(root, "duckdb") == []


def test_a_raw_lake_on_another_warehouse_is_refused(tmp_path: Path) -> None:
    root = package(tmp_path, "store: lake\n")

    (finding,) = raw_lake_findings(root, "bigquery")

    assert finding["field"] == "pipelines/shop/pipeline.yml:store"
