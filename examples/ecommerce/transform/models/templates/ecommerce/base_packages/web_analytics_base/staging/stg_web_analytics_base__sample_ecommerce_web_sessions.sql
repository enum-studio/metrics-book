with

    source as (select * from {{ source("sample_ecommerce", "web_sessions") }}),

    renamed as (
        select
            {{
                dbt_utils.generate_surrogate_key(
                    ["date", "channel", "device"]
                )
            }} as daily_sessions_sk,
            date as session_date,
            channel,
            device,
            sessions,
            sessions_with_add_to_cart,
            sessions_with_checkout_started,
            sessions_with_purchase,
            engaged_sessions
        from source
    ),

    final as (select * from renamed)

select *
from final
