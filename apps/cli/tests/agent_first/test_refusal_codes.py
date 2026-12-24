"""The refusal codes are one list, a published contract, and `mb --help --json`
says which command returns which."""

import ast
import json
import re
from pathlib import Path

import pytest
from typer.main import get_group
from typer.testing import CliRunner

from metrics_book.cli import app, command_name
from metrics_book.output import codes
from metrics_book.output.help_document import describe
from metrics_book.output.result import REFUSAL_CODES

PAGE = "apps/docs/src/content/docs/reference/cli/refusal-codes.md"
SOURCE = Path(__file__).parents[2] / "src/metrics_book"
RELEASED = Path(__file__).with_name("released_codes.txt")


def published(repo_root: Path) -> tuple[dict[str, str], str]:
    page = (repo_root / PAGE).read_text()
    rows = re.findall(r"^\| `([^`]+)` \| (.+) \|$", page, re.MULTILINE)
    return dict(rows), page.split("## Changes")[1]


def test_every_code_is_listed_on_the_page_and_a_removed_one_has_a_changelog_line(
    repo_root: Path,
) -> None:
    status, changes = published(repo_root)

    assert len(set(codes.ALL)) == len(codes.ALL)
    assert {code for code, each in status.items() if each == "current"} == set(
        codes.ALL
    )
    for code, each in status.items():
        if each != "current":
            assert re.fullmatch(r"removed|renamed to `?[\w.]+`?", each), code
            assert f"`{code}`" in changes, f"{code} left without a changelog line"


def test_a_released_code_is_still_current_or_has_a_changelog_line(
    repo_root: Path,
) -> None:
    """The snapshot is committed, so a code deleted together with its table row is
    caught here. A new code joins the snapshot with the change that adds it."""
    released = RELEASED.read_text().split()
    status, changes = published(repo_root)

    assert sorted(released) == released
    assert set(codes.ALL) <= set(released)
    for code in released:
        assert code in codes.ALL or (
            status.get(code, "current") != "current" and f"`{code}`" in changes
        ), f"{code} was released and is gone without a changelog line"


def test_api_sync_codes_match_the_runner_registry(repo_root: Path) -> None:
    source = (repo_root / "apps/api/src/services/sync-codes.ts").read_text()
    assert re.findall(r'"([^"\n]+)"', source) == sorted(codes.SYNC_DELIVERY_REFUSALS)


def test_runner_refusal_codes_are_registered() -> None:
    assert {
        "lane.arguments_invalid",
        "serving_retirement_unreadable",
        "image_build_holds_credential",
        "sync_warehouse_unsupported",
        "local_uri_invalid",
        "serving_directory_unsafe",
        "serving_manifest_unsupported",
        "chain_argument_unknown",
        "chain_load_incomplete",
        "chain_skip_load_invalid",
        "transform_selector_invalid",
        "partial_build_unsupported",
        "partial_build_mart_unserved",
        "partial_build_synced_mart_skipped",
        "partial_build_view_skipped",
        "state_baseline_missing",
        "state_baseline_project_changed",
        "state_baseline_unreadable",
    } <= set(codes.ALL)


def test_no_refusal_is_built_with_a_code_written_out_in_place() -> None:
    literal = []
    for path in SOURCE.rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text())):
            if (
                isinstance(node, ast.Call)
                and getattr(node.func, "id", "") == "Refusal"
                and isinstance(node.args[0], ast.Constant)
            ):
                literal.append(f"{path.name}:{node.lineno}")
    assert literal == []


def test_the_help_document_lists_every_command_with_an_example_and_known_codes() -> (
    None
):
    result = CliRunner().invoke(app, ["--help", "--json"])

    document = json.loads(result.stdout)
    listed = {command["name"]: command for command in document["commands"]}
    assert set(listed) == set(registered(get_group(app), ()))
    modules = {
        command_name(path.stem) for path in (SOURCE / "commands").glob("[a-z]*.py")
    }
    assert {name.split()[0] for name in listed} == modules
    assert document == describe(get_group(app))
    for name, command in listed.items():
        assert REFUSAL_CODES.get(name), name
        assert command["example"], name
        assert command["refusal_codes"], name
        assert set(command["refusal_codes"]) <= set(codes.ALL), name
        assert command["refusal_codes"].count(codes.SYNC_WAREHOUSE_UNSUPPORTED) <= 1, (
            name
        )
        assert "--json" in {n for each in command["options"] for n in each["names"]}


def registered(command: object, path: tuple[str, ...]) -> list[str]:
    children = getattr(command, "commands", None)
    if children is None:
        return [" ".join(path)]
    own = [" ".join(path)] if hasattr(command, "leaf") else []
    return own + [
        name
        for key, child in children.items()
        for name in registered(child, (*path, key))
    ]


def test_check_lists_the_secrets_refusal_its_manifest_check_returns() -> None:
    result = CliRunner().invoke(app, ["--help", "--json"])

    listed = {
        command["name"]: command for command in json.loads(result.stdout)["commands"]
    }
    assert codes.SECRETS_REFUSED in listed["check"]["refusal_codes"]


def test_dev_run_lists_its_refusals() -> None:
    document = json.loads(CliRunner().invoke(app, ["--help", "--json"]).stdout)
    command = next(each for each in document["commands"] if each["name"] == "dev run")
    assert {
        codes.DEV_STACK_STOPPED,
        codes.DEV_CHAIN_RUNNING,
        codes.DEV_PIPELINE_UNKNOWN,
        codes.DEV_REMOTE_TARGET,
        codes.DEV_REQUEST_ID_INVALID,
        codes.DEV_RUN_FAILED,
        codes.DEV_RUN_PENDING,
        codes.DEV_RUN_STATUS_INVALID,
    } <= set(command["refusal_codes"])


@pytest.mark.parametrize("name", ["upgrade", "templates copy"])
def test_commands_loading_conventions_list_loader_refusals(name: str) -> None:
    document = json.loads(CliRunner().invoke(app, ["--help", "--json"]).stdout)
    command = next(each for each in document["commands"] if each["name"] == name)
    assert {
        codes.CONVENTIONS_INVALID,
        codes.CONVENTIONS_UNKNOWN,
        codes.CONVENTIONS_FIXED,
        codes.CONVENTIONS_CONFLICT,
        codes.CONVENTIONS_EXCEPTION_INVALID,
    } <= set(command["refusal_codes"])


@pytest.mark.parametrize("name", ["list", "show", "install", "remove", "guide"])
def test_template_commands_without_conventions_omit_loader_refusals(name: str) -> None:
    document = json.loads(CliRunner().invoke(app, ["--help", "--json"]).stdout)
    command = next(
        each for each in document["commands"] if each["name"] == f"templates {name}"
    )
    assert not any(code.startswith("conventions.") for code in command["refusal_codes"])


def test_help_coverage_rejects_a_command_without_refusal_codes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delitem(REFUSAL_CODES, "query-results show")
    with pytest.raises(AssertionError, match="query-results show"):
        test_the_help_document_lists_every_command_with_an_example_and_known_codes()


def test_undeclared_alert_range_code_has_a_retirement_entry(repo_root: Path) -> None:
    status, changes = published(repo_root)
    assert "alerts.no_expected_range" not in codes.ALL
    assert (
        status["alerts.no_expected_range"]
        == "renamed to alerts.expected_range_undeclared"
    )
    assert "`alerts.no_expected_range`" in changes
