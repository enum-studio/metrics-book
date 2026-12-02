with

    daily_store_visits as (select * from {{ ref("stg_stores_base__store_visits") }}),

    final as (
        select daily_store_visits_sk, store_visit_date, location_id, store_visits
        from daily_store_visits
    )

select *
from final {{ order_by_date("store_visit_date") }}
