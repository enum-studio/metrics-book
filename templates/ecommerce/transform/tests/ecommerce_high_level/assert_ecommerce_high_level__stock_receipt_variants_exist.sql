{{ config(tags=["template:ecommerce"]) }}

with
    stock_receipts as (
        select stock_receipt_id, variant_id
        from {{ ref("fct_inventory_base__stock_receipts") }}
    ),

    variants as (select variant_id from {{ ref("dim_products_base__variants") }})

select stock_receipts.stock_receipt_id, stock_receipts.variant_id
from stock_receipts
left join variants on stock_receipts.variant_id = variants.variant_id
where variants.variant_id is null
