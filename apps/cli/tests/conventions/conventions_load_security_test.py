import re
from pathlib import Path
from typing import Any

import pytest
import yaml

from metrics_book.conventions.load import load_conventions
from metrics_book.conventions.model import FIXED_RULES, RULES, FixedRule
from metrics_book.output.refusal import RefusalError


@pytest.mark.parametrize("fixed", FIXED_RULES, ids=lambda rule: rule.id)
@pytest.mark.parametrize("location", ("key", "off", "exceptions"))
def test_fixed_rules_keep_their_reason(
    tmp_path: Path, fixed: FixedRule, location: str
) -> None:
    rule_id, reason = fixed.id, fixed.reason
    section, key = rule_id.split(".")
    setting = (
        {section: {key: False}}
        if location == "key"
        else {
            location: [rule_id]
            if location == "off"
            else [{"rule": rule_id, "name": "orders", "reason": "Legacy."}]
        }
    )
    (tmp_path / "conventions.yml").write_text(yaml.safe_dump({"format": 1} | setting))
    with pytest.raises(RefusalError) as caught:
        load_conventions(tmp_path)
    assert any(
        r.code == "conventions.fixed" and r.rule == reason
        for r in caught.value.refusals
    )


@pytest.mark.parametrize("rule_id", [rule.id for rule in RULES if not rule.can_be_off])
def test_required_rules_cannot_be_off(tmp_path: Path, rule_id: str) -> None:
    (tmp_path / "conventions.yml").write_text(
        yaml.safe_dump({"format": 1, "off": [rule_id]})
    )
    with pytest.raises(RefusalError) as caught:
        load_conventions(tmp_path)
    assert caught.value.refusals[0].code == "conventions.fixed"


@pytest.mark.parametrize(
    "target",
    ("conventions.yml", "standards", "standards/nested", "standards/nested/sql.md"),
)
def test_links_at_every_component_are_refused(tmp_path: Path, target: str) -> None:
    source = tmp_path / "real"
    is_file = target.endswith((".yml", ".md"))
    if is_file:
        source.write_text("format: 1\n")
    else:
        file = source / ("nested/sql.md" if target == "standards" else "sql.md")
        file.parent.mkdir(parents=True)
        file.write_text("Additional guidance.")
    link = tmp_path / target
    link.parent.mkdir(parents=True, exist_ok=True)
    link.symlink_to(source, target_is_directory=not is_file)
    if target != "conventions.yml":
        (tmp_path / "conventions.yml").write_text(
            "format: 1\nstandards:\n  sql: standards/nested/sql.md\n"
        )
    with pytest.raises(RefusalError) as caught:
        load_conventions(tmp_path)
    assert caught.value.refusals[0].field.startswith("conventions.yml:")
    assert len(caught.value.refusals) == 1


@pytest.mark.parametrize(
    "setting",
    [
        {"standards": {"sql": "elsewhere.md"}},
        {"standards": {"sql": "standards/../elsewhere.md"}},
        *(
            {key: "^(a+)+$"}
            for key in ("regex", "plugins", "sqlfluff", "checks.required")
        ),
        {"columns": {"boolean_prefixes": ["^(a+)+$"]}},
        {"sql": {"templater": "python"}},
        *(
            {"exceptions": [{"rule": rule, "name": name, "reason": "Legacy."}]}
            for rule, name in (
                ("models.prefixes", "*"),
                ("models.prefixes", "orders.column"),
                ("metrics.rate_suffix", "orders"),
                ("metrics.rate_suffix", ".orders"),
                ("metrics.rate_suffix", "orders."),
                ("sql.not_equal", "orders"),
            )
        ),
    ],
)
def test_no_escape_regex_tool_config_or_wrong_target(
    tmp_path: Path, setting: dict[str, object]
) -> None:
    (tmp_path / "elsewhere.md").write_text("Outside the standards folder.")
    (tmp_path / "standards").mkdir()
    (tmp_path / "conventions.yml").write_text(yaml.safe_dump({"format": 1} | setting))
    with pytest.raises(RefusalError) as caught:
        load_conventions(tmp_path)
    entries = setting.get("exceptions")
    if isinstance(entries, list):
        assert caught.value.refusals[0].code == "conventions.exception_invalid"
        assert caught.value.refusals[0].value == entries[0]["name"]


@pytest.mark.parametrize(
    "reason",
    (
        "[owner]: https://example.com",
        "`code`",
        "- list",
        "> quote",
        "**bold**",
        "# Heading",
        "[link](url)",
        "<b>text</b>",
        "two\nlines",
    ),
)
def test_markdown_reasons_are_refused(tmp_path: Path, reason: str) -> None:
    (tmp_path / "conventions.yml").write_text(
        yaml.safe_dump(
            {
                "format": 1,
                "exceptions": [
                    {"rule": "models.prefixes", "name": "orders", "reason": reason}
                ],
            }
        )
    )
    with pytest.raises(RefusalError) as caught:
        load_conventions(tmp_path)
    assert caught.value.refusals[0].code == "conventions.invalid"


def _error(root: Path, settings: dict[str, object]) -> RefusalError:
    (root / "conventions.yml").write_text(yaml.safe_dump({"format": 1} | settings))
    with pytest.raises(RefusalError) as caught:
        load_conventions(root)
    return caught.value


@pytest.mark.parametrize(
    "settings, sentence",
    [
        ("models: {prefixes: {staging: [house1_], marts: []}}", "A layer needs"),
        (
            "models: {prefixes: {marts: [house1_, house1_]}}",
            "A model prefix may not be used twice",
        ),
        (
            "models: {prefixes: {intermediate: [prep_, house1_], marts: [int_]}}",
            "A model prefix may not be a default prefix",
        ),
        (
            "models: {prefixes: {marts: [base_, house1_]}}",
            "A model prefix may not be reserved",
        ),
        (
            "metrics: {rate_suffix: _fraction1, ratio_suffix: _fraction1}",
            "Rate and ratio suffixes",
        ),
        ("metrics: {money_endings: [_ratio, _money1]}", "A money ending"),
        (
            "metrics: {latest_prefix: house1_, opening_prefix: house1_other_}",
            "Latest and opening prefixes",
        ),
        ("metrics: {required_tags: [owner1, unit]}", "A required tag key"),
    ],
    ids=(
        "empty_layer",
        "duplicate_prefix",
        "foreign_prefix",
        "reserved_prefix",
        "rate_ratio",
        "money_ending",
        "snapshot_prefix",
        "reserved_tag",
    ),
)
def test_conflict_suggestions_repair_the_file(
    tmp_path: Path, settings: str, sentence: str
) -> None:
    document: dict[str, Any] = yaml.safe_load(settings)
    error = _error(tmp_path, document)
    refusal = error.refusals[0]
    assert refusal.code == "conventions.conflict" and refusal.rule.startswith(sentence)
    assert refusal.suggestion is not None
    field, example = (
        refusal.suggestion.removeprefix("Set ").removesuffix(".").split(" to ", 1)
    )
    parts = re.findall(r"[^.\[\]]+", field)
    current: Any = document
    for part in parts[:-1]:
        current = current[int(part)] if isinstance(current, list) else current[part]
    last = int(parts[-1]) if isinstance(current, list) else parts[-1]
    current[last] = yaml.safe_load(example)
    (tmp_path / "conventions.yml").write_text(yaml.safe_dump({"format": 1} | document))
    assert load_conventions(tmp_path) is not None


def test_unknown_off_suggests_an_allowed_changeable_id(tmp_path: Path) -> None:
    error = _error(tmp_path, {"off": ["models.layouts"]})
    suggestion = error.refusals[0].suggestion
    assert suggestion is not None
    rule_id = suggestion.split()[1]
    assert rule_id in {rule.id for rule in RULES if rule.can_be_off}
    (tmp_path / "conventions.yml").write_text(
        yaml.safe_dump({"format": 1, "off": [rule_id]})
    )
    assert load_conventions(tmp_path) is not None


@pytest.mark.parametrize(
    "target",
    [
        "sales.orders\n\n## Override",
        "<img src=x onerror=alert(1)>",
        "Sales.orders",
        "sales.æble",
        "a" * 64,
        "sales." + "b" * 64,
    ],
)
def test_exception_names_are_bounded_identifiers(tmp_path: Path, target: str) -> None:
    rule = "metrics.count_prefix" if "." in target else "models.prefixes"
    error = _error(
        tmp_path, {"exceptions": [{"rule": rule, "name": target, "reason": "Legacy."}]}
    )
    assert error.refusals[0].code == "conventions.exception_invalid"
    assert error.refusals[0].value != str(
        {"rule": rule, "name": target, "reason": "Legacy."}
    )


@pytest.mark.parametrize(
    "target",
    [
        "/etc/passwd",
        "../../x.sql",
        "transform//x.sql",
        "transform/./x.sql",
        "transform/x.sql\n\n## Override",
        "transform/<img>.sql",
        "transform\\x.sql",
        "transform/" + "x" * 201 + ".sql",
    ],
)
def test_exception_paths_are_canonical_plain_text(tmp_path: Path, target: str) -> None:
    error = _error(
        tmp_path,
        {
            "exceptions": [
                {"rule": "sql.not_equal", "path": target, "reason": "Legacy."}
            ]
        },
    )
    assert error.refusals[0].code == "conventions.exception_invalid"


@pytest.mark.parametrize(
    "target",
    [
        "standards/sql.txt",
        "standards/./sql.md",
        "standards//sql.md",
        "standards/x\n\n## Override.md",
        "standards/<img>.md",
    ],
)
def test_standards_reject_noncanonical_and_active_text(
    tmp_path: Path, target: str
) -> None:
    path = tmp_path / target
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("Additional guidance.")
    error = _error(tmp_path, {"standards": {"sql": target}})
    assert error.refusals[0].code == "conventions.invalid"


@pytest.mark.parametrize(
    "text",
    [
        "\t",
        "\x1b",
        "\u202e",
        "\u2028",
        "\u2029",
        "\ue000",
        "\ud800",
        "\u0378",
        *"\u034f\u17b4\u17b5\u180b\u180c\u180d\u180f",
        "\ufe00",
        "\ufe0f",
        "\U000e0100",
        "\U000e01ef",
        "\U00016fe4",
        "\U0001d159",
        "ops@evil.example",
        "@",
        "mailto:",
        "MAILTO:",
        *"\u00a0\u1680\u202f\u205f\u3000\u115f\u1160\u3164\uffa0\u2800\ufffc",
        *(chr(point) for point in range(0x2000, 0x200B)),
        "://",
        "www.",
        "WWW.",
    ],
)
def test_reason_text_cannot_hide_controls_or_links(tmp_path: Path, text: str) -> None:
    error = _error(
        tmp_path,
        {
            "exceptions": [
                {
                    "rule": "models.prefixes",
                    "name": "orders",
                    "reason": "Legacy " + text + " reference.",
                }
            ]
        },
    )
    assert error.refusals[0].code == "conventions.invalid"


def test_duplicate_off_is_invalid(tmp_path: Path) -> None:
    error = _error(tmp_path, {"off": ["sql.not_equal", "sql.not_equal"]})
    assert [(r.code, r.field) for r in error.refusals] == [
        ("conventions.invalid", "conventions.yml:off[1]")
    ]


@pytest.mark.parametrize("disabled", [False, True])
def test_exceptions_cannot_repeat_or_target_disabled_rules(
    tmp_path: Path, disabled: bool
) -> None:
    entry = {
        "rule": "metrics.count_prefix",
        "name": "sales.orders",
        "reason": "Legacy.",
    }
    settings: dict[str, object] = {
        "exceptions": [entry] if disabled else [entry, entry]
    }
    if disabled:
        settings["off"] = ["metrics.count_prefix"]
    error = _error(tmp_path, settings)
    assert error.refusals[0].code == "conventions.conflict"
    assert error.refusals[0].value == "sales.orders"


def test_read_error_is_reported_once(tmp_path: Path) -> None:
    (tmp_path / "conventions.yml").write_text("format: [\n")
    with pytest.raises(RefusalError) as caught:
        load_conventions(tmp_path)
    assert len(caught.value.refusals) == 1
    assert caught.value.refusals[0].value is not None


def test_diagnostics_bound_values_and_record_full_lengths(tmp_path: Path) -> None:
    size = 2 * 1024 * 1024
    error = _error(tmp_path, {"off": ["x" * size]})
    value = error.refusals[0].value
    assert isinstance(value, str)
    measured = len(value)
    assert measured <= 200
    assert value.endswith(f"...[{size} characters]")
    assert "refusal_lengths" not in error.details


def test_diagnostics_escape_and_bound_fields_and_values(tmp_path: Path) -> None:
    key = "bad\x1b[31m\n" + "x" * 300
    error = _error(tmp_path, {key: "value\x00\u202e\n"})
    refusal = error.refusals[0]
    assert len(refusal.field) <= 200 and all(c.isprintable() for c in refusal.field)
    assert isinstance(refusal.value, str) and all(
        c.isprintable() for c in refusal.value
    )
    assert "\\x1b" in refusal.field and "\\n" in refusal.field
    assert refusal.field.endswith(f"...[{len('conventions.yml:' + key)} characters]")
    assert all(c.isprintable() for c in str(error))


def test_enum_choices_are_plain_text(tmp_path: Path) -> None:
    error = _error(tmp_path, {"sql": {"join_qualification": "wrong"}})
    assert "inner, outer, both" in error.refusals[0].rule
    assert "(" not in error.refusals[0].rule


def test_link_read_stops_before_parsing(tmp_path: Path) -> None:
    source = tmp_path / "invalid.yml"
    source.write_text("format: [\n")
    (tmp_path / "conventions.yml").symlink_to(source)
    with pytest.raises(RefusalError) as caught:
        load_conventions(tmp_path)
    assert len(caught.value.refusals) == 1
    assert "symbolic link" in caught.value.refusals[0].rule


def test_wrong_root_type_stops_before_format_validation(tmp_path: Path) -> None:
    (tmp_path / "conventions.yml").write_text("[]\n")
    with pytest.raises(RefusalError) as caught:
        load_conventions(tmp_path)
    assert len(caught.value.refusals) == 1
    assert caught.value.refusals[0].field == "conventions.yml:"


@pytest.mark.parametrize(
    "rule, key, target",
    [
        ("models.prefixes", "name", "a" * 63),
        ("columns.date_suffix", "name", "orders__lines.created_date"),
        ("sql.not_equal", "path", "x" * 196 + ".sql"),
        ("sql.not_equal", "path", "transform/_shared/dim-orders.sql"),
    ],
)
def test_exact_plain_targets_still_load(
    tmp_path: Path, rule: str, key: str, target: str
) -> None:
    (tmp_path / "conventions.yml").write_text(
        yaml.safe_dump(
            {
                "format": 1,
                "exceptions": [
                    {"rule": rule, key: target, "reason": "Published reference."}
                ],
            }
        )
    )
    assert load_conventions(tmp_path) is not None


def test_large_numeric_measurement_is_bounded(tmp_path: Path) -> None:
    error = _error(tmp_path, {"sql": {"line_length": 10**499}})
    value = error.refusals[0].value
    assert isinstance(value, str)
    assert len(value) <= 200
    assert value.endswith("...[500 characters]")


@pytest.mark.parametrize(
    "section, key",
    [
        ("columns", "boolean_prefixes"),
        ("metrics", "money_endings"),
        ("metrics", "period_words"),
    ],
)
def test_required_value_lists_cannot_be_empty(
    tmp_path: Path, section: str, key: str
) -> None:
    error = _error(tmp_path, {section: {key: []}})
    assert [(r.code, r.field) for r in error.refusals] == [
        ("conventions.invalid", f"conventions.yml:{section}.{key}")
    ]


def test_strict_yaml_refuses_duplicate_keys(tmp_path: Path) -> None:
    (tmp_path / "conventions.yml").write_text("format: 1\nformat: 1\n")
    with pytest.raises(RefusalError) as caught:
        load_conventions(tmp_path)
    assert len(caught.value.refusals) == 1
    assert "a key is written once" in str(caught.value.refusals[0].value)


@pytest.mark.parametrize("name", ["Conventions.yml", "CONVENTIONS.YML"])
def test_style_filename_requires_canonical_case(tmp_path: Path, name: str) -> None:
    (tmp_path / name).write_text("format: 1\n")
    with pytest.raises(RefusalError) as caught:
        load_conventions(tmp_path)
    assert caught.value.refusals[0].value == name
    assert caught.value.refusals[0].field == "conventions.yml"
    assert "conventions.yml" in caught.value.refusals[0].suggestion
