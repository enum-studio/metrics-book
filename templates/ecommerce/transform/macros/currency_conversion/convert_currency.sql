{#
    The select the four conversion macros share: every column of relation, and
    each column to convert at the rate of the row's own date, through the base
    currency the rates are quoted in (the amount times the rate of the target,
    divided by the rate of the source). from_currency and to_currency are SQL
    expressions: a column of the relation, or a quoted currency code. A missing
    rate leaves the converted amount null, which the not_null test every
    conversion model carries on its converted columns turns into a failed build.
#}
{% macro convert_currency(
    relation,
    date_column,
    from_currency,
    to_currency,
    columns_that_should_be_converted,
    pattern_to_remove_from_converted_column_names,
    suffix_of_converted_column_names
) -%}
    {%- for column_name in columns_that_should_be_converted -%}
        {%- set converted_name = column_name | replace(
            pattern_to_remove_from_converted_column_names, ""
        ) ~ suffix_of_converted_column_names -%}
        {%- if converted_name == column_name -%}
            {{
                exceptions.raise_compiler_error(
                    "Converting " ~ column_name ~ " would give it its own name. "
                    ~ "Pass pattern_to_remove_from_converted_column_names, such as "
                    ~ "'_local', or a suffix, such as '_eur'."
                )
            }}
        {%- endif -%}
    {%- endfor %}
    select
        provided_relation.*,
        {% for column_name in columns_that_should_be_converted -%}
            {%- set converted_name = column_name | replace(
                pattern_to_remove_from_converted_column_names, ""
            ) ~ suffix_of_converted_column_names -%}
            cast(
                provided_relation.{{ column_name }}
                * to_rates.exchange_rate
                / from_rates.exchange_rate as {{ amount_type() }}
            ) as {{ converted_name }}
            {%- if not loop.last %},{% endif %}
        {% endfor %}
    from {{ relation }} as provided_relation
    left join
        {{ ref("dim_conversion_rates_base__exchange_rates") }} as from_rates
        on {{ from_currency }} = from_rates.currency_code
        and provided_relation.{{ date_column }} = from_rates.exchange_rate_date
    left join
        {{ ref("dim_conversion_rates_base__exchange_rates") }} as to_rates
        on {{ to_currency }} = to_rates.currency_code
        and provided_relation.{{ date_column }} = to_rates.exchange_rate_date
{%- endmacro %}


{#
    Refuses, when the model compiles, a currency code the project does not
    convert. Returns the code quoted as SQL, in upper case.
#}
{% macro accepted_currency_literal(currency) -%}
    {%- if currency | upper not in accepted_currencies() -%}
        {{
            exceptions.raise_compiler_error(
                currency ~ " is not in the project's accepted_currencies "
                ~ accepted_currencies()
                ~ ". Add it to vars.accepted_currencies in dbt_project.yml, and "
                ~ "make sure the rate source publishes it."
            )
        }}
    {%- endif -%}
    '{{ currency | upper }}'
{%- endmacro %}
