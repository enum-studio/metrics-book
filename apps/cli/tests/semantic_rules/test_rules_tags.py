"""The rules on tag spelling (docs/decisions/semantic.md, "The checks"); a block
starts on line 1. No policy reads a sensitivity tag any more: the domains check
refuses one (access.sensitivity_tag_retired, tests/project/test_domains_check.py),
so here it is a question of spelling alone."""

from collections.abc import Mapping
from pathlib import Path

import pytest

from metrics_book.semantic_rules.aml import read_repo
from metrics_book.semantic_rules.rules import check_aml, tag_sentences

from .semantic_rules_support import CHECKOUT, write_files

RESTRICTED = "sensitivity:restricted"
AT_DATASET = "semantic/datasets/sales.dataset.aml:1: dataset sales: "
AT_METRIC = "semantic/datasets/sales.dataset.aml:2: metric total_net_sales_excl_vat: "
SHAPE = (
    "**Definition:** The money customers paid.\\n**When to use:** To see "
    "sales.\\n**Formula:** Sum item amounts. One item per row."
)
METRIC_TAGS = (
    "domain:sales",
    "tier:diagnostic",
    "direction:neutral",
    "rollup:sum",
    "importance:high",
)
TAG_FINDINGS = (
    "is not spelt in one way",
    "reads as a sensitivity tag",
    "Cerbos reads",
    "has a dot",
)


def spelling(tag: str) -> str:
    only = "lowercase a to z, digits, _ . @ and :, as key:value"
    return f"the tag {tag!r} is not spelt in one way; it may hold only {only}"


def dataset_tagged(
    *dataset_tags: str, metric_tags: tuple[str, ...] = ()
) -> dict[str, str]:
    tagged = "".join(f"@tag('{tag}') " for tag in dataset_tags)
    on_metric = (*METRIC_TAGS, "unit:money", *metric_tags)
    metric_tagged = "".join(f"@tag('{tag}') " for tag in on_metric)
    return {
        "datasets/sales.dataset.aml": f"{tagged}Dataset sales {{ label: 'X'\n"
        f"  {metric_tagged}metric total_net_sales_excl_vat {{ "
        "label: 'Total net sales excl VAT' type: 'number' "
        f"description: '{SHAPE}' definition: @aql 1 ;; }}\n}}\n"
    }


def problems(files: Mapping[str, str]) -> list[str]:
    root = write_files(Path("semantic"), files)
    return [str(problem) for problem in check_aml(root, read_repo(root))]


@pytest.fixture(autouse=True)
def in_a_project(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.chdir(tmp_path)
    (tmp_path / "stack.yml").write_text("")


def test_the_one_sensitivity_tag_on_a_dataset_and_the_usual_tags_pass() -> None:
    assert problems(dataset_tagged(RESTRICTED, "domain:sales")) == []
    assert problems(dataset_tagged(metric_tags=("template:ecommerce@1.0.0",))) == []


LOOKALIKES = [
    "sensitivity: restricted",
    "Sensitivity:restricted",
    "sensitivity:Restricted",
    "sensitivity:restricted ",
    "sensitivity:restricted\u200b",
    "sensitivity\uff1arestricted",
    "SENS\u0130T\u0130V\u0130TY:restricted",
    "restricted",
]


@pytest.mark.parametrize("tag", LOOKALIKES)
def test_a_lookalike_of_the_sensitivity_tag_is_refused_for_its_spelling(
    tag: str,
) -> None:
    assert problems(dataset_tagged(tag)) == [AT_DATASET + spelling(tag)]


@pytest.mark.parametrize(
    "tag",
    [
        "senstivity:restircted",
        "sensitivity:public",
        "domain:unrestricted_x",
        "audience:sensitive",
    ],
)
def test_a_word_that_reads_as_sensitivity_is_no_semantic_problem(tag: str) -> None:
    assert problems(dataset_tagged(tag)) == []


@pytest.mark.parametrize("tag", ["Domain:sales", "domain:sa les", "a:b-c"])
def test_a_tag_outside_the_one_spelling_is_refused(tag: str) -> None:
    assert problems(dataset_tagged(tag)) == [AT_DATASET + spelling(tag)]


def test_a_tag_on_a_metric_is_read_like_one_on_a_dataset() -> None:
    tag = "Sensitivity:internal"
    assert problems(dataset_tagged(metric_tags=(tag,))) == [AT_METRIC + spelling(tag)]


def test_a_metric_domain_nests_with_a_dot_and_never_a_slash() -> None:
    assert list(tag_sentences("domain:sales.orders")) == []
    assert list(tag_sentences("domain:sales/orders")) == [
        spelling("domain:sales/orders")
    ]


def test_a_dataset_domain_stays_one_word_for_its_viewer_role() -> None:
    root = write_files(Path("semantic"), dataset_tagged("domain:sales.orders"))
    [problem] = check_aml(root, read_repo(root))
    assert problem.code == "dataset_domain_nested"
    assert problem.field == "tags"
    assert problem.value == "domain:sales.orders"
    assert "domain:sales " in problem.suggestion
    assert problems(dataset_tagged("domain:sales")) == []


def test_the_retired_tag_on_a_metric_or_model_is_no_semantic_problem() -> None:
    assert problems(dataset_tagged(metric_tags=(RESTRICTED,))) == []
    text = f"@tag('{RESTRICTED}') Model orders {{ label: 'X'\n}}\n"
    assert problems({"models/orders.model.aml": text}) == []


@pytest.mark.parametrize(
    "root", ["templates/ecommerce/semantic", "examples/ecommerce/semantic"]
)
def test_the_template_and_the_example_carry_no_tag_problem(root: str) -> None:
    folder = CHECKOUT / root
    found = [
        line
        for problem in check_aml(folder, read_repo(folder))
        if any(part in (line := str(problem)) for part in TAG_FINDINGS)
    ]
    assert found == []
