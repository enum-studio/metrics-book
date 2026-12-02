with

    exchange_rates as (
        select * from {{ ref("int_conversion_rates_base__fill_every_date") }}
    ),

    final as (
        select
            exchange_rate_sk,
            exchange_rate_date,
            base_currency_code,
            currency_code,
            exchange_rate,
            exchange_rate_published_date,
            is_carried_forward_exchange_rate
        from exchange_rates
    )

select *
from final
