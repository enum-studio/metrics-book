"""mb apps new: the app's file and its action, and the starter with the app's own
name."""

import json
import subprocess
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner

from metrics_book import __version__
from metrics_book.app_backends.starter import (
    COPY_ME,
    PACKAGE_FILE,
    WORKSPACE_PACKAGE,
)
from metrics_book.assets.public_documents import APP_STARTER_FILES
from metrics_book.cli import app
from metrics_book.init import stack_yml
from metrics_book.init.compose import project_compose
from metrics_book.output import codes
from metrics_book.project import FORMAT, parse_yaml
from metrics_book.project.app_files import app_file_problems, load_app_files
from metrics_book.project.connection_operations import has_connection_actions
from metrics_book.project.domain_uses import aml_blocks
from metrics_book.secrets.manifest import read_entries

REPOSITORY = Path(__file__).resolve().parents[4]
EXAMPLE = REPOSITORY / "examples/app-starter"


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    project = tmp_path / "project"
    project.mkdir()
    (project / "stack.yml").write_text(f"format: {FORMAT}\n")
    monkeypatch.chdir(project)
    return project


def new(*arguments: str, exit_code: int = 0) -> dict[str, Any]:
    result = CliRunner().invoke(app, ["apps", "new", *arguments, "--json"])
    assert result.exit_code == exit_code, result.output
    document: dict[str, Any] = json.loads(result.stdout)
    return document


def files(folder: Path) -> list[str]:
    return sorted(
        path.relative_to(folder).as_posix()
        for path in folder.rglob("*")
        if path.is_file()
    )


def test_the_file_it_writes_passes_the_rules_of_the_check(root: Path) -> None:
    done = new("stock_orders", "--origin", "https://stock.example.com")

    assert done["changed"] == [
        "actions/stock_orders_receive_order.yml",
        "actions/stock_orders_send_order.yml",
        "apps/stock_orders.yml",
        "secrets.yml",
    ]
    [made] = load_app_files(root)
    assert made.document["actions"] == [
        "stock_orders_receive_order",
        "stock_orders_send_order",
    ]
    action = parse_yaml(
        "action", (root / "actions/stock_orders_receive_order.yml").read_text()
    )
    assert action == {
        "label": "Receive order",
        "target": {"app": "stock_orders", "operation": "receive_order"},
    }
    assert action["target"]["operation"] in made.document["operations"]
    send = parse_yaml(
        "action", (root / "actions/stock_orders_send_order.yml").read_text()
    )
    assert send["target"] == {"app": "stock_orders", "operation": "send_order"}
    # What the person confirms; the total is what a project's policy can limit.
    assert [(each["name"], each["type"]) for each in send["fields"]] == [
        ("supplier", "text"),
        ("products", "text"),
        ("wanted_by", "date"),
        ("amount", "number"),
        ("note", "text"),
    ]
    assert send["target"]["operation"] in made.document["operations"]
    assert made.document["label"] == "Stock orders"
    assert made.document["origin"] == "https://stock.example.com"
    assert app_file_problems(root, [made], ()) == []
    assert any("CODEOWNERS" in step for step in done["next"])


def test_the_starter_holds_the_apps_own_name_and_takes_the_package_from_a_file(
    root: Path, tmp_path: Path
) -> None:
    done = new("stock_orders", "--starter", "../stock")

    folder = tmp_path / "stock"
    assert files(folder) == sorted(
        name for name in APP_STARTER_FILES if not name.startswith("project/")
    )
    text = "".join((folder / name).read_text() for name in files(folder))
    for left in (
        "app_starter",
        "APP_STARTER",
        "app-starter",
        "App starter",
        "workspace:",
    ):
        assert left not in text
    assert "mb apps new" not in (folder / "README.md").read_text().split("##")[0]
    package = json.loads((folder / "package.json").read_text())
    assert package["name"] == "stock-orders"
    # Nobody has published the package: its name is never asked of npm.
    assert package["dependencies"] == {"@metrics-book/app": f"file:{PACKAGE_FILE}"}
    assert f"-{__version__}.tgz" in PACKAGE_FILE
    assert any(PACKAGE_FILE in step for step in done["next"])
    assert sorted(path.name for path in tmp_path.iterdir()) == ["project", "stock"]


def test_a_dry_run_shows_every_file_and_writes_none(root: Path, tmp_path: Path) -> None:
    done = new("purchasing", "--starter", "../purchasing", "--dry-run")

    assert done["changed"] == []
    assert "+++ b/apps/purchasing.yml" in done["diff"]
    assert "purchasing/src/app.ts" in done["diff"]
    assert files(tmp_path) == ["project/stack.yml"]


def test_a_declared_app_is_left_as_it_is(root: Path) -> None:
    new("purchasing")
    before = (root / "apps/purchasing.yml").read_bytes()

    refused = new("purchasing", "--starter", "../purchasing", exit_code=1)

    assert refused["refusals"][0]["code"] == codes.APPS_EXISTS
    assert (root / "apps/purchasing.yml").read_bytes() == before
    assert not (root.parent / "purchasing").exists()


SECRETS = """# The names of our secrets.
# - name: SOURCES__SHOPIFY__ACCESS_TOKEN
"""
HELD = """- name: SOURCES__SHOP__TOKEN
  used_by: [jobs]
  description: The shop's token
  required: true
  rotate_days: 180
"""


@pytest.mark.parametrize("held", ["[]\n", "", HELD, HELD.rstrip()])
def test_secrets_yml_gets_the_names_of_the_apps_secrets_and_no_value(
    root: Path, held: str
) -> None:
    (root / "secrets.yml").write_text(SECRETS + held)
    before = read_entries(root / "secrets.yml") if held else ()

    done = new("stock_orders")

    text = (root / "secrets.yml").read_text()
    assert text.startswith(SECRETS + held.removesuffix("[]\n"))
    *kept, feed, signing = read_entries(root / "secrets.yml")
    assert tuple(kept) == tuple(before)
    assert [(each.name, each.used_by) for each in (feed, signing)] == [
        ("SOURCES__STOCK_ORDERS__TOKEN", ("jobs",)),
        ("CONNECTION__STOCK_ORDERS__SIGNING_KEY", ("jobs",)),
    ]
    # An app is declared before it runs, and must not stop a deployment until then.
    assert feed.required is False and signing.required is False
    assert any("SOURCES__STOCK_ORDERS__TOKEN" in step for step in done["next"])


def test_compose_gets_what_an_action_is_sent_with_only_where_mb_wrote_it(
    root: Path,
) -> None:
    # As mb init leaves them, before any action sends something.
    (root / "stack.yml").write_text(stack_yml("acme", __version__))
    compose = root / "compose.yml"
    compose.write_text(project_compose("acme"))
    assert "+++ b/compose.yml" in new("purchasing", "--dry-run")["diff"]
    assert compose.read_text() == project_compose("acme")

    assert "compose.yml" in new("purchasing")["changed"]
    sending = project_compose("acme", connection_actions_enabled=True)
    assert compose.read_text() == sending
    # What mb check writes for this project, so the check has nothing to say of it.
    assert has_connection_actions(root)
    assert "compose.yml" not in new("buying")["changed"]

    for path in (root / "actions").iterdir():
        path.unlink()
    compose.write_text(project_compose("acme") + "# ours\n")
    assert "compose.yml" not in new("returns")["changed"]
    assert compose.read_text().endswith("# ours\n")


def test_a_secret_that_is_there_already_is_left_as_it_is(root: Path) -> None:
    text = HELD.replace("SHOP", "STOCK_ORDERS")
    text += HELD.replace(
        "SOURCES__SHOP__TOKEN", "CONNECTION__STOCK_ORDERS__SIGNING_KEY"
    )
    (root / "secrets.yml").write_text(text)

    assert new("stock_orders")["changed"] == [
        "actions/stock_orders_receive_order.yml",
        "actions/stock_orders_send_order.yml",
        "apps/stock_orders.yml",
    ]
    assert (root / "secrets.yml").read_text() == text


def test_an_action_file_that_is_there_is_not_written_over(root: Path) -> None:
    (root / "actions").mkdir()
    action = root / "actions/purchasing_receive_order.yml"
    action.write_text("label: Mine\n")

    refused = new("purchasing", exit_code=1)

    assert refused["refusals"][0]["code"] == codes.APPS_EXISTS
    assert action.read_text() == "label: Mine\n"
    assert files(root) == ["actions/purchasing_receive_order.yml", "stack.yml"]


def test_a_list_it_cannot_add_to_is_refused_and_nothing_is_written(root: Path) -> None:
    text = "[{name: SOURCES__SHOP__TOKEN, used_by: [jobs]}]\n"
    (root / "secrets.yml").write_text(text)

    [refusal] = new("stock_orders", exit_code=1)["refusals"]

    assert refusal["code"] == codes.APPS_SECRET_MISSING
    assert (root / "secrets.yml").read_text() == text
    assert files(root) == ["secrets.yml", "stack.yml"]


def test_a_folder_that_cannot_take_its_place_leaves_the_project_as_it_was(
    root: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (root / "secrets.yml").write_text(SECRETS)

    def refuses(staged: Path, folder: Path) -> None:
        raise PermissionError(13, "Permission denied", str(folder))

    monkeypatch.setattr("metrics_book.app_backends.starter._move", refuses)
    new("stock_orders", "--starter", "../stock", exit_code=1)

    assert files(root) == ["secrets.yml", "stack.yml"]
    assert (root / "secrets.yml").read_text() == SECRETS
    assert [path.name for path in root.parent.iterdir()] == ["project"]


def test_a_folder_with_files_is_refused_and_nothing_is_declared(
    root: Path, tmp_path: Path
) -> None:
    (tmp_path / "mine").mkdir()
    (tmp_path / "mine/notes.txt").write_text("keep")

    refused = new("purchasing", "--starter", "../mine", exit_code=1)

    assert refused["refusals"][0]["code"] == codes.APPS_STARTER_FOLDER
    assert files(tmp_path) == ["mine/notes.txt", "project/stack.yml"]


@pytest.mark.parametrize(
    "folder",
    ["apps/purchasing", "handlers/x", "Apps/x", "transform/x", "pages/../blocks/x"],
)
def test_the_apps_code_stays_out_of_the_projects_own_folders(
    root: Path, folder: str
) -> None:
    refused = new("stock_orders", "--starter", folder, exit_code=1)

    [refusal] = refused["refusals"]
    assert refusal["code"] == codes.APPS_STARTER_FOLDER
    assert refusal["suggestion"] == "--starter ../stock-orders"
    assert files(root) == ["stack.yml"]


def test_a_link_into_the_projects_folders_is_followed(
    root: Path, tmp_path: Path
) -> None:
    (root / "apps").mkdir()
    (tmp_path / "elsewhere").symlink_to(root / "apps", target_is_directory=True)

    refused = new("purchasing", "--starter", "../elsewhere/x", exit_code=1)

    assert refused["refusals"][0]["code"] == codes.APPS_STARTER_FOLDER


@pytest.mark.parametrize("option", ["--owner", "--origin"])
@pytest.mark.parametrize("sign", ["\n", "\r", "\x85", "\u2028", "\t", "\x1b", "\u202e"])
def test_no_value_adds_a_line_to_the_file(root: Path, option: str, sign: str) -> None:
    value = f"a@example.com{sign}service_account: admin"
    result = CliRunner().invoke(app, ["apps", "new", "one", option, value, "--json"])

    assert result.exit_code == 2, result.output
    [refusal] = json.loads(result.stdout)["refusals"]
    assert (refusal["code"], refusal["field"]) == (codes.APPS_INVALID, option)
    assert sign not in refusal["value"]
    assert files(root) == ["stack.yml"]


def test_a_value_yaml_reads_otherwise_is_not_written(root: Path) -> None:
    refused = new("one", "--owner", "a@example.com # and more", exit_code=2)

    assert refused["refusals"][0]["field"] == "--owner"
    assert files(root) == ["stack.yml"]


@pytest.mark.parametrize(
    ("arguments", "code", "exit_code"),
    [
        (["goals"], codes.APPS_NAME_TAKEN, 1),
        (["Purchasing"], codes.APPS_INVALID, 2),
        (["../out"], codes.APPS_INVALID, 2),
        (
            ["one", "--origin", "http://one.example.com"],
            codes.APPS_ORIGIN_NOT_HTTPS,
            1,
        ),
        (
            ["one", "--origin", "https://one.example.com/app"],
            codes.APPS_ORIGIN_NOT_BARE,
            1,
        ),
        (["one", "--owner", "nobody"], codes.APPS_INVALID, 1),
    ],
)
def test_what_the_check_refuses_is_not_written(
    root: Path, arguments: list[str], code: str, exit_code: int
) -> None:
    refused = new(*arguments, exit_code=exit_code)

    assert refused["refusals"][0]["code"] == code
    assert files(root) == ["stack.yml"]


def test_the_wheel_carries_every_file_of_the_example_and_no_other() -> None:
    listed = subprocess.run(
        ["git", "ls-files", "."],
        cwd=EXAMPLE,
        capture_output=True,
        text=True,
        check=True,
    )

    assert sorted(listed.stdout.split()) == sorted(APP_STARTER_FILES)


def test_the_example_still_holds_the_words_a_copy_replaces() -> None:
    assert COPY_ME in (EXAMPLE / "README.md").read_text()
    assert WORKSPACE_PACKAGE in (EXAMPLE / "package.json").read_text()


def test_the_reads_it_offers_hold_in_the_example_project(root: Path) -> None:
    new("purchasing")
    path = root / "apps/purchasing.yml"
    head, offered = path.read_text().split("# reads:\n")
    block, rest = offered.split("\n\n", 1)
    lines = [line.removeprefix("# ") for line in block.splitlines()]
    path.write_text(head + "reads:\n" + "\n".join(lines) + "\n\n" + rest)

    [made] = load_app_files(root)

    blocks = aml_blocks(REPOSITORY / "examples/ecommerce")
    assert app_file_problems(root, [made], blocks) == []
    [(name, read)] = made.document["reads"].items()
    # The page asks for the read by this name.
    assert f'const READ = "{name}";' in (EXAMPLE / "src/page.ts").read_text()
    datasets = REPOSITORY / "examples/ecommerce/semantic/datasets"
    for each in read["metrics"]:
        name, metric = each.split(".")
        [dataset] = datasets.rglob(f"{name}.dataset.aml")
        assert f"metric {metric} {{" in dataset.read_text()
