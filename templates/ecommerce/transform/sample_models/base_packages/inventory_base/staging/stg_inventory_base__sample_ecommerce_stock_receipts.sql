with

    source as (select * from {{ source("sample_ecommerce", "stock_receipts") }}),

    renamed as (
        select
            cast(receipt_id as {{ dbt.type_string() }}) as stock_receipt_id,
            cast(variant_id as {{ dbt.type_string() }}) as variant_id,
            cast(warehouse_id as {{ dbt.type_string() }}) as warehouse_id,
            {{ utc_timestamp("received_at") }} as stock_received_timestamp,
            cast({{ utc_timestamp("received_at") }} as date) as stock_received_date,
            units as received_units,
            unit_cost as unit_cost_excl_vat_eur,
            cast(supplier_id as {{ dbt.type_string() }}) as supplier_id,
            purchase_order_number
        from source
    ),

    final as (select * from renamed)

select *
from final
