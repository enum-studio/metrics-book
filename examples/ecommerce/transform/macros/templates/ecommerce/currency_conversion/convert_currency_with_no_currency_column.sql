{#
    Amounts all in one currency into another named currency. The converted
    column is the amount's name without
    pattern_to_remove_from_converted_column_names, ending in the target's code:
    spend_excl_vat_usd with pattern _usd becomes spend_excl_vat_eur.
#}
{% macro convert_currency_with_no_currency_column(
    relation,
    date_column,
    convert_from_currency,
    convert_to_currency,
    columns_that_should_be_converted,
    pattern_to_remove_from_converted_column_names=""
) -%}
    {{
        convert_currency(
            relation=relation,
            date_column=date_column,
            from_currency=accepted_currency_literal(convert_from_currency),
            to_currency=accepted_currency_literal(convert_to_currency),
            columns_that_should_be_converted=columns_that_should_be_converted,
            pattern_to_remove_from_converted_column_names=pattern_to_remove_from_converted_column_names,
            suffix_of_converted_column_names="_" ~ convert_to_currency | lower,
        )
    }}
{%- endmacro %}
