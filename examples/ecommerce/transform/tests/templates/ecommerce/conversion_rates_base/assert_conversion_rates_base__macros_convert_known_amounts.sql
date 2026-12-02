{{ config(tags=["template:ecommerce"]) }}

-- 100 in every currency on every day it has a rate, converted by each of the four
-- macros into and out of the first accepted currency, against the rates read
-- straight from the dimension. A row is a conversion that came out null or wrong.
{%- set target = accepted_currencies()[0] %}

with

    exchange_rates as (
        select * from {{ ref("dim_conversion_rates_base__exchange_rates") }}
    ),

    amounts as (
        select
            exchange_rates.exchange_rate_sk,
            exchange_rates.exchange_rate_date as amount_date,
            exchange_rates.currency_code,
            target_rates.currency_code as target_currency_code,
            exchange_rates.exchange_rate,
            target_rates.exchange_rate as target_exchange_rate,
            cast(100 as {{ amount_type() }}) as amount_local,
            cast(100 as {{ amount_type() }}) as amount_in_target
        from exchange_rates
        inner join
            exchange_rates as target_rates
            on exchange_rates.exchange_rate_date = target_rates.exchange_rate_date
            and target_rates.currency_code = '{{ target }}'
    ),

    column_to_target as (
        {{
            convert_currency_from_currency_column_to_same_currency(
                relation="amounts",
                date_column="amount_date",
                currency_column="currency_code",
                convert_to_currency=target,
                columns_that_should_be_converted=["amount_local"],
                pattern_to_remove_from_converted_column_names="_local",
            )
        }}
    ),

    column_to_column as (
        {{
            convert_currency_with_to_and_from_currency_columns(
                relation="amounts",
                date_column="amount_date",
                from_currency_column="currency_code",
                to_currency_column="target_currency_code",
                columns_that_should_be_converted=["amount_local"],
                pattern_to_remove_from_converted_column_names="_local",
                pattern_to_add_to_end_of_converted_column_names="_target",
            )
        }}
    ),

    target_to_column as (
        {{
            convert_currency_from_same_currency_to_currency_column(
                relation="amounts",
                date_column="amount_date",
                from_currency=target,
                to_currency_column="currency_code",
                columns_that_should_be_converted=["amount_in_target"],
                pattern_to_remove_from_converted_column_names="_in_target",
                pattern_to_add_to_end_of_converted_column_names="_from_target",
            )
        }}
    ),

    target_to_target as (
        {{
            convert_currency_with_no_currency_column(
                relation="amounts",
                date_column="amount_date",
                convert_from_currency=target,
                convert_to_currency=target,
                columns_that_should_be_converted=["amount_in_target"],
                pattern_to_remove_from_converted_column_names="_in_target",
            )
        }}
    ),

    expected as (
        select
            amounts.exchange_rate_sk,
            amounts.currency_code,
            amounts.amount_date,
            cast(
                amounts.amount_local
                * amounts.target_exchange_rate
                / amounts.exchange_rate as {{ amount_type() }}
            ) as expected_amount_target,
            cast(
                amounts.amount_in_target
                * amounts.exchange_rate
                / amounts.target_exchange_rate as {{ amount_type() }}
            ) as expected_amount_from_target,
            column_to_target.amount_{{ target | lower }} as column_to_target_amount,
            column_to_column.amount_target as column_to_column_amount,
            target_to_column.amount_from_target as target_to_column_amount,
            target_to_target.amount_{{ target | lower }} as target_to_target_amount
        from amounts
        inner join
            column_to_target
            on amounts.exchange_rate_sk = column_to_target.exchange_rate_sk
        inner join
            column_to_column
            on amounts.exchange_rate_sk = column_to_column.exchange_rate_sk
        inner join
            target_to_column
            on amounts.exchange_rate_sk = target_to_column.exchange_rate_sk
        inner join
            target_to_target
            on amounts.exchange_rate_sk = target_to_target.exchange_rate_sk
    ),

    final as (
        select *
        from expected
        where
            column_to_target_amount is null
            or column_to_column_amount is null
            or target_to_column_amount is null
            or target_to_target_amount is null
            or column_to_target_amount != expected_amount_target
            or column_to_column_amount != expected_amount_target
            or target_to_column_amount != expected_amount_from_target
            or target_to_target_amount != 100
    )

select *
from final
