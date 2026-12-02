with
    fct_orders_base__orders as (
        select channel from {{ ref("fct_orders_base__orders") }}
    ),
    fct_marketing_base__ad_spend as (
        select channel from {{ ref("fct_marketing_base__ad_spend") }}
    ),
    targets as (
        select dimension_value as channel
        from {{ ref("fct_planning_base__daily_targets") }}
        where dimension_name = 'channel'
    ),
    members as (
        select channel
        from fct_orders_base__orders
        union all
        select channel
        from fct_marketing_base__ad_spend
        union all
        select channel
        from targets
    ),
    final as (select distinct channel from members where channel is not null)
select *
from final
