{#
    Amounts in mixed currencies, each row's currency in a column, into one
    currency. The converted column is the amount's name without
    pattern_to_remove_from_converted_column_names, ending in the target's code:
    net_sales_excl_vat_local becomes net_sales_excl_vat_eur.
#}
{% macro convert_currency_from_currency_column_to_same_currency(
    relation,
    date_column,
    currency_column,
    convert_to_currency,
    columns_that_should_be_converted,
    pattern_to_remove_from_converted_column_names=""
) -%}
    {{
        convert_currency(
            relation=relation,
            date_column=date_column,
            from_currency="provided_relation." ~ currency_column,
            to_currency=accepted_currency_literal(convert_to_currency),
            columns_that_should_be_converted=columns_that_should_be_converted,
            pattern_to_remove_from_converted_column_names=pattern_to_remove_from_converted_column_names,
            suffix_of_converted_column_names="_" ~ convert_to_currency | lower,
        )
    }}
{%- endmacro %}
