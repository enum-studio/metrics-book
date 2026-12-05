{#
    Unpack the JSON dlt loads, in staging (docs/standards/modeling.md, Lists,
    JSON and structs). A pipeline loads nested data as one JSON column with
    max_table_nesting=0; these two macros turn it into rows and typed columns
    on every warehouse. This file belongs to the core: mb init writes it, mb upgrade
    rewrites it to the core's version, and mb check refuses a sync while it
    differs. Never change behaviour here; write a macro of your own with
    another name (one named unnest_json_array or json_value_text elsewhere in
    transform/macros/ makes mb upgrade refuse).

    unnest_json_array: one row per element of a JSON array, as a select over a
    relation or CTE. It keeps the named columns and adds `element`, the
    element as JSON, and `element_position`, its place in the array from 1. A
    SQL null or an empty array gives no rows. A JSON value that is not an array,
    JSON null included, fails the query on every warehouse with an error that
    reads "unnest_json_array: <relation>.<column> holds JSON <type>, not an
    array", so bad data stops the build instead of dropping rows.

        discount_codes as (
            {{ unnest_json_array("source", "discount_codes", ["order_id"]) }}
        ),

    json_value_text: a scalar at a path of keys as text, or null when the path
    is missing or holds JSON null. Cast it in the model; a JSON string keeps no
    quotes. It is for scalar values (string, number, boolean); an object or an
    array comes back as its JSON text on every warehouse, though the spacing
    inside that text can differ. A path holds plain keys joined by dots;
    without one, the value is the JSON itself, such as one element of a list
    of plain values.

        cast({{ json_value_text("element", "amount") }} as decimal(18, 4))
        {{ json_value_text("shipping_address", "country_code") }}
        {{ json_value_text("element") }}
#}
{% macro unnest_json_array(relation, column, columns_to_keep) -%}
    {{ return(adapter.dispatch("unnest_json_array")(relation, column, columns_to_keep)) }}
{%- endmacro %}

{% macro _json_kept_columns(relation, columns_to_keep) -%}
    {%- for name in columns_to_keep %} {{ relation }}.{{ name }}, {% endfor -%}
{%- endmacro %}

{% macro duckdb__unnest_json_array(relation, column, columns_to_keep) -%}
    select
        {{ _json_kept_columns(relation, columns_to_keep) }}elements.element,
        elements.element_position
    from {{ relation }}
    cross join
        unnest(
            case
                when {{ relation }}.{{ column }} is null
                then cast([] as json[])
                when json_type({{ relation }}.{{ column }}) = 'ARRAY'
                then json_extract({{ relation }}.{{ column }}, '$[*]')
                else
                    cast(
                        error(
                            'unnest_json_array: {{ relation }}.{{ column }} holds JSON '
                            || json_type({{ relation }}.{{ column }})
                            || ', not an array'
                        ) as json[]
                    )
            end
        )
    with ordinality as elements(element, element_position)
{%- endmacro %}

{% macro postgres__unnest_json_array(relation, column, columns_to_keep) -%}
    select
        {{ _json_kept_columns(relation, columns_to_keep) }}elements.element,
        elements.element_position
    from {{ relation }}
    cross join
        lateral
        jsonb_array_elements(
            case
                when {{ relation }}.{{ column }} is null
                then cast('[]' as jsonb)
                when jsonb_typeof(cast({{ relation }}.{{ column }} as jsonb)) = 'array'
                then cast({{ relation }}.{{ column }} as jsonb)
                else
                    jsonb_build_array(
                        cast(
                            'unnest_json_array: {{ relation }}.{{ column }} holds JSON '
                            || jsonb_typeof(cast({{ relation }}.{{ column }} as jsonb))
                            || ', not an array' as integer
                        )
                    )
            end
        )
    with ordinality as elements(element, element_position)
{%- endmacro %}

{% macro bigquery__unnest_json_array(relation, column, columns_to_keep) -%}
    select
        {{ _json_kept_columns(relation, columns_to_keep) }}element,
        element_offset + 1 as element_position
    from {{ relation }}
    cross join
        unnest(
            case
                when {{ relation }}.{{ column }} is null
                then array<json>[]
                when json_type({{ relation }}.{{ column }}) = 'array'
                then json_query_array({{ relation }}.{{ column }}, '$')
                else
                    error(
                        concat(
                            'unnest_json_array: {{ relation }}.{{ column }} holds JSON ',
                            json_type({{ relation }}.{{ column }}),
                            ', not an array'
                        )
                    )
            end
        ) as element
    with
    offset as element_offset
{%- endmacro %}

{% macro snowflake__unnest_json_array(relation, column, columns_to_keep) -%}
    select
        {{ _json_kept_columns(relation, columns_to_keep) }}elements.value as element,
        elements.index + 1 as element_position
    from
        {{ relation }},
        lateral flatten(
            input => case
                when {{ relation }}.{{ column }} is null
                then parse_json('[]')
                when is_array({{ relation }}.{{ column }})
                then {{ relation }}.{{ column }}
                else
                    array_construct(
                        cast(
                            'unnest_json_array: {{ relation }}.{{ column }} holds JSON '
                            || typeof({{ relation }}.{{ column }})
                            || ', not an array' as integer
                        )
                    )
            end
        ) as elements
{%- endmacro %}

{% macro default__unnest_json_array(relation, column, columns_to_keep) -%}
    {{ exceptions.raise_compiler_error("unnest_json_array has no version for the " ~ adapter.type() ~ " adapter") }}
{%- endmacro %}

{% macro json_value_text(column, path="") -%}
    {{ return(adapter.dispatch("json_value_text")(column, _json_path_keys(path))) }}
{%- endmacro %}

{# The keys of a path, refused unless each is a plain key the four dialects read alike. #}
{% macro _json_path_keys(path) -%}
    {%- set keys = path.split(".") if path else [] -%}
    {%- for key in keys -%}
        {%- if not modules.re.fullmatch("[A-Za-z_][A-Za-z0-9_]*", key) -%}
            {{ exceptions.raise_compiler_error("json_value_text: '" ~ path ~ "' needs plain keys joined by dots, such as 'shipping_address.country_code'") }}
        {%- endif -%}
    {%- endfor -%}
    {{ return(keys) }}
{%- endmacro %}

{% macro duckdb__json_value_text(column, keys) -%}
    json_extract_string({{ column }}, '{{ (["$"] + keys) | join(".") }}')
{%- endmacro %}

{% macro postgres__json_value_text(column, keys) -%}
    ({{ column }} #>> '{{ "{" ~ keys | join(",") ~ "}" }}')
{%- endmacro %}

{% macro bigquery__json_value_text(column, keys) -%}
    {%- set path = (["$"] + keys) | join(".") -%}
    coalesce(
        json_value({{ column }}, '{{ path }}'),
        case
            when
                json_type(json_query({{ column }}, '{{ path }}')) in ('object', 'array')
            then to_json_string(json_query({{ column }}, '{{ path }}'))
        end
    )
{%- endmacro %}

{% macro snowflake__json_value_text(column, keys) -%}
    {%- set value = "get_path(" ~ column ~ ", '" ~ keys | join(".") ~ "')" if keys else column -%}
    cast(strip_null_value({{ value }}) as varchar)
{%- endmacro %}

{% macro default__json_value_text(column, keys) -%}
    {{ exceptions.raise_compiler_error("json_value_text has no version for the " ~ adapter.type() ~ " adapter") }}
{%- endmacro %}
