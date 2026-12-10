{#
    The runner's contract for any dbt project, as the project's own macro keeps
    it. On duckdb a mart is a table of the lake's marts schema, in the database
    the runner attaches as lake (generate_database_name), so its schema names no
    run; elsewhere it is a table in marts__<first 12 hex of MB_RUN_ID>, the
    schema publishing serves. These two macros stand in for the format 4
    project's shipped asset (docs/specs/2026-12-09-ducklake-marts.md, D8).
#}
{% macro generate_schema_name(custom_schema_name, node) -%}
    {%- if node.resource_type == "model" and "marts" in node.fqn[1:-1] -%}
        {%- if target.type == "duckdb" -%} marts
        {%- else -%} marts__{{ (env_var("MB_RUN_ID") | replace("-", "") | lower)[:12] }}
        {%- endif -%}
    {%- elif custom_schema_name is none -%} {{ target.schema }}
    {%- else -%} {{ custom_schema_name | trim }}
    {%- endif -%}
{%- endmacro %}

{% macro generate_database_name(custom_database_name=none, node=none) -%}
    {%- if (
        target.type == "duckdb"
        and node is not none
        and node.resource_type == "model"
        and "marts" in node.fqn[1:-1]
    ) -%}
        lake
    {%- else -%} {{ target.database }}
    {%- endif -%}
{%- endmacro %}
