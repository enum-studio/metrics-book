"""The restricted domains of each dbt node and raw table, and the exposure check
(docs/specs/2026-11-29-access-by-domain.md, decision 5)."""

from typing import Any

from metrics_book.project.model_domains import (
    declared_domains,
    misplaced_domains,
    model_domains_document,
    restricted_by_node,
    restricted_by_test,
    restricted_exposed,
)


def model(name: str, *parents: str, group: str | None = None, **more: Any) -> Any:
    kind = more.pop("resource_type", "model")
    return {
        "resource_type": kind,
        "name": name,
        "group": group,
        "config": {"group": group},
        "depends_on": {"nodes": list(parents)},
        **more,
    }


MANIFEST = {
    "nodes": {
        # A grouped folder, a model built on it, and an ephemeral parent between.
        "model.p.fct_pay": model("fct_pay", "source.p.hr.salaries", group="people"),
        "model.p.eph_pay": model("eph_pay", "model.p.fct_pay"),
        "model.p.fct_sales": model("fct_sales", "model.p.eph_pay", "macro.x.y"),
        "model.p.fct_clean": model("fct_clean", "model.p.dim_open"),
        "model.p.dim_open": model("dim_open", group="sales"),
        # A package's model, a seed and a snapshot behind a restricted domain.
        "model.pkg.pkg_model": model("pkg_model", "seed.p.codes", group="people"),
        "seed.p.codes": model("codes", resource_type="seed", group="people"),
        "snapshot.p.snap": model("snap", "model.p.fct_pay", resource_type="snapshot"),
        "test.p.reads_both": {
            "resource_type": "test",
            "name": "reads_both",
            "depends_on": {"nodes": ["model.p.fct_sales", "model.p.dim_open"]},
        },
        "test.p.reads_open": {
            "resource_type": "test",
            "name": "reads_open",
            "depends_on": {"nodes": ["model.p.dim_open"]},
        },
    },
    "sources": {
        "source.p.hr.salaries": {
            "resource_type": "source",
            "name": "salaries",
            "schema": "hr",
            "identifier": "salaries",
            "config": {"meta": {"domain": "people"}},
        },
        "source.p.web.sessions": {
            "resource_type": "source",
            "name": "sessions",
            "schema": "web",
            "identifier": "sessions",
            "source_meta": {"domain": "sales"},
        },
    },
}
RESTRICTED = {"people"}


def test_a_restricted_domain_travels_to_everything_built_on_it() -> None:
    nodes = restricted_by_node(MANIFEST, RESTRICTED)

    assert nodes["dbt_model:fct_pay"] == ["people"]
    assert nodes["dbt_model:eph_pay"] == ["people"]
    assert nodes["dbt_model:fct_sales"] == ["people"]
    assert nodes["dbt_model:snap"] == ["people"]
    assert nodes["dbt_model:pkg_model"] == ["people"]
    assert nodes["dbt_model:codes"] == ["people"]
    assert nodes["raw_table:hr.salaries"] == ["people"]


def test_an_unrestricted_domain_never_travels_and_is_still_mapped() -> None:
    nodes = restricted_by_node(MANIFEST, RESTRICTED)

    assert nodes["dbt_model:dim_open"] == []
    assert nodes["dbt_model:fct_clean"] == []
    assert nodes["raw_table:web.sessions"] == []
    assert restricted_by_node(MANIFEST, set())["dbt_model:fct_sales"] == []


def test_a_test_carries_the_union_of_what_it_reads() -> None:
    tests = restricted_by_test(MANIFEST, RESTRICTED)

    assert tests == {"test.p.reads_both": ["people"], "test.p.reads_open": []}


def test_the_document_is_what_the_build_stage_writes() -> None:
    document = model_domains_document(MANIFEST, {"people": True, "sales": False})

    assert document["version"] == 1
    assert document["domains"] == {
        "people": {"restricted": True},
        "sales": {"restricted": False},
    }
    assert document["nodes"]["dbt_model:fct_sales"] == ["people"]  # type: ignore[index]


def test_every_domain_a_node_names_is_listed_with_where() -> None:
    found = declared_domains(MANIFEST)

    assert ("dbt_model:fct_pay", "people", "group") in found
    assert ("raw_table:hr.salaries", "people", "meta") in found
    assert ("raw_table:web.sessions", "sales", "meta") in found


def test_a_dataset_outside_the_domain_that_exposes_its_model_is_found() -> None:
    nodes = restricted_by_node(MANIFEST, RESTRICTED)

    def models(*names: str) -> list[tuple[str, str | None]]:
        return [(name, f"marts.{name}") for name in names]

    found = restricted_exposed(
        {
            "sales": ("sales", models("fct_sales", "dim_open")),
            "people": ("people", models("fct_pay", "fct_sales")),
            "orphan": (None, models("fct_pay")),
        },
        MANIFEST,
        nodes,
    )

    assert [(e.dataset, e.model, e.nodes, e.restricted) for e in found] == [
        ("orphan", "fct_pay", ("dbt_model:fct_pay",), ("people",)),
        ("sales", "fct_sales", ("dbt_model:fct_sales",), ("people",)),
    ]


def test_a_model_that_resolves_to_nothing_counts_as_every_restricted_domain() -> None:
    nodes = restricted_by_node(MANIFEST, RESTRICTED)

    found = restricted_exposed(
        {
            "sales": ("sales", [("query", None), ("typo", "marts.fct_sale")]),
            "people": ("people", [("query", None)]),
        },
        MANIFEST,
        nodes,
    )

    assert [(e.dataset, e.model, e.resolved, e.restricted) for e in found] == [
        ("sales", "query", False, ("people",)),
        ("sales", "typo", False, ("people",)),
    ]
    # With nothing restricted in the map, nothing can be exposed.
    assert (
        restricted_exposed(
            {"sales": ("sales", [("query", None)])},
            MANIFEST,
            restricted_by_node(MANIFEST, set()),
        )
        == []
    )


def test_a_non_string_domain_is_kept_so_it_is_never_declared() -> None:
    source = {
        "resource_type": "source",
        "name": "salaries",
        "schema": "HR",
        "identifier": "Salaries",
        "config": {"meta": {"domain": ["people"]}},
        "source_meta": {"domain": "people"},
    }

    assert declared_domains({"sources": {"s": source}}) == [
        ("raw_table:hr.salaries", '["people"]', "meta"),
        ("raw_table:hr.salaries", "people", "meta"),
    ]


def test_a_models_meta_domain_is_misplaced_and_never_read() -> None:
    node = model("fct_x", config={"meta": {"domain": "people"}})
    node["group"] = None
    manifest = {"nodes": {"model.p.fct_x": node}}

    assert restricted_by_node(manifest, RESTRICTED) == {"dbt_model:fct_x": []}
    assert misplaced_domains(manifest) == [("dbt_model:fct_x", "people")]
