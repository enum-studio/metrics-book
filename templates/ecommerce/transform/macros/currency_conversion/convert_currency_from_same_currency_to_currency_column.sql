{#
    Amounts all in one currency into the currency each row names in a column,
    such as a partner's payout currency. The converted column is the amount's name
    without pattern_to_remove_from_converted_column_names, ending in
    pattern_to_add_to_end_of_converted_column_names.
#}
{% macro convert_currency_from_same_currency_to_currency_column(
    relation,
    date_column,
    from_currency,
    to_currency_column,
    columns_that_should_be_converted,
    pattern_to_remove_from_converted_column_names="",
    pattern_to_add_to_end_of_converted_column_names=""
) -%}
    {{
        convert_currency(
            relation=relation,
            date_column=date_column,
            from_currency=accepted_currency_literal(from_currency),
            to_currency="provided_relation." ~ to_currency_column,
            columns_that_should_be_converted=columns_that_should_be_converted,
            pattern_to_remove_from_converted_column_names=pattern_to_remove_from_converted_column_names,
            suffix_of_converted_column_names=pattern_to_add_to_end_of_converted_column_names,
        )
    }}
{%- endmacro %}
