"""The rules on metric, measure and dimension names, descriptions and tags, one
small root each. A failing case holds exactly the one problem it names. Each field
is written on one line, under a block that starts on line 1."""

import re
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import pytest

from metrics_book.conventions.model import DEFAULTS
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import LINK_RULE, check_aml

from .semantic_rules_support import CHECKOUT, link, write_files

Tags = tuple[str, ...]
Files = dict[str, str]
NET = "total_net_sales_excl_vat"
AT_SALES = "semantic/datasets/sales.dataset.aml:2:"
AT_ORDERS = "semantic/models/orders.model.aml:2:"
ALIASES = "**Aliases:** none\n"
QUESTION = "**Question:** To see sales.\n"
GRAIN = "**Formula:** Sum item amounts. One item per row."
INTRO = "The money customers paid.\n\n"
DEFINITION = "**Definition:** The money customers paid.\n"
SHAPE = DEFINITION + QUESTION + GRAIN
NOT_THE_SAME = "**Not the same as:** Other sales, which differ."
TERM = INTRO + ALIASES + NOT_THE_SAME
METADATA = ("tier:diagnostic", "direction:neutral", "rollup:sum", "importance:high")
SALES = ("domain:sales", *METADATA)
MONEY, COUNT = (*SALES, "unit:money"), (*SALES, "unit:count")
RATE, QUANTITY = (*SALES, "unit:rate"), (*SALES, "unit:quantity")
UNITS = "money, count, quantity, rate, ratio or duration"
ONE_UNIT = f"needs exactly one unit: tag ({UNITS}); it has "
ONE_DOMAIN = "needs exactly one domain: tag; it has "
SENTENCE = "the description must start with a sentence that ends in a full stop"
VAT_ENDS = "a money metric's name must end in _excl_vat or _incl_vat, then an "
VAT_ENDS += "optional currency code like _eur, or _local beside a currency_code column"
VAT_LAST = "_excl_vat or _incl_vat may only end the name, before an optional "
VAT_LAST += "currency code like _eur or _local"
NEEDS_RATE = "a name ending _rate or holding _rate_ needs unit:rate"
NEEDS_RATIO = "a name ending _ratio needs unit:ratio"
NEEDS_COUNT = "a name starting number_of_ needs unit:count"
SNAKE_CASE = "the name must be snake_case (lowercase words joined by _)"
BOOLEAN_ONLY = "only a truefalse dimension's name starts with is_ or has_"
BOOLEAN_NAME = "a truefalse dimension's name must start with is_ or has_"
MEASURE = f"  measure {NET} {{ type: 'number' hidden: %s definition: @aql 1 ;; }}\n"


def needs(line: str) -> str:
    return f"the description needs a line **{line}:** with text"


def label_says(label: str, words: str) -> str:
    return (
        f"the label '{label}' must say the name in words, '{words}', in sentence "
        "case with acronyms in upper case"
    )


@pytest.fixture(autouse=True)
def in_a_project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(tmp_path)
    (tmp_path / "stack.yml").write_text("")


def problems(files: Mapping[str, str], root: Path = Path("semantic")) -> list[str]:
    write_files(root, files)
    return [str(problem) for problem in check_aml(root, read_repo(root))]


def field(
    keyword: str,
    name: str,
    tags: Tags,
    type_: str,
    label: str | None,
    text: str,
    primary_key: bool = False,
) -> str:
    """No label if label is "", no description if text is "", the name in words if
    label is None."""
    label = name.replace("_", " ").capitalize() if label is None else label
    return (
        f"  {''.join(f'@tag({tag!r}) ' for tag in tags)}{keyword} {name} {{ "
        + (f"label: {label!r} " if label else "")
        + f"type: '{type_}' "
        + ("primary_key: true " if primary_key else "")
        + (f"description: {text!r} " if text else "")
        + "definition: @aql 1 ;; }\n"
    )


def metric(
    name: str = NET, tags: Tags = MONEY, label: str | None = None, text: str = SHAPE
) -> str:
    return field("metric", name, tags, "number", label, text)


def dimension(
    name: str = "channel",
    type_: str = "text",
    tags: Tags = (),
    text: str = "",
    label: str | None = None,
    primary_key: bool = False,
) -> str:
    return field("dimension", name, tags, type_, label, text, primary_key)


def file(kind: str, name: str, fields: tuple[str, ...], tags: Tags) -> Files:
    tagged = "".join(f"@tag({tag!r}) " for tag in tags)
    block = f"{tagged}{kind.title()} {name} {{ label: 'X'\n{''.join(fields)}}}\n"
    return {f"{kind}s/{name}.{kind}.aml": block}


def dataset(*fields: str, name: str = "sales", tags: Tags = ()) -> Files:
    return file("dataset", name, fields, tags)


def model(*fields: str, name: str = "orders", tags: Tags = ()) -> Files:
    return file("model", name, fields, tags)


def has_unit(unit: str) -> dict[str, Any]:
    return {"tags": (*SALES, f"unit:{unit}")}


METRICS: list[tuple[dict[str, Any], str | None]] = [
    ({"name": "TotalSales", "tags": COUNT}, SNAKE_CASE),
    ({"label": "Net sales"}, label_says("Net sales", "total net sales excl vat")),
    ({"label": ""}, "has no label"),
    ({"label": "Total net  sales (excl. VAT)"}, None),
    (
        {"text": ""},
        needs("Definition")
        + "; start with Definition, Question, Formula in that order",
    ),
    ({"tags": SALES}, ONE_UNIT + "0"),
    ({"tags": (*MONEY, "unit:count")}, ONE_UNIT + "2"),
    ({"tags": (*SALES, "unit:weight")}, f"has unit:weight, which is none of {UNITS}"),
    ({"tags": ("unit:money", *METADATA)}, ONE_DOMAIN + "0"),
    ({"tags": (*MONEY, "domain:web")}, ONE_DOMAIN + "2"),
    ({"name": "total_net_sales"}, VAT_ENDS),
    ({"name": "total_net_sales_excl_vat_per_order"}, VAT_ENDS),
    ({"name": "total_excl_vat_items", **has_unit("count")}, VAT_LAST),
    ({"name": "total_excl_vat_net_sales_incl_vat"}, VAT_LAST),
    ({"name": "total_net_sales_incl_vat_eur"}, None),
    ({"name": "share_of_total_net_sales_excl_vat", **has_unit("ratio")}, None),
    ({"name": "return_rate", **has_unit("ratio")}, NEEDS_RATE),
    ({"name": "return_rate_items", **has_unit("count")}, NEEDS_RATE),
    ({"name": "marketing_efficiency_ratio", **has_unit("rate")}, NEEDS_RATIO),
    ({"name": "number_of_orders", **has_unit("quantity")}, NEEDS_COUNT),
    ({"name": "number_of_daily_priority_orders", **has_unit("count")}, None),
]
PERIOD_WORDS = ("ly", "last_year", "yoy", "mom", "wow", "ytd", "mtd", "qtd", "vs")
for word in (*PERIOD_WORDS, "previous", "prior"):
    period = f"the name holds '{word}', but a period comparison is not a metric; "
    period += "compare periods in the query"
    METRICS.append(({"name": f"number_of_orders_{word}", **has_unit("count")}, period))


@pytest.mark.parametrize(("kwargs", "problem"), METRICS)
def test_each_metric_rule_names_its_line_and_the_passing_case_names_none(
    kwargs: dict[str, Any], problem: str | None
) -> None:
    found = problems(dataset(metric(**kwargs)))

    name = kwargs.get("name", NET)
    assert found == ([f"{AT_SALES} metric {name}: {problem}"] if problem else [])


def instead(*keys: str) -> str:
    lines = "".join(f"\n- {link(key)}: what it shows" for key in keys)
    return f"\n**Use instead:**{lines}"


def test_use_instead_names_a_metric_with_a_shared_word() -> None:
    value = "average_order_value_excl_vat"

    def written(orders: str, order_value: str) -> Files:
        return dataset(
            metric("number_of_orders", COUNT, text=orders),
            metric(value, text=order_value),
            metric("total_gross_profit_excl_vat"),
            metric("total_net_returns_excl_vat"),
        )

    found = problems(written(SHAPE, SHAPE))
    assert len(found) == 2
    assert all("**Use instead:** must name at least one" in p for p in found)
    assert link("average_order_value_excl_vat") in found[0]
    assert link("number_of_orders") in found[1]
    # A link anywhere else does not say which one to read.
    elsewhere = f"{SHAPE}\n**Watch out:** See {link(value)}."
    assert len(problems(written(elsewhere, SHAPE))) == 2
    assert (
        problems(written(SHAPE + instead(value), SHAPE + instead("number_of_orders")))
        == []
    )


@pytest.mark.parametrize("line", ["Definition", "Question", "Formula"])
@pytest.mark.parametrize("empty", [False, True])
def test_metric_requires_each_nonempty_line(line: str, empty: bool) -> None:
    text = re.sub(
        rf"\*\*{line}:\*\*[^\n]*\n?", f"**{line}:**\n" if empty else "", SHAPE
    )
    assert problems(dataset(metric(text=text))) == [
        f"{AT_SALES} metric {NET}: {needs(line)}; start with Definition, "
        "Question, Formula in that order"
    ]


@pytest.mark.parametrize(
    "text, line",
    [
        (QUESTION + DEFINITION + GRAIN, "Definition"),
        (DEFINITION + GRAIN + QUESTION, "Question"),
        (SHAPE + "\n" + GRAIN, "Formula"),
        (DEFINITION + DEFINITION + QUESTION + GRAIN, "Question"),
        ("Free text.\n" + SHAPE, "Definition"),
    ],
)
def test_metric_refuses_the_first_line_out_of_place(text: str, line: str) -> None:
    found = problems(dataset(metric(text=text)))
    assert len(found) == 1
    assert f"**{line}:**" in found[0]
    assert "start with Definition, Question, Formula in that order" in found[0]


@pytest.mark.parametrize(
    "label, suggestion",
    [
        ("Aliases", "**Also called:**"),
        ("Grain and filters", "Formula"),
        ("Sample questions", "remove"),
        ("Source", "use only **Definition:**"),
        ("When to use", "**Question:**"),
        ("Why it matters", "**Decision:**"),
        ("Decisions", "**Decision:**"),
        ("Caveats", "**Watch out:**"),
        ("Not for", "**Watch out:**"),
        ("Not the same as", "**Use instead:**"),
        ("Moves with", "**When it moves:**"),
    ],
)
def test_metric_refuses_other_labels_with_a_passing_suggestion(
    label: str, suggestion: str
) -> None:
    found = problems(dataset(metric(text=SHAPE + f"\n**{label}:** Old content.")))
    assert len(found) == 1
    assert f"**{label}:**" in found[0]
    assert suggestion in found[0]


def test_the_three_line_aov_example_passes() -> None:
    text = (
        "**Definition:** The average net sales of one order. "
        "Also called AOV or basket size.\n"
        "**Question:** To see if customers spend more each time. "
        "For items per order, use Average number of items per order; "
        "for price per item, Average sales price excl VAT. "
        "Recent weeks read high until refunds arrive.\n"
        "**Formula:** Total net sales excl VAT divided by number of orders. "
        "One order per row; cancelled and test orders left out; VAT excluded."
    )
    assert problems(dataset(metric("average_order_value_excl_vat", text=text))) == []


def documented_naming_words() -> list[str]:
    decision = (CHECKOUT / "docs/decisions/semantic.md").read_text()
    found = re.search(r"naming words: (.*?)\.", decision, re.DOTALL)
    assert found
    return re.findall(r"\w+", found[1])


def test_the_naming_words_are_the_ones_the_decision_names() -> None:
    words = documented_naming_words()
    assert (len(words), set(words)) == (25, set(DEFAULTS.naming_words))


@pytest.mark.parametrize("word", documented_naming_words())
def test_two_labels_sharing_only_a_naming_word_need_no_comparison(
    word: str,
) -> None:
    snapshots = {"latest": "rollup:last", "opening": "rollup:first"}
    tags = tuple(
        snapshots.get(word, tag) if tag == "rollup:sum" else tag for tag in COUNT
    )
    files = {
        **dataset(metric(f"{word}_alpha", tags), name="a"),
        **dataset(metric(f"{word}_beta", tags), name="b"),
    }
    assert problems(files) == []


def test_a_metric_name_is_defined_in_one_dataset_only() -> None:
    files = {**dataset(metric(), name="a"), **dataset(metric(), name="b")}
    assert problems(files) == [
        f"semantic/datasets/{owner}.dataset.aml:2: metric {NET}: "
        "Metric keys must be unique across the project; "
        "Rename one metric and update its references"
        for owner in ("a", "b")
    ]


def test_a_measure_is_hidden() -> None:
    assert problems(model(MEASURE % "true")) == []
    assert problems(model(MEASURE % "false")) == [
        f"{AT_ORDERS} measure {NET}: must be hidden: true; people query metrics, "
        "not measures"
    ]


DATE_NAME = "a date dimension's name must end in _date"
DATETIME_NAME = "a datetime dimension's name must end in _timestamp"
BOOLEAN = {"name": "is_x", "type_": "truefalse", "tags": ("term",)}
DIMENSIONS: list[tuple[dict[str, Any], str | None]] = [
    ({"label": "Marketing channel"}, label_says("Marketing channel", "channel")),
    ({"name": "cancelled", "type_": "truefalse"}, BOOLEAN_NAME),
    ({"name": "is_channel"}, BOOLEAN_ONLY),
    ({"name": "has_discount_code", "type_": "number"}, BOOLEAN_ONLY),
    ({"name": "has_discount_code", "type_": "truefalse"}, None),
    ({"name": "order_created", "type_": "date"}, DATE_NAME),
    ({"name": "order_date", "type_": "datetime"}, DATETIME_NAME),
    ({"name": "order_created_timestamp", "type_": "datetime"}, None),
    (BOOLEAN, "has no description"),
    ({**BOOLEAN, "text": "No full stop\n\n" + ALIASES + NOT_THE_SAME}, SENTENCE),
    ({**BOOLEAN, "text": INTRO + NOT_THE_SAME}, needs("Aliases")),
    ({**BOOLEAN, "text": INTRO + ALIASES}, needs("Not the same as")),
    ({**BOOLEAN, "text": TERM}, None),
    ({"tags": ("term",), "text": TERM}, needs("Values")),
    ({"tags": ("term",), "text": TERM + "\n**Values:** a (one), b (two)."}, None),
    # An id is text but not categorical, so it lists no values.
    ({"tags": ("term",), "text": TERM, "primary_key": True}, None),
    (
        {"tags": ("term",), "text": INTRO + ALIASES, "primary_key": True},
        needs("Not the same as"),
    ),
]


@pytest.mark.parametrize(("kwargs", "problem"), DIMENSIONS)
def test_each_dimension_rule_names_its_line_and_the_passing_case_names_none(
    kwargs: dict[str, Any], problem: str | None
) -> None:
    found = problems(model(dimension(**kwargs)))

    name = kwargs.get("name", "channel")
    assert found == ([f"{AT_ORDERS} dimension {name}: {problem}"] if problem else [])


def test_a_term_is_tagged_on_one_dimension_name_only() -> None:
    term = dimension("is_paid_ads", "truefalse", ("term",), TERM)
    files = {**model(term, name="a"), **model(term, name="b")}
    tail = "tag a term on one dimension only"

    assert problems(files) == [
        "semantic/models/a.model.aml:2: dimension is_paid_ads: is tagged term here "
        f"and in b (semantic/models/b.model.aml:2); {tail}",
        "semantic/models/b.model.aml:2: dimension is_paid_ads: is tagged term here "
        f"and in a (semantic/models/a.model.aml:2); {tail}",
    ]


CORE = Path("templates/ecommerce/semantic")


def template_files(*tags: str) -> Files:
    term = dimension("is_paid_ads", "truefalse", ("term", *tags), TERM)
    return {
        **dataset(metric(tags=(*MONEY, *tags)), tags=tags),
        **model(term, MEASURE % "true", dimension(), tags=tags),
    }


def test_a_core_template_tags_every_block_metric_and_term_with_its_version() -> None:
    CORE.parent.mkdir(parents=True)
    (CORE.parent / "template.yml").write_text(
        "id: ecommerce\nversion: 3\ndescription: x\nparts: []\n"
    )
    needs_tag = "needs @tag('template:ecommerce@3')"

    assert problems(template_files(), CORE) == [
        f"{CORE}/datasets/sales.dataset.aml:1: dataset sales: {needs_tag}",
        f"{CORE}/datasets/sales.dataset.aml:2: metric {NET}: {needs_tag}",
        f"{CORE}/models/orders.model.aml:1: model orders: {needs_tag}",
        f"{CORE}/models/orders.model.aml:2: dimension is_paid_ads: {needs_tag}",
    ]
    behind = problems(template_files("template:ecommerce@2"), CORE)
    assert len(behind) == 4
    assert all(needs_tag in line for line in behind)
    assert problems(template_files("template:ecommerce@3"), CORE) == []


def test_a_project_template_takes_its_version_from_the_lock() -> None:
    Path("templates.lock.yml").write_text(
        "templates:\n  ecommerce:\n    version: 2\n    files: {}\n"
    )
    text = model()["models/orders.model.aml"]
    files = {
        "models/templates/ecommerce/orders.model.aml": text,
        "models/templates/other/orders.model.aml": text,
        "models/own.model.aml": text,
        # Only a folder called templates holds a template.
        "models/own/ecommerce/orders.model.aml": text,
    }

    assert problems(files) == [
        "semantic/models/templates/ecommerce/orders.model.aml:1: model orders: "
        "needs @tag('template:ecommerce@2')"
    ]


@pytest.mark.parametrize(
    "content, suggestion",
    [
        ("# Heading", "paragraph"),
        *[
            (text, "literally")
            for text in (
                r"\[\[hidden\]\]",
                "&#91;&#91;hidden&#93;&#93;",
                "&#x05B;&#x05B;hidden&#x05D;&#x05D;",
                "&LBRACK;&lbrack;hidden&rbrack;&rsqb;",
                r"[[hid\den]]",
                "<https://x.test/%5B%5Bsecret_margin%5D%5D>",
                "<mailto:%5B%5Bsecret_margin%5D%5D@x.test>",
                "[[secret&#95;margin]]",
                "Also called <https://x.test/%5B%5Bsecret_margin%5D%5D>.",
                "&lsqb;",
                "&#091;",
                "&#X5B;",
            )
        ],
        ("Also called AOV or `[[hidden]]`.", "plain names"),
        ("<b>HTML</b>", "Markdown"),
        ("<div>HTML</div>", "Markdown"),
        ("![Image](image.png)", "words"),
        (r"\`<b>HTML</b>`", "Markdown"),
        ("[x](javascript:alert%281%29)", "http"),
        ("[x](data:text/plain,x)", "http"),
        ("[x](//example.com)", "http"),
    ],
)
def test_metric_markdown_refuses_unsupported_content(
    content: str, suggestion: str
) -> None:
    found = problems(dataset(metric(text=SHAPE + "\n" + content)))
    assert len(found) == 1 and suggestion in found[0]


def test_unknown_metric_link_suggests_the_nearest_key() -> None:
    root = write_files(
        Path("semantic"),
        dataset(metric(text=f"{SHAPE} {link('total_net_sale_excl_vat')}")),
    )
    found = check_aml(root, read_repo(root))
    assert len(found) == 1
    problem = found[0]
    assert (problem.code, problem.field, problem.value) == (
        "unknown_metric_link",
        "description",
        link("total_net_sale_excl_vat"),
    )
    assert problem.rule and problem.suggestion == link("total_net_sales_excl_vat")


def test_formula_links_every_bare_aql_metric_reference() -> None:
    first = metric("number_of_orders", COUNT)
    second = metric("number_of_customers", COUNT).replace(
        "@aql 1 ;;", "@aql safe_divide(number_of_orders, orders.number_of_customers) ;;"
    )
    found = problems(dataset(first, second))
    assert len(found) == 1
    assert "Formula" in found[0] and link("number_of_orders") in found[0]
    assert (
        problems(
            dataset(first, second.replace(GRAIN, f"{GRAIN} {link('number_of_orders')}"))
        )
        == []
    )


def test_aov_markdown_sections_and_links_pass() -> None:
    keys = (
        "average_order_value_excl_vat",
        "average_number_of_items_per_order",
        "average_sales_price_excl_vat",
        "total_net_sales_before_refunds_excl_vat",
        "number_of_orders",
    )
    text = (
        "**Definition:** The average net sales of one order, before refunds. "
        "Also called AOV or basket size.\n"
        "**Question:** Do customers spend more each time?\n"
        f"**Formula:** {link(keys[3], words='Net sales before refunds')} "
        f"divided by {link(keys[4], words='orders')}.\n"
        "- One order per row; cancelled and test orders left out; VAT excluded.\n"
        "- Refunds are not taken off, so the value does not fall as refunds arrive."
        + instead(keys[1], keys[2])
    )
    others = [
        metric(
            key,
            MONEY if key.endswith("vat") else COUNT,
            text=SHAPE + instead(*(other for other in keys if other != key)),
        )
        for key in keys[1:]
    ]
    aov = metric(keys[0], text=text).replace(
        "@aql 1 ;;", f"@aql safe_divide({keys[3]}, {keys[4]}) ;;"
    )
    assert problems(dataset(aov, *others)) == []


def test_code_spans_are_not_metric_links() -> None:
    assert problems(dataset(metric(text=SHAPE + " `[[unknown]]`"))) == []
    first = metric("number_of_orders", COUNT)
    second = metric(
        "number_of_customers", COUNT, text=SHAPE + " `[[number_of_orders]]`"
    ).replace("@aql 1 ;;", "@aql number_of_orders ;;")
    assert "Formula must link" in problems(dataset(first, second))[0]


def test_self_links_are_refused() -> None:
    found = problems(dataset(metric(text=f"{SHAPE} {link(NET)}")))
    assert len(found) == 1 and "remove the self link" in found[0]


def test_look_alike_suggestion_prefers_own_dataset() -> None:
    files = {
        **dataset(metric(), metric("total_sales_excl_vat")),
        **dataset(metric("total_abroad_sales_excl_vat"), name="abroad"),
    }
    found = problems(files)
    own = next(p for p in found if f"metric {NET}:" in p)
    assert f"use - {link('total_sales_excl_vat')}:" in own


def test_metric_keys_are_project_unique() -> None:
    files = {**dataset(metric()), **dataset(metric(), name="finance")}
    root = write_files(Path("semantic"), files)
    found = check_aml(root, read_repo(root))
    assert all(p.code == "duplicate_metric_key" and p.suggestion for p in found)
    assert len(found) == 2


@pytest.mark.parametrize(
    "text, code, value, rule, suggestion",
    [
        (
            "<https://x.test/%5B%5Bsecret_margin%5D%5D>",
            "encoded_metric_link",
            "<https://x.test/%5B%5Bsecret_margin%5D%5D>",
            LINK_RULE,
            f"{link(NET)} or drop the encoded bracket from the URL",
        ),
        (
            "Also called AOV or `[[hidden_margin]]`.",
            "metric_link_in_alias",
            "[[hidden_margin]]",
            "Another name of a metric is plain text",
            "hidden margin",
        ),
        (
            f"Also called AOV or {link('number_of_orders', words='basket')}.",
            "metric_link_in_alias",
            link("number_of_orders", words="basket"),
            "Another name of a metric is plain text",
            "basket",
        ),
    ],
)
def test_metric_link_refusal_shape(
    text: str, code: str, value: str, rule: str, suggestion: str
) -> None:
    files = dataset(metric(text=SHAPE + "\n" + text), metric("number_of_orders", COUNT))
    root = write_files(Path("semantic"), files)
    (problem,) = check_aml(root, read_repo(root))
    assert (
        problem.code,
        problem.field,
        problem.value,
        problem.rule,
        problem.suggestion,
    ) == (code, "description", value, rule, suggestion)


@pytest.mark.parametrize(
    "text",
    ["[[[total_net_sales_excl_vat]]](https://x.test)", "[[[a]] b](https://x.test)"],
)
def test_nested_markdown_links_are_refused(text: str) -> None:
    root = write_files(Path("semantic"), dataset(metric(text=SHAPE + "\n" + text)))
    (problem,) = check_aml(root, read_repo(root))
    assert problem.code == "encoded_metric_link"


@pytest.mark.parametrize(
    "settings, field_name",
    [
        ({"label": ""}, "label"),
        ({"text": ""}, "description"),
        ({"tags": MONEY[:-1]}, "tags"),
    ],
)
def test_semantic_rule_names_the_actual_field(
    settings: dict[str, Any], field_name: str
) -> None:
    root = write_files(Path("semantic"), dataset(metric(**settings)))
    (problem,) = check_aml(root, read_repo(root))
    assert problem.field == field_name
