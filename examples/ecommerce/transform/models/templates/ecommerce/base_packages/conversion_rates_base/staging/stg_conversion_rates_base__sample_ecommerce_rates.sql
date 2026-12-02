with

    source as (select * from {{ source("sample_ecommerce", "rates") }}),

    renamed as (
        select
            {{ dbt_utils.generate_surrogate_key(["date", "currency"]) }}
            as published_exchange_rate_sk,
            date as exchange_rate_published_date,
            upper(base_currency) as base_currency_code,
            upper(currency) as currency_code,
            rate as exchange_rate
        from source
    ),

    final as (select * from renamed)

select *
from final
