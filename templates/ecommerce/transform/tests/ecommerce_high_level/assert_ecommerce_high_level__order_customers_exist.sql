{{ config(tags=["template:ecommerce"]) }}

with
    -- Marketplace orders and some store orders have no customer to look for.
    orders as (
        select order_id, customer_id
        from {{ ref("fct_orders_base__orders") }}
        where customer_id is not null
    ),

    customers as (select customer_id from {{ ref("dim_customers_base__customers") }})

select orders.order_id, orders.customer_id
from orders
left join customers on orders.customer_id = customers.customer_id
where customers.customer_id is null
