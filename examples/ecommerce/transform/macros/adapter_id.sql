{% macro adapter_id(source_id, column) -%}
    {{ dbt.concat(["'" ~ source_id ~ ":'", dbt.cast(column, dbt.type_string())]) }}
{%- endmacro %}
