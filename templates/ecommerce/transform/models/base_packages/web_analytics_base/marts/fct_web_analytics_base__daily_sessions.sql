with

    daily_sessions as (select * from {{ ref("stg_web_analytics_base__web_sessions") }}),

    final as (
        select
            daily_sessions_sk,
            session_date,
            channel,
            device,
            sessions,
            sessions_with_add_to_cart,
            sessions_with_checkout_started,
            sessions_with_purchase,
            engaged_sessions
        from daily_sessions
    )

select *
from final {{ order_by_date("session_date") }}
