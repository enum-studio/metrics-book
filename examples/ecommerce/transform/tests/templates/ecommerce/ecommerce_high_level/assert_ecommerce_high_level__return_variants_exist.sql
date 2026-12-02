{{ config(tags=["template:ecommerce"]) }}

with
    returns as (
        select return_id, variant_id, product_id
        from {{ ref("fct_orders_base__returns") }}
        where variant_id is not null
    ),

    variants as (
        select variant_id, product_id from {{ ref("dim_products_base__variants") }}
    )

select returns.return_id, returns.variant_id, returns.product_id
from returns
left join
    variants
    on returns.variant_id = variants.variant_id
    and returns.product_id = variants.product_id
where variants.variant_id is null
