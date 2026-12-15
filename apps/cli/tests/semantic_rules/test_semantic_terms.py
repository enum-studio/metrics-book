"""The rules on term files, one small root each. A failing case holds exactly the one
problem it names. A term file's frontmatter keys are on lines 2 to 5 and its body on
line 7; the models and datasets put every field on a line of its own, under a block
that starts on line 1."""

import shutil
from collections.abc import Mapping
from pathlib import Path

import pytest

from metrics_book.checks.findings import split_findings
from metrics_book.checks.registry import checks_for
from metrics_book.conventions.model import Conventions
from metrics_book.semantic_roots import semantic_root_of
from metrics_book.semantic_rules import __main__ as semantic_main
from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import check_aml
from metrics_book.semantic_rules.terms import check_terms

from .semantic_rules_support import project_root, write_files

SEMANTIC = Path("semantic")
BODY = "The customers whose first order fell in the same calendar month.\n"
AML = {
    "models/orders.model.aml": (
        "Model orders { label: 'X'\n"
        "  dimension channel { label: 'Channel' type: 'text' description: "
        "'Where it sold.\\n\\n**Aliases:** Sales channel, Source' }\n"
        "  dimension ad_source { label: 'Traffic source' type: 'text' }\n}\n"
    ),
    "models/sessions.model.aml": (
        "Model sessions { label: 'X'\n  dimension device { type: 'text' }\n}\n"
    ),
    "datasets/sales.dataset.aml": (
        "Dataset sales { label: 'X' models: [orders]\n"
        "  metric total_net_sales_excl_vat { label: 'X' definition: @aql 1 ;; }\n}\n"
    ),
    "datasets/returns.dataset.aml": (
        "Dataset returns { label: 'X' models: [sessions]\n"
        "  metric total_returns_excl_vat { label: 'X' definition: @aql 1 ;; }\n}\n"
    ),
}


@pytest.fixture(autouse=True)
def in_a_project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(tmp_path)
    project_root(tmp_path)
    write_files(SEMANTIC, AML)


def term_file(
    name: str | None = "Cohort",
    aliases: str | None = "[Customer cohort]",
    related: str | None = "[sales.total_net_sales_excl_vat, sales.channel]",
    owner: str | None = "data@example.com",
    body: str = BODY,
    template: str | None = None,
) -> str:
    """The frontmatter's keys on lines 2 to 5 in this order, one left out if None."""
    keys = {"name": name, "aliases": aliases, "related": related, "owner": owner}
    keys |= {"template": template}
    lines = [f"{key}: {value}\n" for key, value in keys.items() if value is not None]
    return f"---\n{''.join(lines)}---\n{body}"


def problems(files: Mapping[str, str], root: Path = SEMANTIC) -> list[str]:
    write_files(root.parent / "terms", files)
    found = check_terms(root, read_repo(root))
    assert all(
        p.code and p.field and p.rule and p.suggestion and p.rule != p.suggestion
        for p in found
    )
    return [str(problem) for problem in found]


def test_a_complete_term_file_has_no_problem() -> None:
    assert problems({"cohort.md": term_file()}) == []
    assert problems({"cohort.md": term_file(aliases="[]", related="[]")}) == []
    assert problems({"deeper/still/cohort.md": term_file()}) == []
    assert problems({"cohort.md": term_file(body=BODY + "\n**Aliases:** none\n")}) == []


def test_a_terms_folder_is_the_path_of_a_metrics_domain_tag() -> None:
    def filed(domain: str) -> list[str]:
        text = term_file().replace("---\nThe", f"domain: {domain}\n---\nThe")
        return problems({"cohort.md": text})

    assert filed("sales") == filed("sales.orders") == filed("sales.orders.web") == []
    rule = "a term's domain is a path in snake_case, like sales.orders"
    for domain in ("Sales", "sales.", "sales / orders", "domain:sales"):
        (found,) = filed(domain)
        assert found.startswith(f"terms/cohort.md:6: domain: {rule}"), found


def test_a_term_dimension_sits_in_one_folder() -> None:
    tags = "@tag('term')\n  @tag('domain:sales.orders')\n  @tag('domain:returns')\n  "
    path = SEMANTIC / "models/orders.model.aml"
    path.write_text(
        path.read_text().replace("dimension channel", f"{tags}dimension channel")
    )
    found = [str(each) for each in check_aml(SEMANTIC, read_repo(SEMANTIC))]
    assert any("at most one domain: tag; it has 2" in each for each in found), found


def test_a_project_with_no_terms_folder_has_no_problem() -> None:
    assert [str(p) for p in check_terms(SEMANTIC, read_repo(SEMANTIC))] == []


FRONTMATTER = "needs frontmatter between --- lines, with name, aliases, related "
FRONTMATTER += "and owner"
IS_A_NAME = "a term's name is a singular noun in sentence case, like Cohort"
NOT_EMAIL = "an owner is an email address, like data@example.com"
DATASET_FIELD = "a related entry is dataset.field, like ecommerce_customers."
DATASET_FIELD += "cohort_retention_rate"
FULL_STOP = "the body must start with a sentence that ends in a full stop"
TWICE = "a key is written once in a mapping, and this one is written again"
MERGE = "a merge key (<<) is not read; write the keys out instead"

SHAPES: list[tuple[str, str]] = [
    (BODY, f"terms/cohort.md:1: {FRONTMATTER}"),
    ("---\nname: Cohort\n" + BODY, f"terms/cohort.md:1: {FRONTMATTER}"),
    ("---\n---\n" + BODY, "terms/cohort.md:1: must be a mapping"),
    (
        "---\n- Cohort\n---\n" + BODY,
        "terms/cohort.md:1: must be a mapping",
    ),
    (
        term_file(name="Cohort: of customers"),
        "terms/cohort.md:2: the frontmatter is not valid YAML: mapping values are "
        "not allowed here",
    ),
    (term_file(name=None), "terms/cohort.md:1: 'name' is a required property"),
    (term_file(aliases=None), "terms/cohort.md:1: 'aliases' is a required property"),
    (term_file(related=None), "terms/cohort.md:1: 'related' is a required property"),
    (term_file(owner=None), "terms/cohort.md:1: 'owner' is a required property"),
    (term_file(name="cohort"), f"terms/cohort.md:2: name: {IS_A_NAME}"),
    (
        term_file(name="3 cohorts"),
        f"terms/cohort.md:2: name: {IS_A_NAME}",
    ),
    (
        term_file(name="Customer cohort"),
        "terms/cohort.md:2: the file name must be customer_cohort.md, the name in "
        "snake_case",
    ),
    (
        term_file(aliases="Customer cohort"),
        "terms/cohort.md:3: aliases: must be a list",
    ),
    (
        term_file(aliases="[Cohort, 7]"),
        "terms/cohort.md:3: aliases[1]: must be text",
    ),
    (
        term_file(related="sales.channel"),
        "terms/cohort.md:4: related: must be a list",
    ),
    (
        term_file(related="[channel]"),
        f"terms/cohort.md:4: related[0]: {DATASET_FIELD}",
    ),
    (
        term_file(related="[sales.channel.x]"),
        f"terms/cohort.md:4: related[0]: {DATASET_FIELD}",
    ),
    (term_file(owner="data"), f"terms/cohort.md:5: owner: {NOT_EMAIL}"),
    (
        term_file(owner='"data@example.com\\n"'),
        f"terms/cohort.md:5: owner: {NOT_EMAIL}",
    ),
    (
        term_file(template="ecommerce@1\nname: Cohort"),
        f"terms/cohort.md:7: the frontmatter is not valid YAML: {TWICE}",
    ),
    (
        term_file(name="&n Cohort", template="ecommerce@1\n<<: {template: *n}"),
        f"terms/cohort.md:7: the frontmatter is not valid YAML: {MERGE}",
    ),
    (
        term_file(template="ecommerce"),
        "terms/cohort.md:6: template: template is the template and "
        "its major version, like ecommerce@1",
    ),
    (
        term_file(template="ecommerce@1\ncolor: red"),
        "terms/cohort.md:7: color: unknown key",
    ),
]


@pytest.mark.parametrize(("text", "expected"), SHAPES)
def test_a_term_file_that_breaks_the_shape_says_which_line(
    text: str, expected: str
) -> None:
    assert problems({"cohort.md": text}) == [expected]


NAME_WORDS, LABEL, ALIAS = "the name in words", "the label", "an alias"
AT_CHANNEL = "(semantic/models/orders.model.aml:2)"
AT_SOURCE = "(semantic/models/orders.model.aml:3)"

CLASHES: list[tuple[str, str, str]] = [
    (
        "channel",
        term_file(name="Channel"),
        f"2: name 'Channel' matches {NAME_WORDS} of dimension channel {AT_CHANNEL}",
    ),
    (
        "traffic_source",
        term_file(name="Traffic source"),
        f"2: name 'Traffic source' matches {LABEL} of dimension ad_source {AT_SOURCE}",
    ),
    (
        "source",
        term_file(name="Source"),
        f"2: name 'Source' matches {ALIAS} of dimension channel {AT_CHANNEL}",
    ),
    (
        "cohort",
        term_file(aliases="[Customer cohort, SALES  channel]"),
        f"3: alias 'SALES  channel' matches {ALIAS} of dimension channel {AT_CHANNEL}",
    ),
    (
        "cohort",
        term_file(aliases="[Customer cohort, Ad-source]"),
        f"3: alias 'Ad-source' matches {NAME_WORDS} of dimension ad_source {AT_SOURCE}",
    ),
]


@pytest.mark.parametrize(("stem", "text", "expected"), CLASHES)
def test_a_term_that_is_a_dimension_is_defined_on_the_dimension_instead(
    stem: str, text: str, expected: str
) -> None:
    line, sentence = expected.split(": ", 1)
    assert problems({f"{stem}.md": text}) == [
        f"terms/{stem}.md:{line}: {sentence}; define it on the dimension instead"
    ]


MISSING = "dataset sales has no metric or dimension "
GROSS = "sales.total_gross_sales"

RELATED: list[tuple[str, list[str]]] = [
    ("[returns.device, returns.total_returns_excl_vat]", []),
    (f"[{GROSS}]", [f"4: related {GROSS}: {MISSING}total_gross_sales"]),
    (
        "[sales.device]",
        [f"4: related sales.device: {MISSING}device"],
    ),
    (
        "[sales.total_returns_excl_vat]",
        [f"4: related sales.total_returns_excl_vat: {MISSING}total_returns_excl_vat"],
    ),
    (
        "[shipping.channel]",
        ["4: related shipping.channel: there is no dataset shipping"],
    ),
    (
        f"\n  - {GROSS}\n  - sales.channel\n  - shipping.channel",
        [
            f"5: related {GROSS}: {MISSING}total_gross_sales",
            "7: related shipping.channel: there is no dataset shipping",
        ],
    ),
]


@pytest.mark.parametrize(("related", "expected"), RELATED)
def test_a_related_entry_names_a_metric_of_its_dataset_or_a_dimension_of_its_models(
    related: str, expected: list[str]
) -> None:
    written = problems({"cohort.md": term_file(related=related)})

    assert written == [
        f"terms/cohort.md:{line}: {sentence}"
        for line, sentence in (each.split(": ", 1) for each in expected)
    ]


def test_the_checks_that_need_a_valid_frontmatter_wait_for_the_schema() -> None:
    clash = term_file(name="Channel")
    broken = term_file(name="Channel", owner="data", related="[shipping.channel]")

    assert len(problems({"channel.md": clash})) == 1
    assert problems({"channel.md": broken}) == [
        f"terms/channel.md:5: owner: {NOT_EMAIL}"
    ]


def test_problems_come_in_file_and_line_order() -> None:
    written = problems(
        {
            "b.md": term_file(name="B", owner="b"),
            "a.md": term_file(name="a", aliases="x"),
        }
    )

    assert [line.split(": ")[0] for line in written] == [
        "terms/a.md:2",
        "terms/a.md:3",
        "terms/b.md:5",
    ]


CORE = Path("templates/ecommerce/semantic")
NEEDS = "needs template: ecommerce@3"


def test_a_core_template_term_needs_the_templates_id_and_version() -> None:
    write_files(CORE, AML)
    (CORE.parent / "template.yml").write_text(
        "id: ecommerce\nversion: 3\ndescription: x\nparts: []\n"
    )
    cohort = Path("templates/ecommerce/terms/cohort.md")

    assert problems({"cohort.md": term_file()}, CORE) == [f"{cohort}:1: {NEEDS}"]
    behind = term_file(template="ecommerce@2")
    assert problems({"cohort.md": behind}, CORE) == [f"{cohort}:6: {NEEDS}"]
    assert problems({"cohort.md": term_file(template="ecommerce@3")}, CORE) == []


def test_a_project_template_term_takes_its_version_from_the_lock() -> None:
    Path("templates.lock.yml").write_text(
        "templates:\n  ecommerce:\n    version: 2\n    files: {}\n"
    )
    files = {
        "templates/ecommerce/cohort.md": term_file(),
        "templates/other/cohort.md": term_file(),
        "cohort.md": term_file(),
        # Only a folder called templates holds a template.
        "own/templates/cohort.md": term_file(),
    }

    assert problems(files) == [
        "terms/templates/ecommerce/cohort.md:1: needs template: ecommerce@2"
    ]


def test_a_term_file_is_in_the_root_beside_its_terms_folder() -> None:
    write_files(Path("templates/ecommerce"), {"template.yml": ""})

    assert semantic_root_of(Path("terms/deeper/cohort.md")) == SEMANTIC
    assert semantic_root_of(Path("semantic/terms/cohort.md")) == SEMANTIC
    assert semantic_root_of(Path("templates/ecommerce/terms/cohort.md")) == CORE
    assert semantic_root_of(Path("docs/terms/cohort.md")) is None
    assert semantic_root_of(Path("notes/terms/cohort.md")) is None


def test_a_changed_term_file_calls_for_the_check_and_no_other_file_does() -> None:
    Path("stack.yml").unlink()
    write_files(Path("templates/ecommerce"), {"template.yml": ""})

    def names(path: str) -> set[str]:
        return {check.name for check in checks_for([Path(path)], all=False)}

    assert "semantic_rules" in names("templates/ecommerce/terms/deeper/cohort.md")
    assert "semantic_rules" not in names("templates/ecommerce/terms/notes.txt")
    assert "semantic_rules" not in names("templates/ecommerce/terms/cohort.aml")
    assert "semantic_rules" not in names("docs/terms/cohort.md")


def test_the_rules_run_on_the_root_of_a_changed_term_file(
    capsys: pytest.CaptureFixture[str],
) -> None:
    shutil.rmtree(SEMANTIC)
    SEMANTIC.mkdir()
    write_files(Path("terms"), {"cohort.md": term_file(owner="data", related="[]")})

    assert semantic_main.main(["terms/cohort.md"]) == 1
    findings, rest = split_findings(capsys.readouterr().out)
    assert not rest
    assert [(f["file"], f["line"], f["what"]) for f in findings] == [
        ("terms/cohort.md", 5, f"owner: {NOT_EMAIL}")
    ]


def test_term_problems_measure_the_offending_value() -> None:
    from metrics_book.semantic_rules.terms import read_document, term_problems

    document = read_document(Path("term.md"), "owner: 42\n")
    assert document.problem(("owner",), "Use an email").value == 42
    path = Path("cohort.md")
    path.write_text("No frontmatter.\n")
    assert term_problems(path, (), {}, None)[0].value == path.read_text()
    path.write_text("---\nowner: [broken\n---\nBody.\n")
    assert term_problems(path, (), {}, None)[0].value == "owner: [broken"
    path.write_text(term_file(body="No full stop", related="[]"))
    assert term_problems(path, (), {}, None)[0].value == "No full stop"


DANISH = Conventions(label_folds={"æ": "ae", "ø": "oe", "å": "aa"})


def test_a_folded_term_name_sets_its_filename() -> None:
    write_files(
        Path("terms"),
        {"wrong.md": term_file(name="Årsomsætning", aliases="[Årsomsætning]")},
    )
    found = check_terms(SEMANTIC, read_repo(SEMANTIC), conventions=DANISH)
    assert [p.what for p in found] == [
        "the file name must be aarsomsaetning.md, the name in snake_case"
    ]
    Path("terms/wrong.md").rename("terms/aarsomsaetning.md")
    assert check_terms(SEMANTIC, read_repo(SEMANTIC), conventions=DANISH) == []


@pytest.mark.parametrize(
    "aliases", ["[]", "[Customer omsaetning]", "[customer omsætning]"]
)
def test_a_folded_name_needs_the_original_spelling_as_an_alias(aliases: str) -> None:
    write_files(
        Path("terms"),
        {
            "customer_omsaetning.md": term_file(
                name="Customer omsætning", aliases=aliases
            )
        },
    )
    found = check_terms(SEMANTIC, read_repo(SEMANTIC), conventions=DANISH)
    assert len(found) == 1
    assert found[0].field == "aliases"
    assert found[0].line == 3
    assert found[0].value == ([] if aliases == "[]" else [aliases[1:-1]])
    assert found[0].suggestion == "Add 'Customer omsætning' to aliases"


@pytest.mark.parametrize("absolute", [False, True])
def test_default_style_term_files_keep_default_folds(absolute: bool) -> None:
    write_files(
        Path("terms"),
        {
            "customer_oms_tning.md": term_file(name="Customer omsætning", aliases="[]"),
            "customer_omsaetning.md": term_file(
                name="Customer omsætning", aliases="[Customer omsætning]"
            ),
        },
    )
    root = SEMANTIC.absolute() if absolute else SEMANTIC
    assert (
        check_terms(
            root,
            read_repo(root),
            conventions=DANISH,
            default_style=frozenset({"terms/customer_oms_tning.md"}),
            house_style=True,
        )
        == []
    )


@pytest.mark.parametrize("symlinked_parent", [False, True])
def test_default_style_paths_are_relative_to_an_external_project(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, symlinked_parent: bool
) -> None:
    project = tmp_path / "project"
    write_files(project / "semantic", AML)
    write_files(
        project / "terms",
        {"customer_oms_tning.md": term_file(name="Customer omsætning", aliases="[]")},
    )
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    monkeypatch.chdir(elsewhere)
    parent = tmp_path
    if symlinked_parent:
        parent = tmp_path / "linked_parent"
        parent.symlink_to(tmp_path, target_is_directory=True)
    root = parent / "project/semantic"
    assert (
        check_terms(
            root,
            read_repo(root),
            conventions=DANISH,
            default_style=frozenset({"terms/customer_oms_tning.md"}),
            house_style=True,
        )
        == []
    )


@pytest.mark.parametrize("house_style", [False, True])
def test_fold_findings_have_rule_ids_only_with_house_style(house_style: bool) -> None:
    write_files(
        Path("terms"), {"wrong.md": term_file(name="Customer omsætning", aliases="[]")}
    )
    found = check_terms(
        SEMANTIC, read_repo(SEMANTIC), conventions=DANISH, house_style=house_style
    )
    assert len(found) == 2
    assert [p.rule_id for p in found] == [
        "semantic.label_folds" if house_style else None
    ] * 2


@pytest.mark.parametrize("spelling", ["label", "alias"])
def test_default_style_terms_still_clash_with_project_dimensions(spelling: str) -> None:
    field = (
        "label: 'Customer omsætning'"
        if spelling == "label"
        else "description: '**Aliases:** Customer omsætning'"
    )
    write_files(
        SEMANTIC,
        {
            "models/revenue.model.aml": (
                f"Model revenue {{ dimension revenue {{ type: 'text' {field} }} }}"
            )
        },
    )
    write_files(
        Path("terms"),
        {"customer_oms_tning.md": term_file(name="Customer omsætning", aliases="[]")},
    )
    found = check_terms(
        SEMANTIC,
        read_repo(SEMANTIC),
        conventions=DANISH,
        default_style=frozenset({"terms/customer_oms_tning.md"}),
        house_style=True,
    )
    assert len(found) == 1
    how = "the label" if spelling == "label" else "an alias"
    assert f"matches {how} of dimension revenue" in found[0].what


@pytest.mark.parametrize(
    "group,valid", [("name_patterns", True), ("Name-patterns", False), ("", False)]
)
def test_term_group(group: str, valid: bool) -> None:
    text = term_file().replace(
        "---\nThe customers", f"group: '{group}'\n---\nThe customers"
    )
    found = problems({"cohort.md": text})
    assert (not found) == valid
