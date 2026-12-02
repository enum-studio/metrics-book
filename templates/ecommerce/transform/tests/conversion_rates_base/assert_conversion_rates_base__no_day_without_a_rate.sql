{{ config(tags=["template:ecommerce"]) }}

-- Each currency has a rate on every day from its first published rate to the last
-- day the dimension covers, so no amount in that span converts to null.
with

    exchange_rates as (
        select * from {{ ref("dim_conversion_rates_base__exchange_rates") }}
    ),

    last_day as (select max(exchange_rate_date) as last_date from exchange_rates),

    currency_days as (
        select
            currency_code,
            min(exchange_rate_date) as first_date,
            max(exchange_rate_date) as last_date,
            count(*) as number_of_days
        from exchange_rates
        group by 1
    ),

    final as (
        select currency_days.currency_code, currency_days.number_of_days
        from currency_days
        cross join last_day
        where
            currency_days.last_date != last_day.last_date
            or currency_days.number_of_days
            !=
            {{ dbt.datediff("currency_days.first_date", "last_day.last_date", "day") }}
            + 1
    )

select *
from final
