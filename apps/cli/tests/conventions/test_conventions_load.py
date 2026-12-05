from pathlib import Path

import pytest
import yaml

from metrics_book.conventions.groups import default_style_paths
from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.model import DEFAULTS
from metrics_book.output.refusal import RefusalError
from metrics_book.templates.lock import Installed, lock_text


def test_missing_and_empty_defaults(tmp_path: Path) -> None:
    assert load_conventions(tmp_path) is None
    (tmp_path / "conventions.yml").write_text("format: 1\n")
    loaded = load_conventions(tmp_path)
    assert loaded is not None and loaded.conventions == DEFAULTS
    assert not loaded.set_rules and not loaded.off and not loaded.exceptions


def test_effective_values_and_records(tmp_path: Path) -> None:
    (tmp_path / "standards").mkdir()
    (tmp_path / "standards/sql.md").write_bytes(b"\xff")
    (tmp_path / "conventions.yml").write_text(
        yaml.safe_dump(
            {
                "format": 1,
                "sql": {"line_length": 100},
                "models": {"prefixes": {"marts": ["fact_"]}},
                "semantic": {"label_folds": {"æ": "ae"}},
                "off": ["metrics.money_endings"],
                "standards": {"sql": "standards/sql.md"},
                "exceptions": [
                    {
                        "rule": "models.prefixes",
                        "name": "orders",
                        "reason": "Published name.",
                    },
                    {
                        "rule": "sql.not_equal",
                        "path": "transform/a.sql",
                        "reason": "Legacy SQL.",
                    },
                ],
            }
        )
    )
    loaded = load_conventions(tmp_path)
    assert loaded is not None
    assert loaded.conventions.line_length == 100
    assert loaded.conventions.model_prefixes == dict(DEFAULTS.model_prefixes) | {
        "marts": ("fact_",)
    }
    assert loaded.conventions.label_folds == {"æ": "ae"}
    assert loaded.set_rules == {
        "sql.line_length",
        "models.prefixes",
        "semantic.label_folds",
    }
    assert loaded.off == ("metrics.money_endings",)
    assert loaded.conventions.off == frozenset(loaded.off)
    assert (
        loaded.exceptions[0].name == "orders"
        and loaded.exceptions[1].path == "transform/a.sql"
    )
    assert loaded.standards == {"sql": "standards/sql.md"}


@pytest.mark.parametrize(
    "settings",
    [
        {"models": {"prefixes": {"marts": []}}},
        {"models": {"prefixes": {"marts": ["fact_", "fact_"]}}},
        {"models": {"prefixes": {"intermediate": ["prep_"], "marts": ["int_"]}}},
        *(
            {"models": {"prefixes": {"marts": [prefix]}}}
            for prefix in ("base_", "rpt_")
        ),
        *(
            {"metrics": {"rate_suffix": rate, "ratio_suffix": ratio}}
            for rate, ratio in (("_x", "_a_x"), ("_a_x", "_x"), ("_x", "_x_a"))
        ),
        *(
            {"metrics": {"money_endings": [ending]}}
            for ending in ("_rate", "_a_ratio", "_rate_a")
        ),
        *(
            {"metrics": {"latest_prefix": latest, "opening_prefix": opening}}
            for latest, opening in (("last_", "last_open_"), ("open_last_", "open_"))
        ),
        *(
            {"metrics": {"required_tags": [key]}}
            for key in (
                "unit",
                "tier",
                "direction",
                "rollup",
                "domain",
                "template",
                "sensitivity",
                "term",
            )
        ),
        {"metrics": {"rate_suffix": "_fraction"}, "off": ["metrics.rate_suffix"]},
        {"models": {"date_ordered_prefixes": ["int_"]}},
    ],
)
def test_conflicts(tmp_path: Path, settings: dict[str, object]) -> None:
    (tmp_path / "conventions.yml").write_text(yaml.safe_dump({"format": 1} | settings))
    with pytest.raises(RefusalError) as caught:
        load_conventions(tmp_path)
    assert "conventions.conflict" in {r.code for r in caught.value.refusals}
    assert all(
        r.field.startswith("conventions.yml:") and r.rule and r.suggestion
        for r in caught.value.refusals
    )


@pytest.mark.parametrize(
    "document",
    [
        [],
        {},
        {"format": True},
        {"format": 2},
        {"format": 1, "sql": []},
        {"format": 1, "sql": {"line_length": True, "not_equal": "bad"}},
        {"format": 1, "columns": {"date_suffix": "_" + "a" * 16}},
        {"format": 1, "metrics": {"period_words": ["Upper"], "money_endings": []}},
        {"format": 1, "semantic": {"label_folds": {"a": "aa", "Æ": "ae", "ø": "abcd"}}},
        {
            "format": 1,
            "exceptions": [
                {"rule": "models.prefixes", "name": "orders", "reason": "x" * 201}
            ],
        },
    ],
)
def test_invalid_values(tmp_path: Path, document: object) -> None:
    (tmp_path / "conventions.yml").write_text(yaml.safe_dump(document))
    with pytest.raises(RefusalError) as caught:
        load_conventions(tmp_path)
    assert "conventions.invalid" in {r.code for r in caught.value.refusals}


def test_collects_problems_and_suggests_closest_id(tmp_path: Path) -> None:
    (tmp_path / "conventions.yml").write_text(
        "format: 1\nsql:\n  line_lenght: 100\n  not_equal: wrong\noff: [no.such.rule]\n"
    )
    with pytest.raises(RefusalError) as caught:
        load_conventions(tmp_path)
    assert len(caught.value.refusals) == 3
    assert "sql.line_length" in str(caught.value.refusals[0].suggestion)
    assert {r.field for r in caught.value.refusals} == {
        "conventions.yml:sql.line_lenght",
        "conventions.yml:sql.not_equal",
        "conventions.yml:off[0]",
    }


def test_default_style_paths_follow_exact_lock_entries(tmp_path: Path) -> None:
    macros = {
        "transform/macros/generate_schema_name.sql",
        "transform/macros/profiling.sql",
        "transform/macros/json_values.sql",
    }
    assert default_style_paths(tmp_path) == macros
    path = "transform/macros/adapter_id.sql"
    (tmp_path / "templates.lock.yml").write_text(
        lock_text({"ecommerce": Installed(1, {path: "abc"})})
    )
    extra = tmp_path / "transform/models/templates/ecommerce/marts/extra.sql"
    extra.parent.mkdir(parents=True)
    extra.touch()
    assert default_style_paths(tmp_path) == macros | {path}


def test_a_written_date_ordered_prefix_is_a_marts_prefix(tmp_path: Path) -> None:
    path = tmp_path / "conventions.yml"
    path.write_text("format: 1\nmodels:\n  date_ordered_prefixes: [fct_, fact_]\n")
    with pytest.raises(RefusalError) as caught:
        load_conventions(tmp_path)
    (refusal,) = caught.value.refusals
    assert (refusal.field, refusal.value) == (
        "conventions.yml:models.date_ordered_prefixes[1]",
        "fact_",
    )
    assert refusal.suggestion == "Set models.date_ordered_prefixes[1] to fct_."
    # Renaming the marts prefixes is not refused for this rule's default.
    path.write_text("format: 1\nmodels:\n  prefixes:\n    marts: [fact_, dim_]\n")
    assert load_conventions(tmp_path) is not None


def test_collects_conflicts_even_with_another_bad_layer(tmp_path: Path) -> None:
    (tmp_path / "conventions.yml").write_text(
        "format: 1\nmodels:\n  prefixes:\n    staging: []\n    marts: [int_]\n"
    )
    with pytest.raises(RefusalError) as caught:
        load_conventions(tmp_path)
    assert {r.field for r in caught.value.refusals} == {
        "conventions.yml:models.prefixes.staging",
        "conventions.yml:models.prefixes.marts[0]",
    }


def test_refusals_keep_scalar_measurements(tmp_path: Path) -> None:
    (tmp_path / "conventions.yml").write_text("sql:\n  line_length: 59\n")
    with pytest.raises(RefusalError) as caught:
        load_conventions(tmp_path)
    assert [(r.field, r.value) for r in caught.value.refusals] == [
        ("conventions.yml:format", None),
        ("conventions.yml:sql.line_length", 59),
    ]


@pytest.mark.parametrize(
    "settings, measured",
    [
        ({"sql": ["bad"]}, "list"),
        ({"columns": {"boolean_prefixes": {"bad": "value"}}}, "mapping"),
        ({"metrics": {"money_endings": []}}, "list"),
        ({"off": {"bad": "value"}}, "mapping"),
        ({"exceptions": {"bad": "value"}}, "mapping"),
        ({"sql": {"not_equal": ["bad"]}}, "list"),
    ],
)
def test_refusals_report_collection_types(
    tmp_path: Path, settings: dict[str, object], measured: str
) -> None:
    (tmp_path / "conventions.yml").write_text(yaml.safe_dump({"format": 1} | settings))
    with pytest.raises(RefusalError) as caught:
        load_conventions(tmp_path)
    assert caught.value.refusals[0].value == measured


@pytest.mark.parametrize(
    ("marts", "held"),
    [
        (["fct_", "dim_"], ("fct_",)),
        (["fact_", "dim_"], ("fact_",)),
        (["fakta_", "dim_", "kpi_"], ("fakta_",)),
        (["fact_", "dimension_"], ("fact_",)),
    ],
)
def test_unset_date_ordered_prefixes_follow_the_fact_mart_prefix(
    tmp_path: Path, marts: list[str], held: tuple[str, ...]
) -> None:
    (tmp_path / "conventions.yml").write_text(
        yaml.safe_dump({"format": 1, "models": {"prefixes": {"marts": marts}}})
    )
    loaded = load_conventions(tmp_path)
    assert loaded is not None
    assert (loaded.conventions.date_ordered_prefixes, loaded.notes) == (held, ())


def test_no_fact_prefix_passes_with_a_note_naming_the_setting(tmp_path: Path) -> None:
    (tmp_path / "conventions.yml").write_text(
        "format: 1\nmodels:\n  prefixes:\n    marts: [mart_]\n"
    )
    loaded = load_conventions(tmp_path)
    assert loaded is not None
    assert loaded.conventions.date_ordered_prefixes == ()
    (note,) = loaded.notes
    assert (note.code, note.field, note.value) == (
        "conventions.fact_prefix_unknown",
        "conventions.yml:models.date_ordered_prefixes",
        "mart_",
    )
    assert note.suggestion is not None
    assert "models.date_ordered_prefixes" in note.suggestion


@pytest.mark.parametrize(
    "document",
    [
        # Off: nothing derived and nothing to note.
        "format: 1\nmodels:\n  prefixes:\n    marts: [mart_]\n"
        "off: [models.date_ordered_prefixes]\n",
        # Set: the file's value stands.
        "format: 1\nmodels:\n  prefixes:\n    marts: [mart_]\n"
        "  date_ordered_prefixes: [mart_]\n",
    ],
    ids=("off", "set"),
)
def test_an_off_or_set_rule_is_not_derived(tmp_path: Path, document: str) -> None:
    (tmp_path / "conventions.yml").write_text(document)
    loaded = load_conventions(tmp_path)
    assert loaded is not None and loaded.notes == ()
    off = "models.date_ordered_prefixes" in loaded.conventions.off
    assert loaded.conventions.date_ordered_prefixes == (
        DEFAULTS.date_ordered_prefixes if off else ("mart_",)
    )
