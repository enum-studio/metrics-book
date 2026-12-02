{%- set currency = amount_type() -%}
with

    -- Import CTEs
    stock_receipts as (select * from {{ ref("stg_inventory_base__stock_receipts") }}),

    -- Logical CTEs
    stock_receipts_with_unit_cost_type as (
        select
            stock_receipt_id,
            variant_id,
            warehouse_id,
            stock_received_timestamp,
            stock_received_date,
            received_units,
            cast(unit_cost_excl_vat_eur as {{ currency }}) as unit_cost_excl_vat_eur,
            supplier_id,
            purchase_order_number
        from stock_receipts
    ),

    final as (select * from stock_receipts_with_unit_cost_type)

select *
from final {{ order_by_date("stock_received_date") }}
