import json
from importlib import resources
from pathlib import Path

import pytest
import yaml
from cli_support import read_aml
from jsonschema import Draft202012Validator

from metrics_book.conventions.load import load_conventions
from metrics_book.output.refusal import RefusalError
from metrics_book.quality.templates import (
    CORE_SECTIONS,
    Documentation,
    applies,
    split_points,
)
from metrics_book.semantic_rules.rules import metric_description_sentences


def load(tmp_path: Path, documentation: object) -> Documentation:
    (tmp_path / "conventions.yml").write_text(
        yaml.safe_dump({"format": 1, "documentation": documentation})
    )
    loaded = load_conventions(tmp_path)
    assert loaded is not None
    return loaded.documentation


def refusals(tmp_path: Path, documentation: object) -> list[dict[str, object]]:
    with pytest.raises(RefusalError) as raised:
        load(tmp_path, documentation)
    return [
        {"code": r.code, "field": r.field, "suggestion": r.suggestion}
        for r in raised.value.refusals
    ]


def test_omitted_documentation_uses_each_types_core_standard(tmp_path: Path) -> None:
    (tmp_path / "conventions.yml").write_text("format: 1\n")
    loaded = load_conventions(tmp_path)
    assert loaded is not None
    for type_, file in {
        "metric": "docs/standards/naming.md",
        "model": "docs/standards/sql.md",
        "source": "docs/standards/pipelines.md",
        "dataset": "docs/standards/modeling.md",
    }.items():
        template = loaded.documentation.template(type_)
        assert template.file == file
        assert template.sections == CORE_SECTIONS[type_]
    required = [
        s.name for s in loaded.documentation.template("metric").sections if s.required
    ]
    assert required == ["Definition", "Question", "Formula"]
    sections = loaded.documentation.template("metric").sections
    assert [(s.name, s.asked) for s in sections] == [
        ("Definition", True),
        ("Question", True),
        ("Formula", True),
        ("Decision", True),
        ("Left out", False),
        ("Watch out", True),
        ("Use instead", True),
        ("When it moves", True),
        ("Short name", False),
        ("Also called", True),
        ("Read it by", True),
    ]


def test_a_project_adds_a_section_and_turns_a_core_one_off(tmp_path: Path) -> None:
    documentation = load(
        tmp_path,
        {
            "metric": {
                "off": ["Left out"],
                "sections": [
                    {"name": "Accounting treatment", "applies_to": "unit:money"},
                    {"name": "Watch out", "required": True},
                ],
            }
        },
    )
    template = documentation.template("metric")
    names = [s.name for s in template.sections]
    assert "Left out" not in names
    assert names[-1] == "Accounting treatment"
    added = template.sections[-1]
    assert (added.origin, added.applies_to, added.required) == (
        "project",
        "unit:money",
        False,
    )
    watch = next(s for s in template.sections if s.name == "Watch out")
    assert (watch.required, watch.origin) == (True, "core")
    assert template.file == "conventions.yml"
    assert documentation.template("model").file == "docs/standards/sql.md"


@pytest.mark.parametrize(
    "documentation",
    [
        {"metric": {"off": ["Definition"]}},
        {"model": {"off": ["Grain first"]}},
        {"metric": {"sections": [{"name": "Formula", "required": False}]}},
        {"source": {"off": ["description"]}},
    ],
)
def test_turning_off_a_required_section_is_refused_with_a_suggestion(
    tmp_path: Path, documentation: object
) -> None:
    [refusal] = refusals(tmp_path, documentation)
    assert refusal["code"] == "conventions.required_section_off"
    assert str(refusal["field"]).startswith("conventions.yml:documentation.")
    assert refusal["suggestion"]


@pytest.mark.parametrize(
    ("documentation", "code"),
    [
        ({"report": {}}, "conventions.unknown"),
        ({"metric": {"plugin": "x"}}, "conventions.unknown"),
        ({"metric": {"off": ["Nonsense"]}}, "conventions.unknown"),
        (
            {"metric": {"sections": [{"name": "A", "share": "columns"}]}},
            "conventions.unknown",
        ),
        ({"metric": {"sections": [{"name": "{{ x }}"}]}}, "conventions.invalid"),
        (
            {"metric": {"sections": [{"name": "A", "applies_to": "money"}]}},
            "conventions.invalid",
        ),
        (
            {"metric": {"sections": [{"name": "A", "applies_to": ["a:b", "c"]}]}},
            "conventions.invalid",
        ),
        (
            {"metric": {"sections": [{"name": "A"}, {"name": "a"}]}},
            "conventions.conflict",
        ),
    ],
)
def test_the_key_is_typed_literals_only(
    tmp_path: Path, documentation: object, code: str
) -> None:
    assert refusals(tmp_path, documentation)[0]["code"] == code


def test_documentation_is_valid_under_its_json_schema() -> None:
    schema = json.loads(
        (
            resources.files("metrics_book") / "schemas/documentation.schema.json"
        ).read_text()
    )
    validator = Draft202012Validator(schema)
    good = {
        "metric": {
            "off": ["Watch out"],
            "sections": [{"name": "Accounting treatment", "applies_to": "unit:money"}],
        },
        "model": {
            "sections": [
                {"name": "Purpose", "applies_to": ["layer:mart", "layer:staging"]}
            ]
        },
    }
    assert not list(validator.iter_errors(good))
    assert list(
        validator.iter_errors({"metric": {"sections": [{"name": "x", "expr": "1"}]}})
    )


def asked(documentation: Documentation, *tags: str) -> list[str]:
    template = documentation.template("model")
    return [s.id for s in template.sections if applies(s, tags)]


def test_a_mart_answers_more_than_the_steps_before_it(tmp_path: Path) -> None:
    core = Documentation()
    base = ["grain", "columns_described", "primary_key_named"]
    middle = ["grain", "purpose", "how_it_is_worked_out", *base[1:]]
    assert asked(core, "layer:staging") == asked(core) == base
    assert asked(core, "layer:intermediate") == middle
    assert asked(core, "layer:mart") == [
        *middle[:3],
        "leaves_out",
        "known_limits",
        *base[1:],
    ]
    # Tightening a section keeps its layers; a list names others.
    changed = load(
        tmp_path,
        {
            "model": {
                "sections": [
                    {"name": "Purpose", "required": True},
                    {
                        "name": "Known limits",
                        "applies_to": ["layer:mart", "layer:staging"],
                    },
                ]
            }
        },
    )
    assert asked(changed, "layer:staging") == ["grain", "known_limits", *base[1:]]
    assert "purpose" in asked(changed, "layer:mart")


def test_points_split_in_whole_points_with_the_remainder_first() -> None:
    assert split_points(55, 12) == [5, 5, 5, 5, 5, 5, 5, 4, 4, 4, 4, 4]
    assert sum(split_points(55, 12)) == 55
    assert split_points(45, 3) == [15, 15, 15]
    assert split_points(50, 3) == [17, 17, 16]
    assert split_points(10, 0) == []


def test_mb_check_accepts_a_project_added_metric_section(tmp_path: Path) -> None:
    documentation = load(
        tmp_path,
        {"metric": {"sections": [{"name": "Accounting treatment"}]}},
    )
    source = tmp_path / "m.aml"
    source.write_text(
        """Dataset d {
  label: 'D'
  models: [m]
  metric total_sales {
    label: 'Total sales'
    type: 'number'
    description: '''
      **Definition:** The sum of sales.
      **Question:** To see sales.
      **Formula:** Sum of net sales.
      **Accounting treatment:** Booked on dispatch.
    '''
    definition: @aql 1 ;;
  }
}
"""
    )
    loaded = load_conventions(tmp_path)
    assert loaded is not None
    [block] = read_aml(source)
    [metric] = block.fields
    assert documentation.metric_labels == ("Accounting treatment",)
    assert not list(
        metric_description_sentences(metric, conventions=loaded.conventions)
    )
    refused = list(metric_description_sentences(metric))
    assert refused[0][1] == "the line **Accounting treatment:** is not allowed"
