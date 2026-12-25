{% macro utc_timestamp(column) -%}
    {{ return(adapter.dispatch("utc_timestamp")(column)) }}
{%- endmacro %}
{% macro default__utc_timestamp(column) -%}
    {{ column }} at time zone 'UTC'
{%- endmacro %}
{% macro bigquery__utc_timestamp(column) -%}
    datetime({{ column }}, 'UTC')
{%- endmacro %}
{% macro snowflake__utc_timestamp(column) -%}
    cast(convert_timezone('UTC', {{ column }}) as timestamp_ntz)
{%- endmacro %}

{% macro bool_and_of(expression) -%}
    {{ return(adapter.dispatch("bool_and_of")(expression)) }}
{%- endmacro %}
{% macro default__bool_and_of(expression) -%} bool_and({{ expression }}){%- endmacro %}
{% macro bigquery__bool_and_of(expression) -%}
    logical_and({{ expression }})
{%- endmacro %}
{% macro snowflake__bool_and_of(expression) -%}
    booland_agg({{ expression }})
{%- endmacro %}

{% macro bool_or_of(expression) -%}
    {{ return(adapter.dispatch("bool_or_of")(expression)) }}
{%- endmacro %}
{% macro default__bool_or_of(expression) -%} bool_or({{ expression }}){%- endmacro %}
{% macro bigquery__bool_or_of(expression) -%}
    logical_or({{ expression }})
{%- endmacro %}
{% macro snowflake__bool_or_of(expression) -%}
    boolor_agg({{ expression }})
{%- endmacro %}

{% macro double_type() -%}
    {{ return(adapter.dispatch("double_type")()) }}
{%- endmacro %}
{% macro default__double_type() -%} double precision{%- endmacro %}
{% macro bigquery__double_type() -%} float64{%- endmacro %}

{% macro amount_type(indent=0) -%}
    {{ return(adapter.dispatch("amount_type")(indent)) }}
{%- endmacro %}
{# indent keeps existing compiled casts byte-identical on the default targets. #}
{% macro default__amount_type(indent=0) -%}
    {{ return("decimal(\n" ~ " " * indent ~ "18, 4\n" ~ " " * (indent - 4) ~ ")" if indent else "decimal(18, 4)") }}
{%- endmacro %}
{% macro bigquery__amount_type(indent=0) -%} numeric{%- endmacro %}

{% macro exchange_rate_type() -%}
    {{ return(adapter.dispatch("exchange_rate_type")()) }}
{%- endmacro %}
{% macro default__exchange_rate_type() -%} decimal(18, 6){%- endmacro %}
{% macro bigquery__exchange_rate_type() -%} numeric{%- endmacro %}

{# indent preserves the existing compiled window layout on the default targets. #}
{% macro days_range(order_column, days, end_days=0, indent=0) -%}
    {{ return(adapter.dispatch("days_range")(order_column, days, end_days, indent)) }}
{%- endmacro %}
{% macro default__days_range(order_column, days, end_days, indent) -%}
    {%- set gap = "\n" ~ " " * indent if indent else " " -%}
    {%- set ending = "interval '" ~ end_days ~ " day'" ~ gap ~ "preceding" if end_days else "current row" -%}
    {{ return("order by" ~ gap ~ order_column ~ gap ~ "range between interval '" ~ days ~ " days' preceding and " ~ ending) }}
{%- endmacro %}
{% macro bigquery__days_range(order_column, days, end_days, indent) -%}
    {{ return("order by unix_date(" ~ order_column ~ ") range between " ~ days ~ " preceding and " ~ (end_days ~ " preceding" if end_days else "current row")) }}
{%- endmacro %}

{#
    Ends a fact mart's final select, so the warehouse stores its rows in the order
    of the date the semantic layer filters on and can skip what a window misses
    (docs/standards/performance.md, Storage). On duckdb the mart's `sorted_by`
    sets that order, and DuckLake keeps it when it merges files, so the macro adds
    nothing there. BigQuery and Snowflake prune by partition and cluster, not by
    the order rows were written, and Snowflake's contract wraps the select with no
    promise to keep its order, so there it adds nothing either.
#}
{% macro order_by_date(column) -%}
    {{ return(adapter.dispatch("order_by_date")(column)) }}
{%- endmacro %}
{% macro default__order_by_date(column) -%} order by {{ column }}{%- endmacro %}
{% macro duckdb__order_by_date(column) -%} {%- endmacro %}
{% macro bigquery__order_by_date(column) -%} {%- endmacro %}
{% macro snowflake__order_by_date(column) -%} {%- endmacro %}

{# The Monday of the date's week. BigQuery's "week" starts on a Sunday. #}
{% macro monday_of_week(column) -%}
    {{ return(adapter.dispatch("monday_of_week")(column)) }}
{%- endmacro %}
{% macro default__monday_of_week(column) -%}
    {{ dbt.date_trunc("week", column) }}
{%- endmacro %}
{% macro bigquery__monday_of_week(column) -%}
    {{ dbt.date_trunc("isoweek", column) }}
{%- endmacro %}
