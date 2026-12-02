with

    source as (select * from {{ source("sample_ecommerce", "inventory_snapshots") }}),

    renamed as (
        select
            {{
                dbt_utils.generate_surrogate_key(
                    ["snapshot_date", "variant_id", "warehouse_id"]
                )
            }} as stock_snapshot_sk,
            snapshot_date as stock_snapshot_date,
            cast(variant_id as {{ dbt.type_string() }}) as variant_id,
            cast(warehouse_id as {{ dbt.type_string() }}) as warehouse_id,
            units_on_hand,
            unit_cost as unit_cost_excl_vat_eur
        from source
    ),

    final as (select * from renamed)

select *
from final
