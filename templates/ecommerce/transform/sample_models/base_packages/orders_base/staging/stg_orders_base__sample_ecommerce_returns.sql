with
    source as (select * from {{ source("sample_ecommerce", "returns") }}),

    renamed as (
        select
            cast(return_id as {{ dbt.type_string() }}) as return_id,
            cast(order_id as {{ dbt.type_string() }}) as order_id,
            cast(order_line_id as {{ dbt.type_string() }}) as order_line_id,
            {{ utc_timestamp("requested_at") }} as return_requested_timestamp,
            cast({{ utc_timestamp("requested_at") }} as date) as return_requested_date,
            {{ utc_timestamp("received_at") }} as return_received_timestamp,
            quantity as returned_quantity,
            reason as return_reason,
            status as return_status,
            resolution as return_resolution,
            return_shipping_cost as return_shipping_cost_excl_vat_eur,
            handling_cost as return_handling_cost_excl_vat_eur
        from source
    ),

    final as (select * from renamed)

select *
from final
