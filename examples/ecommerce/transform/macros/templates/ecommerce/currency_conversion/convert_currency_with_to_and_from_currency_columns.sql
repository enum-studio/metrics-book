{#
    Amounts in the currency one column names into the currency another column
    names, such as an invoice currency into the market's. The converted column is
    the amount's name without pattern_to_remove_from_converted_column_names,
    ending in pattern_to_add_to_end_of_converted_column_names.
#}
{% macro convert_currency_with_to_and_from_currency_columns(
    relation,
    date_column,
    from_currency_column,
    to_currency_column,
    columns_that_should_be_converted,
    pattern_to_remove_from_converted_column_names="",
    pattern_to_add_to_end_of_converted_column_names=""
) -%}
    {{
        convert_currency(
            relation=relation,
            date_column=date_column,
            from_currency="provided_relation." ~ from_currency_column,
            to_currency="provided_relation." ~ to_currency_column,
            columns_that_should_be_converted=columns_that_should_be_converted,
            pattern_to_remove_from_converted_column_names=pattern_to_remove_from_converted_column_names,
            suffix_of_converted_column_names=pattern_to_add_to_end_of_converted_column_names,
        )
    }}
{%- endmacro %}
