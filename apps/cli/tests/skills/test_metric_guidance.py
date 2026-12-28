import re
from dataclasses import replace
from pathlib import Path

import pytest
from cli_support import read_aml

from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import (
    METRIC_LINES,
    OLD_LINES,
    OPTIONAL_LINES,
    check_aml,
)


def test_define_metric_teaches_only_the_required_description_sections(
    repo_root: Path,
) -> None:
    text = (
        repo_root
        / "apps/cli/src/metrics_book/assets/skills/semantic/define-metric/SKILL.md"
    ).read_text()
    # Item 5 also teaches the format sections (#254); only the description
    # sentences after it name the required sections, then the optional ones.
    instruction = text.split("5. ", 1)[1].split("\n\n", 1)[0]
    required, optional = instruction.split("three non-empty sections", 1)[1].split(
        "Then add the optional sections", 1
    )
    assert re.findall(r"`([^`]+)`", required) == [
        line.strip("*:") for line in METRIC_LINES
    ]
    named = re.findall(r"`([^`]+)`", optional)
    assert [name for name in named if name in OPTIONAL_LINES][
        : len(OPTIONAL_LINES)
    ] == list(OPTIONAL_LINES)
    assert not any(label in instruction for label in OLD_LINES)


@pytest.mark.parametrize(
    ("source", "keys"),
    [
        (
            "apps/docs/src/content/docs/concepts/metrics.md",
            ["total_net_sales_excl_vat", "average_order_value_excl_vat"],
        ),
        (
            "apps/cli/src/metrics_book/assets/skills/semantic/define-metric/SKILL.md",
            ["average_order_value_excl_vat"],
        ),
    ],
)
def test_metric_guidance_examples_pass_real_semantic_rules(
    repo_root: Path, tmp_path: Path, source: str, keys: list[str]
) -> None:
    text = (repo_root / source).read_text()
    examples = [
        code
        for code in re.findall(r"```(?:txt|aml)\n(.*?)```", text, re.DOTALL)
        if "description:" in code
    ]
    assert len(examples) == len(keys), source
    root = repo_root / "templates/ecommerce/semantic"
    blocks = read_repo(root)
    for code, key in zip(examples, keys, strict=True):
        fragment = (
            f"metric {key} {{\n{code}\n}}" if code.startswith("description:") else code
        )
        path = tmp_path / "example.dataset.aml"
        path.write_text(f"Dataset example {{\n{fragment}\n}}")
        example = read_aml(path)[0].fields[0]
        assert example.name == key
        # Keep the template's tags and peers around description-only examples.
        updated = tuple(
            replace(
                block,
                fields=tuple(
                    replace(
                        field,
                        description=example.description,
                        definition=example.definition or field.definition,
                    )
                    if field.kind == "metric" and field.name == key
                    else field
                    for field in block.fields
                ),
            )
            for block in blocks
        )
        assert any(
            field.kind == "metric" and field.name == key
            for block in blocks
            for field in block.fields
        )
        assert check_aml(root, updated) == []
