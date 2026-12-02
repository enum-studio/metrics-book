{%- set currency = amount_type() -%}
with

    -- Import CTEs
    stock_snapshots as (
        select * from {{ ref("stg_inventory_base__inventory_snapshots") }}
    ),

    -- Logical CTEs
    stock_snapshots_with_stock_value as (
        select
            stock_snapshot_sk,
            stock_snapshot_date,
            variant_id,
            warehouse_id,
            units_on_hand,
            cast(unit_cost_excl_vat_eur as {{ currency }}) as unit_cost_excl_vat_eur,
            cast(
                units_on_hand * unit_cost_excl_vat_eur as {{ currency }}
            ) as stock_value_at_cost_excl_vat_eur,
            units_on_hand <= 0 as is_out_of_stock
        from stock_snapshots
    ),

    final as (select * from stock_snapshots_with_stock_value)

select *
from final {{ order_by_date("stock_snapshot_date") }}
