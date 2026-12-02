{% macro staging_contract() %}
    {%- set adapters = staging_adapters().get(model.name, []) -%}
    {%- set columns = model.columns.values() | list -%}
    {%- set declared = {} -%}
    {%- for node in graph.get("nodes", {}).values() if node.resource_type == "model" -%}
        {%- do declared.update({node.name: node.columns.keys() | list}) -%}
    {%- endfor -%}
    {%- for adapter in adapters %}
        {%- set relation = ref(adapter) -%}
        {% if not loop.first %}
            union all
        {% endif %}
        select
            {%- for column in columns %}
                {#- An optional column a filler does not declare is a typed null. #}
                {%- set is_missing = column.meta.get("optional") is true and execute and column.name not in declared.get(adapter, []) %}
                {% if is_missing %}
                    cast(
                        null as {{ api.Column.translate_type(column.data_type) }}
                    ) as {{ column.name }}
                {% else %} {{ column.name }}
                {% endif %}
                {% if not loop.last %},{% endif %}
            {%- endfor %}
        from {{ relation }}
    {%- else %} {{ dbt.get_empty_schema_sql(model.columns) }} where 1 = 0
    {%- endfor %}
{% endmacro %}
