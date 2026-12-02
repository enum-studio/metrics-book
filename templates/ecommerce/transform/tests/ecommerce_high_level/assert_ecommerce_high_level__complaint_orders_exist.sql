{{ config(tags=["template:ecommerce"]) }}

with
    complaints as (
        select complaint_id, order_id from {{ ref("fct_service_base__complaints") }}
    ),

    orders as (select order_id from {{ ref("fct_orders_base__orders") }})

select complaints.complaint_id, complaints.order_id
from complaints
left join orders on complaints.order_id = orders.order_id
where orders.order_id is null
