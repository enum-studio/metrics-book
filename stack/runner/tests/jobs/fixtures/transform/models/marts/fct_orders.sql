with
    stg_orders as (select * from {{ ref("stg_orders") }}),

    final as (select order_id, net_sales_excl_vat_eur from stg_orders)

select *
from final
