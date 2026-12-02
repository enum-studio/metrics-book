with
    orders as (
        select
            customer_id,
            order_id,
            order_number,
            order_created_timestamp,
            order_created_date
        from {{ ref("stg_orders_base__orders") }}
        -- A cancelled order is not a purchase, so it can be neither first nor second.
        -- Marketplace orders and some store orders have no customer to rank.
        where not is_test_order and not is_cancelled_order and customer_id is not null
    ),

    -- Orders placed at the same moment go to the lower order number.
    ranked_orders as (
        select
            *,
            row_number() over (
                partition by customer_id order by order_created_timestamp, order_number
            ) as order_rank
        from orders
    ),

    first_orders as (
        select
            customer_id,
            order_id as first_order_id,
            order_created_timestamp as customer_first_order_timestamp,
            order_created_date as customer_first_order_date
        from ranked_orders
        where order_rank = 1
    ),

    second_orders as (
        select customer_id, order_created_date as customer_second_order_date
        from ranked_orders
        where order_rank = 2
    ),

    first_orders_with_second_orders as (
        select
            first_orders.customer_id,
            first_orders.first_order_id,
            first_orders.customer_first_order_timestamp,
            first_orders.customer_first_order_date,
            second_orders.customer_second_order_date
        from first_orders
        left join second_orders on first_orders.customer_id = second_orders.customer_id
    ),

    final as (select * from first_orders_with_second_orders)

select *
from final
