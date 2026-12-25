{#
    One row per day or month from a start to an end, as a select with the one
    column date_<datepart>, to use as the body of a CTE. start_date and end_date
    are SQL expressions, such as scalar subqueries over an import CTE. A
    recursive CTE both DuckDB and Snowflake run, since dbt.date_spine runs a
    query at compile time, which breaks dbt unit tests.
#}
{% macro date_spine_without_queries(datepart, start_date, end_date) -%}
    {{ return(adapter.dispatch("date_spine_without_queries")(datepart, start_date, end_date)) }}
{%- endmacro %}

{% macro bigquery__date_spine_without_queries(datepart, start_date, end_date) -%}
    select date_{{ datepart }}
    from
        unnest(
            generate_date_array(
                cast({{ start_date }} as date),
                cast({{ end_date }} as date),
                interval 1 {{ datepart }}
            )
        ) as date_{{ datepart }}
{%- endmacro %}

{% macro default__date_spine_without_queries(datepart, start_date, end_date) -%}
    {%- set spine_column = "date_" ~ datepart -%}
    with recursive
        spine as (
            select cast({{ start_date }} as date) as {{ spine_column }}
            union all
            select cast({{ dbt.dateadd(datepart, 1, spine_column) }} as date)
            from spine
            where {{ spine_column }} < {{ end_date }}
        )
    select {{ spine_column }}
    from spine
    where {{ spine_column }} is not null
{%- endmacro %}
