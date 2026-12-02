select
    cast({{ adapter_id('awkward', "'snapshot_1'") }} as varchar) as stock_snapshot_sk,
    cast('2026-09-28' as date) as stock_snapshot_date,
    cast({{ adapter_id('awkward', "'variant_1'") }} as varchar) as variant_id,
    cast('wh_stores' as varchar) as warehouse_id,
    cast(10 as bigint) as units_on_hand,
    cast(20 as decimal(18, 4)) as unit_cost_excl_vat_eur
