"""Only Jinja that would have named the model's own table proves dbt found none."""

import pytest

from metrics_book.project.first_build import proves_first_build, replaces_dbt


@pytest.mark.parametrize(
    ("raw", "first"),
    [
        ("{% if is_incremental() %} where id > {{ this }}{% endif %}", True),
        (
            "{%- if is_incremental() and flags.WHICH != 'compile' -%} "
            "(select max(id) from {{ this }}) {%- endif -%}",
            True,
        ),
        # dbt may have found the table, and the SQL would still not name it.
        ("{% if is_incremental() and var('late') %}{{ this }}{% endif %}", False),
        ("{% if not is_incremental() %}{{ this }}{% endif %}", False),
        ("{% if is_incremental() or x %}{{ this }}{% endif %}", False),
        ("{% if is_incremental() %}where true{% endif %}", False),
        ("{% if is_incremental() %}{% if x %}{{ this }}{% endif %}{% endif %}", False),
        ("{% if x %}{% if is_incremental() %}{{ this }}{% endif %}{% endif %}", False),
        ("{% if is_incremental() %}{% else %}{{ this }}{% endif %}", False),
        (
            "{% set this = 'x' %}{% if is_incremental() %}{{ this }}{% endif %}",
            False,
        ),
        (
            "{% macro is_incremental() %}{% endmacro %}"
            "{% if is_incremental() %}{{ this }}{% endif %}",
            False,
        ),
        ("{% if is_incremental() %}{{ this }}", False),
    ],
)
def test_only_sql_that_would_name_the_table_proves_it_was_not_there(
    raw: str, first: bool
) -> None:
    assert proves_first_build({"raw_code": "select id from x " + raw}) is first


def test_a_macro_outside_dbts_packages_may_decide_how_a_model_builds() -> None:
    def replaced(package: str, name: str) -> bool:
        return replaces_dbt({"macros": {"m": {"package_name": package, "name": name}}})

    assert not replaced("dbt", "is_incremental")
    assert not replaced("shop", "cents_to_euros")
    for name in (
        "is_incremental",
        "should_full_refresh",
        "materialization_incremental_duckdb",
    ):
        assert replaced("shop", name)
