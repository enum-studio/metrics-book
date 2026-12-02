{{ config(tags=["template:ecommerce"]) }}

with
    order_lines as (
        select order_line_id, variant_id, product_id
        from {{ ref("fct_orders_base__order_lines") }}
        where variant_id is not null
    ),

    variants as (
        select variant_id, product_id from {{ ref("dim_products_base__variants") }}
    )

select order_lines.order_line_id, order_lines.variant_id, order_lines.product_id
from order_lines
left join
    variants
    on order_lines.variant_id = variants.variant_id
    and order_lines.product_id = variants.product_id
where variants.variant_id is null
