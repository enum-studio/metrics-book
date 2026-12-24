"""The lineage guard fails closed (decision 1 of
docs/specs/2026-11-28-column-policy-tags-and-masking.md). Masking applies
only declared tags, so every gap the guard cannot prove closed is a refusal:
a column it cannot trace takes every tag upstream of its model, and nothing
it cannot see passes."""

from collections.abc import Callable, Mapping
from copy import deepcopy
from pathlib import Path
from typing import Any

import pytest

from metrics_book.column_lineage import CompiledModel, KeptTraces, trace_model
from metrics_book.dbt_packages import PINS
from metrics_book.project.column_tags import (
    EVERY_COLUMN,
    Column,
    Earlier,
    Gap,
    Lineage,
    Upward,
    declassify_unchanged_text,
    downstream,
    gap_text,
    shipped_profiling_macro,
    suggestion_relations,
    trace_lineage,
    upstream,
    upward_text,
)

SOURCE = "source.t.raw.customers"
SRC = "{{ source('raw', 'customers') }}"


def column(name: str, *tags: str, **meta: object) -> dict[str, object]:
    written: dict[str, object] = dict(meta)
    if tags:
        written["policy_tags"] = list(tags)
    return {"name": name, "data_type": "text", "meta": written}


def model(
    name: str,
    depends_on: list[str],
    sql: str,
    *columns: dict[str, object],
    contract: bool = False,
) -> dict[str, object]:
    return {
        "resource_type": "model",
        "package_name": "t",
        "name": name,
        "relation_name": f'"db"."main"."{name}"',
        "depends_on": {"nodes": depends_on},
        "raw_code": sql,
        "columns": {str(each["name"]): each for each in columns},
        "config": {"contract": {"enforced": contract}},
    }


def manifest(nodes: Mapping[str, object]) -> dict[str, object]:
    return {
        "metadata": {"project_name": "t"},
        "sources": {
            SOURCE: {
                "resource_type": "source",
                "source_name": "raw",
                "name": "customers",
                "relation_name": '"db"."raw"."customers"',
                "columns": {
                    "id": column("id"),
                    "email": column("email", "pii"),
                },
            }
        },
        "nodes": dict(nodes),
    }


def gaps(found: dict[str, object]) -> set[tuple[str, str]]:
    lineage = trace_lineage(found, {"pii"}, "duckdb")
    return {(gap.column.address, gap.tag) for gap in lineage.gaps}


def test_multi_hop_through_a_partially_declared_model_is_refused() -> None:
    """Recheck H-A: stg passes email through but its YAML declares only id."""
    found = manifest(
        {
            "model.t.stg": model(
                "stg", [SOURCE], f"select id, email from {SRC}", column("id")
            ),
            "model.t.dim": model(
                "dim",
                ["model.t.stg"],
                "select id, email from {{ ref('stg') }}",
                column("id"),
                column("email"),
            ),
        }
    )

    assert gaps(found) == {("stg.email", "pii"), ("dim.email", "pii")}


def test_an_untraceable_parent_makes_every_child_column_state_its_tags() -> None:
    found = manifest(
        {
            "model.t.stg": model(
                "stg",
                [SOURCE],
                f"select id, email from {SRC} {{{{ var('x') }}}}",
                column("id"),
            ),
            "model.t.dim": model(
                "dim", ["model.t.stg"], "select id from {{ ref('stg') }}", column("id")
            ),
        }
    )

    # stg cannot be traced, so its id and its unnamed columns may carry pii,
    # and dim.id reads that id.
    assert gaps(found) == {("stg.id", "pii"), ("stg.*", "pii"), ("dim.id", "pii")}


def test_select_star_over_a_partially_declared_model_is_refused() -> None:
    found = manifest(
        {
            "model.t.stg": model(
                "stg",
                [SOURCE],
                f"select id, email from {SRC} {{{{ var('x') }}}}",
                column("id", "pii"),
            ),
            "model.t.dim": model(
                "dim", ["model.t.stg"], "select * from {{ ref('stg') }}", column("id")
            ),
        }
    )

    assert ("dim.*", "pii") in gaps(found)


def test_an_enforced_contract_parent_counts_as_complete() -> None:
    found = manifest(
        {
            "model.t.stg": model(
                "stg",
                [SOURCE],
                f"select id, email from {SRC}",
                column("id"),
                column("email", "pii"),
                contract=True,
            ),
            # dim cannot be traced: it takes the contract parent's tags, and
            # its own contract names every column it outputs.
            "model.t.dim": model(
                "dim",
                ["model.t.stg"],
                "select id {{ var('x') }} from {{ ref('stg') }}",
                column("id"),
                contract=True,
            ),
        }
    )

    assert gaps(found) == {("dim.id", "pii")}


def test_a_hardcoded_relation_reaches_every_tag() -> None:
    found = manifest(
        {
            "model.t.dim": model(
                "dim", [], "select email from raw.customers", column("email")
            )
        }
    )

    assert gaps(found) == {("dim.email", "pii")}


def test_a_reasoned_declassify_closes_the_gap_and_an_empty_one_does_not() -> None:
    def with_reason(reason: str) -> set[tuple[str, str]]:
        return gaps(
            manifest(
                {
                    "model.t.dim": model(
                        "dim",
                        [SOURCE],
                        f"select md5(email) as hashed from {SRC}",
                        column("hashed", declassify={"pii": reason}),
                    )
                }
            )
        )

    assert with_reason("Hashed with the project salt") == set()
    assert with_reason(" ") == {("dim.hashed", "pii")}


def test_downstream_lists_an_untraceable_column_for_review_and_skips_it() -> None:
    found = manifest(
        {
            "model.t.stg": model(
                "stg",
                [SOURCE],
                f"select id, email from {SRC}",
                column("id"),
                column("email"),
            ),
            "model.t.dim": model(
                "dim",
                ["model.t.stg"],
                "select email {{ var('x') }} from {{ ref('stg') }}",
                column("email"),
            ),
        }
    )
    lineage = trace_lineage(found, {"pii"}, "duckdb")

    (start,) = lineage.by_address("raw.customers.email")
    walk = downstream(lineage, start, "pii")

    assert [each.address for each in walk.targets] == ["stg.email"]
    assert {item["column"] for item in walk.needs_review} == {"dim.email", "dim.*"}


def test_upstream_follows_renames_and_stops_at_a_computation() -> None:
    found = manifest(
        {
            "model.t.stg": model(
                "stg",
                [SOURCE],
                f"select id as contact, lower(email) as email from {SRC}",
                column("contact"),
                column("email", declassify={"pii": "Lower-cased."}),
            ),
            "model.t.dim": model(
                "dim",
                ["model.t.stg"],
                "select contact as person, email from {{ ref('stg') }}",
                column("person", "pii"),
                column("email"),
            ),
        }
    )
    lineage = trace_lineage(found, {"pii"}, "duckdb")

    (person,) = lineage.by_address("dim.person")
    assert [each.address for each in upstream(lineage, person, "pii").targets] == [
        "stg.contact",
        "raw.customers.id",
    ]
    assert {(each.column.address, each.parent) for each in lineage.upward} == {
        ("dim.person", "stg.contact"),
        ("dim.person", "raw.customers.id"),
    }


# Wave 4b: what the tracer cannot see is unresolved, never a literal.

REL = '"db"."raw"."customers"'
STG = model(
    "stg",
    [SOURCE],
    f"select id, email from {SRC}",
    column("id"),
    column("email", "pii"),
)
WHOLE_ROW = [
    "c",
    "to_json(c)",
    "row_to_json(c)",
    "list(c)",
    "struct_pack(*COLUMNS(*))",
    "{'x': c.*}",
    "columns('em.*')",
]


@pytest.mark.parametrize("item", WHOLE_ROW)
@pytest.mark.parametrize("parent", ["source", "model"])
def test_a_whole_row_or_star_read_is_unresolved(item: str, parent: str) -> None:
    """Security H1: a select item reading a table alias, a nested * or
    COLUMNS() yields no column edge, so it may carry every column's value."""
    read, depends = (
        (SRC, SOURCE) if parent == "source" else ("{{ ref('stg') }}", "model.t.stg")
    )
    found = manifest(
        {
            "model.t.stg": STG,
            "model.t.dim": model(
                "dim", [depends], f"select {item} as r from {read} c", column("r")
            ),
        }
    )

    assert ("dim.r", "pii") in gaps(found)


@pytest.mark.parametrize(
    "sql",
    [
        # DuckDB publishes x and x_1, and x_1 is the email.
        f"select id as x, email as x from {SRC}",
        # DuckDB publishes "lower(email)", not the name sqlglot invents.
        f"select id, lower(email) from {SRC}",
        # A later branch adds email; the first branch's names are not the output.
        f"select id from {SRC} union all by name select id, email from {SRC}",
        # Wave 4c: sqlglot names these email, DuckDB CAST(email AS VARCHAR).
        f"select id, email::varchar from {SRC}",
        f"select id, email collate nocase from {SRC}",
        # An alias that looks like the name sqlglot invents is no escape.
        f"select id as _col_1, lower(email) from {SRC}",
    ],
)
def test_output_names_the_warehouse_spells_differently_are_unlisted(sql: str) -> None:
    lineage = trace_lineage(
        manifest({"model.t.dim": model("dim", [SOURCE], sql, column("id"))}),
        {"pii"},
        "duckdb",
    )
    found = {(gap.column.address, gap.tag) for gap in lineage.gaps}

    assert ("dim.*", "pii") in found
    assert "model.t.dim" in lineage.unlisted
    # No invented name is offered as the column to declare.
    assert not any(gap.column.name.startswith("_col") for gap in lineage.gaps)


def test_a_duplicated_output_name_is_unresolved_even_under_a_contract() -> None:
    found = manifest(
        {
            "model.t.dim": model(
                "dim",
                [SOURCE],
                f"select id as x, email as x from {SRC}",
                column("x"),
                column("x_1"),
                contract=True,
            )
        }
    )

    assert gaps(found) == {("dim.x", "pii"), ("dim.x_1", "pii")}


def test_union_by_name_columns_are_unresolved() -> None:
    """BY NAME fills id from the second branch's email; positional lineage
    would pair id with that branch's first column, the id."""
    found = manifest(
        {
            "model.t.dim": model(
                "dim",
                [SOURCE],
                f"select id, email from {SRC} union all by name "
                f"select id as email, email as id from {SRC}",
                column("id"),
                column("email", "pii"),
                contract=True,
            )
        }
    )

    assert gaps(found) == {("dim.id", "pii")}


def snapshot(name: str, depends_on: list[str], sql: str) -> dict[str, object]:
    return {
        "resource_type": "snapshot",
        "package_name": "t",
        "name": name,
        "relation_name": f'"db"."snapshots"."{name}"',
        "depends_on": {"nodes": depends_on},
        "raw_code": sql,
        "compiled_code": sql,
        "columns": {"id": column("id"), "email": column("email")},
        "config": {},
    }


def package_model(name: str, depends_on: list[str], sql: str) -> dict[str, object]:
    node = model(name, depends_on, sql, column("id"), column("email"))
    node["package_name"] = "pkg"
    node["compiled_code"] = sql
    return node


def middle(kind: str, depends_on: list[str], sql: str) -> tuple[str, dict[str, object]]:
    """A snapshot or a package model named snap, by id."""
    if kind == "snapshot":
        return "snapshot.t.snap", snapshot("snap", depends_on, sql)
    return "model.pkg.snap", package_model("snap", depends_on, sql)


@pytest.mark.parametrize("mart", ["a_customers_history", "z_customers_history"])
@pytest.mark.parametrize("kind", ["snapshot", "package model"])
def test_a_mart_through_a_snapshot_is_traced_after_its_staging_model(
    mart: str, kind: str
) -> None:
    """General High 1: the order follows every node, so a mart whose id sorts
    before the staging model still sees the staging model's tags."""
    id, node = middle(kind, ["model.t.stg"], 'select * from "db"."main"."stg"')
    found = manifest(
        {
            "model.t.stg": STG,
            id: node,
            f"model.t.{mart}": model(
                mart,
                [id],
                f"select s.email from {node['relation_name']} s",
                column("email"),
            ),
        }
    )

    assert (f"{mart}.email", "pii") in gaps(found)


@pytest.mark.parametrize("kind", ["snapshot", "package model"])
def test_a_snapshot_reading_outside_its_depends_on_gives_every_tag(kind: str) -> None:
    """Security M1: a hardcoded relation in a snapshot or package model."""
    id, node = middle(kind, [], f"select * from {REL}")
    found = manifest(
        {
            id: node,
            "model.t.dim": model(
                "dim",
                [id],
                f"select s.email from {node['relation_name']} s",
                column("email"),
            ),
        }
    )

    assert ("dim.email", "pii") in gaps(found)


@pytest.mark.parametrize("kind", ["snapshot", "package model"])
def test_a_snapshot_whose_sql_cannot_be_read_gives_every_tag(kind: str) -> None:
    """Wave 4b general L6: no compiled SQL and Jinja mb check cannot render.
    The snapshot depends on nothing tagged, so only the unreadable SQL can
    give dim.id the tag."""
    id, node = middle(kind, [], "select {{ my_columns() }} from somewhere")
    del node["compiled_code"]
    found = manifest(
        {
            id: node,
            "model.t.dim": model(
                "dim",
                [id],
                f"select s.id from {node['relation_name']} s",
                column("id"),
            ),
        }
    )
    lineage = trace_lineage(found, {"pii"}, "duckdb")

    (gap,) = [g for g in lineage.gaps if g.column.address == "dim.id"]
    assert gap.tag == "pii"
    assert "whose SQL mb check cannot read" in gap.origin


def test_a_snapshot_reading_only_its_depends_on_gives_what_is_above_it() -> None:
    id, node = middle("snapshot", [SOURCE], f"select id from {REL}")
    found = manifest(
        {
            id: node,
            "model.t.dim": model(
                "dim",
                [id],
                f"select s.id from {node['relation_name']} s",
                column("id"),
            ),
        }
    )
    found["sources"][SOURCE]["columns"]["email"]["meta"] = {}  # type: ignore[index]

    assert gaps(found) == set()


@pytest.mark.parametrize(
    "branch",
    [
        "{% if target.name == 'prod' %}, email{% endif %}",
        "{% if is_incremental() %}, email{% endif %}",
        "{% if var('with_email', false) %}, email{% endif %}",
        "{{ env_var('EXTRA_COLUMNS', '') }}",
        "{{ extra_columns() }}",
        "{{ config(tags=['x']) ~ (', email' if target.name == 'prod' else '') }}",
    ],
)
def test_a_model_branching_on_production_state_is_untraced(branch: str) -> None:
    """Security M2: the dev compile may leave out what production reads."""
    dim = model("dim", [SOURCE], f"select id {branch} from {SRC}", column("id"))
    dim["compiled_code"] = f"select id from {REL}"
    dim["depends_on"] = {"nodes": [SOURCE], "macros": ["macro.t.extra_columns"]}
    found = manifest({"model.t.dim": dim})
    found["macros"] = {
        "macro.t.extra_columns": {
            "package_name": "t",
            "name": "extra_columns",
            "macro_sql": "{% macro extra_columns() %}"
            "{% if target.type == 'postgres' %}, email{% endif %}{% endmacro %}",
            "depends_on": {"macros": []},
        }
    }

    assert gaps(found) == {("dim.id", "pii"), ("dim.*", "pii")}
    dim["config"] = {"contract": {"enforced": True}}
    assert gaps(found) == {("dim.id", "pii")}


@pytest.mark.parametrize(
    ("raw", "left_out", "known"),
    [
        ("{% if load_relation(this) is none %}, email{% endif %}", True, False),
        ("{% if load_relation(this) is none %}, email{% endif %}", False, True),
        ("{{ config(tags=['x']) ~ branch(this) }}", True, False),
        ("{{ config(meta={'a': 'b'}) }}", True, True),
        ("", True, True),
    ],
)
def test_a_model_whose_sql_dbt_left_out_is_traced_only_without_other_jinja(
    raw: str, left_out: bool, known: bool
) -> None:
    """Compiled after its first build, it shows a branch that build did not take."""
    raw = "{{ config(materialized='incremental') }} select id " + raw + f" from {SRC}"
    dim = model("dim", [SOURCE], raw, column("id"))
    dim["compiled_code"] = f"select id from {REL}"
    dim["sql_left_out"] = left_out

    found = gaps(manifest({"model.t.dim": dim}))
    assert found == (set() if known else {("dim.id", "pii"), ("dim.*", "pii")})
    # A project's own ref() may branch too.
    replaced = manifest({"model.t.dim": dim})
    replaced["macros"] = {"macro.t.ref": {"package_name": "t", "name": "ref"}}
    assert bool(gaps(replaced)) is (left_out or not known)


def test_a_model_without_production_branches_is_traced() -> None:
    """A hook's macro runs beside the query, so its env_var changes no column;
    config() and the words inside a string are left out too."""
    dim = model(
        "dim",
        [SOURCE],
        "{{ config(enabled=var('on', true)) }} select id "
        "{{ '' if 'target' else '' }} from " + SRC,
        column("id"),
    )
    dim["compiled_code"] = f"select id from {REL}"
    dim["depends_on"] = {"nodes": [SOURCE], "macros": ["macro.t.start_profiling"]}
    found = manifest({"model.t.dim": dim})
    found["macros"] = {
        "macro.t.start_profiling": {
            "package_name": "t",
            "name": "start_profiling",
            "macro_sql": "{% macro start_profiling() %}{{ env_var('X', '') }}"
            "{% endmacro %}",
            "depends_on": {"macros": []},
        }
    }

    assert gaps(found) == set()


@pytest.mark.parametrize(
    "item",
    [
        "email",
        "email as contact",
        # Wave 4b security L4: a change of case, spacing or type keeps it.
        "lower(email) as contact",
        "upper(trim(email)) as contact",
        "cast(email as varchar) as contact",
        "coalesce(email, email) as contact",
        "coalesce(lower(email), '') as contact",
    ],
)
def test_a_declassify_on_an_unchanged_edge_does_not_count(item: str) -> None:
    """Security L1: a pass-through or rename cannot have hashed the value."""
    name = item.split()[-1]
    lineage = trace_lineage(
        manifest(
            {
                "model.t.dim": model(
                    "dim",
                    [SOURCE],
                    f"select {item} from {SRC}",
                    column(name, declassify={"pii": "Trust me"}),
                )
            }
        ),
        {"pii"},
        "duckdb",
    )

    assert {(gap.column.address, gap.tag) for gap in lineage.gaps} == {
        (f"dim.{name}", "pii")
    }
    assert lineage.declassify_unchanged == {
        f"model.t.dim.{name}": {"pii": "raw.customers.email"}
    }
    # mb tags apply neither skips it as declassified nor writes over it.
    (start,) = lineage.by_address("raw.customers.email")
    walk = downstream(lineage, start, "pii")
    assert walk.targets == []
    assert [item["column"] for item in walk.needs_review] == [f"dim.{name}"]


def untraced_dim() -> dict[str, object]:
    """dim reads stg through SQL mb check cannot trace; its contract names id."""
    return model(
        "dim",
        ["model.t.stg"],
        "select id {{ var('y') }} from {{ ref('stg') }}",
        column("id"),
        contract=True,
    )


def test_an_untraced_parent_without_a_contract_gives_every_upstream_tag() -> None:
    """General Medium 2: stg cannot be traced and declassifies pii on the one
    column it declares, yet it selects email; untraced dim.id must take pii."""
    found = manifest(
        {
            "model.t.stg": model(
                "stg",
                [SOURCE],
                f"select id, email from {SRC} {{{{ var('x') }}}}",
                column("id", declassify={"pii": "A surrogate key"}),
            ),
            "model.t.dim": untraced_dim(),
        }
    )

    assert ("dim.id", "pii") in gaps(found)


def test_an_untraced_parent_with_an_enforced_contract_counts_as_complete() -> None:
    found = manifest(
        {
            "model.t.stg": model(
                "stg",
                [SOURCE],
                f"select id {{{{ var('x') }}}} from {SRC}",
                column("id", declassify={"pii": "A surrogate key"}),
                contract=True,
            ),
            "model.t.dim": untraced_dim(),
        }
    )

    assert gaps(found) == set()


def descendants(lineage: Lineage, owner: str) -> set[str]:
    found: set[str] = set()
    stack = [owner]
    while stack:
        current = stack.pop()
        for child, parents in lineage.depends.items():
            if current in parents and child not in found:
                found.add(child)
                stack.append(child)
    return found


def shapes() -> dict[str, dict[str, object]]:
    """Each graph mb check refuses below raw.customers.email."""
    branching = model(
        "dim",
        [SOURCE],
        f"select id {{% if target.name == 'prod' %}}, email{{% endif %}} from {SRC}",
        column("id"),
    )
    branching["compiled_code"] = f"select id from {REL}"
    stg = model(
        "stg", [SOURCE], f"select id, email from {SRC}", column("id"), column("email")
    )
    found: dict[str, dict[str, object]] = {
        "whole row": {
            "model.t.dim": model(
                "dim", [SOURCE], f"select c as r from {SRC} c", column("r")
            )
        },
        "duplicate alias": {
            "model.t.dim": model(
                "dim", [SOURCE], f"select id as x, email as x from {SRC}", column("x")
            )
        },
        "unaliased": {
            "model.t.dim": model("dim", [SOURCE], f"select lower(email) from {SRC}")
        },
        "union by name": {
            "model.t.dim": model(
                "dim",
                [SOURCE],
                f"select id from {SRC} union all by name select id, email from {SRC}",
                column("id"),
            )
        },
        "production branch": {"model.t.dim": branching},
    }
    for kind in ("snapshot", "package model"):
        id, node = middle(kind, ["model.t.stg"], 'select * from "db"."main"."stg"')
        found[kind] = {
            "model.t.stg": stg,
            id: node,
            "model.t.a_hist": model(
                "a_hist",
                [id],
                f"select s.email from {node['relation_name']} s",
                column("email"),
            ),
        }
    return found


@pytest.mark.parametrize("shape", sorted(shapes()))
def test_apply_downstream_lists_every_column_mb_check_refuses(shape: str) -> None:
    """General Medium 1: every gap mb check finds below the tagged column is
    written by mb tags apply --downstream or listed under needs_review."""
    lineage = trace_lineage(manifest(shapes()[shape]), {"pii"}, "duckdb")
    (start,) = lineage.by_address("raw.customers.email")
    walk = downstream(lineage, start, "pii")
    below = descendants(lineage, SOURCE)
    refused = {
        gap.column.address
        for gap in lineage.gaps
        if gap.tag == "pii" and gap.column.owner in below
    }
    reached = {each.address for each in walk.targets} | {
        item["column"] for item in walk.needs_review
    }

    assert refused
    assert refused <= reached


# Wave 4c: the tracer is an allowlist. What it does not understand is opaque.

OPAQUE = [
    # A positional column reads whichever column sits there.
    "#2",
    "max(#2)",
    "upper(#2)",
    # A parameter is bound at run time.
    "$1",
    "?",
    # A UDF or a macro may read any argument, or none it names.
    "my_macro(email)",
    "my_macro(id)",
    # Session state a hook or a setting may have filled with a tagged value.
    "getvariable('x')",
    "current_setting('x')",
]


def read_from(parent: str) -> tuple[str, str]:
    if parent == "source":
        return SRC, SOURCE
    return "{{ ref('stg') }}", "model.t.stg"


@pytest.mark.parametrize("item", OPAQUE)
@pytest.mark.parametrize("parent", ["source", "model"])
def test_an_item_the_tracer_does_not_understand_is_unresolved(
    item: str, parent: str
) -> None:
    """Wave 4b general High 1, security High 1 and Medium 2."""
    read, depends = read_from(parent)
    found = manifest(
        {
            "model.t.stg": STG,
            "model.t.dim": model(
                "dim", [depends], f"select {item} as r from {read} c", column("r")
            ),
        }
    )

    assert ("dim.r", "pii") in gaps(found)


@pytest.mark.parametrize("parent", ["source", "model"])
def test_an_alias_renaming_its_relations_columns_is_unresolved(parent: str) -> None:
    """Wave 4b security High 1: sqlglot reads c.id as the physical id, while
    the warehouse reads the relation's second column, which may be email."""
    read, depends = read_from(parent)
    found = manifest(
        {
            "model.t.stg": STG,
            "model.t.dim": model(
                "dim",
                [depends],
                f"select c.id as r from {read} as c(email, id)",
                column("r"),
            ),
        }
    )

    assert ("dim.r", "pii") in gaps(found)


def test_an_understood_item_is_still_traced() -> None:
    """The allowlist is no blanket refusal: operators, CASE, CAST, COALESCE
    and typed functions over an untagged column carry no tag."""
    item = (
        "case when id > 0 then coalesce(cast(id as text), 'x') end || "
        "upper(trim(cast(id as varchar)))"
    )
    found = manifest(
        {
            "model.t.dim": model(
                "dim", [SOURCE], f"select {item} as r from {SRC}", column("r")
            )
        }
    )

    assert gaps(found) == set()


PROFILING = "{{ start_profiling() }}"


def hooked(hooks: Mapping[str, object], macro: str | None = None) -> dict[str, Any]:
    dim = model("dim", [SOURCE], f"select id from {SRC}", column("id"))
    dim["config"] = {"contract": {"enforced": True}, **hooks}
    found: dict[str, Any] = manifest({"model.t.dim": dim})
    if macro is not None:
        found["macros"] = {
            "macro.t.start_profiling": {
                "package_name": "t",
                "name": "start_profiling",
                "macro_sql": macro,
            }
        }
    return found


SELECT_EMAIL = f"(select max(email) from {REL})"


@pytest.mark.parametrize(
    "hooks",
    [
        {"post-hook": [{"sql": "update {{ this }} set id = " + SELECT_EMAIL}]},
        {"pre-hook": [{"sql": "set variable x = " + SELECT_EMAIL}]},
        {"post-hook": "insert into {{ this }} select email from " + REL},
    ],
)
def test_a_model_with_a_hook_takes_every_tag_on_every_column(
    hooks: Mapping[str, object],
) -> None:
    """Wave 4b security Medium 2: a hook runs beside the query and may write
    any value into the model, even under an enforced contract."""
    assert gaps(hooked(hooks)) == {("dim.id", "pii"), ("dim.*", "pii")}


def test_an_on_run_hook_takes_every_tag_on_every_column() -> None:
    found = hooked({})
    found["nodes"]["operation.t.t-on-run-end-0"] = {
        "resource_type": "operation",
        "name": "t-on-run-end-0",
        "raw_code": "update {{ ref('dim') }} set id = " + SELECT_EMAIL,
    }

    assert ("dim.id", "pii") in gaps(found)


@pytest.mark.parametrize(
    "hooks",
    [
        {"post-hook": [{"sql": "grant select on {{ this }} to reporter"}]},
        {"post-hook": ['GRANT SELECT ON TABLE {{ this }} TO ROLE "bi readers";']},
    ],
)
def test_a_grant_hook_keeps_the_model_traced(hooks: Mapping[str, object]) -> None:
    assert gaps(hooked(hooks)) == set()


def test_the_shipped_profiling_hook_keeps_the_model_traced() -> None:
    found = hooked({"pre-hook": [{"sql": PROFILING}]}, shipped_profiling_macro())

    assert gaps(found) == set()


def test_a_changed_or_missing_profiling_macro_makes_its_hook_untraced() -> None:
    shipped = shipped_profiling_macro()
    changed = shipped.replace(
        "pragma enable_profiling = 'json'", "set variable x = " + SELECT_EMAIL
    )
    assert changed != shipped

    hook = {"pre-hook": [{"sql": PROFILING}]}
    assert ("dim.id", "pii") in gaps(hooked(hook, changed))
    assert ("dim.id", "pii") in gaps(hooked({"pre-hook": [{"sql": PROFILING}]}))


def test_a_declassify_after_a_real_change_counts() -> None:
    found = manifest(
        {
            "model.t.dim": model(
                "dim",
                [SOURCE],
                f"select md5(lower(email)) as contact from {SRC}",
                column("contact", declassify={"pii": "Hashed"}),
            )
        }
    )

    assert gaps(found) == set()


HOOK = {"post-hook": [{"sql": "update {{ this }} set id = " + SELECT_EMAIL}]}


def seed(name: str) -> dict[str, object]:
    return {
        "resource_type": "seed",
        "package_name": "t",
        "name": name,
        "relation_name": f'"db"."main"."{name}"',
        "depends_on": {"nodes": []},
        "columns": {"id": column("id")},
        "config": {},
    }


@pytest.mark.parametrize("kind", ["seed", "snapshot", "package model"])
def test_a_hook_on_a_seed_snapshot_or_package_model_takes_every_tag(
    kind: str,
) -> None:
    """Wave 4c security L3: a hook on a seed, snapshot or package model, or a
    dbt_project.yml +post-hook that reaches it, may write a tagged value into
    it. Its columns become unresolved, and every column that reads them takes
    every project tag, as a hooked model's do."""
    # A snapshot or package model reads an untagged seed, so only its hook
    # can bring a tag.
    nodes: dict[str, object] = {"seed.t.codes": seed("codes")}
    if kind == "seed":
        id, node = "seed.t.codes", nodes["seed.t.codes"]
    else:
        id, node = middle(
            kind, ["seed.t.codes"], 'select id, id as email from "db"."main"."codes"'
        )
    assert isinstance(node, dict)
    owner = str(node["name"])
    found = manifest(
        {
            **nodes,
            id: node,
            "model.t.dim": model(
                "dim",
                [id],
                f"select s.id from {node['relation_name']} s",
                column("id"),
            ),
        }
    )
    # Without the hook nothing reaches a tag.
    assert gaps(found) == set()

    node["config"] = {**HOOK}

    # Every column that reads the hooked node takes every tag. A project's
    # own seed or snapshot is refused on its own columns too. A package
    # model's hook the core does not allow may write into any relation
    # (round 6 security M2), so every project model and seed is untraced.
    declared = node["columns"]
    assert isinstance(declared, dict)
    own = {(f"{owner}.{name}", "pii") for name in [*declared, "*"]}
    everything = {
        (f"{name}.{c}", "pii") for name in ("dim", "codes") for c in ("id", "*")
    }
    expected = {("dim.id", "pii")} | (own if kind != "package model" else everything)
    assert gaps(found) == expected
    lineage = trace_lineage(found, {"pii"}, "duckdb")
    assert all(c.untraced for c in lineage.columns.values() if c.owner == id)


EVALUATOR = PINS["dbt-labs/dbt_project_evaluator"][2]
GRAPH_HOOK = "{{ insert_resources_from_graph(this, resource_type='nodes') }}"


def evaluated(
    hook: str = GRAPH_HOOK, *, operation: bool = False, shadow: bool = False
) -> dict[str, Any]:
    """A project whose dim reads only an untagged source column, beside a
    dbt_project_evaluator model, or on-run hook, that runs `hook`."""
    found = manifest(
        {
            "model.t.dim": model(
                "dim", [SOURCE], f"select id from {SRC}", column("id"), contract=True
            ),
        }
    )
    nodes = found["nodes"]
    assert isinstance(nodes, dict)
    if operation:
        nodes["operation.dbt_project_evaluator.on-run-end-0"] = {
            "resource_type": "operation",
            "package_name": "dbt_project_evaluator",
            "name": "dbt_project_evaluator-on-run-end-0",
            "raw_code": hook,
        }
    else:
        graph = package_model("stg_nodes", [], "select 1 as id, 'x' as email")
        graph["package_name"] = "dbt_project_evaluator"
        graph["config"] = {"post-hook": [{"sql": hook, "transaction": True}]}
        nodes["model.dbt_project_evaluator.stg_nodes"] = graph
    macros = {
        "macro.dbt_project_evaluator.insert_resources_from_graph": {
            "name": "insert_resources_from_graph",
            "package_name": "dbt_project_evaluator",
        }
    }
    if shadow:
        macros["macro.t.insert_resources_from_graph"] = {
            "name": "insert_resources_from_graph",
            "package_name": "t",
        }
    found["macros"] = macros
    return found


def package_gaps(
    found: dict[str, Any], revision: str | None
) -> tuple[set[tuple[str, str]], list[str]]:
    lineage = trace_lineage(
        found,
        {"pii"},
        "duckdb",
        {} if revision is None else {"dbt_project_evaluator": revision},
    )
    return (
        {(gap.column.address, gap.tag) for gap in lineage.gaps},
        [f"{hook.node}.{hook.key}" for hook in lineage.package_hooks],
    )


UTILS = PINS["dbt-labs/dbt_utils"][2]
DPE = "dbt_project_evaluator"


def _macro(
    package: str, name: str, *depends: str, sql: str = ""
) -> tuple[str, dict[str, Any]]:
    return f"macro.{package}.{name}", {
        "name": name,
        "package_name": package,
        "macro_sql": sql,
        "depends_on": {"macros": list(depends)},
    }


def dispatching(changes: Mapping[str, dict[str, Any] | None]) -> dict[str, Any]:
    """`evaluated()` with the macro graph the pinned dbt_project_evaluator
    hook reaches, as dbt's manifest records it: insert_resources_from_graph
    calls get_resource_values and dbt's statement; get_resource_values
    dispatches get_node_values and get_column_values in the package's
    namespace; default__get_node_values calls dbt.type_boolean, which
    dispatches in dbt's. dbt_utils also defines a get_column_values of its
    own. `changes` replaces, adds or (None) removes macros by unique id."""
    found = evaluated()
    macros = dict(
        [
            _macro(
                DPE,
                "insert_resources_from_graph",
                f"macro.{DPE}.get_resource_values",
                "macro.dbt.statement",
            ),
            _macro(
                DPE,
                "get_resource_values",
                f"macro.{DPE}.get_node_values",
                f"macro.{DPE}.default__get_node_values",
                f"macro.{DPE}.get_column_values",
                f"macro.{DPE}.default__get_column_values",
                sql="{{ return(adapter.dispatch('get_node_values', "
                "'dbt_project_evaluator')()) }} {{ return(adapter.dispatch("
                "'get_column_values', 'dbt_project_evaluator')(node_type=r)) }}",
            ),
            _macro(
                DPE,
                "get_node_values",
                f"macro.{DPE}.default__get_node_values",
                sql="{{ return(adapter.dispatch('get_node_values', "
                "'dbt_project_evaluator')()) }}",
            ),
            _macro(DPE, "default__get_node_values", "macro.dbt.type_boolean"),
            _macro(DPE, "get_column_values", f"macro.{DPE}.default__get_column_values"),
            _macro(DPE, "default__get_column_values"),
            _macro("dbt", "statement"),
            _macro(
                "dbt",
                "type_boolean",
                "macro.dbt_duckdb.duckdb__type_boolean",
                sql="{{ return(adapter.dispatch('type_boolean', 'dbt')()) }}",
            ),
            _macro("dbt_duckdb", "duckdb__type_boolean"),
            _macro("dbt_utils", "default__get_column_values"),
        ]
    )
    for id, macro in changes.items():
        if macro is None:
            macros.pop(id, None)
        else:
            macros[id] = macro
    found["macros"] = macros
    return found


def dispatch_gaps(found: dict[str, Any], utils: str = UTILS) -> list[str]:
    lineage = trace_lineage(
        found, {"pii"}, "duckdb", {DPE: EVALUATOR, "dbt_utils": utils}
    )
    return [f"{hook.node}.{hook.key}" for hook in lineage.package_hooks]


def test_the_pinned_evaluator_hook_graph_through_dbt_is_allowed() -> None:
    """Round 7 security L3: what the allowed hook reaches through calls and
    dispatch stays in the package, dbt itself and dbt_utils at its pin."""
    assert dispatch_gaps(dispatching({})) == []


@pytest.mark.parametrize(
    "changes, utils",
    [
        # A project `dispatch:` override of the package's namespace: dbt
        # records the project's default__get_node_values as what
        # get_node_values dispatches to.
        (
            {
                f"macro.{DPE}.get_node_values": _macro(
                    DPE, "get_node_values", "macro.t.default__get_node_values"
                )[1],
                "macro.t.default__get_node_values": _macro(
                    "t", "default__get_node_values", "macro.dbt.run_query"
                )[1],
            },
            UTILS,
        ),
        # A project macro a dispatch in the package's namespace could choose,
        # even where this manifest still records the package's own.
        (dict([_macro("t", "duckdb__get_node_values")]), UTILS),
        # The same through dbt's namespace, which the evaluator's
        # dbt.type_boolean dispatches in.
        (dict([_macro("t", "default__type_boolean")]), UTILS),
        # A project macro that shadows dbt's statement, which the hook calls
        # unqualified.
        (
            {
                f"macro.{DPE}.insert_resources_from_graph": _macro(
                    DPE,
                    "insert_resources_from_graph",
                    f"macro.{DPE}.get_resource_values",
                    "macro.t.statement",
                )[1],
                "macro.t.statement": _macro("t", "statement")[1],
            },
            UTILS,
        ),
        # Another package's macro reached through a dispatch search order.
        (
            {
                f"macro.{DPE}.get_column_values": _macro(
                    DPE, "get_column_values", "macro.other.default__get_column_values"
                )[1],
                "macro.other.default__get_column_values": _macro(
                    "other", "default__get_column_values"
                )[1],
            },
            UTILS,
        ),
        # dbt_utils, locked at another revision than its pin, defines a macro
        # the dispatch could choose.
        ({}, "0" * 40),
        # A reached macro the manifest does not hold.
        ({"macro.dbt.statement": None}, UTILS),
    ],
    ids=[
        "dispatch-override",
        "dispatch-candidate",
        "dbt-dispatch-candidate",
        "shadowed-builtin",
        "other-package",
        "dependency-revision",
        "missing-macro",
    ],
)
def test_an_allowed_hook_redirected_outside_its_package_is_refused(
    changes: dict[str, dict[str, Any] | None], utils: str
) -> None:
    """Round 7 security L3 and general L4: a project `dispatch:` override, or
    a macro that shadows one the allowed hook reaches, makes it run project
    SQL beside the build. It then counts as an unlisted package hook."""
    assert dispatch_gaps(dispatching(changes), utils) == [
        "model.dbt_project_evaluator.stg_nodes.post-hook"
    ]


def test_an_allowed_package_hook_at_its_pinned_revision_keeps_models_traced() -> None:
    """Round 6 security M2: the template's dbt_project_evaluator graph
    inserts are on the core's allowlist at the revision PINS names."""
    assert package_gaps(evaluated(), EVALUATOR) == (set(), [])


@pytest.mark.parametrize(
    "hook, revision, operation, shadow",
    [
        # A package the allowlist does not name, or none locked.
        (GRAPH_HOOK, None, False, False),
        # The listed package at another revision.
        (GRAPH_HOOK, "0" * 40, False, False),
        # The listed package and revision, with another hook text, as a
        # project's dbt_project.yml +post-hook on the package's models adds.
        (
            'update "db"."main"."dim" set id = (select max(email) from '
            '"db"."raw"."customers")',
            EVALUATOR,
            False,
            False,
        ),
        # An on-run hook the package declares.
        ('insert into "db"."main"."dim" select 1', EVALUATOR, True, False),
        # The allowed text, while the project defines the macro it calls.
        (GRAPH_HOOK, EVALUATOR, False, True),
    ],
    ids=["unlisted", "other-revision", "other-text", "on-run", "shadowed-macro"],
)
def test_an_unlisted_package_hook_is_refused_and_untraces_every_model(
    hook: str, revision: str | None, operation: bool, shadow: bool
) -> None:
    """Round 6 security M2: a package hook may write any value into any
    relation, a served mart included, without passing a project model. One
    the allowlist does not name is listed for policy_tags.package_hook and
    makes every project model untraced, so the runtime step flags them too."""
    found_gaps, hooks = package_gaps(
        evaluated(hook, operation=operation, shadow=shadow), revision
    )
    assert len(hooks) == 1
    assert {("dim.id", "pii"), ("dim.*", "pii")} <= found_gaps
    # mb check refuses the hook itself, naming the package in the lock.
    from metrics_book.checks.policy_tags import lineage_findings

    lineage = trace_lineage(
        evaluated(hook, operation=operation, shadow=shadow),
        {"pii"},
        "duckdb",
        {} if revision is None else {"dbt_project_evaluator": revision},
    )
    refused = [
        finding
        for finding in lineage_findings(Path("/project"), lineage, [])
        if finding["code"] == "policy_tags.package_hook"
    ]
    assert [(f["field"], f["value"]) for f in refused] == [
        ("transform/package-lock.yml:dbt_project_evaluator", hooks[0])
    ]


# A trace kept from an earlier run decides nothing about tags, and is used only
# while the SQL and everything it read are equal (KeptTraces).


def three_hops() -> dict[str, Any]:
    """source -> stg -> dim -> mart, with no tag on the column `id` reads."""
    return manifest(
        {
            "model.t.stg": model(
                "stg",
                [SOURCE],
                f"select id, email from {SRC}",
                column("id"),
                column("email", "pii"),
            ),
            "model.t.dim": model(
                "dim",
                ["model.t.stg"],
                "select * from {{ ref('stg') }}",
                column("id"),
                column("email", "pii"),
            ),
            "model.t.mart": model(
                "mart",
                ["model.t.dim"],
                "select id as customer, lower(email) as contact from {{ ref('dim') }}",
                column("customer"),
                column("contact", "pii"),
            ),
        }
    )


def traced(found: dict[str, Any], kept: KeptTraces | None = None) -> Lineage:
    return trace_lineage(found, {"pii", "salary"}, "duckdb", None, kept)


def refused(lineage: Lineage) -> set[tuple[str, str]]:
    return {(gap.column.address, gap.tag) for gap in lineage.gaps}


@pytest.mark.parametrize("tag", ["pii", "salary"])
def test_a_kept_trace_flags_every_column_below_a_newly_tagged_one(tag: str) -> None:
    before = three_hops()
    kept = KeptTraces()
    assert not refused(traced(before, kept))
    assert (kept.traced, kept.reused) == (3, 0)

    # One upstream column gains a tag, and nothing else changes.
    after = deepcopy(before)
    after["sources"][SOURCE]["columns"]["id"] = column("id", tag)
    lineage = traced(after, kept)

    assert (kept.traced, kept.reused) == (3, 3)
    assert refused(lineage) == {
        ("stg.id", tag),
        ("dim.id", tag),
        ("mart.customer", tag),
    }
    assert lineage == traced(after)


def test_a_kept_trace_follows_a_model_column_that_gains_or_loses_its_tag() -> None:
    plain = three_hops()
    kept = KeptTraces()
    traced(plain, kept)

    tagged = deepcopy(plain)
    tagged["nodes"]["model.t.dim"]["columns"]["id"] = column("id", "salary")
    assert refused(traced(tagged, kept)) == {("mart.customer", "salary")}
    assert not refused(traced(plain, kept))

    untagged = deepcopy(plain)
    untagged["nodes"]["model.t.dim"]["columns"]["email"] = column("email")
    assert refused(traced(untagged, kept)) == {("dim.email", "pii")}
    assert kept.traced == 3


def test_a_kept_trace_never_hides_a_hook() -> None:
    kept = KeptTraces()
    found = three_hops()
    traced(found, kept)

    found["nodes"]["model.t.dim"]["config"]["post-hook"] = [
        {"sql": "update {{ this }} set id = email", "transaction": True}
    ]
    lineage = traced(found, kept)

    assert {("dim.id", "pii"), ("mart.customer", "pii")} <= refused(lineage)
    assert lineage == traced(found)


def _sql(found: dict[str, Any]) -> None:
    found["nodes"]["model.t.dim"]["raw_code"] = (
        "select email as id, email from {{ ref('stg') }}"
    )


def _new_column(found: dict[str, Any]) -> None:
    found["nodes"]["model.t.stg"]["columns"]["phone"] = column("phone", "salary")


def _type(found: dict[str, Any]) -> None:
    found["nodes"]["model.t.stg"]["columns"]["id"]["data_type"] = "bigint"


def _order(found: dict[str, Any]) -> None:
    columns = found["nodes"]["model.t.stg"]["columns"]
    columns["id"] = columns.pop("id")


def _unlisted(found: dict[str, Any]) -> None:
    """stg's columns can no longer all be named, so the * over it cannot."""
    found["nodes"]["model.t.stg"]["raw_code"] += " {{ var('x') }}"


def _renamed(found: dict[str, Any]) -> None:
    found["nodes"]["model.t.stg"]["relation_name"] = '"db"."other"."stg"'


@pytest.mark.parametrize(
    "change", [_sql, _new_column, _type, _order, _unlisted, _renamed]
)
def test_a_changed_input_traces_the_model_that_reads_it_again(
    change: Callable[[dict[str, Any]], None],
) -> None:
    kept = KeptTraces()
    before = three_hops()
    traced(before, kept)

    after = deepcopy(before)
    change(after)
    made = kept.traced
    lineage = traced(after, kept)

    # dim reads stg, so it at least is traced again.
    assert kept.traced > made
    assert lineage == traced(after)


def test_traces_kept_from_other_projects_change_no_answer() -> None:
    """Every refused shape names its models alike, so each finds another's
    trace under its own model names."""
    found = [manifest(nodes) for _, nodes in sorted(shapes().items())]
    found += [three_hops(), dispatching({})]
    fresh = [traced(each) for each in found]
    kept = KeptTraces()
    for at in [*range(len(found)), *reversed(range(len(found))), *range(len(found))]:
        assert traced(found[at], kept) == fresh[at]
    assert kept.reused


ORDERS = '"db"."main"."orders"'


@pytest.mark.parametrize(
    "sql",
    [
        # A name that is not fully qualified may mean another relation later.
        "select id from orders",
        "with orders as (select id from orders) select id from orders",
        # A CTE's name read outside that CTE's scope is a relation's.
        f"select id, (with late as (select id from {ORDERS}) select max(id) from late)"
        f" as m from {ORDERS} where id in (select id from late)",
        # Neither is in the schema the trace compares.
        f"select o.id from {ORDERS} o join read_csv('x.csv') c on c.id = o.id",
        f'select o.id from {ORDERS} o join "db"."main"."unknown" u on u.id = o.id',
        "select 1 as id",
        "select id from ((",
    ],
)
def test_a_trace_that_may_read_more_than_it_compares_is_never_kept(sql: str) -> None:
    kept = KeptTraces()
    schema = {ORDERS: {"id": "int"}}
    asked = CompiledModel("m", "", sql, ["id"])
    for _ in range(2):
        trace_model(asked, schema, "duckdb", kept=kept)
    assert (kept.traced, kept.reused) == (2, 0)


def test_a_second_spelling_of_a_relation_ends_its_reuse() -> None:
    """The warehouse reads both names as one relation, so which columns it has
    is no longer what the kept trace saw."""
    kept = KeptTraces()
    asked = CompiledModel("m", "", f"select * from {ORDERS}", [])
    schema = {ORDERS: {"id": "int"}}
    assert trace_model(asked, schema, "duckdb", kept=kept).columns == ("id",)

    schema["db.main.ORDERS"] = {"id": "int", "email": "text"}
    again = trace_model(asked, schema, "duckdb", kept=kept)

    assert kept.reused == 0
    assert again == trace_model(asked, schema, "duckdb")


@pytest.mark.parametrize(
    ("sql", "before", "after"),
    [
        (
            f"select * from {ORDERS}",
            {"schema": {ORDERS: {"id": "int", "email": "text"}}},
            {"schema": {ORDERS: {"email": "text", "id": "int"}}},
        ),
        (
            f"select * from {ORDERS}",
            {"schema": {ORDERS: {"id": "int"}}},
            {"schema": {ORDERS: {"id": "int"}}, "partial": {ORDERS}},
        ),
        (
            f"select email from {ORDERS}",
            {"schema": {ORDERS: {"id": "int"}}, "open_relations": {ORDERS}},
            {"schema": {ORDERS: {"id": "int"}}},
        ),
    ],
    ids=["column order", "partial", "open"],
)
def test_each_thing_known_of_a_relation_is_compared(
    sql: str, before: dict[str, Any], after: dict[str, Any]
) -> None:
    kept = KeptTraces()
    asked = CompiledModel("m", "", sql, [])
    first = trace_model(asked, dialect="duckdb", kept=kept, **before)
    second = trace_model(asked, dialect="duckdb", kept=kept, **after)

    assert first != second
    assert second == trace_model(asked, dialect="duckdb", **after)


def test_a_trace_is_kept_for_one_dialect() -> None:
    """Snowflake reads an unquoted name in capitals, DuckDB in small letters."""
    kept = KeptTraces()
    asked = CompiledModel("m", "", "select id from db.main.orders", ["id"])
    schema = {"db.main.orders": {"id": "int"}}
    for dialect in ("duckdb", "snowflake", "duckdb"):
        trace = trace_model(asked, schema, dialect, kept=kept)
        assert trace == trace_model(asked, schema, dialect)
    assert kept.reused == 0


# An incremental model as a deployment's later runs compile it: it reads its
# own table, past a guard that hides the branch from dbt compile.
EVENTS_STG = '"db"."main"."stg"'
EVENTS = '"db"."marts"."events"'
GUARDED = (
    "select id, kind from {{ ref('stg') }}"
    '{% if is_incremental() and flags.WHICH != "compile" %}'
    " where id > (select max(id) from {{ this }}){% endif %}"
)
LATER = f"select id, kind from {EVENTS_STG} where id > (select max(id) from {EVENTS})"


def incremental(
    *columns: dict[str, object], later: str = LATER, raw: str = GUARDED
) -> dict[str, Any]:
    """stg reads an untagged source beside a tag, `salary`, nothing upstream of
    events carries."""
    events = model("events", ["model.t.stg"], raw, *columns, contract=True)
    events["relation_name"] = EVENTS
    events["compiled_code"] = later
    found: dict[str, Any] = manifest(
        {
            "model.t.stg": model(
                "stg",
                [SOURCE],
                f"select id, 'x' as kind from {SRC}",
                column("id"),
                column("kind"),
                contract=True,
            ),
            "model.t.events": events,
        }
    )
    return found


def event_gaps(
    found: dict[str, Any], earlier: Mapping[str, Earlier] | None = None
) -> set[tuple[str, str]]:
    lineage = trace_lineage(found, {"pii", "salary"}, "duckdb", earlier=earlier)
    return {(gap.column.address, gap.tag) for gap in lineage.gaps}


def test_a_model_reading_its_own_table_is_not_flagged_with_every_tag() -> None:
    """15 December 2026: every column of two incremental models was locked by
    the first run whose compiled SQL read `{{ this }}`."""
    assert event_gaps(incremental(column("id"), column("kind"))) == set()


@pytest.mark.parametrize("raw", [GUARDED, "{{ package_macro() }}"])
@pytest.mark.parametrize(
    "outside", ['"db"."raw"."salaries"', "read_csv('/tmp/salaries.csv')"]
)
def test_a_relation_outside_beside_its_own_table_still_takes_every_tag(
    raw: str, outside: str
) -> None:
    later = LATER + f" and id in (select id from {outside})"
    found = incremental(column("id"), column("kind"), later=later, raw=raw)
    every = {(f"events.{c}", t) for c in ("id", "kind") for t in ("pii", "salary")}

    assert event_gaps(found) == every
    # mb check reads the same SQL beside the first build's.
    events = found["nodes"]["model.t.events"]
    events["compiled_code"] = f"select id, kind from {EVENTS_STG}"
    events["compiled_code_incremental"] = later
    assert event_gaps(found) == every


def test_another_models_table_read_without_ref_still_takes_every_tag() -> None:
    """Only its own relation is let off, never one that looks like it."""
    later = LATER.replace(EVENTS, '"db"."marts"."events_2"')
    assert ("events.id", "salary") in event_gaps(
        incremental(column("id"), column("kind"), later=later)
    )


def test_a_model_reading_its_own_table_takes_every_tag_above_it() -> None:
    """Which column a kept row's value came from is not known, even where the
    query's own columns trace clear of the tag."""
    found = incremental(column("id"), column("kind"), raw="{{ package_macro() }}")
    found["nodes"]["model.t.stg"]["columns"]["id"] = column("id", "pii")

    assert event_gaps(found) == {("events.id", "pii"), ("events.kind", "pii")}


def test_a_column_reading_a_tagged_column_of_its_own_table_takes_the_tag() -> None:
    later = (
        f"select id, coalesce(kind, (select max(pay) from {EVENTS})) from {EVENTS_STG}"
    )
    found = incremental(
        column("id", declassify={"salary": "a key"}),
        column("kind"),
        column("pay", "salary"),
        later=later,
    )

    assert ("events.kind", "salary") in event_gaps(found)
    assert ("events.id", "salary") not in event_gaps(found)


def test_rows_an_earlier_run_built_keep_the_tags_it_declared() -> None:
    """The column dropped salary with its SQL, and the kept rows still hold it."""
    found = incremental(column("id", declassify={"salary": "a key"}), column("kind"))
    origin = "events.kind since 2026-12-01"
    earlier = {"model.t.events": Earlier({"salary": origin}, {})}

    lineage = trace_lineage(found, {"pii", "salary"}, "duckdb", earlier=earlier)
    (gap,) = lineage.gaps
    assert (gap.column.address, gap.tag) == ("events.kind", "salary")
    what, suggestion = gap_text(gap)
    assert origin in what
    assert '{"full_refresh": true}' in suggestion
    # A run that rebuilds the model reads no earlier rows.
    rebuilt = f"select id, kind from {EVENTS_STG}"
    found["nodes"]["model.t.events"]["compiled_code"] = rebuilt
    found["nodes"]["model.t.events"]["raw_code"] = rebuilt
    assert event_gaps(found, earlier) == set()


def test_a_declassify_does_not_cover_rows_where_the_column_held_the_tag() -> None:
    """The column's SQL now hashes the value, and the kept rows hold it raw."""
    hashed = {"salary": "hashed"}
    found = incremental(
        column("id", declassify=hashed), column("kind", declassify=hashed)
    )
    tags = {"salary": "events.kind since 2026-12-01"}
    earlier = {"model.t.events": Earlier(tags, {"kind": frozenset({"salary"})})}

    lineage = trace_lineage(found, {"pii", "salary"}, "duckdb", earlier=earlier)
    (gap,) = lineage.gaps
    assert (gap.column.address, gap.tag) == ("events.kind", "salary")
    assert '{"full_refresh": true}' in gap_text(gap)[1]


def test_a_declassify_of_a_value_passed_through_still_does_not_count() -> None:
    later = f"select id, kind from {EVENTS_STG} union all select id, kind from {EVENTS}"
    found = incremental(
        column("id", "pii"),
        column("kind", declassify={"pii": "hashed"}),
        later=later,
        raw="{{ package_macro() }}",
    )
    found["nodes"]["model.t.stg"]["columns"]["kind"] = column("kind", "pii")

    assert event_gaps(found) == {("events.kind", "pii")}


# A model a run did not build: its table or view is as an earlier run left it,
# and the SQL and YAML beside it say nothing of those rows.


def unbuilt(
    *, stored: bool = False, **columns: Mapping[str, str]
) -> Mapping[str, Earlier]:
    rows = {name.replace("every", "*"): tags for name, tags in columns.items()}
    return {"model.t.stg": Earlier({}, {}, rows, stored)}


def stg_and_mart(*mart: dict[str, object]) -> dict[str, Any]:
    """stg hashes the email now, and the mart reads both its columns."""
    return manifest(
        {
            "model.t.stg": model(
                "stg",
                [SOURCE],
                f"select id, md5(email) as email from {SRC}",
                column("id"),
                column("email", declassify={"pii": "hashed"}),
            ),
            "model.t.mart": model(
                "mart", ["model.t.stg"], "select id, email from {{ ref('stg') }}", *mart
            ),
        }
    )


def test_a_model_no_run_built_keeps_the_tags_of_its_rows() -> None:
    found = stg_and_mart(column("id"), column("email"))
    assert event_gaps(found) == set()
    earlier = unbuilt(email={"pii": "stg.email in an earlier run"})
    lineage = trace_lineage(found, {"pii", "salary"}, "duckdb", earlier=earlier)
    assert {(gap.column.address, gap.tag) for gap in lineage.gaps} == {
        ("stg.email", "pii"),
        ("mart.email", "pii"),
    }
    for gap in lineage.gaps:
        what, suggestion = gap_text(gap)
        assert "did not build stg" in what
        assert '{"select": "stg+"}' in suggestion
        # The mart's fix names stg, which its reader may not see.
        assert "model.t.stg" in suggestion_relations(gap)


def test_rows_nothing_explains_hold_every_tag_whatever_is_declassified() -> None:
    every = {"pii": "no record", "salary": "no record"}
    found = stg_and_mart(column("id"), column("email", "pii"))
    assert event_gaps(found, unbuilt(every=every)) == {
        ("stg.id", "pii"),
        ("stg.id", "salary"),
        ("stg.email", "pii"),
        ("stg.email", "salary"),
        ("mart.id", "pii"),
        ("mart.id", "salary"),
        ("mart.email", "salary"),
    }


@pytest.mark.parametrize("stored", [True, False], ids=["table", "view"])
def test_a_table_no_run_built_takes_nothing_from_another_models_old_rows(
    stored: bool,
) -> None:
    """Its own record says what its rows hold. A view reads them each time."""
    found = stg_and_mart(column("id"), column("email"))
    earlier = {
        **unbuilt(email={"pii": "stg.email in an earlier run"}),
        "model.t.mart": Earlier({}, {}, {}, stored),
    }
    below = set() if stored else {("mart.email", "pii")}
    assert event_gaps(found, earlier) == {("stg.email", "pii")} | below
    # A tag its SQL of now reaches counts as it does without any record.
    found["nodes"]["model.t.stg"]["columns"]["email"] = column("email", "pii")
    assert event_gaps(found, earlier) == {("mart.email", "pii")}


def test_a_suggestion_names_only_its_origin_and_the_relations_it_lists() -> None:
    """The API shows a suggestion to a reader who sees the listed relations, so
    a name outside the list would reach someone who may not see it."""
    names = {
        "model.t.own_model": "own_model",
        "model.t.unbuilt_model": "unbuilt_model",
        "snapshot.t.read_snapshot": "read_snapshot",
        "seed.t.read_seed": "read_seed",
        # Named in what a finding says, which no reader of the API gets.
        "snapshot.t.via_snapshot": "via_snapshot",
        "model.t.through_model": "through_model",
        "model.t.reason_model": "reason_model",
    }

    def of(owner: str, name: str = "email", **more: Any) -> Column:
        named = names[owner]
        return Column(owner, name, f"{named}.{name}", named, **more)

    own = "model.t.own_model"
    untraced = {"untraced": "it reads reason_model"}
    origin = "origin_model.email"
    via = "via_snapshot"
    traced = Gap(of(own), "pii", origin)
    findings: list[tuple[Gap | Upward, str]] = [
        (gap, gap_text(gap)[1])
        for gap in (
            traced,
            Gap(of(own), "pii", origin, via),
            Gap(of(own), "pii", origin, via, earlier=True),
            Gap(
                of(own),
                "pii",
                origin,
                unbuilt="unbuilt_model",
                unbuilt_id="model.t.unbuilt_model",
            ),
            Gap(of(own, EVERY_COLUMN, declared=False, **untraced), "pii", origin),
            Gap(of(own, declared=False), "pii", origin, via),
            Gap(of(own, **untraced), "pii", origin, via),
        )
    ]
    findings.append(
        (traced, declassify_unchanged_text(traced, "through_model.email")[2])
    )
    parents = ("snapshot.t.read_snapshot", "seed.t.read_seed")
    above = of(parents[0])
    findings += [
        (upward, upward_text(upward)[1])
        for upward in (
            Upward(of(own), "pii", above.address, above, parents[:1]),
            Upward(of(own, **untraced), "pii", above.address, above, parents[:1]),
            Upward(
                of(own, **untraced), "pii", "read_snapshot, read_seed", None, parents
            ),
        )
    ]

    for finding, suggestion in findings:
        listed = suggestion_relations(finding)
        for id, name in names.items():
            assert name not in suggestion or id in listed, suggestion


def test_an_untraced_column_lists_every_parent_its_suggestion_names() -> None:
    id, node = middle("snapshot", [], f"select id from {REL}")
    found = manifest(
        {
            id: node,
            "model.t.dim": model(
                "dim",
                [SOURCE, id],
                f"select my_udf(id) as contact from {SRC}",
                column("contact", "pii"),
            ),
        }
    )
    found["sources"][SOURCE]["columns"] = {"id": column("id")}  # type: ignore[index]

    (upward,) = trace_lineage(found, {"pii"}, "duckdb").upward
    assert "in raw.customers, snap, with" in upward_text(upward)[1]
    assert suggestion_relations(upward) == ("model.t.dim", SOURCE, id)
