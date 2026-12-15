"""Whether the SQL dbt ran for an incremental model proves the model had no table.

The runner's lineage step asks (jobs/policy_tag_lineage.keeps_rows): the rows of
a model built from nothing hold only what its SQL of that run read, while a
table dbt found may keep rows that older SQL built. The answer comes from the
model's Jinja and the SQL it compiled to, so it holds on every warehouse.
"""

from collections.abc import Mapping
from typing import Any, Final

from jinja2 import Environment, TemplateSyntaxError, nodes

from metrics_book.project.warehouse_traits import warehouse_traits

# The packages whose macros decide how dbt builds a model: dbt's own and those
# of each warehouse's adapter.
DBT_PACKAGES: Final = frozenset({"dbt", "dbt_duckdb"}) | {
    f"dbt_{warehouse}" for warehouse in warehouse_traits()
}


def replaces_dbt(manifest: Mapping[str, Any]) -> bool:
    """Whether a macro outside dbt's own packages decides how a model builds."""
    return any(
        macro.get("package_name") not in DBT_PACKAGES
        and str(macro.get("name")).startswith(
            ("materialization_", "is_incremental", "should_full_refresh")
        )
        for macro in (manifest.get("macros") or {}).values()
    )


def proves_first_build(node: Mapping[str, Any]) -> bool:
    """Whether the SQL dbt ran for an incremental model, which does not name the
    model's own table, proves that dbt found no such table.

    It does where the model writes `{{ this }}` straight inside a top-level
    `{% if is_incremental() %}`: had dbt found the table, the SQL would name it.
    `and flags.WHICH != "compile"` may stand beside the call, since a build is
    no compile. Nothing in the model may give one of those names a new meaning."""
    try:
        template = Environment(extensions=["jinja2.ext.do"]).parse(
            str(node.get("raw_code") or "")
        )
    except TemplateSyntaxError:
        return False
    names = {"this", "is_incremental", "flags"}
    if any(True for _ in template.find_all((nodes.Import, nodes.FromImport))) or any(
        name.ctx != "load" and name.name in names
        for name in template.find_all(nodes.Name)
    ):
        return False
    if any(macro.name in names for macro in template.find_all(nodes.Macro)):
        return False
    return any(
        isinstance(block, nodes.If)
        and _asks_incremental(block.test)
        and any(
            isinstance(part, nodes.Name) and part.name == "this"
            for output in block.body
            if isinstance(output, nodes.Output)
            for part in output.nodes
        )
        for block in template.body
    )


def _asks_incremental(test: nodes.Node) -> bool:
    """Whether a build's answer to `test` is dbt's answer to is_incremental()."""
    if isinstance(test, nodes.And):
        sides = [test.left, test.right]
        return any(
            _asks_incremental(one) and _no_compile(other)
            for one, other in (sides, reversed(sides))
        )
    return test == nodes.Call(nodes.Name("is_incremental", "load"), [], [], None, None)


def _no_compile(test: nodes.Node) -> bool:
    return test == nodes.Compare(
        nodes.Getattr(nodes.Name("flags", "load"), "WHICH", "load"),
        [nodes.Operand("ne", nodes.Const("compile"))],
    )
