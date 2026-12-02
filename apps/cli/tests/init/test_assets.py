import json
import runpy
import subprocess
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from metrics_book.assets import ASSETS
from metrics_book.dev.workspace import SHIPPED
from metrics_book.project import API_SCHEMA_BY_FILE

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "sync_assets.py"
FIX = "run `uv run python apps/cli/scripts/sync_assets.py` and commit what it writes"


@pytest.mark.parametrize(
    "path",
    [
        "standards/naming.md",
        "standards/sql.md",
        "standards/modeling.md",
        "project/agents_managed_block.md",
        "skills/semantic/define-metric/SKILL.md",
    ],
)
def test_default_style_guidance_points_to_project_conventions_first(path: str) -> None:
    lines = (ASSETS / path).read_text().splitlines()[:12]
    assert "If `.metrics_book/conventions.md` exists, read it first." in lines
    assert (
        "It changes only the style rules it lists, counts only when `mb check` passes,"
        in lines
    )
    assert "and never overrides the core rules." in lines


def is_ignored(path: Path) -> bool:
    """Local working state, like `.metrics_book/state/`, is ignored by the
    project's .gitignore and is no part of what mb writes into a project."""
    command = ["git", "check-ignore", "--quiet", str(path)]
    return subprocess.run(command, cwd=path.parent, check=False).returncode == 0


@pytest.fixture(scope="module")
def sync() -> dict[str, Any]:
    return runpy.run_path(str(SCRIPT))


def test_every_asset_equals_its_source_in_the_core(sync: dict[str, Any]) -> None:
    differences: Callable[..., list[Path]] = sync["differences"]

    assert (ASSETS / "project/codeowners").is_file()
    assert differences(sync["expected_assets"](), sync["ASSET_FOLDERS"]) == [], FIX
    for rule in (sync["REPOSITORY"] / ".semgrep/rules").glob("*.yml"):
        assert (ASSETS / "semgrep" / rule.name).read_bytes() == rule.read_bytes(), FIX


def test_examples_ecommerce_holds_what_this_mb_writes(sync: dict[str, Any]) -> None:
    differences: Callable[..., list[Path]] = sync["differences"]

    assert not {
        ".github/CODEOWNERS",
        ".metrics_book/managed.lock.yml",
        ".metrics_book/stack/monitoring/textfiles/.gitkeep",
    } & {
        path.relative_to(sync["EXAMPLE"]).as_posix()
        for path in sync["expected_example"]()
    }
    assert differences(sync["expected_example"](), sync["EXAMPLE_FOLDERS"]) == [], FIX


def test_examples_ecommerce_holds_the_access_policies_and_tests_mb_init_writes(
    sync: dict[str, Any],
) -> None:
    example: Path = sync["EXAMPLE"]
    expected = sync["expected_example"]()
    access = ASSETS / "project/access"
    shipped = [path for path in access.rglob("*") if path.is_file()]

    assert shipped
    for path in shipped:
        copy = example / "access" / path.relative_to(access)
        assert expected[copy] == path.read_text()
    # A policy the core drops is found stale in the example, not kept there.
    assert {example / "access/policies", example / "access/tests"} <= set(
        sync["EXAMPLE_FOLDERS"]
    )


def test_the_copies_cover_every_standard_semgrep_rule_and_bound_stack_file(
    sync: dict[str, Any],
) -> None:
    repository: Path = sync["REPOSITORY"]
    expected = sync["expected_assets"]()
    copied = {path.name for path in expected}

    assert {
        ASSETS / "stack" / path.relative_to(repository / "stack")
        for path in (repository / "stack/postgres/init").iterdir()
    } | {ASSETS / "stack/cerbos/config.yaml"} <= set(expected)

    assert {
        path.name for path in (repository / "docs/standards").glob("*.md")
    } <= copied
    assert {
        path.name for path in (repository / ".semgrep/rules").glob("*.yml")
    } <= copied
    assert "compose.yml" in copied


def test_a_changed_a_missing_and_a_stale_copy_are_each_found(
    sync: dict[str, Any], tmp_path: Path
) -> None:
    (tmp_path / "changed.md").write_text("edited by hand\n")
    (tmp_path / "same.md").write_text("as the source\n")
    (tmp_path / "stale.md").write_text("its source is gone\n")
    expected = {
        tmp_path / "changed.md": "the source\n",
        tmp_path / "same.md": "as the source\n",
        tmp_path / "missing.md": "a new source\n",
    }

    found = sync["differences"](expected, [tmp_path])

    assert found == [
        tmp_path / name for name in ["changed.md", "missing.md", "stale.md"]
    ]
    sync["write"](expected, [tmp_path])
    assert sync["differences"](expected, [tmp_path]) == []
    assert not (tmp_path / "stale.md").exists()


def test_a_stale_copy_is_found_in_a_folder_below_the_one_checked(
    sync: dict[str, Any], tmp_path: Path
) -> None:
    (tmp_path / "cerbos").mkdir()
    (tmp_path / "cerbos" / "old.yaml").write_text("its source is gone\n")

    assert sync["differences"]({}, [tmp_path]) == [tmp_path / "cerbos" / "old.yaml"]


def test_every_file_that_ships_into_a_project_is_checked_for_a_stale_copy(
    sync: dict[str, Any],
) -> None:
    asset_folders: tuple[Path, ...] = sync["ASSET_FOLDERS"]
    example_folders: tuple[Path, ...] = sync["EXAMPLE_FOLDERS"]
    shipped = [path for path in (ASSETS / "stack").rglob("*") if path.is_file()]
    managed = [
        path
        for path in (sync["EXAMPLE"] / ".metrics_book").rglob("*")
        if path.is_file() and not is_ignored(path)
    ]

    assert shipped
    assert managed
    for path in shipped:
        assert any(folder in path.parents for folder in asset_folders), path
    for path in managed:
        assert any(folder in path.parents for folder in example_folders), path


def test_the_dockerfiles_and_the_dev_overlay_mb_ships_are_copies_of_the_cores(
    sync: dict[str, Any],
) -> None:
    repository: Path = sync["REPOSITORY"]
    expected = sync["expected_assets"]()
    sources = {
        SHIPPED / "project" / path.name: path
        for path in (repository / "stack/project").iterdir()
    } | {SHIPPED / "dev/compose.dev.yml": repository / "stack/dev/compose.dev.yml"}

    assert sources
    for copy, source in sources.items():
        assert expected[copy] == source.read_text(), copy
    assert SHIPPED in sync["ASSET_FOLDERS"]


@pytest.mark.parametrize(
    ("core_file", "template"),
    [
        (".mcp.json", "mcp.json"),
        (".cursor/mcp.json", "cursor_mcp.json"),
        (".cursor/cli.json", "cursor_cli.json"),
        (".codex/config.toml", "codex_config.toml"),
        (".codex/rules/default.rules", "codex_rules.rules"),
    ],
)
def test_each_agent_tool_config_a_project_gets_is_the_cores(
    sync: dict[str, Any], core_file: str, template: str
) -> None:
    copy = ASSETS / "agent_configs" / template
    source = sync["REPOSITORY"] / core_file

    assert sync["expected_assets"]()[copy] == source.read_text()
    assert ASSETS / "agent_configs" in sync["ASSET_FOLDERS"]


def test_a_projects_claude_settings_are_the_cores_deny_list_and_its_own_allow_list(
    sync: dict[str, Any], repo_root: Path
) -> None:
    core = json.loads((repo_root / ".claude/settings.json").read_text())
    settings = json.loads(
        sync["expected_assets"]()[ASSETS / "project/claude_settings.json"]
    )

    assert list(settings) == ["permissions"]
    assert settings["permissions"]["deny"] == core["permissions"]["deny"]
    assert settings["permissions"]["allow"] == ["Bash(mb *)"]


def test_a_new_deny_rule_in_the_cores_settings_reaches_the_projects_settings(
    sync: dict[str, Any], repo_root: Path
) -> None:
    core = json.loads((repo_root / ".claude/settings.json").read_text())
    core["permissions"]["deny"].append("Bash(a new rule)")

    settings = json.loads(sync["project_claude_settings"](json.dumps(core)))

    assert settings["permissions"]["deny"][-1] == "Bash(a new rule)"
    assert settings["permissions"]["allow"] == ["Bash(mb *)"]


def test_examples_ecommerce_is_checked_for_the_claude_settings_a_project_gets(
    sync: dict[str, Any],
) -> None:
    settings = sync["EXAMPLE"] / ".claude/settings.json"

    assert (
        sync["expected_example"]()[settings]
        == sync["expected_assets"]()[ASSETS / "project/claude_settings.json"]
    )


def test_the_devcontainer_template_is_the_cores_with_the_projects_name_and_mb(
    sync: dict[str, Any], repo_root: Path
) -> None:
    core = json.loads((repo_root / ".devcontainer/devcontainer.json").read_text())

    template = json.loads(sync["devcontainer_template"](json.dumps(core)))

    assert template["name"] == "$name"
    assert template["postCreateCommand"] == "$install_mb"
    assert template["image"] == core["image"]
    assert list(template["features"]) == [
        feature for feature in core["features"] if "/features/node@" not in feature
    ]
    assert any("/docker-in-docker@" in feature for feature in template["features"])
    assert template["hostRequirements"] == core["hostRequirements"]
    assert json.loads(
        sync["cursor_environment_template"]('{"install": "bash setup.sh"}')
    ) == {"install": "$install_mb"}


def test_a_new_digest_in_the_cores_devcontainer_is_found_in_the_projects_template(
    sync: dict[str, Any], repo_root: Path
) -> None:
    differences: Callable[..., list[Path]] = sync["differences"]
    core = json.loads((repo_root / ".devcontainer/devcontainer.json").read_text())
    template = ASSETS / "agent_configs/devcontainer.json"
    in_docker = next(name for name in core["features"] if "/docker-in-docker@" in name)
    new_feature = in_docker.split("@")[0] + "@sha256:" + "2" * 64
    new_image = core["image"].split("@")[0] + "@sha256:" + "1" * 64
    cores = {
        "as it is": core,
        "a new image": {**core, "image": new_image},
        "a new Docker-in-Docker": {
            **core,
            "features": {
                (new_feature if name == in_docker else name): options
                for name, options in core["features"].items()
            },
        },
    }

    found = {
        label: differences(
            {template: sync["devcontainer_template"](json.dumps(changed))}, []
        )
        for label, changed in cores.items()
    }

    assert found == {
        "as it is": [],
        "a new image": [template],
        "a new Docker-in-Docker": [template],
    }


def test_the_api_validates_access_files_against_copies_of_the_clis_schemas(
    sync: dict[str, Any], repo_root: Path
) -> None:
    api_schemas: Path = sync["API_SCHEMAS"]
    expected = sync["expected_assets"]()
    copies = {
        path: text for path, text in expected.items() if path.parent == api_schemas
    }
    schemas = repo_root / "apps/cli/src/metrics_book/schemas"

    assert {path.name for path in copies} == {
        f"{schema}.schema.json"
        for schema in (*API_SCHEMA_BY_FILE.values(), "assignments")
    }
    for path, text in copies.items():
        assert text == (schemas / path.name).read_text(), path
    assert api_schemas in sync["ASSET_FOLDERS"]
