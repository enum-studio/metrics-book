import re
from pathlib import Path

import pytest
import yaml
from project_support import STACK, write

from metrics_book.checks.registry import checks_for
from metrics_book.project import (
    FORMAT,
    Project,
    ProjectError,
    Schedule,
    StackConfig,
    WarehouseConfig,
    load_project,
    parse_stack,
    validate,
)


def problem(root: Path, stack: str) -> str:
    write(root, "stack.yml", stack)
    with pytest.raises(ProjectError) as raised:
        load_project(root)
    return str(raised.value)


def test_a_format_this_mb_does_not_read_names_stack_yml_and_format(
    tmp_path: Path,
) -> None:
    found = problem(
        tmp_path, STACK.replace(f"format: {FORMAT}", f"format: {FORMAT + 1}")
    )

    assert found.startswith(f"stack.yml: format is {FORMAT + 1}")
    assert f"format {FORMAT}" in found


@pytest.mark.parametrize("format_", ["1.0", "1.5", "true", '"1"'])
def test_a_format_that_is_not_a_whole_number_is_refused(
    tmp_path: Path, format_: str
) -> None:
    found = problem(tmp_path, STACK.replace(f"format: {FORMAT}", f"format: {format_}"))

    assert found.startswith("stack.yml: format must be a whole number")
    assert format_.strip('"') not in found.split("like")[0]


@pytest.mark.parametrize("format_", [1.0, True])
def test_the_schema_refuses_a_format_that_is_not_a_whole_number(
    format_: object,
) -> None:
    # PyYAML reads the key off as False; the project's own reader does not.
    document = yaml.safe_load(STACK.replace("  off:", '  "off":')) | {"format": format_}

    with pytest.raises(ProjectError, match=r"^stack\.yml: format: "):
        validate("stack.yml", document, "stack")


def test_a_wait_in_whole_seconds_is_a_whole_number_in_the_file(
    tmp_path: Path,
) -> None:
    found = problem(
        tmp_path, STACK.replace("max_wait_seconds: 600", "max_wait_seconds: 600.0")
    )

    assert found.startswith("stack.yml: schedules[0].max_wait_seconds: must be a whole")


def test_a_stack_without_a_format_is_told_it_needs_one(tmp_path: Path) -> None:
    assert problem(tmp_path, STACK.replace(f"format: {FORMAT}\n", "")) == (
        "stack.yml: 'format' is a required property"
    )


def test_stack_yml_reads_into_the_stack_config(tmp_path: Path) -> None:
    write(tmp_path, "stack.yml", STACK)

    assert load_project(tmp_path) == Project(
        tmp_path.resolve(),
        StackConfig(
            name="acme",
            format=FORMAT,
            core="0.1.0",
            warehouse=WarehouseConfig("duckdb", {}),
            secrets_provider="sops",
            schedules=(Schedule("chain", "0 * * * *", 600),),
            search_provider="openai",
            search_model="text-embedding-3-large",
            checks_off=(),
        ),
    )


def test_off_is_a_key_and_not_a_yaml_boolean(tmp_path: Path) -> None:
    stack = STACK.replace("off: []", "off: [semantic_rules]")
    write(tmp_path, "stack.yml", stack)

    assert load_project(tmp_path).stack.checks_off == ("semantic_rules",)


@pytest.mark.parametrize(
    "source",
    [
        "docs/standards/naming.md",
        "apps/cli/src/metrics_book/assets/standards/naming.md",
        "examples/ecommerce/.metrics_book/standards/naming.md",
        "docs/specs/2026-10-25-open-data-stack.md",
        "apps/cli/src/metrics_book/schemas/stack.schema.json",
        "apps/docs/src/content/docs/concepts/core-and-projects.md",
    ],
)
def test_the_documented_checks_off_example_is_an_optional_registered_check(
    repo_root: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, source: str
) -> None:
    match = re.search(
        r"(?:off: \[|a check is named in snake_case, like )([a-z][a-z0-9_]*)",
        (repo_root / source).read_text(),
    )
    assert match is not None
    example = match[1]
    write(tmp_path, "stack.yml", STACK.replace("off: []", f"off: [{example}]"))

    assert load_project(tmp_path).stack.checks_off == (example,)
    monkeypatch.chdir(tmp_path)
    assert example not in {check.name for check in checks_for([], all=False)}


def test_the_project_is_the_nearest_folder_upwards_with_a_stack_yml(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write(tmp_path, "stack.yml", STACK)
    inside = tmp_path / "transform" / "models"
    inside.mkdir(parents=True)
    monkeypatch.delenv("PROJECT_ROOT", raising=False)
    monkeypatch.chdir(inside)

    assert load_project(inside).root == tmp_path.resolve()
    assert load_project().root == tmp_path.resolve()


def test_without_a_start_project_root_names_the_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write(tmp_path / "project", "stack.yml", STACK)
    monkeypatch.setenv("PROJECT_ROOT", str(tmp_path / "project"))
    monkeypatch.chdir(tmp_path)

    assert load_project().root == (tmp_path / "project").resolve()


def test_project_root_without_a_stack_yml_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PROJECT_ROOT", str(tmp_path))

    with pytest.raises(ProjectError, match=r"PROJECT_ROOT is .+, which has no stack"):
        load_project()


def test_a_folder_outside_any_project_says_to_run_mb_init(tmp_path: Path) -> None:
    with pytest.raises(ProjectError, match=r"no stack\.yml in .+ with mb init"):
        load_project(tmp_path)


def test_a_name_that_is_not_snake_case_is_refused_with_the_rule(
    tmp_path: Path,
) -> None:
    assert problem(tmp_path, STACK.replace("name: acme", "name: Acme-Shop")) == (
        "stack.yml: name: a project name is snake_case: a "
        "lowercase letter, then up to 39 lowercase letters, digits or "
        "underscores, like acme_shop"
    )


@pytest.mark.parametrize(
    ("name", "valid"),
    [
        ("a", True),
        ("acme_shop_2", True),
        ("a" * 40, True),
        ("a" * 41, False),
        ("2acme", False),
        ("_acme", False),
        ("acme-shop", False),
        ("", False),
    ],
)
def test_a_name_has_at_most_forty_characters_and_starts_with_a_letter(
    tmp_path: Path, name: str, valid: bool
) -> None:
    write(tmp_path, "stack.yml", STACK.replace("name: acme", f'name: "{name}"'))

    if valid:
        assert load_project(tmp_path).stack.name == name
    else:
        with pytest.raises(ProjectError, match=r"^stack\.yml: name: a project name"):
            load_project(tmp_path)


@pytest.mark.parametrize(
    ("name", "valid"),
    [
        ("Mira", True),
        ("Søren", True),
        ("Shop Helper", True),
        ("a" * 24, True),
        ("a" * 25, False),
        (" Mira", False),
        ("Mira ", False),
        ("", False),
    ],
)
def test_the_assistant_in_search_may_have_a_short_name(
    tmp_path: Path, name: str, valid: bool
) -> None:
    text = STACK + (
        "ask_in_search:\n  provider: anthropic\n  model: claude-sonnet-5-6\n"
        f'  name: "{name}"\n'
    )
    write(tmp_path, "stack.yml", text)

    if valid:
        assert load_project(tmp_path).stack.ask_provider == "anthropic"
    else:
        with pytest.raises(ProjectError, match=r"^stack\.yml: ask_in_search\.name: "):
            load_project(tmp_path)


def test_a_problem_names_the_key_path_inside_the_file(tmp_path: Path) -> None:
    found = problem(tmp_path, STACK.replace('"0 * * * *"', '"0 * * *"'))

    assert found.startswith("stack.yml: schedules[0].cron: cron needs")


def test_a_missing_key_and_an_unknown_key_are_each_named(tmp_path: Path) -> None:
    assert problem(tmp_path, STACK.replace("core: 0.1.0\n", "")) == (
        "stack.yml: 'core' is a required property"
    )
    assert problem(tmp_path, STACK + "colour: blue\n") == (
        "stack.yml: colour: unknown key"
    )


def test_a_warehouse_v1_does_not_ship_is_refused(tmp_path: Path) -> None:
    found = problem(tmp_path, STACK.replace("type: duckdb", "type: clickhouse"))

    assert found.startswith('stack.yml: warehouse.type: must be one of "duckdb"')


def test_a_yaml_syntax_error_names_the_line(tmp_path: Path) -> None:
    found = problem(tmp_path, STACK.replace("  provider: sops", "  provider: [sops"))

    assert found.startswith("stack.yml: line ")


def test_project_source_repository_is_opt_in_and_refuses_urls() -> None:
    assert parse_stack(STACK).source_repository is None
    assert (
        parse_stack(f"{STACK}\nsource_repository: acme/shop\n").source_repository
        == "acme/shop"
    )
    with pytest.raises(ProjectError, match="source_repository is a GitHub"):
        parse_stack(
            f"{STACK}\nsource_repository: 'https://example.invalid/acme/shop'\n"
        )
