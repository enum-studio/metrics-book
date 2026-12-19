"""A dbt model folder's README.md: how it is read, its first paragraph, and the
`mb check` warning for a model folder without one."""

import json
import os
import time
from pathlib import Path

import pytest
import testkit

from metrics_book import model_folder_readmes
from metrics_book.checks.model_folders import is_model_folder_input
from metrics_book.output import codes
from metrics_book.project.model_folders import (
    MAX_BYTES,
    SUMMARY_LIMIT,
    FolderReadme,
    ReadmeError,
    folders_of,
    model_files,
    read_folder_readmes,
    read_readme,
    summary,
)


@pytest.mark.parametrize(
    ("readme", "expected"),
    [
        ("# staging\n\nOne model per source table.", "One model per source table."),
        # The first paragraph only, its lines joined.
        (
            "Orders as\nthe shop records them.\n\nMore below.",
            "Orders as the shop records them.",
        ),
        # Headings, comments, code blocks, tables and rules come before the text.
        (
            "Staging\n=======\n\n<!-- owner: data -->\n\n```sql\nselect 1\n```\n\n"
            "| a | b |\n\n---\n\nThe text.",
            "The text.",
        ),
        # Links, emphasis, code and images keep their words; HTML tags go.
        (
            "See **the** [dbt docs](https://docs.getdbt.com), `stg_orders`, "
            "![chart](x.png) and <b>this</b>; stg_orders_daily keeps its _.",
            "See the dbt docs, stg_orders, chart and this; "
            "stg_orders_daily keeps its _.",
        ),
        ("> Quoted note.", "Quoted note."),
        ("- A list item first", "A list item first"),
        ("- first\n- second", "first second"),
        ("    select 1\n    from x\n\nAfter the code.", "After the code."),
        ("a | b\n--- | ---\n1 | 2\n\nAfter the table.", "After the table."),
        ("Reads `__init__.py` and **marts**.", "Reads __init__.py and marts."),
        ("# Only a heading", None),
    ],
)
def test_summary_is_the_first_paragraph_as_plain_text(
    readme: str, expected: str | None
) -> None:
    assert summary(readme) == expected


def test_a_long_first_paragraph_is_cut_at_a_word() -> None:
    cut = summary("word " * 200)
    assert cut is not None
    assert len(cut) <= SUMMARY_LIMIT
    assert cut.endswith("word…")


@pytest.mark.parametrize(
    ("readme", "length"),
    [
        ("x" * 300, 300),
        ("x" * 301, 300),
        ("x" * 1_000_000, 300),
        ("word " * 200_000, 300),
    ],
)
def test_a_summary_stays_within_its_column(readme: str, length: int) -> None:
    shown = summary(readme)

    assert shown is not None
    assert len(shown) <= length


def test_folders_are_each_models_folder_and_every_folder_above_it() -> None:
    assert folders_of(
        ["./models/staging/shop/a.sql", "models/marts/b.sql", "models/c.sql"]
    ) == ["models", "models/marts", "models/staging", "models/staging/shop"]


def test_a_readme_is_read_trimmed_and_a_missing_one_is_none(tmp_path: Path) -> None:
    (tmp_path / "models/staging").mkdir(parents=True)
    (tmp_path / "models/staging/README.md").write_bytes(
        b"\xef\xbb\xbf# staging\r\n\r\nText.\r\n\n"
    )
    assert read_readme(tmp_path, "models/staging") == "# staging\n\nText."
    assert read_readme(tmp_path, "models") is None


@pytest.mark.parametrize(
    ("content", "reason"),
    [
        (b"a" * (MAX_BYTES + 1), "larger than 32 KiB"),
        (b"\xff\xfe", "not UTF-8"),
        (b"a\x00b", "NUL"),
        (b"  \n", "empty"),
    ],
)
def test_an_unusable_readme_says_why(
    tmp_path: Path, content: bytes, reason: str
) -> None:
    (tmp_path / "models").mkdir()
    (tmp_path / "models/README.md").write_bytes(content)
    with pytest.raises(ReadmeError, match=reason):
        read_readme(tmp_path, "models")


def test_a_linked_readme_or_folder_is_not_followed(tmp_path: Path) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "README.md").write_text("Secret.")
    transform = tmp_path / "transform"
    (transform / "models").mkdir(parents=True)
    (transform / "models/README.md").symlink_to(outside / "README.md")
    os.symlink(outside, transform / "models/linked")
    with pytest.raises(ReadmeError, match="symbolic link"):
        read_readme(transform, "models")
    with pytest.raises(ReadmeError, match="symbolic link"):
        read_readme(transform, "models/linked")
    assert read_folder_readmes(transform, ["models", "models/linked"]) == (
        {},
        {
            "models": "models/README.md is a symbolic link",
            "models/linked": "models/linked is a symbolic link",
        },
    )


def test_a_readme_in_a_folder_the_catalog_cannot_name_is_unusable(
    tmp_path: Path,
) -> None:
    # The catalog's table refuses such a path, which would fail the whole sync.
    for folder in ("models/Sales Ops", "models/økonomi"):
        (tmp_path / folder).mkdir(parents=True)
        (tmp_path / folder / "README.md").write_text("# x\n\nText.\n")
        with pytest.raises(ReadmeError, match="cannot show"):
            read_readme(tmp_path, folder)
    # Without a README such a folder has nothing to refuse.
    (tmp_path / "models/Other One").mkdir()
    assert read_readme(tmp_path, "models/Other One") is None


def test_a_hostile_first_paragraph_is_summarised_quickly() -> None:
    start = time.monotonic()
    for text in ("[" * 32768, "*a " * 10922, "![" * 16384):
        summary(text)
    assert time.monotonic() - start < 2


def test_read_folder_readmes_keeps_each_text_with_its_summary(tmp_path: Path) -> None:
    (tmp_path / "models/marts").mkdir(parents=True)
    (tmp_path / "models/marts/README.md").write_text("# marts\n\nWhat metrics read.\n")
    found, unusable = read_folder_readmes(tmp_path, ["models", "models/marts"])
    assert found == {
        "models/marts": FolderReadme(
            "# marts\n\nWhat metrics read.", "What metrics read."
        )
    }
    assert unusable == {}


def model_project(tmp_path: Path) -> Path:
    project = testkit.project(tmp_path / "project")
    transform = project / "transform"
    for file in (
        "models/staging/shop/stg_shop__orders.sql",
        "models/marts/fct_orders.sql",
        "models/marts/marts.yml",
    ):
        (transform / file).parent.mkdir(parents=True, exist_ok=True)
        (transform / file).write_text("select 1\n")
    (transform / "models/README.md").write_text("# models\n\nThe project's models.\n")
    (transform / "models/staging/README.md").write_text("# staging\n\nBy source.\n")
    return project


def test_model_files_are_the_models_under_the_model_paths(tmp_path: Path) -> None:
    transform = model_project(tmp_path) / "transform"
    assert model_files(transform) == [
        "models/marts/fct_orders.sql",
        "models/staging/shop/stg_shop__orders.sql",
    ]


def test_mb_check_warns_about_each_touched_model_folder_without_a_readme(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    project = model_project(tmp_path)
    monkeypatch.chdir(project)
    status = model_folder_readmes.main(
        [
            "transform/models/staging/shop/stg_shop__orders.sql",
            "transform/models/marts/marts.yml",
            "transform/models/marts/fct_orders.sql",
        ]
    )
    lines = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    # A warning never fails the check.
    assert status == 0
    assert [(line["file"], line["value"]) for line in lines] == [
        ("transform/models/staging/shop/README.md", "transform/models/staging/shop"),
        ("transform/models/marts/README.md", "transform/models/marts"),
    ]
    assert lines[0] == {
        "file": "transform/models/staging/shop/README.md",
        "line": 0,
        "what": "transform/models/staging/shop has no README.md",
        "code": codes.MODEL_FOLDER_NO_README,
        "field": "README.md",
        "value": "transform/models/staging/shop",
        "rule": "Every dbt model folder describes itself in a README.md",
        "suggestion": "Add transform/models/staging/shop/README.md: a heading, "
        "then one paragraph on what the folder holds and what reads it",
        "severity": "warning",
    }


def test_mb_check_names_an_unusable_readme_and_ignores_folders_without_models(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = model_project(tmp_path)
    transform = project / "transform"
    (transform / "models/marts/README.md").write_bytes(b"\xff")
    (transform / "models/docs").mkdir()
    (transform / "models/docs/notes.yml").write_text("version: 2\n")
    monkeypatch.chdir(project)
    found = model_folder_readmes.findings(
        [
            Path("transform/models/marts/README.md"),
            Path("transform/models/docs/notes.yml"),
        ]
    )
    assert [(each["code"], each["value"]) for each in found] == [
        (codes.MODEL_FOLDER_README_UNUSABLE, "it is not UTF-8")
    ]
    assert str(found[0]["suggestion"]).startswith("Replace transform/models/marts/")


def test_mb_check_asks_to_rename_a_folder_the_catalog_cannot_name(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = model_project(tmp_path)
    folder = project / "transform/models/Sales Ops"
    folder.mkdir()
    (folder / "ops.sql").write_text("select 1 as id\n")
    (folder / "README.md").write_text("# Sales Ops\n\nText.\n")
    monkeypatch.chdir(project)
    found = model_folder_readmes.findings([Path("transform/models/Sales Ops/ops.sql")])
    assert [each["code"] for each in found] == [codes.MODEL_FOLDER_README_UNUSABLE]
    assert str(found[0]["suggestion"]).startswith("Rename transform/models/Sales Ops")


def test_the_check_runs_for_model_files_and_readmes_of_a_dbt_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    project = model_project(tmp_path)
    monkeypatch.chdir(project)
    for path in (
        "transform/models/marts/fct_orders.sql",
        "transform/models/marts/marts.yml",
        "transform/models/marts/README.md",
    ):
        assert is_model_folder_input(Path(path)), path
    for path in ("stack.yml", "semantic/README.md", "transform/models/marts/notes.txt"):
        assert not is_model_folder_input(Path(path)), path
