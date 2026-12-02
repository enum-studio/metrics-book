{{ config(tags=["template:ecommerce"]) }}

with
    stock_snapshots as (
        select stock_snapshot_sk, variant_id
        from {{ ref("fct_inventory_base__stock_snapshots") }}
    ),

    variants as (select variant_id from {{ ref("dim_products_base__variants") }})

select stock_snapshots.stock_snapshot_sk, stock_snapshots.variant_id
from stock_snapshots
left join variants on stock_snapshots.variant_id = variants.variant_id
where variants.variant_id is null
