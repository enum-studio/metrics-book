import shutil
from pathlib import Path

from metrics_book.commands.fmt import FORMATTERS
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.format import format_descriptions, main
from metrics_book.semantic_rules.rules import (
    markdown_tokens,
    metric_description_sentences,
)

ROOT = Path(__file__).resolve().parents[4]


def test_alias_formatter_preserves_all_other_text(tmp_path: Path) -> None:
    source = ROOT / "templates/ecommerce"
    target = tmp_path / "ecommerce"
    shutil.copytree(source, target)
    # The template is already in house style; put one alias back as the old
    # Definition sentence so the formatter has a real metric to move.
    planted = target / "semantic/datasets/ecommerce_profit.dataset.aml"
    house = planted.read_text()
    alias = "      **Also called:** COGS, cost of sales, product cost\n"
    definition = "the shop to buy in."
    assert house.count(alias) == 1 and house.count(definition) == 1
    planted.write_text(
        house.replace(alias, "").replace(
            definition, definition + " Also called COGS, cost of sales or product cost."
        )
    )
    for path in (target / "semantic").rglob("*.aml"):
        original = path.read_text()
        assert main(["--check", str(path)]) == (path == planted)
        assert path.read_text() == original
        assert main([str(path)]) == 0
        # Only the planted sentence moves, back to exactly the house-style text.
        assert path.read_text() == (house if path == planted else original)
    for block in read_repo(target / "semantic"):
        for metric in block.fields:
            if metric.kind == "metric":
                assert not list(metric_description_sentences(metric))
                paragraphs = [
                    t
                    for t in markdown_tokens(metric.description or "")
                    if t.type == "inline" and t.content.startswith("**Also called:**")
                ]
                assert all(t.level == 1 for t in paragraphs)
    formatter = next(f for f in FORMATTERS if f.name == "metric_descriptions")
    assert formatter.owns(Path("semantic/metrics.aml"))


def test_formatter_moves_only_metric_definitions_and_orders_sections() -> None:
    text = """// Also called comment.
Model orders { dimension channel { description: 'Also called source.' } }
Dataset sales {
 metric number_of_orders { description: '''
  **Definition:** Orders. Also called Purchases or Checkouts. More detail.
  **When to use:** Demand.
  **Formula:** Count.
  **Why it matters:** Demand matters.
  **Caveats:** Completed only.
 ''' }
}
"""
    expected = text.replace(" Also called Purchases or Checkouts.", "").replace(
        "  **Caveats:**",
        "  **Also called:** Purchases, Checkouts\n  **Caveats:**",
    )
    assert format_descriptions(text) == expected


def test_formatter_keeps_line_endings_and_merges_an_existing_alias_section() -> None:
    text = (
        "Dataset sales { metric orders { description: '''\r\n"
        "  **Definition:** Orders. Also called Purchases.\r\n"
        "  **When to use:** Demand.\r\n"
        "  **Formula:** Count.\r\n"
        "  **Also called:** Checkouts\r\n''' } }"
    )
    expected = text.replace(" Also called Purchases.", "").replace(
        "**Also called:** Checkouts", "**Also called:** Purchases, Checkouts"
    )
    assert format_descriptions(text) == expected


def test_formatter_keeps_single_quoted_escaped_descriptions() -> None:
    text = (
        r"Dataset sales { metric orders { description: "
        r"'**Definition:** Orders. Also called Purchases.\n"
        r"**When to use:** Demand.\n"
        r"**Formula:** Count.' } }"
    )
    expected = text.replace(" Also called Purchases.", "").replace(
        "Count.'", r"Count.\n\n**Also called:** Purchases'"
    )
    assert format_descriptions(text) == expected


def test_formatter_keeps_crlf_when_inserting_a_section() -> None:
    text = (
        "Dataset sales { metric orders { description: '''\r\n"
        "  **Definition:** Orders. Also called Purchases.\r\n"
        "  **When to use:** Demand.\r\n"
        "  **Formula:** Count.\r\n''' } }"
    )
    expected = text.replace(" Also called Purchases.", "").replace(
        "  **Formula:** Count.\r\n",
        "  **Formula:** Count.\r\n\r\n  **Also called:** Purchases\r\n",
    )
    assert format_descriptions(text) == expected


def test_formatter_keeps_separated_sections_separated() -> None:
    text = (
        "metric a { description: '''\n"
        "  **Definition:** Orders. Also called Purchases.\n\n"
        "  **Why it matters:** Demand.\n\n"
        "  **Caveats:** Completed only.\n"
        " ''' }\n"
    )
    assert format_descriptions(text) == text.replace(
        " Also called Purchases.", ""
    ).replace("  **Caveats:**", "  **Also called:** Purchases\n\n  **Caveats:**")
