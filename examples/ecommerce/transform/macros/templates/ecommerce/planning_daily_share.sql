{# Divide integer ten-thousandths before converting back: DuckDB decimal division returns a float.
   DuckDB's divide() and Postgres' / on bigint both truncate toward zero (divide(-7, 2) is -3 on
   DuckDB 1.5), so a negative budget gets the same daily shares on both warehouses. DuckDB gets a
   function, not its // operator, because the SQL linter parses a function call in every dialect.
   BigQuery's DIV truncates toward zero too; it takes numeric for every decimal, since a BigQuery
   NUMERIC allows at most 29 integer digits. Snowflake's / on two integers returns a decimal, which
   the cast to decimal(18, 0) would round half away from zero (7 over 2 is 4), so trunc() takes it
   toward zero first (3, and -3 for -7 over 2), as on the other warehouses. #}
{% macro planning_daily_share(value, days) -%}
    {{ return(adapter.dispatch("planning_daily_share")(value, days)) }}
{%- endmacro %}

{% macro default__planning_daily_share(value, days) -%}
    cast(
        cast(
            {{
                adapter.dispatch("planning_integer_division")(
                    "cast(cast(" ~ value ~ " as decimal(38, 4)) * 10000 as bigint)",
                    "cast(" ~ days ~ " as bigint)",
                )
            }} as decimal(18, 0)
        )
        * cast(0.0001 as decimal(5, 4)) as {{ amount_type() }}
    )
{%- endmacro %}
{% macro bigquery__planning_daily_share(value, days) -%}
    cast(
        div(
            cast(round(cast({{ value }} as numeric), 4) * 10000 as int64),
            cast({{ days }} as int64)
        ) as numeric
    )
    / 10000
{%- endmacro %}

{% macro default__planning_integer_division(numerator, denominator) -%}
    {{ numerator }} / {{ denominator }}
{%- endmacro %}
{% macro duckdb__planning_integer_division(numerator, denominator) -%}
    divide({{ numerator }}, {{ denominator }})
{%- endmacro %}
{% macro snowflake__planning_integer_division(numerator, denominator) -%}
    trunc({{ numerator }} / {{ denominator }})
{%- endmacro %}
