import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from metrics_book.definition_digest import PATHS, DefinitionError, definition_digest

# sync-review-digest_security_test.ts hashes git's tree of the same fixture.
TREE = Path(__file__).parent / "fixtures" / "definition_tree"
EXPECTED = (TREE / "expected_digest.txt").read_text().strip()


def test_digest_paths_have_explicit_core_owners(repo_root: Path) -> None:
    rules = [
        line.split()
        for line in (repo_root / ".github/CODEOWNERS").read_text().splitlines()
    ]
    for path in (
        "apps/cli/src/metrics_book/definition_digest.py",
        "apps/cli/src/metrics_book/assets/definition_paths.json",
        "apps/api/src/services/definition-paths.json",
        "apps/cli/src/metrics_book/project/codeowners.py",
        "**/stack.yml",
        "apps/api/vitest.config.ts",
        "apps/api/test/unit-files.json",
        "apps/api/test/unit-project.ts",
        "apps/api/test/global-setup.ts",
    ):
        assert [path, "@mbrummerstedt"] in rules


def test_files_hash_to_the_digest_the_api_computes_from_git() -> None:
    assert definition_digest(TREE) == EXPECTED


def test_dbt_lock_is_a_definition_input(tmp_path: Path) -> None:
    shutil.copytree(TREE, tmp_path, dirs_exist_ok=True)
    lock = tmp_path / "transform/package-lock.yml"
    lock.write_text("packages: []\n")
    locked = definition_digest(tmp_path)
    assert locked != EXPECTED
    lock.write_text("packages: []\nsha1_hash: changed\n")
    assert definition_digest(tmp_path) != locked


@pytest.mark.parametrize(
    "warehouse",
    [
        "type: bigquery\n  settings: {}",
        "type: duckdb\n  settings: {path: other.duckdb}",
    ],
)
def test_warehouse_changes_the_definition_digest(
    tmp_path: Path, warehouse: str
) -> None:
    empty = definition_digest(tmp_path)
    stack = tmp_path / "stack.yml"
    stack.write_text("warehouse:\n  type: duckdb\n  settings: {}\n")
    before = definition_digest(tmp_path)
    assert before != empty
    stack.write_text(f"warehouse:\n  {warehouse}\n")
    assert definition_digest(tmp_path) != before


def test_skips_only_what_the_build_writes_and_refuses_links(tmp_path: Path) -> None:
    tree = tmp_path / "tree"
    shutil.copytree(TREE, tree)
    for generated in (
        "transform/target/manifest.json",
        "transform/dbt_packages/utils/macro.sql",
        "transform/logs/dbt.log",
        "transform/.DS_Store",
        "semantic/.anfra/local.json",
        "pipelines/__pycache__/shop.cpython-312.pyc",
    ):
        (tree / generated).parent.mkdir(parents=True, exist_ok=True)
        (tree / generated).write_text("built")
    (tree / "transform/.env.private").symlink_to("missing")
    assert definition_digest(tree) == EXPECTED
    (tree / "semantic/metrics.aml").write_text("changed\n")
    assert definition_digest(tree) != EXPECTED
    (tree / "semantic/metrics.txt").symlink_to("../jobs/run")
    with pytest.raises(DefinitionError, match=r"semantic/metrics\.txt"):
        definition_digest(tree)


def test_cli_import_does_not_load_dbt() -> None:
    subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys; import metrics_book.cli; "
            "assert not any(n == 'dbt' or n.startswith('dbt.') for n in sys.modules)",
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        check=True,
        timeout=30,
    )


def test_jobs_context_ignores_every_digest_exclusion(repo_root: Path) -> None:
    patterns = set(
        (repo_root / "stack/project/jobs.Dockerfile.dockerignore")
        .read_text()
        .splitlines()
    )
    expected = set(PATHS["excluded_paths"])
    for key, pattern in (
        ("excluded_components", "**/{}"),
        ("excluded_component_prefixes", "**/{}*"),
        ("excluded_component_suffixes", "**/*{}"),
    ):
        expected.update(pattern.format(item) for item in PATHS[key])
    assert expected <= patterns


@pytest.mark.parametrize(
    "name",
    [
        "notes.md",
        ".gitkeep",
        "scripts/dev_anfra.py",
        "golden_queries/orders.yml",
        "model.AML",
        "other/report.html",
        "_meta.yaml",
        "nested/metric_values.yml",
        "metric_tree.schema.json",
    ],
)
def test_non_runtime_semantic_files_do_not_change_digest(
    tmp_path: Path, name: str
) -> None:
    before = definition_digest(tmp_path)
    path = tmp_path / "semantic" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("not a runtime input")
    assert definition_digest(tmp_path) == before


@pytest.mark.parametrize(
    "name",
    [
        "models/orders.aml",
        "apps/report.html",
        "apps/nested/_meta.yaml",
        "metric_tree.yml",
        "metric_tree/nested/metric_tree.yml",
        "metric_values.yml",
    ],
)
def test_runtime_semantic_files_change_digest(tmp_path: Path, name: str) -> None:
    before = definition_digest(tmp_path)
    path = tmp_path / "semantic" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("runtime definition")
    assert definition_digest(tmp_path) != before


@pytest.mark.parametrize(
    "name",
    [
        "orders.aml/child.aml",
        "apps/report.html/nested.html",
        "apps/_meta.yaml/nested.html",
        "metric_tree.yml/child.aml",
        "metric_tree/metric_tree.yml/child.aml",
        "metric_values.yml/child.aml",
        "apps/node_modules/report.html",
        "node_modules/model.aml",
    ],
)
def test_semantic_directories_cannot_expand_the_allowlist(
    tmp_path: Path, name: str
) -> None:
    before = definition_digest(tmp_path)
    path = tmp_path / "semantic" / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("not an allowed file")
    assert definition_digest(tmp_path) == before


@pytest.mark.parametrize(
    "name",
    [
        "shell.yml",
        "pages/overview.yml",
        "blocks/chart.js",
        "shell/tabs.js",
        "pages/partners/[partner].yml",
        "actions/note.yml",
        "records/note.yml",
        "connections/crm.yml",
        "apps/purchasing.yml",
        "handlers/publish_product.py",
        "alerts/up.yml",
        "semantic/areas/sales.yml",
        "styles.css",
    ],
)
def test_page_definitions_change_digest(tmp_path: Path, name: str) -> None:
    before = definition_digest(tmp_path)
    path = tmp_path / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("reviewed definition\n")
    assert definition_digest(tmp_path) != before


@pytest.mark.parametrize("name", ["brand/fonts/font.woff2", "palettes/shop.yml"])
def test_presentation_assets_do_not_change_sync_review(
    tmp_path: Path, name: str
) -> None:
    before = definition_digest(tmp_path)
    path = tmp_path / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("presentation only\n")
    assert definition_digest(tmp_path) == before


@pytest.mark.parametrize(
    "name",
    [
        "nested/chart.js",
        "nested/chart.mjs",
        "nested/chart.ts",
        "nested/chart.tsx",
        "chart.mjs",
        "chart.ts",
        "chart.tsx",
    ],
)
def test_only_current_top_level_javascript_blocks_change_digest(
    tmp_path: Path, name: str
) -> None:
    before = definition_digest(tmp_path)
    path = tmp_path / "blocks" / name
    path.parent.mkdir(parents=True)
    path.write_text("not an admitted block\n")
    assert definition_digest(tmp_path) == before


@pytest.mark.parametrize(
    "root",
    [
        "pages",
        "layouts",
        "blocks",
        "shell",
        "actions",
        "records",
        "connections",
        "apps",
        "alerts",
        "goals",
    ],
)
@pytest.mark.parametrize("name", [".gitkeep", "notes.md", "binary.bin", "script.py"])
def test_non_definition_files_never_enter_the_jobs_digest(
    tmp_path: Path, root: str, name: str
) -> None:
    before = definition_digest(tmp_path)
    path = tmp_path / root / name
    path.parent.mkdir(parents=True)
    path.write_text("not a definition\n")
    assert definition_digest(tmp_path) == before
    path.unlink()
    path.symlink_to("missing")
    with pytest.raises(DefinitionError, match=root):
        definition_digest(tmp_path)


@pytest.mark.parametrize(
    "name",
    [
        "pages/overview.yml/child.yml",
        "blocks/chart.js/child.tsx",
        "shell/nested/tabs.js",
        "actions/nested/note.yml",
        "records/nested/note.yml",
        "connections/nested/crm.yml",
        "apps/nested/purchasing.yml",
        "apps/purchasing.yaml",
        "handlers/nested/publish_product.py",
        "handlers/publish_product.sh",
        "alerts/nested/up.yml",
        "goals/x.yml/child.yml",
    ],
)
def test_definition_directories_cannot_expand_the_jobs_digest(
    tmp_path: Path, name: str
) -> None:
    before = definition_digest(tmp_path)
    path = tmp_path / name
    path.parent.mkdir(parents=True)
    path.write_text("not a definition\n")
    assert definition_digest(tmp_path) == before


def test_team_goal_definition_changes_digest(tmp_path: Path) -> None:
    before = definition_digest(tmp_path)
    path = tmp_path / "goals/2026/team.yml"
    path.parent.mkdir(parents=True)
    path.write_text("title: Team\n")
    assert definition_digest(tmp_path) != before
    path.unlink()
    path.symlink_to("missing")
    with pytest.raises(DefinitionError, match="goals"):
        definition_digest(tmp_path)
