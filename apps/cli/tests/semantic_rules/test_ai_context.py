"""The warning for anfra's ai_context, which no agent reads."""

from pathlib import Path

from metrics_book.output import codes
from metrics_book.semantic_rules.__main__ import RULE_SETS
from metrics_book.semantic_rules.ai_context import ai_context_warnings
from metrics_book.semantic_rules.aml import read_repo

MODEL = """Model orders {
  type: 'table'
  ai_context: 'Use it for orders.'
  dimension channel {
    type: 'text'
    description: 'A note such as ai_context: stays prose.'
    ai_context: @md Web or app. ;;
  }
  measure total { type: 'number' ai_context: 'Sum it.' }
}
"""
DATASET = """Dataset sales {
  models: [orders]
  // ai_context: a comment
  ai_context: '''Sales only.'''
  metric net_sales {
    definition: @aql sum(orders.ai_context) ;;
    ai_context: "Not gross sales."
  }
}
"""


def test_warns_on_each_block_and_names_where_the_note_belongs(tmp_path: Path) -> None:
    root = tmp_path / "semantic"
    root.mkdir()
    (root / "orders.model.aml").write_text(MODEL)
    (root / "sales.dataset.aml").write_text(DATASET)

    found = list(ai_context_warnings(root, read_repo(root)))

    assert [(each.path.name, each.line, each.name) for each in found] == [
        ("orders.model.aml", 3, "orders"),
        ("orders.model.aml", 7, "orders.channel"),
        ("orders.model.aml", 9, "orders.total"),
        ("sales.dataset.aml", 4, "sales"),
        ("sales.dataset.aml", 7, "sales.net_sales"),
    ]
    assert {each.code for each in found} == {codes.SEMANTIC_AI_CONTEXT_UNREAD}
    assert {each.severity for each in found} == {"warning"}
    advice = [each.suggestion for each in found]
    assert "the dataset or the dimension" in advice[0]
    assert advice[1].endswith("in the description")
    assert "the metric that uses the measure" in advice[2]
    assert advice[3] == advice[1]
    assert "**Not the same as:**" in advice[4]


def test_names_the_field_written_on_its_blocks_own_line(tmp_path: Path) -> None:
    (tmp_path / "a.model.aml").write_text(
        "Model a { dimension b { type: 'text' ai_context: 'x' } }"
    )

    (found,) = ai_context_warnings(tmp_path, read_repo(tmp_path))

    assert found.name == "a.b"


def test_sends_the_note_on_a_datasets_own_dimension_to_the_dataset(
    tmp_path: Path,
) -> None:
    (tmp_path / "sales.dataset.aml").write_text(
        "Dataset sales {\n  dimension band {\n    model: orders\n"
        "    ai_context: 'Cut at 12 percent.'\n  }\n}\n"
    )

    (found,) = ai_context_warnings(tmp_path, read_repo(tmp_path))

    assert "in the dataset's description" in found.suggestion


def test_mb_check_runs_the_warning() -> None:
    assert ai_context_warnings in RULE_SETS
