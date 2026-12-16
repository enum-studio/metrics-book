"""A name people use for a metric or a field points at that one alone."""

from pathlib import Path
from typing import Any

import pytest

from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import Problem, check_aml

SHARED = "semantic.name_shared"


def metric(
    key: str, also: str = "", *, hidden: bool = False, label: str = "", short: str = ""
) -> str:
    called = f"\n**Short name:** {short}" if short else ""
    called += f"\n**Also called:** {also}" if also else ""
    text = f"**Definition:** A.\n**When to use:** B.\n**Formula:** C.{called}"
    text = text.replace("\n", "\\n")  # One line a metric, so its line is known.
    label = label or key.replace("_", " ").capitalize()
    return (
        f"metric {key} {{ label: '{label}' type: 'number' "
        f"hidden: {str(hidden).lower()} description: '{text}' "
        "definition: @aql 1 ;; }\n"
    )


def shared(tmp_path: Path, sales: str, web: str) -> list[Problem]:
    root = tmp_path / "semantic"
    root.mkdir()
    (root / "sales.aml").write_text(f"Dataset sales {{\n{sales}}}\n")
    (root / "web.aml").write_text(f"Dataset web {{\n{web}}}\n")
    return [p for p in check_aml(root, read_repo(root)) if p.code == SHARED]


def test_a_name_on_two_metrics_names_each_of_them_and_what_to_do(
    tmp_path: Path,
) -> None:
    (found,) = shared(
        tmp_path,
        metric("number_of_orders", "Purchases, visits"),
        metric("number_of_pages") + metric("number_of_sessions", "Visits"),
    )

    assert (found.path.name, found.line, found.value) == ("sales.aml", 2, "visits")
    assert found.severity == "error"
    assert "sales.number_of_orders (semantic/sales.aml:2, Also called)" in found.what
    assert "web.number_of_sessions (semantic/web.aml:3, Also called)" in found.what
    assert "Also called" in found.suggestion


@pytest.mark.parametrize(
    ("also", "as_what"),
    [("Number of sessions", "label"), ("number_of_sessions", "name")],
)
def test_another_metric_s_own_name_is_no_other_name(
    tmp_path: Path, also: str, as_what: str
) -> None:
    # The metric that borrows the name is the one to change, wherever it stands.
    (found,) = shared(
        tmp_path, metric("number_of_sessions"), metric("number_of_orders", also)
    )

    assert found.path.name == "web.aml"
    assert f"sales.number_of_sessions (semantic/sales.aml:2, {as_what})" in found.what
    assert "web.number_of_orders" in found.suggestion


@pytest.mark.parametrize(
    "other",
    [
        "VISITS",
        "\N{FULLWIDTH LATIN CAPITAL LETTER V}isits",
        "visits\N{NO-BREAK SPACE}",
        "Visits",
    ],
)
def test_names_compare_without_case_width_or_outer_space(
    tmp_path: Path, other: str
) -> None:
    assert shared(
        tmp_path,
        metric("number_of_orders", "visits"),
        metric("number_of_sessions", other),
    )


def test_an_older_definition_s_sentence_counts_as_the_catalog_reads_it(
    tmp_path: Path,
) -> None:
    older = metric("number_of_orders").replace("A.", "A. Also called buys or visits.")

    assert shared(tmp_path, older, metric("number_of_sessions", "visits"))


@pytest.mark.parametrize(
    ("sales", "web"),
    [
        # A hidden metric is no one's choice, so its names are free.
        (
            metric("number_of_orders", "visits", hidden=True),
            metric("number_of_sessions", "visits"),
        ),
        # Its own label, written again, points at one metric.
        (metric("number_of_orders", "Number of orders, orders"), ""),
        (
            metric("number_of_orders", "orders"),
            metric("number_of_sessions", "visits, site visits"),
        ),
    ],
)
def test_a_name_of_one_visible_metric_passes(
    tmp_path: Path, sales: str, web: str
) -> None:
    assert shared(tmp_path, sales, web) == []


@pytest.mark.parametrize(
    ("other", "as_what", "suggestion"),
    [
        (
            {"short": "VISITS"},
            "Short name",
            "Keep 'Visits' under **Short name:** of one metric and on the others "
            "remove it or write a name that says which metric it is",
        ),
        # Pages can show a hidden metric, so its short name counts.
        (
            {"short": "Visits", "hidden": True},
            "Short name",
            "Keep 'Visits' under **Short name:** of one metric and on the others "
            "remove it or write a name that says which metric it is",
        ),
        # The name on the tiles stays; the one only search reads goes.
        (
            {"also": "visits"},
            "Also called",
            "Remove 'visits' from **Also called:** of web.number_of_sessions",
        ),
        (
            {"label": "Visits"},
            "label",
            "Remove 'Visits' from **Short name:** of sales.number_of_entries",
        ),
    ],
)
def test_two_metrics_never_share_a_short_name(
    tmp_path: Path, other: dict[str, Any], as_what: str, suggestion: str
) -> None:
    (found,) = shared(
        tmp_path,
        metric("number_of_entries", short="Visits"),
        metric("number_of_sessions", **other),
    )

    assert f"web.number_of_sessions (semantic/web.aml:2, {as_what})" in found.what
    assert found.suggestion == suggestion


def test_a_short_name_three_metrics_want_is_settled_in_one_answer(
    tmp_path: Path,
) -> None:
    (found,) = shared(
        tmp_path,
        metric("number_of_entries", short="Visits"),
        metric("number_of_sessions", short="Visits")
        + metric("number_of_pages", "visits"),
    )

    assert "Keep 'Visits' under **Short name:** of one metric" in found.suggestion
    assert "from **Also called:** of web.number_of_pages" in found.suggestion


@pytest.mark.parametrize("other", ["Class booking", "ClassBookings", "class  bookings"])
def test_a_short_name_reads_the_same_without_spaces_or_a_last_s(
    tmp_path: Path, other: str
) -> None:
    (found,) = shared(
        tmp_path,
        metric("number_of_bookings", short="Class bookings"),
        metric("number_of_classes", short=other),
    )

    assert f"web.number_of_classes (semantic/web.aml:2, Short name {other!r})" in (
        found.what
    )


def test_names_that_only_search_reads_still_differ_by_a_last_s(tmp_path: Path) -> None:
    assert not shared(
        tmp_path, metric("number_of_orders", "buy"), metric("number_of_carts", "buys")
    )


def test_one_metric_in_two_datasets_keeps_one_short_name(tmp_path: Path) -> None:
    visits = metric("number_of_visits", short="Visits")

    assert not shared(tmp_path, visits, visits)


def test_a_third_metric_may_not_take_the_short_name_two_datasets_share(
    tmp_path: Path,
) -> None:
    visits = metric("number_of_visits", short="Visits")

    (found,) = shared(
        tmp_path, visits, visits + metric("number_of_sessions", short="Visit")
    )

    assert "web.number_of_sessions (semantic/web.aml:3, Short name 'Visit')" in (
        found.what
    )


def test_a_short_name_of_its_own_passes(tmp_path: Path) -> None:
    assert not shared(
        tmp_path,
        metric("number_of_entries", "check-ins, entries", short="Entries"),
        metric("visits", short="Visits"),
    )


def dimension(key: str, aliases: str = "", *, hidden: bool = False) -> str:
    called = f"\\n**Aliases:** {aliases}" if aliases else ""
    return (
        f"dimension {key} {{ label: '{key.replace('_', ' ').capitalize()}' "
        f"type: 'text' hidden: {str(hidden).lower()} description: 'A.{called}' }}\n"
    )


def shared_fields(tmp_path: Path, orders: str, visits: str) -> list[Problem]:
    root = tmp_path / "semantic"
    root.mkdir()
    (root / "orders.aml").write_text(f"Model orders {{\n{orders}}}\n")
    (root / "visits.aml").write_text(
        f"Model visits {{\n{visits}}}\nDataset sales {{ models: [orders, visits]\n"
        + metric("number_of_orders", "source")
        + "}\n"
    )
    return [p for p in check_aml(root, read_repo(root)) if p.code == SHARED]


def test_a_name_on_two_fields_names_each_of_them(tmp_path: Path) -> None:
    (found,) = shared_fields(
        tmp_path, dimension("sales_channel", "Origin"), dimension("referrer", "origin")
    )

    assert found.field == "description.Aliases"
    assert "orders.sales_channel (semantic/orders.aml:2, Aliases)" in found.what
    assert "visits.referrer (semantic/visits.aml:2, Aliases)" in found.what


def test_a_field_of_one_name_on_two_models_keeps_its_aliases_on_one(
    tmp_path: Path,
) -> None:
    (found,) = shared_fields(
        tmp_path, dimension("country", "Market"), dimension("country", "Market")
    )

    assert "orders.country" in found.what and "visits.country" in found.what
    assert "usually the dimension table's" in found.suggestion


def test_the_field_that_borrows_another_s_label_is_the_one_to_change(
    tmp_path: Path,
) -> None:
    (found,) = shared_fields(
        tmp_path, dimension("sales_channel"), dimension("origin", "Sales channel")
    )

    assert (
        found.suggestion == "Remove 'Sales channel' from **Aliases:** of visits.origin"
    )


def test_a_field_two_datasets_write_alike_is_one_field(tmp_path: Path) -> None:
    # The catalog refuses the two unless their descriptions match.
    root = tmp_path / "semantic"
    root.mkdir()
    (root / "orders.aml").write_text(f"Model orders {{\n{dimension('country')}}}\n")
    buyer = dimension("buyer", "Shopper").replace("{", "{ model: orders ", 1)
    for name in ("sales", "returns"):
        (root / f"{name}.aml").write_text(
            f"Dataset {name} {{ models: [orders]\n{buyer}}}\n"
        )

    assert [p for p in check_aml(root, read_repo(root)) if p.code == SHARED] == []


@pytest.mark.parametrize(
    ("orders", "visits"),
    [
        # A field on two models keeps its other names on one of them.
        (dimension("country", "Market"), dimension("country")),
        (dimension("country", "Market", hidden=True), dimension("shop", "Market")),
        (dimension("country", "None"), dimension("shop", "none")),
        # A metric often has the name of the field it reads.
        (dimension("sales_channel", "source"), dimension("shop")),
    ],
)
def test_a_name_of_one_field_passes(tmp_path: Path, orders: str, visits: str) -> None:
    assert shared_fields(tmp_path, orders, visits) == []
