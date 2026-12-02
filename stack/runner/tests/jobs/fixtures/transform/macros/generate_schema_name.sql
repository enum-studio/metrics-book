{#
    The runner's contract for any dbt project, as the project's own macro keeps
    it: on duckdb a mart is a Parquet file in MB_RUN_MARTS_DIR, so its schema
    names no run; elsewhere it is a table in marts__<first 12 hex of MB_RUN_ID>,
    the schema publishing serves.
#}
{% macro generate_schema_name(custom_schema_name, node) -%}
    {%- if node.resource_type == "model"
        and "marts" in node.fqn[1:-1]
        and target.type != "duckdb" -%}
        marts__{{ (env_var("MB_RUN_ID") | replace("-", "") | lower)[:12] }}
    {%- elif custom_schema_name is none -%} {{ target.schema }}
    {%- else -%} {{ custom_schema_name | trim }}
    {%- endif -%}
{%- endmacro %}
