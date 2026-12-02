with
    source as (select * from {{ source("sample_ecommerce", "refunds") }}),

    renamed as (
        select
            cast(refund_id as {{ dbt.type_string() }}) as refund_id,
            cast(_dlt_id as {{ dbt.type_string() }}) as refund_dlt_id,
            cast(order_id as {{ dbt.type_string() }}) as order_id,
            {{ utc_timestamp("created_at") }} as refund_created_timestamp,
            cast({{ utc_timestamp("created_at") }} as date) as refund_created_date,
            reason as refund_reason,
            shipping_refund_amount as shipping_refund_incl_vat_eur
        from source
    ),

    final as (select * from renamed)

select *
from final
