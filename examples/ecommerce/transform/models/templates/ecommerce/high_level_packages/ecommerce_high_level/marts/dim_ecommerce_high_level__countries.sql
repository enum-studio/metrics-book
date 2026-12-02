with
    fct_orders_base__orders as (
        select shipping_country_code from {{ ref("fct_orders_base__orders") }}
    ),
    targets as (
        select dimension_value as shipping_country_code
        from {{ ref("fct_planning_base__daily_targets") }}
        where dimension_name = 'country'
    ),
    members as (
        select shipping_country_code
        from fct_orders_base__orders
        union all
        select shipping_country_code
        from targets
    ),
    final as (
        select distinct shipping_country_code
        from members
        where shipping_country_code is not null
    )
select *
from final
