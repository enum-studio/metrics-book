"""Labels never reach the access policies through the CLI.

`catalog/datasets.json`, which `mb build` bakes into the api image and `mb check`
and `mb verify` read, leaves out every `label:` tag, and the audience words the
CLI derives from the shipped policies read the same with labels as without
(docs/decisions/labels.md)."""

import shutil
from pathlib import Path

import pytest

from metrics_book.assets import ASSETS
from metrics_book.dataset_catalog import dataset_catalog, who_may_see
from metrics_book.project.labels import access_tags


def dataset(name: str, *tags: str) -> str:
    written = "".join(f"@tag('{tag}')\n" for tag in tags)
    return f"{written}Dataset {name} {{\n  label: '{name}'\n  models: []\n}}\n"


def project_with(root: Path, datasets: dict[str, tuple[str, ...]]) -> Path:
    folder = root / "semantic/datasets"
    folder.mkdir(parents=True)
    for name, tags in datasets.items():
        (folder / f"{name}.dataset.aml").write_text(dataset(name, *tags))
    policies = root / "access/policies"
    policies.mkdir(parents=True)
    for name in ("dataset.yaml", "dataset_readers.yaml"):
        shutil.copyfile(ASSETS / "project/access/policies" / name, policies / name)
    # finance is the restricted domain: only its own viewer and admin read it.
    (root / "access/domains.yml").write_text(
        "domains:\n  sales:\n    owner: s@example.com\n"
        "  finance:\n    owner: f@example.com\n    restricted: true\n"
    )
    return root


def test_the_baked_catalog_leaves_out_every_label(tmp_path: Path) -> None:
    project = project_with(
        tmp_path,
        {
            "only_label": ("label:shopify",),
            "mixed": ("label:shopify", "domain:sales", "label:sales"),
            "malformed": ("domain:sales", "label:Restricted"),
        },
    )

    tags = {each["name"]: each["tags"] for each in dataset_catalog(project)}

    assert tags == {
        "only_label": [],
        "mixed": ["domain:sales"],
        # Not a label, so the policies still meet it and close the dataset.
        "malformed": ["domain:sales", "label:Restricted"],
    }


@pytest.mark.parametrize(
    ("labelled", "plain"),
    [
        # A dataset whose only tag is a label is as closed as one with none.
        (("label:shopify",), ()),
        # A label never stands in for domain:<domain>.
        (("label:sales", "label:finance"), ()),
        # A label never opens a restricted domain.
        (("domain:finance", "label:sales"), ("domain:finance",)),
    ],
)
def test_the_audience_words_read_the_same_with_labels_as_without(
    tmp_path: Path, labelled: tuple[str, ...], plain: tuple[str, ...]
) -> None:
    project = project_with(tmp_path, {"labelled": labelled, "plain": plain})

    assert who_may_see(project, "labelled") == who_may_see(project, "plain").replace(
        "plain", "labelled"
    )


@pytest.mark.parametrize(
    "word", ["label:restricted", "label:sensitive_customers", "label:my_restricted_x"]
)
@pytest.mark.parametrize("domain", ["sales", "finance"])
def test_a_label_that_reads_as_a_sensitivity_word_neither_opens_nor_closes(
    tmp_path: Path, word: str, domain: str
) -> None:
    # Access is decided by the declared domain: a label that reads as a
    # sensitivity word keeps an open domain open and a restricted one closed.
    project = project_with(
        tmp_path,
        {"labelled": (f"domain:{domain}", word), "plain": (f"domain:{domain}",)},
    )

    catalog = {each["name"]: each for each in dataset_catalog(project)}

    assert catalog["labelled"]["restricted"] is (domain == "finance")
    assert catalog["labelled"]["restricted"] == catalog["plain"]["restricted"]
    assert who_may_see(project, "labelled") == who_may_see(project, "plain").replace(
        "plain", "labelled"
    )
    assert ("Viewer," in who_may_see(project, "labelled")) is (domain == "sales")


def test_access_tags_keep_order_and_every_other_tag() -> None:
    assert access_tags(
        ["domain:sales", "label:x", "tier:gold", "label:", "labels:x", "label:x.y"]
    ) == ["domain:sales", "tier:gold", "label:", "labels:x", "label:x.y"]


def test_access_tags_drop_a_label_that_reads_as_a_sensitivity_word() -> None:
    """A label never closes a dataset either, so the Python filter drops every
    label the way the api's withoutLabelTags does: the two mirrors agree. A
    restricted domain closes a dataset, proved on real Cerbos elsewhere."""
    assert (
        access_tags(
            [
                "label:restricted",
                "label:x",
                "label:sensitive_data",
                "label:my_restricted",
            ]
        )
        == []
    )
