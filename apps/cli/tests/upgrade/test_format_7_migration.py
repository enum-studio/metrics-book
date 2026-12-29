"""mb upgrade from project format 6 to 7: a [[key]] becomes the Markdown link to its
metric, and nothing else in a file changes."""

import json
from pathlib import Path

import pytest
import testkit
import yaml
from cli_support import read_aml
from typer.testing import CliRunner
from upgrade_support import CORE, commit, snapshot

from metrics_book.cli import app
from metrics_book.commands import upgrade
from metrics_book.project import parse_yaml
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import check_aml
from metrics_book.templates.lock import Installed, file_digest, read_lock, write_lock
from metrics_book.upgrade.format_7 import (
    NOT_ALONE,
    UNKNOWN,
    UNREADABLE,
    describe,
    migrate,
)

SALES = "semantic/datasets/sales.dataset.aml"
STOCK = "semantic/datasets/stock.dataset.aml"
TERM = "terms/churn.md"
PAGE = "pages/guides/sales.yml"
ORDERS = "[Orders](/catalog/metrics/sales/number_of_orders)"
NET = "[Net sales [EUR] (excl VAT)](/catalog/metrics/sales/net_sales)"
NET = NET.replace("[EUR]", "(EUR)")
LEFT = "[Customer's stock](/catalog/metrics/stock/units_left)"
HIDDEN = "[Raw rows](/catalog/metrics/stock/raw_rows)"
FRONTMATTER = "---\nname: Churn\naliases: []\nrelated: []\nowner: a@example.com\n---\n"


def sales(description: str) -> str:
    body = "\n".join("      " + line for line in description.split("\n"))
    return (
        "// [[net_sales]] in a comment stays\n"
        "Dataset sales {\n  metric net_sales {\n"
        "    label: 'Net sales [EUR] (excl VAT)'\n"
        f"    description: '''\n{body}\n    '''\n"
        "    definition: @aql 1 ;;\n  }\n"
        "  metric number_of_orders {\n    label: 'Number of orders'\n"
        "    description: '**Definition:** Orders.\\n**Short name:** Orders'\n  }\n}\n"
    )


def written(root: Path, file: str, content: str) -> Path:
    path = root / file
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content.encode())
    return path


def moved(root: Path, text: str) -> str:
    """A metric's description after the migration, as the catalog reads it."""
    path = written(root, SALES, sales(text.replace("\\", "\\\\")))
    migrate(root)
    [block] = read_aml(path)
    return block.fields[0].description or ""


@pytest.fixture
def root(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    project = testkit.project(tmp_path / "project", "acme")
    monkeypatch.chdir(project)
    monkeypatch.setattr(upgrade, "real_check", lambda _: (0, "{}"))
    written(project, SALES, sales("Text."))
    written(
        project,
        STOCK,
        "Dataset stock {\n  metric units_left { label: 'Customer\\'s stock' }\n"
        "  metric raw_rows { label: 'Raw rows' hidden: true }\n"
        "  metric total_cost { }\n}\n",
    )
    return project


def test_each_kind_of_file_changes_in_its_links_alone(root: Path) -> None:
    aml = sales("**Formula:** [[net_sales]] over\n  [[sales.number_of_orders]].\n")
    term = FRONTMATTER + "Members who left. See [[raw_rows]].\n\n    [[raw_rows]]\n"
    page = (
        "title: '[[net_sales]]' # [[net_sales]]\n"
        "hint:   Read [[units_left]]   first.\n"
        "sections:\n"
        "- blocks:\n"
        "  - prose:\n"
        "      text: |\n"
        "        [[number_of_orders]] and `[[number_of_orders]]`.\n\n"
        '  - table: {columns: [[net_sales]], hint: "A \\"b\\" [[units_left]]"}\n'
        "  - custom:\n"
        "      hint: 'It''s [[units_left]]'\n"
        "      settings: {text: 'x [[net_sales]]'}\n"
    )
    for file, text in ((SALES, aml), (TERM, term), (PAGE, page)):
        written(root, file, text)

    report = migrate(root)

    assert report == {
        "links_rewritten": [
            {"file": SALES, "links": 2},
            {"file": TERM, "links": 1},
            {"file": PAGE, "links": 4},
        ],
        "links_left": [],
        "templates_relocked": [],
    }
    assert describe(report)[1] == f"rewrote {TERM}: 1 metric link"
    assert (root / SALES).read_text() == aml.replace(
        "Formula:** [[net_sales]]", f"Formula:** {NET}"
    ).replace("[[sales.number_of_orders]]", ORDERS)
    assert (root / TERM).read_text() == term.replace(
        "See [[raw_rows]]", f"See {HIDDEN}"
    )
    assert (root / PAGE).read_text() == (
        page.replace("Read [[units_left]]", f"Read {LEFT}")
        .replace("        [[number_of_orders]] and", f"        {ORDERS} and")
        .replace('\\" [[units_left]]', f'\\" {LEFT}')
        .replace(
            "'It''s [[units_left]]'", f"'It''s {LEFT.replace(chr(39), chr(39) * 2)}'"
        )
    )
    blocks = yaml.safe_load((root / PAGE).read_text())["sections"][0]["blocks"]
    assert blocks[1]["table"]["hint"] == f'A "b" {LEFT}'
    assert blocks[2]["custom"]["hint"] == f"It's {LEFT}"


def test_a_second_run_changes_nothing(root: Path) -> None:
    written(root, SALES, sales("See [[units_left]], `[[net_sales]]`."))
    assert migrate(root) is not None
    once = snapshot(root)

    assert migrate(root) is None
    assert snapshot(root) == once


def test_a_name_is_escaped_as_the_string_it_goes_into(root: Path) -> None:
    text = "Dataset more {{ description: {0} metric m {{}} }}\n"
    for quote in ("'", '"'):
        path = written(
            root, "semantic/more.aml", text.format(f"{quote}[[units_left]]{quote}")
        )
        assert migrate(root) is not None
        [block] = read_aml(path)
        assert block.description == LEFT


def test_a_metric_without_a_name_of_its_own_gets_its_key_in_words(root: Path) -> None:
    assert moved(root, "[[total_cost]]") == (
        "[Total cost](/catalog/metrics/stock/total_cost)"
    )


@pytest.mark.parametrize(
    "text", ["`[[net_sales]]`", "```\n[[net_sales]]\n```", "``a [[units_left]] b``"]
)
def test_code_stays(root: Path, text: str) -> None:
    before = sales(text)
    written(root, SALES, before)

    assert migrate(root) is None
    assert (root / SALES).read_text() == before


@pytest.mark.parametrize(
    ("text", "link", "reason"),
    [
        ("[[gross]]", "[[gross]]", UNKNOWN),
        ("[[sales.units_left]]", "[[sales.units_left]]", UNKNOWN),
        ("[see [[units_left]] here](https://example.com)", "[[units_left]]", NOT_ALONE),
        ("![[units_left]]", "[[units_left]]", NOT_ALONE),
        ("[[units_left]](https://example.com)", "[[units_left]]", NOT_ALONE),
        (r"\[[units_left]]", "[[units_left]]", NOT_ALONE),
    ],
)
def test_what_cannot_move_stays_and_is_reported(
    root: Path, text: str, link: str, reason: str
) -> None:
    path = written(
        root, SALES, sales(f"{text}\n\nBut [[total_cost]].".replace("\\", "\\\\"))
    )

    report = migrate(root)

    assert report is not None
    assert report["links_rewritten"] == [{"file": SALES, "links": 1}]
    [left] = report["links_left"]  # type: ignore[misc]
    assert (left["file"], left["link"], left["reason"]) == (SALES, link, reason)
    assert left["suggestion"].startswith("[")
    assert describe(report)[-1].startswith(f"left for you: {SALES}: {link}: ")
    [block] = read_aml(path)
    assert (block.fields[0].description or "").startswith(text)


def test_a_term_that_was_linked_as_a_metric_gets_the_terms_link(root: Path) -> None:
    written(root, TERM, FRONTMATTER + "Members who left.\n")
    written(root, SALES, sales("[[churn]]"))

    report = migrate(root)

    assert report is not None
    [left] = report["links_left"]  # type: ignore[misc]
    assert left["suggestion"] == "[churn](/catalog/terms/term:churn)"


def test_a_file_that_cannot_be_read_stays_and_is_reported(root: Path) -> None:
    broken = "pages/broken.yml"
    written(root, broken, "hint: 'a [[units_left]]\n  b: [\n")
    odd = written(root, "semantic/odd.aml", "Dataset odd { metric x { \n")

    report = migrate(root)

    assert report is not None
    left = report["links_left"]
    assert [(each["file"], each["reason"]) for each in left] == [  # type: ignore[attr-defined]
        ("semantic/odd.aml", UNREADABLE),
        (broken, UNREADABLE),
    ]
    assert odd.read_text().startswith("Dataset odd")
    assert any("semantic/odd.aml: the file" in line for line in describe(report))


def test_a_name_the_file_would_misread_gives_way_to_the_key(root: Path) -> None:
    written(
        root,
        "semantic/odd.aml",
        "Dataset odd { metric plain_key { label: 'A: b #c' } }",
    )
    path = written(root, PAGE, "hint: Read [[plain_key]] now\ntitle: T\n")

    assert migrate(root) is not None
    assert yaml.safe_load(path.read_text()) == {
        "hint": "Read [Plain key](/catalog/metrics/odd/plain_key) now",
        "title": "T",
    }


def test_line_endings_survive(root: Path) -> None:
    before = sales("**Formula:** [[units_left]]\n- one\n- [[raw_rows]]")
    path = written(root, SALES, before.replace("\n", "\r\n"))
    page = written(root, PAGE, "hint: |\r\n  a\r\n  [[raw_rows]]\r\ntitle: T\r\n")

    assert migrate(root) is not None

    text = path.read_bytes().decode()
    assert LEFT in text and HIDDEN in text
    assert "\n" not in text.replace("\r\n", "")
    assert page.read_bytes().decode() == f"hint: |\r\n  a\r\n  {HIDDEN}\r\ntitle: T\r\n"


def test_only_an_unedited_template_copy_is_locked_again(root: Path) -> None:
    kept, edited = "pages/templates/kept.yml", "terms/edited.md"
    text = "hint: See [[units_left]].\n"
    written(root, kept, text)
    written(root, edited, FRONTMATTER + "Left. [[units_left]].\n")
    as_installed = file_digest(edited, b"as the template shipped it")
    files = {kept: file_digest(kept, text.encode()), edited: as_installed}
    write_lock(root, {"shop": Installed(1, files)})

    report = migrate(root)

    assert report is not None
    assert report["templates_relocked"] == [kept]
    locked = read_lock(root)["shop"].files
    assert locked[kept] == file_digest(kept, (root / kept).read_bytes())
    assert locked[edited] == as_installed


def test_mb_upgrade_runs_both_steps_from_format_5(root: Path) -> None:
    stack = root / "stack.yml"
    stack.write_text(stack.read_text().replace("format: 8", "format: 5"))
    path = written(
        root,
        SALES,
        sales(
            "**Definition:** Money.\n"
            "**When to use:** How much? For the count, use [[number_of_orders]].\n"
            "**Formula:** Added up.\n"
            "**Moves with:** [[units_left]]: opposite way, sales empty the shelf."
        ),
    )
    commit(root)
    before = snapshot(root)

    def invoke(*arguments: str) -> dict[str, object]:
        result = CliRunner().invoke(app, ["upgrade", CORE, "--json", *arguments])
        assert result.exit_code == 0, result.output
        document: dict[str, object] = json.loads(result.output)
        return document

    assert invoke("--dry-run")["migrations"] == [5, 6, 7]
    assert snapshot(root) == before

    migrated = invoke()["migrated"]

    assert isinstance(migrated, list)
    assert [each["from_format"] for each in migrated] == [5, 6, 7]
    assert parse_yaml("stack.yml", stack.read_text())["format"] == 8
    [block] = read_aml(path)
    assert block.fields[0].description == (
        "**Definition:** Money.\n**Question:** How much?\n**Formula:** Added up.\n"
        f"**Use instead:**\n- {ORDERS}: for the count\n"
        f"**When it moves:**\n- {LEFT}: opposite way, sales empty the shelf."
    )
    codes = {p.code for p in check_aml(root / "semantic", read_repo(root / "semantic"))}
    assert not codes & {"semantic.metric_link_spelling", "unknown_metric_link"}
